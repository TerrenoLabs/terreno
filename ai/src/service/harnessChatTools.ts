import {APIError, logger} from "@terreno/api";
import {ASK_CANCEL_REASONS, type AskKind, type AskSurface} from "@terreno/blocks";
import {asSchema, jsonSchema, type Tool} from "ai";

import {defineTool} from "../harness/defineTool";
import type {Harness} from "../harness/harness";
import type {GptRouteOptions} from "../types";
import type {AnyHarnessToolDefinition, HarnessConversationToolScope} from "../types/harness";
import {askFilesToolModelOutput} from "./askFiles";
import {createAskTools, resolveAskKinds, withoutReservedToolNames} from "./asks";

const HARNESS_REQUEST_TOOLS_UNSUPPORTED = "harness-request-tools-unsupported";

interface ParseResult {
  data?: unknown;
  error?: {message: string};
  success: boolean;
}

interface SafeParser {
  safeParse: (value: unknown) => ParseResult;
}

const hasSafeParse = (schema: unknown): schema is SafeParser =>
  typeof (schema as Partial<SafeParser> | undefined)?.safeParse === "function";

/**
 * The harness checks arguments with `safeParse` and sends the schema on to the model. A zod
 * schema already does both; a JSON schema gets a `safeParse` over its own `validate`.
 */
const parametersOf = (inputSchema: unknown): AnyHarnessToolDefinition["parameters"] => {
  if (hasSafeParse(inputSchema)) {
    return inputSchema as unknown as AnyHarnessToolDefinition["parameters"];
  }
  const schema = asSchema(inputSchema as Parameters<typeof asSchema>[0]);
  const wrapped = jsonSchema(schema.jsonSchema, {validate: schema.validate});
  const safeParse = (value: unknown): ParseResult => {
    const validated = schema.validate?.(value);
    // A validator that answers with a promise cannot run here; the tool checks its own input.
    if (!validated || typeof (validated as PromiseLike<unknown>).then === "function") {
      return {data: value, success: true};
    }
    const result = validated as {error?: Error; success: boolean; value?: unknown};
    return result.success
      ? {data: result.value, success: true}
      : {error: {message: result.error?.message ?? "Invalid arguments"}, success: false};
  };
  return Object.assign(wrapped, {safeParse}) as unknown as AnyHarnessToolDefinition["parameters"];
};

const isAsyncIterable = (value: unknown): value is AsyncIterable<unknown> =>
  typeof (value as Partial<AsyncIterable<unknown>> | undefined)?.[Symbol.asyncIterator] ===
  "function";

/** An AI SDK tool may stream its output; the harness records the last value. */
const finalOutput = async (returned: unknown): Promise<unknown> => {
  if (!isAsyncIterable(returned)) {
    return returned;
  }
  let last: unknown;
  for await (const chunk of returned) {
    last = chunk;
  }
  return last;
};

/** A tool's call, once the harness stops on it for the client. */
const ONE_ASK_AT_A_TIME = {action: "cancel", reason: ASK_CANCEL_REASONS.oneAskAtATime};

interface ConvertOptions {
  /** Convert a tool with `needsApproval` into a harness tool that waits for the user's approval. */
  isApprovalEnabled?: boolean;
}

/** One AI SDK tool as a harness tool, or undefined (with a warning) when it cannot run. */
const convertTool = ({
  aiTool,
  isApprovalEnabled,
  name,
}: {
  aiTool: Tool;
  isApprovalEnabled: boolean;
  name: string;
}): AnyHarnessToolDefinition | undefined => {
  const execute = aiTool.execute;
  if (!execute) {
    logger.warn("Skipping a tool without execute on the durable engine", {tool: name});
    return undefined;
  }
  const needsApproval = Boolean(aiTool.needsApproval);
  if (needsApproval && !isApprovalEnabled) {
    logger.warn("Skipping a tool that needs approval on the durable engine", {tool: name});
    return undefined;
  }
  try {
    return defineTool({
      description: aiTool.description?.trim() || name,
      execute: async (args: unknown, api) =>
        finalOutput(
          await execute(args as never, {
            abortSignal: api.signal,
            messages: [],
            toolCallId: api.taskId,
          })
        ),
      name,
      parameters: parametersOf(aiTool.inputSchema) as never,
      ...(needsApproval
        ? {
            needsApproval: true,
            supersededResult: {approved: false, reason: ASK_CANCEL_REASONS.oneAskAtATime},
          }
        : {}),
    }) as unknown as AnyHarnessToolDefinition;
  } catch (error: unknown) {
    logger.warn("Skipping a tool the durable engine cannot define", {
      error: error instanceof Error ? error.message : String(error),
      tool: name,
    });
    return undefined;
  }
};

/**
 * AI SDK tools as harness tools. A tool without `execute` (a client tool or a provider tool)
 * is left out with a warning, and so is a tool that needs approval unless `isApprovalEnabled`
 * (the chat has asks on): that tool then pauses the turn on a confirm ask and runs once
 * approved. Each call is `replay: "never"`: a lease expiry reports it as interrupted instead
 * of running a side effect twice.
 */
export const toHarnessTools = (
  tools: Record<string, Tool>,
  {isApprovalEnabled = false}: ConvertOptions = {}
): ReadonlyArray<AnyHarnessToolDefinition> =>
  Object.entries(tools).flatMap(([name, aiTool]) => {
    const converted = convertTool({aiTool, isApprovalEnabled, name});
    return converted ? [converted] : [];
  });

/**
 * One client-side harness tool per ask kind: no `execute`, so the call ends the turn until the
 * user answers. A second ask in the same step is answered with `cancel` (`one_ask_at_a_time`).
 */
const askHarnessTools = (
  kinds: readonly AskKind[],
  surface: AskSurface = "full"
): ReadonlyArray<AnyHarnessToolDefinition> =>
  Object.entries(createAskTools({kinds, surface})).map(
    ([name, aiTool]) =>
      defineTool({
        description: aiTool.description?.trim() || name,
        name,
        parameters: parametersOf(aiTool.inputSchema) as never,
        supersededResult: ONE_ASK_AT_A_TIME,
        ...(name === "ask_files"
          ? {toModelOutput: (result: unknown) => askFilesToolModelOutput({output: result as never})}
          : {}),
      }) as unknown as AnyHarnessToolDefinition
  );

/**
 * Check the tool options once, when the routes are built. `createRequestTools` takes the HTTP
 * request, which a turn resumed after a crash does not have.
 */
const assertHarnessToolOptions = (options: GptRouteOptions): void => {
  if (!options.createRequestTools) {
    return;
  }
  if (!options.createConversationTools) {
    throw new APIError({
      code: HARNESS_REQUEST_TOOLS_UNSUPPORTED,
      detail:
        "createRequestTools is built from the HTTP request, which a durable turn cannot rebuild after a crash. Use createConversationTools.",
      status: 500,
      title: "createRequestTools is not supported with a harness",
    });
  }
  logger.warn(
    "createRequestTools is ignored when a harness runs the chat; createConversationTools supplies the tools"
  );
};

/** Route tools, MCP tools, and `createConversationTools`, for one chat. */
const chatTools = async ({
  options,
  scope,
}: {
  options: GptRouteOptions;
  scope: HarnessConversationToolScope;
}): Promise<ReadonlyArray<AnyHarnessToolDefinition>> => {
  // Conversations that no chat history projects (other agents on this harness) get none.
  if (!scope.historyId) {
    return [];
  }
  const byName = new Map<string, AnyHarnessToolDefinition>();
  const askKinds = resolveAskKinds(options.asks);
  const isApprovalEnabled = askKinds.length > 0;
  for (const tool of toHarnessTools(withoutReservedToolNames(options.tools ?? {}), {
    isApprovalEnabled,
  })) {
    byName.set(tool.name, tool);
  }
  for (const tool of askHarnessTools(askKinds, scope.surface)) {
    byName.set(tool.name, tool);
  }
  if (options.mcpService) {
    try {
      for (const tool of toHarnessTools(await options.mcpService.getTools(), {isApprovalEnabled})) {
        // An MCP server names its own tools, so it must not replace a host tool.
        if (byName.has(tool.name)) {
          logger.warn("Dropping an MCP tool whose name a host tool already uses", {
            tool: tool.name,
          });
          continue;
        }
        byName.set(tool.name, tool);
      }
    } catch (error: unknown) {
      // MCP discovery failing must not stop the chat.
      logger.warn("MCP tool discovery failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (options.createConversationTools && scope.userId) {
    for (const tool of await options.createConversationTools({
      historyId: scope.historyId,
      userId: scope.userId,
    })) {
      byName.set(tool.name, tool);
    }
  }
  return [...byName.values()];
};

/**
 * Register the chat's tools on the harness. They resolve from the stored conversation at
 * every step, so a turn resumed on another instance gets the same tools for the same user.
 */
export const registerHarnessChatTools = ({
  harness,
  options,
}: {
  harness: Harness;
  options: GptRouteOptions;
}): void => {
  assertHarnessToolOptions(options);
  harness.addConversationTools((scope) => chatTools({options, scope}));
};
