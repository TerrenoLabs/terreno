import {createHash} from "node:crypto";

import type {
  AnyHarnessToolDefinition,
  HarnessAgentDefinition,
  HarnessApprovalPolicy,
  HarnessApprovalRequest,
  HarnessBeforeToolResult,
  HarnessConversationDocument,
  HarnessConversationToolSource,
  HarnessExtensionDefinition,
  HarnessExtensionDefinitionInput,
  HarnessHook,
  HarnessHookApi,
  HarnessHookHandlers,
  HarnessHookKind,
  HarnessModelRequest,
  HarnessSection,
  HarnessSectionInput,
  HarnessSystemPromptPart,
  HarnessToolCall,
  HarnessToolWrap,
} from "../types/harness";
import {HARNESS_HOOK_KINDS} from "../types/harness";
import {assertValidApprovalPolicies} from "./approvalPolicy";
import {HarnessDefinitionError} from "./definitionError";
import {errorMessage, harnessError} from "./errors";
import {isHarnessSuspendSignal} from "./suspend";

/** A hook that parked its task (an approval wait) must stop the phase, not fail it. */
const rethrowSuspend = (error: unknown): void => {
  if (isHarnessSuspendSignal(error)) {
    throw error;
  }
};

/**
 * A hook, a section, or a wrap threw. The step it ran in fails with this message: the
 * turn for sections and `beforeModelRequest`, the tool call (reported to the model) for
 * tool hooks and wraps.
 */
export class HarnessExtensionError extends Error {
  readonly extension: string;

  constructor(extension: string, what: string, cause: unknown) {
    super(`Extension "${extension}" ${what} failed: ${errorMessage(cause)}`);
    this.name = "HarnessExtensionError";
    this.extension = extension;
  }
}

/** A named piece of the system prompt, rebuilt before every model request. */
export const section = (name: string, build: HarnessSection["build"]): HarnessSection => {
  if (!name?.trim()) {
    throw new HarnessDefinitionError("section: name is required");
  }
  if (typeof build !== "function") {
    throw new HarnessDefinitionError(`section(${name}): build must be a function`);
  }
  return Object.freeze({build, kind: "section" as const, name});
};

/** A hook of `kind` (`beforeModelRequest`, `beforeTool`, `afterTool`). */
export const hook = <K extends HarnessHookKind>(
  kind: K,
  run: HarnessHookHandlers[K]
): HarnessHook => {
  if (!Object.values(HARNESS_HOOK_KINDS).includes(kind)) {
    throw new HarnessDefinitionError(
      `hook: kind must be one of ${Object.values(HARNESS_HOOK_KINDS).join(", ")}, not "${kind}"`
    );
  }
  if (typeof run !== "function") {
    throw new HarnessDefinitionError(`hook(${kind}): handler must be a function`);
  }
  return Object.freeze({hook: kind, kind: "hook" as const, run}) as HarnessHook;
};

/**
 * Decorate whichever tool named `toolOrName` wins (agent or extension). `wrap` receives
 * the tool and returns the tool to use instead, with the same name.
 */
export const wrapTool = (
  toolOrName: AnyHarnessToolDefinition | string,
  wrap: HarnessToolWrap["wrap"]
): HarnessToolWrap => {
  const toolName = typeof toolOrName === "string" ? toolOrName : toolOrName?.name;
  if (!toolName?.trim()) {
    throw new HarnessDefinitionError("wrapTool: a tool or tool name is required");
  }
  if (typeof wrap !== "function") {
    throw new HarnessDefinitionError(`wrapTool(${toolName}): wrap must be a function`);
  }
  return Object.freeze({kind: "wrap" as const, toolName, wrap});
};

/**
 * Declare an extension: prompt sections, tools, hooks, and tool wraps that agents and
 * conversations use by name. List it in `Harness.open({registry})`.
 */
export const defineExtension = (
  definition: HarnessExtensionDefinitionInput
): HarnessExtensionDefinition => {
  const {name} = definition;
  if (!name?.trim()) {
    throw new HarnessDefinitionError("defineExtension: name is required");
  }
  const sections = definition.sections ?? [];
  const sectionNames = new Set<string>();
  for (const entry of sections) {
    if (entry?.kind !== "section") {
      throw new HarnessDefinitionError(
        `defineExtension(${name}): every section must come from section()`
      );
    }
    if (sectionNames.has(entry.name)) {
      throw new HarnessDefinitionError(
        `defineExtension(${name}): section "${entry.name}" is listed more than once`
      );
    }
    sectionNames.add(entry.name);
  }
  const tools = definition.tools ?? [];
  const toolNames = new Set<string>();
  for (const tool of tools) {
    if (tool?.kind !== "tool") {
      throw new HarnessDefinitionError(
        `defineExtension(${name}): every tool must come from defineTool`
      );
    }
    if (toolNames.has(tool.name)) {
      throw new HarnessDefinitionError(
        `defineExtension(${name}): tool "${tool.name}" is listed more than once`
      );
    }
    toolNames.add(tool.name);
  }
  const hooks = definition.hooks ?? [];
  if (hooks.some((entry) => entry?.kind !== "hook")) {
    throw new HarnessDefinitionError(`defineExtension(${name}): every hook must come from hook()`);
  }
  const wraps = definition.wraps ?? [];
  if (wraps.some((entry) => entry?.kind !== "wrap")) {
    throw new HarnessDefinitionError(
      `defineExtension(${name}): every wrap must come from wrapTool()`
    );
  }
  const approvals: Readonly<Record<string, HarnessApprovalPolicy>> = Object.freeze({
    ...(definition.approvals ?? {}),
  });
  assertValidApprovalPolicies(`defineExtension(${name})`, definition.approvals);
  return Object.freeze({
    approvals,
    hooks,
    kind: "extension" as const,
    name,
    sections,
    tools,
    wraps,
  });
};

/** The extensions named by `names`, in order. Throws for a name the registry lacks. */
export const resolveExtensions = (
  extensions: Map<string, HarnessExtensionDefinition>,
  names: ReadonlyArray<string>
): HarnessExtensionDefinition[] =>
  names.map((name) => {
    const extension = extensions.get(name);
    if (!extension) {
      throw harnessError({
        detail: `Extension "${name}" is not in this harness registry`,
        kind: "notRegistered",
      });
    }
    return extension;
  });

/**
 * The tools a conversation can call, by name: the agent's tools, then each extension's
 * in order (a later tool with the same name replaces an earlier one), then every wrap in
 * extension order applied to the winning tool (the first extension's wrap is innermost).
 */
/** Tools the host's sources offer a conversation, resolved from the stored conversation. */
export const conversationToolsFor = async ({
  conversation,
  sources,
  turnTaskId,
}: {
  conversation: HarnessConversationDocument;
  sources: ReadonlyArray<HarnessConversationToolSource>;
  turnTaskId: string | undefined;
}): Promise<AnyHarnessToolDefinition[]> => {
  if (sources.length === 0) {
    return [];
  }
  const scope = {
    conversationId: String(conversation._id),
    historyId: conversation.historyId ? String(conversation.historyId) : undefined,
    modelId: conversation.agent?.model?.modelId,
    surface: conversation.surface,
    ...(turnTaskId ? {turnTaskId} : {}),
    userId: conversation.userId ? String(conversation.userId) : undefined,
  };
  return (await Promise.all(sources.map((source) => source(scope)))).flat();
};

export const resolveTools = (
  agent: HarnessAgentDefinition,
  extensions: ReadonlyArray<HarnessExtensionDefinition>,
  conversationTools: ReadonlyArray<AnyHarnessToolDefinition> = []
): Map<string, AnyHarnessToolDefinition> => {
  const tools = new Map<string, AnyHarnessToolDefinition>();
  for (const tool of agent.tools) {
    tools.set(tool.name, tool);
  }
  for (const tool of conversationTools) {
    tools.set(tool.name, tool);
  }
  for (const extension of extensions) {
    for (const tool of extension.tools) {
      tools.set(tool.name, tool);
    }
  }
  for (const extension of extensions) {
    for (const {toolName, wrap} of extension.wraps) {
      const winner = tools.get(toolName);
      if (!winner) {
        continue;
      }
      let wrapped: AnyHarnessToolDefinition;
      try {
        wrapped = wrap(winner);
      } catch (error: unknown) {
        throw new HarnessExtensionError(extension.name, `wrap of tool "${toolName}"`, error);
      }
      if (wrapped?.kind !== "tool" || wrapped.name !== toolName) {
        throw new HarnessDefinitionError(
          `Extension "${extension.name}" wrap of tool "${toolName}" must return a defineTool tool named "${toolName}"`
        );
      }
      tools.set(toolName, wrapped);
    }
  }
  return tools;
};

/** The effective system prompt, and what it was built from. */
export interface SystemPrompt {
  hash: string;
  sections: HarnessSystemPromptPart["sections"];
  text: string;
}

export const hashText = (text: string): string => createHash("sha256").update(text).digest("hex");

/** JSON with every object's keys sorted, so two equal inputs give one text. */
const canonicalJson = (value: unknown): string =>
  JSON.stringify(value, (_key, item: unknown) =>
    item !== null && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.entries(item as Record<string, unknown>).sort(([a], [b]) =>
            a < b ? -1 : a > b ? 1 : 0
          )
        )
      : item
  ) ?? "undefined";

/** A tool call input's fingerprint: what an approval or a rule's decision was made for. */
export const hashToolInput = (input: unknown): string =>
  createHash("sha256").update(canonicalJson(input)).digest("hex");

/** How deep `toolArgsCopy` compares a copy with its original. */
const ARGS_COPY_DEPTH_LIMIT = 64;

/** Thrown when a copy of a call's arguments would not be the same kind of value as the original. */
class LossyToolArgsCopyError extends Error {
  constructor() {
    super("The tool's arguments cannot be copied without changing their types");
    this.name = "LossyToolArgsCopyError";
  }
}

/**
 * Restores on `copy` the prototype of each value in `original` the structured clone dropped
 * while keeping its data (a `Buffer` cloned to a plain `Uint8Array`), and throws
 * `LossyToolArgsCopyError` for any other change of kind (a class instance cloned to a plain
 * object), so the copy is the same value an approval rule or hook decides on as the tool runs on.
 */
const matchKinds = (original: unknown, copy: unknown, seen: Set<object>, depth: number): void => {
  if (original === null || typeof original !== "object") {
    return;
  }
  if (seen.has(original)) {
    return;
  }
  if (depth > ARGS_COPY_DEPTH_LIMIT || copy === null || typeof copy !== "object") {
    throw new LossyToolArgsCopyError();
  }
  seen.add(original);
  const prototype = Object.getPrototypeOf(original);
  if (prototype !== Object.getPrototypeOf(copy)) {
    // A Buffer is a Uint8Array with Buffer's methods: its cloned bytes are the same bytes.
    if (!(Buffer.isBuffer(original) && copy instanceof Uint8Array)) {
      throw new LossyToolArgsCopyError();
    }
    Object.setPrototypeOf(copy, prototype);
  }
  if (ArrayBuffer.isView(original)) {
    return;
  }
  if (original instanceof Map && copy instanceof Map) {
    const copies = [...copy.entries()];
    for (const [index, [key, value]] of [...original.entries()].entries()) {
      matchKinds(key, copies[index]?.[0], seen, depth + 1);
      matchKinds(value, copies[index]?.[1], seen, depth + 1);
    }
    return;
  }
  if (original instanceof Set && copy instanceof Set) {
    const copies = [...copy];
    for (const [index, value] of [...original].entries()) {
      matchKinds(value, copies[index], seen, depth + 1);
    }
    return;
  }
  for (const key of Object.keys(original)) {
    matchKinds(
      (original as Record<string, unknown>)[key],
      (copy as Record<string, unknown>)[key],
      seen,
      depth + 1
    );
  }
};

/**
 * A private copy of a call's arguments for code outside the harness (a hook, an approval rule).
 * Every such caller gets its own copy, and the tool runs on one no hook or rule ever held, so
 * nothing can change the arguments after their hash was checked, even later or in place. The copy
 * keeps each value's kind (a `Buffer` stays a `Buffer`), so a rule decides on the value the tool
 * runs on; arguments that cannot be copied that way throw `LossyToolArgsCopyError`, which every
 * caller treats as "cannot decide" (the call waits for approval or is refused), never as cleared.
 */
export const toolArgsCopy = <T>(args: T): T => {
  const copy = structuredClone(args);
  matchKinds(args, copy, new Set(), 0);
  return copy;
};

/**
 * A hook's copy of a call's arguments: `toolArgsCopy`, or, when the arguments hold class
 * instances no clone keeps (a Mongo `ObjectId`, a Luxon `DateTime`), their JSON form (each value's
 * own `toJSON`, so an id reads as its hex string and a time as its ISO text, not a byte map).
 * Such a copy is marked lossy: a hook may read it (an approval shows it), but a change to it can
 * never become the arguments a tool runs on, since it does not hold the original values.
 */
const hookArgsCopy = <T>(args: T): {copy: T; isLossy: boolean} => {
  try {
    return {copy: toolArgsCopy(args), isLossy: false};
  } catch (error: unknown) {
    if (error instanceof LossyToolArgsCopyError) {
      return {copy: JSON.parse(JSON.stringify(args) ?? "null") as T, isLossy: true};
    }
    throw error;
  }
};

/** Agent instructions, then each non-empty section in extension and section order. */
export const buildSystemPrompt = async ({
  api,
  extensions,
  input,
  instructions,
}: {
  api: HarnessHookApi;
  extensions: ReadonlyArray<HarnessExtensionDefinition>;
  input: HarnessSectionInput;
  instructions: string;
}): Promise<SystemPrompt> => {
  const pieces: string[] = instructions ? [instructions] : [];
  const sections: SystemPrompt["sections"] = [];
  for (const extension of extensions) {
    for (const entry of extension.sections) {
      let text: string | undefined;
      try {
        text = await entry.build(input, api);
      } catch (error: unknown) {
        rethrowSuspend(error);
        throw new HarnessExtensionError(extension.name, `section "${entry.name}"`, error);
      }
      if (text === undefined || text === null || !String(text).trim()) {
        continue;
      }
      pieces.push(String(text));
      sections.push({extension: extension.name, name: entry.name});
    }
  }
  const text = pieces.join("\n\n");
  return {hash: hashText(text), sections, text};
};

/** Hooks of `kind`, in extension order, each with the extension that declared it. */
const hooksOf = <K extends HarnessHookKind>(
  extensions: ReadonlyArray<HarnessExtensionDefinition>,
  kind: K
): Array<{extension: string; run: HarnessHookHandlers[K]}> =>
  extensions.flatMap((extension) =>
    extension.hooks
      .filter((entry) => entry.hook === kind)
      .map((entry) => ({extension: extension.name, run: entry.run as HarnessHookHandlers[K]}))
  );

/** Hooks a model request went through, with the extensions whose hooks rewrote it. */
export interface RewrittenRequest {
  request: HarnessModelRequest;
  rewrittenBy: string[];
}

/** Run every `beforeModelRequest` hook in order; each sees the previous one's result. */
export const runBeforeModelRequest = async ({
  api,
  extensions,
  request,
}: {
  api: HarnessHookApi;
  extensions: ReadonlyArray<HarnessExtensionDefinition>;
  request: HarnessModelRequest;
}): Promise<RewrittenRequest> => {
  let current = request;
  const rewrittenBy: string[] = [];
  for (const {extension, run} of hooksOf(extensions, HARNESS_HOOK_KINDS.beforeModelRequest)) {
    let next: HarnessModelRequest | undefined;
    try {
      next = await run(current, api);
    } catch (error: unknown) {
      rethrowSuspend(error);
      throw new HarnessExtensionError(extension, "beforeModelRequest hook", error);
    }
    if (next === undefined) {
      continue;
    }
    if (typeof next?.system !== "string" || !Array.isArray(next.messages)) {
      throw new HarnessDefinitionError(
        `Extension "${extension}" beforeModelRequest hook must return {system, messages} or undefined`
      );
    }
    current = next;
    rewrittenBy.push(extension);
  }
  return {request: current, rewrittenBy};
};

/** Result of the `beforeTool` hooks: the call is blocked, or runs with these args. */
export type BeforeToolOutcome =
  | {
      args: unknown;
      /**
       * The hash of the arguments an approval-bearing hook let through (`hashToolInput`), when
       * one did: the call may run only on exactly those arguments.
       */
      boundHash?: string;
      blocked?: undefined;
    }
  | {blocked: string};

/**
 * Run every `beforeTool` hook in order. The first `{block}` stops the rest. Each hook's
 * `api.approval` resolves approvers from that hook's own extension. A hook waiting on an
 * approval suspends the tool call (the suspend signal passes through untouched).
 */
export const runBeforeTool = async ({
  api,
  approvalFor,
  call,
  extensions,
}: {
  api: HarnessHookApi;
  approvalFor: (extension: string) => HarnessApprovalRequest;
  call: HarnessToolCall;
  extensions: ReadonlyArray<HarnessExtensionDefinition>;
}): Promise<BeforeToolOutcome> => {
  let {args} = call;
  // The arguments an approval-bearing hook let through: no later hook may change them, since
  // nobody approved what it would run. A hook bears an approval when it asked for one, or when
  // its extension gates this tool (`approvals[toolName]`, as `approvalGate` does), which covers a
  // resumed gate that reused its memoized decision without asking again.
  let boundHash: string | undefined;
  const gatesTool = (extension: string): boolean =>
    extensions.some(
      (definition) =>
        definition.name === extension && Object.hasOwn(definition.approvals, call.toolName)
    );
  const refused = (): BeforeToolOutcome => ({
    blocked: `A beforeTool hook changed the arguments of "${call.toolName}" after its approval, which does not cover them`,
  });
  const refusedLossy = (): BeforeToolOutcome => ({
    blocked: `A beforeTool hook changed the arguments of "${call.toolName}", which cannot be copied faithfully, so the change was refused`,
  });
  for (const {extension, run} of hooksOf(extensions, HARNESS_HOOK_KINDS.beforeTool)) {
    const seenHash = hashToolInput(args);
    let didAsk = false;
    const approval = approvalFor(extension);
    let decision: HarnessBeforeToolResult;
    let handed: unknown;
    let isLossy = false;
    // The copy's own hash, taken before the hook may edit it in place: a plain clone of class
    // instances hashes apart from the original, so only a change to the copy is a rewrite.
    let handedHash: string;
    try {
      // The hook's own copy: an edit it makes in place is seen below and never reaches the tool.
      ({copy: handed, isLossy} = hookArgsCopy(args));
      handedHash = hashToolInput(handed);
      decision = await run(
        {...call, args: handed},
        {
          ...api,
          approval: (key, options) => {
            didAsk = true;
            return approval(key, options);
          },
        }
      );
    } catch (error: unknown) {
      rethrowSuspend(error);
      throw new HarnessExtensionError(extension, "beforeTool hook", error);
    }
    if (decision !== undefined && "block" in decision) {
      return {blocked: String(decision.block)};
    }
    // The arguments the hook leaves behind, whether it returns them or edits the object it was
    // handed in place.
    const effective = decision !== undefined && "args" in decision ? decision.args : handed;
    const leftHash = hashToolInput(effective);
    const isChanged = leftHash !== handedHash;
    // Unchanged arguments stay the original value, whose hash is the one bound below.
    const effectiveHash = isChanged ? leftHash : seenHash;
    if (boundHash !== undefined && effectiveHash !== boundHash) {
      return refused();
    }
    if ((didAsk || gatesTool(extension)) && isChanged) {
      // The hook's own approval was for the arguments it was handed.
      return refused();
    }
    if (isChanged && isLossy) {
      // The hook edited a JSON form of class-instance arguments: adopting it would run the tool on
      // values it never held (an id as a string, a time without its zone).
      return refusedLossy();
    }
    if (isChanged) {
      // An edit in place is a rewrite like a returned `{args}`. Copied, so a hook that keeps the
      // object cannot change it after this check; a rewrite no copy keeps faithfully is refused.
      try {
        args = toolArgsCopy(effective);
      } catch (error: unknown) {
        if (error instanceof LossyToolArgsCopyError) {
          return refusedLossy();
        }
        throw error;
      }
    }
    if (didAsk || gatesTool(extension)) {
      boundHash ??= seenHash;
    }
    if (decision === undefined || "args" in decision) {
      continue;
    }
    throw new HarnessDefinitionError(
      `Extension "${extension}" beforeTool hook must return undefined, {block}, or {args}`
    );
  }
  return {args, ...(boundHash === undefined ? {} : {boundHash})};
};

/** Run every `afterTool` hook in order; each sees the previous one's result. */
export const runAfterTool = async ({
  api,
  call,
  extensions,
  result,
}: {
  api: HarnessHookApi;
  call: HarnessToolCall;
  extensions: ReadonlyArray<HarnessExtensionDefinition>;
  result: unknown;
}): Promise<unknown> => {
  let current = result;
  for (const {extension, run} of hooksOf(extensions, HARNESS_HOOK_KINDS.afterTool)) {
    let next: unknown;
    try {
      // The hook's own copy; nothing here is hashed or decided on its kinds.
      next = await run({...call, args: hookArgsCopy(call.args).copy}, current, api);
    } catch (error: unknown) {
      throw new HarnessExtensionError(extension, "afterTool hook", error);
    }
    if (next !== undefined) {
      current = next;
    }
  }
  return current;
};
