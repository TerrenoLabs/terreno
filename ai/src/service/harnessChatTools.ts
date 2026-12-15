import {ASK_CANCEL_REASONS, type AskKind, type AskSurface} from "@terreno/blocks";
import {
  asSchema,
  type JSONValue,
  jsonSchema,
  type ModelMessage,
  type Tool,
  type ToolResultPart,
} from "ai";
import mongoose from "mongoose";
import {AGENT_TOOL_TASK_NAME} from "../harness/agentTaskNames";
import {defineTool, ToolControl} from "../harness/defineTool";
import {toolArgsCopy} from "../harness/extensions";
import type {Harness} from "../harness/harness";
import {registerHarnessConversation} from "../harness/models/harnessConversation";
import {registerHarnessMessage} from "../harness/models/harnessMessage";
import {registerHarnessTask} from "../harness/models/harnessTask";
import {turnKeyBinding} from "../harness/turnRequests";
import {registerObsTrace} from "../observability/local/models/obsTrace";
import type {GptRouteOptions} from "../types";
import {
  type AnyHarnessToolDefinition,
  HARNESS_API_KEY_MISSING_ERROR,
  type HarnessConversationToolScope,
  type HarnessToolApi,
} from "../types/harness";
import {askFilesToolModelOutput} from "./askFiles";
import {createAskTools, resolveAskKinds} from "./asks";
import {chatToolRefusal, eligibleChatTools} from "./chatToolEligibility";
import type {ConversationCredentials} from "./conversationCredentials";
import {
  createGenerateImageTool,
  GENERATE_IMAGE_TOOL_NAME,
  isImageOutputModel,
  type StoredGeneratedImage,
  withoutStoredImage,
  withStoredImage,
} from "./generateImageTool";
import {redactCredential} from "./keyedModel";
import {aiLog, chatError, logFailureRef, logToken, publicDetail} from "./safeLog";
import {resolveTurnSkills} from "./skills";
import {storeToolFileData, withoutStoredFile} from "./toolFiles";

const HARNESS_REQUEST_TOOLS_UNSUPPORTED = "harness-request-tools-unsupported";

interface ParseResult {
  data?: unknown;
  error?: {message: string};
  success: boolean;
}

interface SafeParser {
  safeParse: (value: unknown) => ParseResult;
  safeParseAsync?: (value: unknown) => Promise<ParseResult>;
}

const hasSafeParse = (schema: unknown): schema is SafeParser =>
  typeof (schema as Partial<SafeParser> | undefined)?.safeParse === "function";

type ValidationResult = {error?: Error; success: boolean; value?: unknown};

const parseResultOf = (result: ValidationResult): ParseResult =>
  result.success
    ? {data: result.value, success: true}
    : {error: {message: result.error?.message ?? "Invalid arguments"}, success: false};

const isPromiseLike = (value: unknown): value is PromiseLike<unknown> =>
  typeof (value as Partial<PromiseLike<unknown>> | undefined)?.then === "function";

/**
 * The harness checks arguments with `safeParseAsync` and sends the schema on to the model. A zod
 * schema already does both; a JSON schema gets `safeParse` and `safeParseAsync` over its own
 * `validate`, and the tool runs with the value the validator returns (its transformed input).
 */
const parametersOf = (inputSchema: unknown): AnyHarnessToolDefinition["parameters"] => {
  if (hasSafeParse(inputSchema)) {
    return inputSchema as unknown as AnyHarnessToolDefinition["parameters"];
  }
  const schema = asSchema(inputSchema as Parameters<typeof asSchema>[0]);
  const wrapped = jsonSchema(schema.jsonSchema, {validate: schema.validate});
  const safeParseAsync = async (value: unknown): Promise<ParseResult> => {
    const validated = await schema.validate?.(value);
    return validated ? parseResultOf(validated as ValidationResult) : {data: value, success: true};
  };
  // Only for a caller that cannot wait: an async validator's answer is not available here.
  const safeParse = (value: unknown): ParseResult => {
    const validated = schema.validate?.(value);
    if (!validated) {
      return {data: value, success: true};
    }
    if (isPromiseLike(validated)) {
      return {
        error: {message: "This tool's arguments are checked asynchronously"},
        success: false,
      };
    }
    return parseResultOf(validated as ValidationResult);
  };
  return Object.assign(wrapped, {
    safeParse,
    safeParseAsync,
  }) as unknown as AnyHarnessToolDefinition["parameters"];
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

/** The result of a call that needed approval while approvals were off. */
const APPROVAL_UNAVAILABLE_REASON = "approval_unavailable";

/**
 * What the model sees of a result: the tool's own `toModelOutput` (sync or async), else the
 * result as JSON. The harness runs it once when the result is recorded and handles a failure.
 */
const modelOutputOf =
  (aiTool: Tool) =>
  (
    result: unknown,
    call?: {input: unknown; toolCallId: string}
  ): ToolResultPart["output"] | PromiseLike<ToolResultPart["output"]> => {
    const converted = aiTool.toModelOutput?.({
      input: call?.input,
      output: result,
      toolCallId: call?.toolCallId ?? "",
    });
    if (converted === undefined) {
      return {type: "json", value: (result ?? null) as JSONValue};
    }
    return converted as ToolResultPart["output"] | PromiseLike<ToolResultPart["output"]>;
  };

/**
 * A tool with a `needsApproval` rule, for a chat with asks off (D19, D23). No client is shown an
 * approval, so a tool that always needs one is dropped (undefined). A per-call rule keeps the
 * tool: a call the rule marks (or a rule that throws) does not run and answers
 * `{approved: false, reason: "approval_unavailable"}`, and any other call runs. AI SDK, MCP and
 * harness-native (`createConversationTools`) tools all go through here.
 */
const withApprovalUnavailable = (
  tool: AnyHarnessToolDefinition
): AnyHarnessToolDefinition | undefined => {
  const rule = tool.needsApproval;
  const execute = tool.execute;
  if (!rule || !execute) {
    return tool;
  }
  if (typeof rule !== "function") {
    aiLog.warn("Skipping a tool that needs approval while asks are off", {
      tool: logToken(tool.name),
    });
    return undefined;
  }
  const {needsApproval: _needsApproval, ...rest} = tool;
  return {
    ...rest,
    execute: async (args: never, api: HarnessToolApi) => {
      let isApprovalNeeded: boolean;
      try {
        // The rule gets its own copy, so what it changes is not what the tool then runs on.
        isApprovalNeeded =
          (await rule(toolArgsCopy(args), {
            loadMessages: api.loadMessages,
            toolCallId: api.toolCallId,
          })) === true;
      } catch {
        // A rule that cannot decide does not let the call run, as with asks on.
        isApprovalNeeded = true;
      }
      if (isApprovalNeeded) {
        aiLog.warn("A tool call needs approval, but asks are off, so it did not run", {
          toolName: logToken(tool.name),
        });
        return {approved: false, reason: APPROVAL_UNAVAILABLE_REASON};
      }
      return execute(args, api);
    },
  } as AnyHarnessToolDefinition;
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
    aiLog.warn("Skipping a tool without execute on the durable engine", {tool: logToken(name)});
    return undefined;
  }
  const rule = aiTool.needsApproval;
  // A rule is a predicate of the call's arguments (and context), as the AI SDK evaluates it.
  const needsApproval =
    typeof rule === "function"
      ? async (
          args: unknown,
          call: {loadMessages: () => Promise<ModelMessage[]>; toolCallId: string}
        ): Promise<boolean> =>
          Boolean(
            await rule(args as never, {
              messages: await call.loadMessages(),
              toolCallId: call.toolCallId,
            })
          )
      : rule === true
        ? true
        : undefined;
  const runCall = async (args: unknown, api: HarnessToolApi): Promise<unknown> =>
    finalOutput(
      await execute(args as never, {
        abortSignal: api.signal,
        messages: await api.loadMessages(),
        toolCallId: api.toolCallId,
      })
    );
  try {
    const defined = defineTool({
      description: aiTool.description?.trim() || name,
      execute: runCall,
      name,
      parameters: parametersOf(aiTool.inputSchema) as never,
      ...(needsApproval !== undefined
        ? {
            needsApproval: needsApproval as never,
            supersededResult: {approved: false, reason: ASK_CANCEL_REASONS.oneAskAtATime},
          }
        : {}),
      ...(aiTool.toModelOutput ? {toModelOutput: modelOutputOf(aiTool)} : {}),
    }) as unknown as AnyHarnessToolDefinition;
    // With approvals off a call that needs one cannot be shown to anyone, so it does not run.
    return isApprovalEnabled ? defined : withApprovalUnavailable(defined);
  } catch (error: unknown) {
    logFailureRef({
      context: {
        tool: logToken(name),
      },
      error,
      level: "warn",
      message: "Skipping a tool the durable engine cannot define",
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
    throw chatError({
      code: HARNESS_REQUEST_TOOLS_UNSUPPORTED,
      detail: publicDetail(
        "createRequestTools is built from the HTTP request, which a durable turn cannot rebuild after a crash. Use createConversationTools."
      ),
      status: 500,
      title: "createRequestTools is not supported with a harness",
    });
  }
  aiLog.warn(
    "createRequestTools is ignored when a harness runs the chat; createConversationTools supplies the tools"
  );
};

/** The turn whose model made a tool call, found by the call's id in the conversation. */
const turnOfCall = async ({
  conversationId,
  toolCallId,
}: {
  conversationId: string;
  toolCallId: string;
}): Promise<mongoose.Types.ObjectId | undefined> => {
  const [message] = await registerHarnessMessage()
    .find({conversationId, "parts.toolCallId": toolCallId, role: "assistant"})
    .sort({seq: -1})
    .select({turnTaskId: 1})
    .limit(1)
    .lean();
  return message?.turnTaskId ?? undefined;
};

/** The turn that owns a tool call's own task: the call itself, never its reusable provider id. */
const turnOfCallTask = async (callTaskId: string): Promise<mongoose.Types.ObjectId | undefined> => {
  if (!mongoose.isValidObjectId(callTaskId)) {
    return undefined;
  }
  const task = await registerHarnessTask().findById(callTaskId).select({ownership: 1}).lean();
  return task?.ownership?.kind === "task" && task.ownership.id ? task.ownership.id : undefined;
};

/**
 * The turn a tool call runs in: the turn the tools were resolved for, else the turn that owns the
 * call's task, else (a caller that knows only the provider id) the turn whose model made the
 * call. They differ for an approved call, which runs in the answer's turn with that request's
 * key and session.
 */
const executingTurnOf = async ({
  callTaskId,
  scope,
  toolCallId,
}: {
  callTaskId?: string;
  scope: HarnessConversationToolScope;
  toolCallId: string;
}): Promise<mongoose.Types.ObjectId | undefined> => {
  if (scope.turnTaskId) {
    return new mongoose.Types.ObjectId(scope.turnTaskId);
  }
  const owner = callTaskId ? await turnOfCallTask(callTaskId) : undefined;
  return owner ?? turnOfCall({conversationId: scope.conversationId, toolCallId});
};

/** The session a turn's trace carries (the request's `sessionId`), if any. */
const turnSessionIdOf = async (
  turnTaskId: mongoose.Types.ObjectId | undefined
): Promise<string | undefined> => {
  if (!turnTaskId) {
    return undefined;
  }
  const task = await registerHarnessTask().findById(turnTaskId).select({traceId: 1}).lean();
  if (!task?.traceId) {
    return undefined;
  }
  const trace = await registerObsTrace().findById(task.traceId).select({sessionId: 1}).lean();
  return trace?.sessionId ?? undefined;
};

/**
 * The number of a `generate_image` call within its turn: its call task's place among the turn's
 * `generate_image` call tasks, in the order they were created. A call is its own task, never its
 * provider id, which a later step can reuse (D45). It holds across steps, restarts and instances,
 * where an in-memory count would restart each time the tool is rebuilt.
 */
const imageCallNumber = async ({
  callTaskId,
  turnTaskId,
}: {
  callTaskId: string;
  turnTaskId: mongoose.Types.ObjectId | undefined;
}): Promise<number> => {
  if (!turnTaskId) {
    return 1;
  }
  const calls = await registerHarnessTask()
    .find({
      "input.toolName": GENERATE_IMAGE_TOOL_NAME,
      name: AGENT_TOOL_TASK_NAME,
      "ownership.id": turnTaskId,
    })
    .sort({_id: 1})
    .select({_id: 1})
    .lean();
  const index = calls.findIndex((call) => String(call._id) === callTaskId);
  return index >= 0 ? index + 1 : calls.length + 1;
};

/**
 * The key a call's own turn runs on: the key bound to the request that started the chat turn that
 * owns it (`turnKeyBinding`), so a subagent's turn and its tool calls use the chat request's key,
 * as its model calls do (D78). A later request's key (queued behind the turn) never reaches it.
 * Undefined for a turn with no bound key; never the chat's latest key or the server's.
 */
const turnKeyOf = async ({
  conversationId,
  credentials,
  turnTaskId,
}: {
  conversationId: string;
  credentials: ConversationCredentials | undefined;
  turnTaskId: mongoose.Types.ObjectId | undefined;
}): Promise<string | undefined> => {
  if (!credentials || !turnTaskId) {
    return undefined;
  }
  const binding = await turnKeyBinding({
    conversation: {_id: new mongoose.Types.ObjectId(conversationId)},
    models: {task: registerHarnessTask()},
    taskId: String(turnTaskId),
  });
  return binding.requestId
    ? credentials.getForRequest({
        conversationId: binding.conversationId,
        requestId: binding.requestId,
      })
    : undefined;
};

/**
 * The built-in `generate_image` tool for a chat, built from the stored conversation as every
 * durable tool is. A chat started with a per-request key uses the key its running turn's request
 * brought, and has no image tool without one, so it never falls back to server credentials. The
 * image a call makes is recorded beside its result for the stream and the history; the model sees
 * only the result.
 */
const generateImageHarnessTool = async ({
  credentials,
  options,
  scope,
}: {
  credentials: ConversationCredentials | undefined;
  options: GptRouteOptions;
  scope: HarnessConversationToolScope;
}): Promise<AnyHarnessToolDefinition | undefined> => {
  const {imageGeneration} = options;
  if (!imageGeneration || !scope.userId) {
    return undefined;
  }
  const conversation = await registerHarnessConversation()
    .findById(scope.conversationId)
    .select({ownership: 1, requiresApiKey: 1})
    .lean();
  // The key requirement is the turn's own, taken when its request was accepted; without a turn,
  // the owning task's turn (a subagent's conversation), else the chat's default.
  const requirementOf = async (turnTaskId: string | undefined): Promise<boolean> =>
    (
      await turnKeyBinding({
        conversation: {
          _id: new mongoose.Types.ObjectId(scope.conversationId),
          ...(conversation?.ownership ? {ownership: conversation.ownership} : {}),
          requiresApiKey: conversation?.requiresApiKey,
        },
        models: {task: registerHarnessTask()},
        taskId: turnTaskId,
      })
    ).requiresApiKey;
  const requiresApiKey = await requirementOf(scope.turnTaskId);
  // A turn offers the tool only when its own request brought a key, and builds it with that key,
  // so a key a later request brings (queued behind the turn) never changes this turn's tools.
  // Without a turn, the tool is offered when this process holds the chat's key at all. Each call
  // then uses its own turn's key.
  const heldKey = !requiresApiKey
    ? undefined
    : scope.turnTaskId
      ? await turnKeyOf({
          conversationId: scope.conversationId,
          credentials,
          turnTaskId: new mongoose.Types.ObjectId(scope.turnTaskId),
        })
      : credentials?.get(scope.conversationId);
  if (requiresApiKey && !heldKey) {
    return undefined;
  }
  const userId = new mongoose.Types.ObjectId(scope.userId);
  const build = ({
    apiKey,
    callTaskId,
    onImage,
    turnTaskId,
  }: {
    apiKey: string | undefined;
    callTaskId?: string;
    onImage: (image: StoredGeneratedImage) => void;
    turnTaskId: mongoose.Types.ObjectId | undefined;
  }): Tool | undefined =>
    createGenerateImageTool({
      ...(apiKey ? {apiKey} : {}),
      ...(callTaskId ? {callNumber: () => imageCallNumber({callTaskId, turnTaskId})} : {}),
      fileStorageService: options.fileStorageService,
      imageGeneration,
      onImage: ({gcsKey, mimeType, url}) => onImage({...(gcsKey ? {gcsKey} : {}), mimeType, url}),
      userId,
    });
  let offered: Tool | undefined;
  try {
    offered = build({apiKey: heldKey, onImage: () => {}, turnTaskId: undefined});
  } catch (error: unknown) {
    throw redactCredential(error, heldKey);
  }
  if (!offered) {
    return undefined;
  }
  const [converted] = toHarnessTools({[GENERATE_IMAGE_TOOL_NAME]: offered});
  if (!converted) {
    return undefined;
  }
  // Each call runs as its own task: its turn and its place in the per-turn limit come from that
  // task, never from the provider's call id, which a later step can reuse (D45).
  const execute = async (input: unknown, api: HarnessToolApi): Promise<unknown> => {
    const turnTaskId = await executingTurnOf({
      callTaskId: api.taskId,
      scope: {...scope, turnTaskId: undefined},
      toolCallId: api.toolCallId,
    });
    const apiKey = await turnKeyOf({
      conversationId: scope.conversationId,
      credentials,
      turnTaskId,
    });
    if ((await requirementOf(turnTaskId ? String(turnTaskId) : undefined)) && !apiKey) {
      return {error: HARNESS_API_KEY_MISSING_ERROR};
    }
    let stored: StoredGeneratedImage | undefined;
    try {
      const run = build({
        apiKey,
        callTaskId: api.taskId,
        onImage: (image) => {
          stored = image;
        },
        turnTaskId,
      });
      const result = await run?.execute?.(input as never, {
        abortSignal: api.signal,
        messages: await api.loadMessages(),
        toolCallId: api.toolCallId,
      });
      return stored ? withStoredImage(result, stored) : result;
    } catch (error: unknown) {
      // The tool task records what it throws, so the turn's key must not be in it.
      throw redactCredential(error, apiKey);
    }
  };
  return {
    ...converted,
    execute,
    toModelOutput: (result: unknown) => ({
      type: "json" as const,
      value: (withoutStoredImage(result) ?? null) as JSONValue,
    }),
  } as AnyHarnessToolDefinition;
};

/**
 * The chat's built-in tools: `load_skill` when skills are on and one is visible, and
 * `generate_image` when image generation is set.
 */
const builtInChatTools = async ({
  credentials,
  options,
  scope,
}: {
  credentials: ConversationCredentials | undefined;
  options: GptRouteOptions;
  scope: HarnessConversationToolScope;
}): Promise<AnyHarnessToolDefinition[]> => {
  const userId = scope.userId ? new mongoose.Types.ObjectId(scope.userId) : undefined;
  const skills = await resolveTurnSkills({
    isEnabled: options.skills === true,
    prompt: undefined,
    supportsTools: true,
    userId,
  });
  const image = await generateImageHarnessTool({credentials, options, scope});
  return [...toHarnessTools(skills.tools ?? {}), ...(image ? [image] : [])];
};

/**
 * A host or MCP tool whose result can carry `fileData`: the file is recorded beside the result
 * (uploaded when storage can) and the model sees the result without it, as on the legacy engine.
 */
const withToolFiles = ({
  options,
  scope,
  tool: harnessTool,
}: {
  options: GptRouteOptions;
  scope: HarnessConversationToolScope;
  tool: AnyHarnessToolDefinition;
}): AnyHarnessToolDefinition => {
  const execute = harnessTool.execute;
  if (!execute) {
    return harnessTool;
  }
  const userId = scope.userId ? new mongoose.Types.ObjectId(scope.userId) : undefined;
  const store = (result: unknown, apiKey: string | undefined): Promise<unknown> =>
    storeToolFileData({
      ...(apiKey ? {apiKey} : {}),
      conversationId: scope.conversationId,
      fileStorageService: options.fileStorageService,
      result: withoutStoredFile(withoutStoredImage(result)),
      userId,
    });
  return {
    ...harnessTool,
    // Only this wrapper records stored media; a result that names its own is not trusted. A
    // `toolControl` result is what the harness records, so its file takes the same path and the
    // control keeps its handoff.
    execute: async (args: never, api) => {
      const returned = await execute(args, api);
      return returned instanceof ToolControl
        ? new ToolControl(await store(returned.result, api.apiKey), {handoff: returned.handoff})
        : store(returned, api.apiKey);
    },
    // The tool's own serializer sees its result without the facade's stored-file metadata.
    toModelOutput: (result: unknown, call?: {input: unknown; toolCallId: string}) => {
      const stripped = withoutStoredFile(result);
      return harnessTool.toModelOutput
        ? harnessTool.toModelOutput(stripped, call)
        : {type: "json" as const, value: (stripped ?? null) as JSONValue};
    },
  } as AnyHarnessToolDefinition;
};

/**
 * A `createConversationTools` tool that can reach the turn's key through `apiKeyOf`: whatever it
 * throws is stored on its task, its event and the model's tool result, so the turn's key is
 * redacted from the error first, as `generate_image` does.
 */
const withRedactedErrors = ({
  credentials,
  scope,
  tool: hostTool,
}: {
  credentials?: ConversationCredentials;
  scope: HarnessConversationToolScope;
  tool: AnyHarnessToolDefinition;
}): AnyHarnessToolDefinition => {
  const execute = hostTool.execute;
  if (!execute) {
    return hostTool;
  }
  return {
    ...hostTool,
    execute: async (args: never, api: HarnessToolApi) => {
      try {
        return await execute(args, api);
      } catch (error: unknown) {
        const apiKey = await turnKeyOf({
          conversationId: scope.conversationId,
          credentials,
          turnTaskId: await executingTurnOf({
            callTaskId: api.taskId,
            scope,
            toolCallId: api.toolCallId,
          }),
        });
        throw redactCredential(error, apiKey);
      }
    },
  } as AnyHarnessToolDefinition;
};

/** Route, MCP, `createConversationTools` and built-in tools, for one chat. */
const chatTools = async ({
  credentials,
  options,
  scope,
}: {
  credentials?: ConversationCredentials;
  options: GptRouteOptions;
  scope: HarnessConversationToolScope;
}): Promise<ReadonlyArray<AnyHarnessToolDefinition>> => {
  // Conversations that no chat history projects (other agents on this harness) get none, and an
  // image-output model takes no tools at all.
  if (!scope.historyId || isImageOutputModel(scope.modelId)) {
    return [];
  }
  const byName = new Map<string, AnyHarnessToolDefinition>();
  const askKinds = resolveAskKinds(options.asks);
  const isApprovalEnabled = askKinds.length > 0;
  const eligibility = {areAsksOn: isApprovalEnabled, engine: "durable" as const};
  for (const tool of toHarnessTools(eligibleChatTools(options.tools ?? {}, eligibility), {
    isApprovalEnabled,
  })) {
    byName.set(tool.name, withToolFiles({options, scope, tool}));
  }
  for (const tool of askHarnessTools(askKinds, scope.surface)) {
    byName.set(tool.name, tool);
  }
  if (options.mcpService) {
    try {
      const mcpTools = eligibleChatTools(await options.mcpService.getTools(), eligibility);
      for (const tool of toHarnessTools(mcpTools, {isApprovalEnabled})) {
        // An MCP server names its own tools, so it must not replace a host tool.
        if (byName.has(tool.name)) {
          aiLog.warn("Dropping an MCP tool whose name a host tool already uses", {
            tool: logToken(tool.name),
          });
          continue;
        }
        byName.set(tool.name, withToolFiles({options, scope, tool}));
      }
    } catch (error: unknown) {
      // MCP discovery failing must not stop the chat. A server's error can quote its URL or the
      // request, so the log gets a ref.
      logFailureRef({error, level: "warn", message: "MCP tool discovery failed"});
    }
  }
  if (options.createConversationTools && scope.userId) {
    // Every key the factory was handed leaves any error it throws: the resolver stores that error
    // on a task, and the harness redacts only the key of the turn that resolved the tools.
    const handedKeys: Array<string | undefined> = [];
    let conversationTools: ReadonlyArray<AnyHarnessToolDefinition>;
    try {
      conversationTools = await options.createConversationTools({
        apiKeyOf: async (toolCallId) => {
          const key = await turnKeyOf({
            conversationId: scope.conversationId,
            credentials,
            turnTaskId: await executingTurnOf({scope, toolCallId}),
          });
          handedKeys.push(key);
          return key;
        },
        historyId: scope.historyId,
        sessionIdOf: async (toolCallId) =>
          turnSessionIdOf(await executingTurnOf({scope, toolCallId})),
        userId: scope.userId,
      });
    } catch (error: unknown) {
      throw redactCredential(error, handedKeys);
    }
    for (const tool of conversationTools) {
      const refusal = chatToolRefusal({...eligibility, tool});
      if (refusal) {
        aiLog.warn(`Dropping a conversation tool that ${refusal}`, {tool: logToken(tool.name)});
        continue;
      }
      const offered = isApprovalEnabled ? tool : withApprovalUnavailable(tool);
      if (offered) {
        // A conversation tool's `fileData` result takes the same file path as a route tool's, so
        // its bytes never reach the model's JSON or the projected history.
        byName.set(
          tool.name,
          withToolFiles({
            options,
            scope,
            tool: withRedactedErrors({credentials, scope, tool: offered}),
          })
        );
      }
    }
  }
  // Built-in tools are part of a feature's contract, so a host tool of the same name gives way.
  for (const builtIn of await builtInChatTools({credentials, options, scope})) {
    if (byName.has(builtIn.name)) {
      aiLog.warn(`Replacing the host tool ${builtIn.name} with the built-in ${builtIn.name} tool`, {
        tool: logToken(builtIn.name),
      });
    }
    byName.set(builtIn.name, builtIn);
  }
  return [...byName.values()];
};

/**
 * The `createConversationTools` tools `GET /gpt/tools` lists for the signed-in user, as a durable
 * chat of theirs would offer them. Discovery only describes the tools: it names the caller as the
 * owner (never an id from the request), has no chat (`historyId` is empty), and hands no key or
 * session, so nothing it builds can run with another user's data or a turn's key. A factory that
 * fails lists none, logged by ref.
 */
export const listConversationTools = async ({
  options,
  userId,
}: {
  options: GptRouteOptions;
  userId: string;
}): Promise<AnyHarnessToolDefinition[]> => {
  if (!options.createConversationTools) {
    return [];
  }
  try {
    const tools = await options.createConversationTools({
      apiKeyOf: async () => undefined,
      historyId: "",
      sessionIdOf: async () => undefined,
      userId,
    });
    const areAsksOn = resolveAskKinds(options.asks).length > 0;
    return tools.filter((tool) => !chatToolRefusal({areAsksOn, engine: "durable", tool}));
  } catch (error: unknown) {
    logFailureRef({error, level: "warn", message: "Conversation tool discovery failed"});
    return [];
  }
};

/**
 * Register the chat's tools on the harness. They resolve from the stored conversation at
 * every step, so a turn resumed on another instance gets the same tools for the same user.
 */
export const registerHarnessChatTools = ({
  credentials,
  harness,
  options,
}: {
  credentials?: ConversationCredentials;
  harness: Harness;
  options: GptRouteOptions;
}): void => {
  assertHarnessToolOptions(options);
  harness.addConversationTools((scope) => chatTools({credentials, options, scope}));
};
