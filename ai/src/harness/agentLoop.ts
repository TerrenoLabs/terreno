import {randomUUID} from "node:crypto";
import {
  tool as aiTool,
  generateText,
  type JSONValue,
  jsonSchema,
  type LanguageModel,
  type ModelMessage,
  NoObjectGeneratedError,
  NoOutputGeneratedError,
  Output,
  type ProviderMetadata,
  streamText,
  type TextPart,
  type ToolCallPart,
  type ToolContent,
  type ToolResultPart,
  type ToolSet,
} from "ai";
import {DateTime} from "luxon";
import mongoose from "mongoose";
import {contentFree, createSpans} from "../observability/spanContent";
import type {ModelPrice} from "../observability/types";
import {withStrippedJsonFencesModel} from "../service/jsonFenceModel";
import {redactCredential, redactCredentialInData} from "../service/keyedModel";
import {normalizeLlmJsonTextForStructuredOutput} from "../service/parseAiJson";
import {aiLog, logFailureRef, logToken, publicDetail} from "../service/safeLog";
import type {
  AnyHarnessToolDefinition,
  HarnessAgentDefinition,
  HarnessAnswerRestoreWriter,
  HarnessApiKeySource,
  HarnessChildOutcome,
  HarnessConversationDocument,
  HarnessConversationToolSource,
  HarnessExtensionDefinition,
  HarnessFilePart,
  HarnessGeneratedFile,
  HarnessHookApi,
  HarnessMessageDocument,
  HarnessMessagePart,
  HarnessModelInputContext,
  HarnessModelInputLoader,
  HarnessModelResolver,
  HarnessPendingToolCall,
  HarnessQueuedSubmission,
  HarnessReplayPolicy,
  HarnessSystemPromptPart,
  HarnessTaskDefinition,
  HarnessTaskRuntime,
  HarnessTaskView,
  HarnessToolCallPart,
  HarnessToolChoice,
  HarnessToolResultPart,
  HarnessTurnAbortHandler,
  HarnessTurnFinalizer,
  HarnessTurnOutcomeWrite,
  HarnessTurnResult,
} from "../types/harness";
import {
  HARNESS_API_KEY_MISSING_ERROR,
  HARNESS_EVENT_TYPES,
  HARNESS_MESSAGE_ROLES,
  HARNESS_TASK_STATUSES,
  HARNESS_WHEN_BUSY,
} from "../types/harness";
import {AGENT_TOOL_TASK_NAME, AGENT_TURN_TASK_NAME} from "./agentTaskNames";
import {
  dropTurnAttachments,
  HarnessCommitConflictError,
  type HarnessCommitWrites,
  type HarnessModels,
} from "./commit";
import {
  type CompactionInput,
  type CompactionResult,
  createCompactionTask,
  placeCompaction,
  startConversationCompaction,
} from "./compaction";
import {contextThresholds, estimateHistoryTokens} from "./contextBudget";
import {costUsd} from "./cost";
import {defineTask} from "./defineTask";
import {ToolControl} from "./defineTool";
import {
  applyDocWrites,
  createDocReader,
  createDocStager,
  findStaleDocWrites,
  type HarnessDocRegistry,
  type StagedDocWrite,
} from "./documents";
import {errorMessage, HARNESS_ERRORS, harnessError} from "./errors";
import {
  HarnessDeltaSealer,
  HarnessDeltaWriter,
  insertMessages,
  type ResolvedStreamingOptions,
} from "./events";
import {
  buildSystemPrompt,
  conversationToolsFor,
  HarnessExtensionError,
  hashText,
  hashToolInput,
  resolveExtensions,
  resolveTools,
  runAfterTool,
  runBeforeModelRequest,
  runBeforeTool,
  toolArgsCopy,
} from "./extensions";
import {loadContextHistory} from "./history";
import {internalRuntime, withFailureWrites} from "./internalRuntime";
import {
  callModelWithFallback,
  HarnessModelCallError,
  isContextOverflowError,
  redactModelFailure,
  SENSITIVE_STRUCTURED_OUTPUT_PLACEHOLDER,
  streamErrorReadByCaller,
  withoutAttemptErrors,
} from "./modelCall";
import {queueResetContinue, writeResetBoundary} from "./reset";
import {isSensitiveModelCall, isSensitiveTaskConversation} from "./sensitivity";
import {allocateSeqs} from "./seqs";
import {isHarnessSuspendSignal} from "./suspend";
import {
  pairToolParts,
  type ReplayedToolOutputs,
  recordToolModelOutput,
  replayToolModelOutputs,
  type ToolPartRef,
  toolModelOutputOf,
} from "./toolModelOutput";
import {markUnansweredToolCallsAborted} from "./turnAbort";
import {apiKeyFor, turnKeyBinding} from "./turnRequests";

/** Everything the built-in agent tasks need from their harness. */
export interface AgentLoopContext {
  /** Sources added with `harness.addApiKeySource`; a keyed conversation's turns read them. */
  apiKeySources?: HarnessApiKeySource[];
  agents: Map<string, HarnessAgentDefinition>;
  /** Tool sources added with `harness.addConversationTools`; read at each step. */
  conversationTools?: HarnessConversationToolSource[];
  docs: HarnessDocRegistry;
  extensions: Map<string, HarnessExtensionDefinition>;
  /** Loaders added with `harness.addModelInputLoader`; run before each model request. */
  modelInputLoaders?: HarnessModelInputLoader[];
  models: HarnessModels;
  /** Read at call time so an `ObservabilityApp` registered later still prices calls. */
  priceMap: () => Record<string, ModelPrice> | undefined;
  random?: () => number;
  resolveModel?: HarnessModelResolver;
  streaming: ResolvedStreamingOptions;
  /** Writers added with `harness.addAnswerRestoreWriter`; run when a failed turn restores a call. */
  answerRestoreWriters?: HarnessAnswerRestoreWriter[];
  /** Handlers added with `harness.addTurnAbortHandler`; run before a turn's abort commits. */
  turnAbortHandlers?: HarnessTurnAbortHandler[];
  /** Finalizers added with `harness.addTurnFinalizer`; run in a turn's `finalize` phase. */
  turnFinalizers?: HarnessTurnFinalizer[];
}

export interface AgentTurnInput {
  /**
   * The client call this turn's first message answers (with no new user message). A turn that
   * fails before any output puts it back, so the answer can be sent again.
   */
  answered?: HarnessPendingToolCall;
  conversationId: string;
  /**
   * Whether the turn runs on the caller's key, as its submission's requirement was when it was
   * accepted (`turnKeyBinding`). Unset on a turn from before the field.
   */
  requiresApiKey?: boolean;
  /** An approved tool call the turn runs first, before its first model request. */
  resume?: PendingToolCall;
}

export interface PendingToolCall {
  input: unknown;
  toolCallId: string;
  toolName: string;
}

/** How a turn that is finalizing ends, kept until its outcome commits. */
interface AgentTurnFinish {
  finishReason: "client-tool" | "max-steps" | "stop";
  output?: unknown;
  pending?: HarnessPendingToolCall;
}

interface AgentTurnState {
  /** Set by the commit that enters the `finalize` phase. */
  finish?: AgentTurnFinish;
  /** Set once a context-overflow error asked for a compaction; the retry after it is the last. */
  overflowCompaction?: boolean;
  /** Model requests made so far in this turn. */
  step: number;
  /** Text of the latest assistant message. */
  text: string;
  /** Tool calls of the latest assistant message, awaiting results. */
  toolCalls?: PendingToolCall[];
  /**
   * What the tool-call gate decided for each call in `toolCalls`, by position, stored before any
   * of them runs, so a replayed fan-out reuses it and never asks an approval rule again.
   */
  dispositions?: ToolCallDecision[];
}

/** What the tool-call gate decided for one call. */
const TOOL_DISPOSITIONS = {
  /** Waits for the user's approval. */
  approval: "approval",
  /** The user approved it: it runs. */
  approved: "approved",
  /** Its tool's approval rule said the call needs no approval: it runs. */
  checked: "checked",
  /** Its tool runs on the client: the turn waits for the answer. */
  client: "client",
  /** Its tool declares no approval rule: it runs. */
  run: "run",
  /** No tool of that name resolved: it is refused. */
  unknown: "unknown",
} as const;

type ToolDisposition = (typeof TOOL_DISPOSITIONS)[keyof typeof TOOL_DISPOSITIONS];

/** Whether a call the gate decided this way waits on the client instead of running. */
const waitingKindOf = (disposition: ToolDisposition): HarnessPendingToolCall["kind"] | undefined =>
  disposition === TOOL_DISPOSITIONS.approval || disposition === TOOL_DISPOSITIONS.client
    ? disposition
    : undefined;

/**
 * What the gate decided for one call, bound to that call's exact identity: its turn, its step,
 * its place in the step, its id, its tool and its input. A provider can repeat a call id, so a
 * decision never applies to another call that only shares the id.
 */
interface ToolCallDecision {
  disposition: ToolDisposition;
  index: number;
  inputHash: string;
  step: number;
  toolCallId: string;
  toolName: string;
  turnTaskId: string;
}

/** The identity a decision is bound to, for the call at `index` of a turn's step. */
const toolCallIdentity = ({
  call,
  index,
  step,
  turnTaskId,
}: {
  call: PendingToolCall;
  index: number;
  step: number;
  turnTaskId: string;
}): Omit<ToolCallDecision, "disposition"> => ({
  index,
  inputHash: hashToolInput(call.input),
  step,
  toolCallId: call.toolCallId,
  toolName: call.toolName,
  turnTaskId,
});

/**
 * The stored decision for a call, only when it was made for that exact call; any other stored
 * value (another call at that place, or a decision stored by an older format) is `unknown`, which
 * refuses the call.
 */
const decisionFor = ({
  decisions,
  identity,
}: {
  decisions: unknown;
  identity: Omit<ToolCallDecision, "disposition">;
}): ToolDisposition => {
  const stored = Array.isArray(decisions)
    ? (decisions[identity.index] as ToolCallDecision | undefined)
    : undefined;
  const isSameCall =
    stored !== undefined &&
    (Object.keys(identity) as Array<keyof typeof identity>).every(
      (key) => stored[key] === identity[key]
    );
  return isSameCall ? stored.disposition : TOOL_DISPOSITIONS.unknown;
};

/** Whether a resumed turn's approval covers this call: the seeded call only, as it was approved. */
const isResumedApproval = ({
  call,
  index,
  resume,
  step,
}: {
  call: PendingToolCall;
  index: number;
  resume: PendingToolCall | undefined;
  step: number;
}): boolean =>
  resume !== undefined &&
  step === 0 &&
  index === 0 &&
  resume.toolCallId === call.toolCallId &&
  resume.toolName === call.toolName &&
  hashToolInput(resume.input) === hashToolInput(call.input);

/** The first call id a step repeats, when it repeats one. */
const repeatedCallId = (calls: ReadonlyArray<PendingToolCall>): string | undefined => {
  const seen = new Set<string>();
  for (const call of calls) {
    if (seen.has(call.toolCallId)) {
      return call.toolCallId;
    }
    seen.add(call.toolCallId);
  }
  return undefined;
};

/**
 * Whether a call task may run the tool it resolved, given what its turn's gate decided, against
 * the tool's approval rule now. Fails closed: a call decided without an approval rule never runs
 * a tool that now declares one, a call its predicate cleared never runs a tool that now needs
 * approval for every call, and a call the gate held for approval or refused never runs. Only the
 * user's approval covers any rule.
 */
const mayRunDecided = ({
  declared,
  disposition,
}: {
  declared: AnyHarnessToolDefinition;
  disposition: ToolDisposition | undefined;
}): boolean => {
  if (disposition === TOOL_DISPOSITIONS.approved) {
    return true;
  }
  if (disposition === TOOL_DISPOSITIONS.checked) {
    return declared.needsApproval !== true;
  }
  // A call task recorded before the gate stored its decision runs only a tool with no rule.
  const isUndecided = disposition === undefined || disposition === TOOL_DISPOSITIONS.run;
  return isUndecided && !declared.needsApproval;
};

interface AgentToolInput {
  agentName: string;
  conversationId: string;
  /** What the turn's tool-call gate decided for this call; the call runs only when it allows. */
  disposition?: ToolDisposition;
  /** The fingerprint of the input the decision was made for (`hashToolInput`). */
  inputHash?: string;
  /** Whether the conversation's agent snapshot lists this tool; others are refused. */
  enabled: boolean;
  input: unknown;
  replay: HarnessReplayPolicy;
  toolCallId: string;
  toolName: string;
}

interface AgentToolResult {
  /** Document writes the tool staged; the turn commits them with the tool's result. */
  docs?: StagedDocWrite[];
  /** Note the tool handed off with (`toolControl`); the turn then resets the context. */
  handoff?: string;
  /** What the model sees of `value`, from the tool's `toModelOutput`, when it has one. */
  modelOutput?: ToolResultPart["output"];
  /** Text the tool sent through `api.output`, when any. */
  streamedOutput?: string;
  value: unknown;
}

export interface AgentTasks {
  compact: HarnessTaskDefinition<CompactionInput, unknown, unknown>;
  tool: HarnessTaskDefinition<AgentToolInput, unknown, AgentToolResult>;
  turn: HarnessTaskDefinition<AgentTurnInput, AgentTurnState, HarnessTurnResult>;
}

/** A tool's own `execute` threw; reported to the model as `Tool "<name>" failed: ...`. */
class ToolExecuteError extends Error {
  constructor(toolName: string, cause: unknown) {
    super(`Tool "${toolName}" failed: ${errorMessage(cause)}`);
    this.name = "ToolExecuteError";
  }
}

/** Tool results must be JSON; `undefined` becomes `null`. */
const toJsonValue = (value: unknown): unknown => {
  if (value === undefined) {
    return null;
  }
  return JSON.parse(JSON.stringify(value));
};

/**
 * Why a call may not run on `executed`, or undefined when every decision to run it covers exactly
 * those arguments (D78). Every approver kind is checked here, right before the tool runs: the
 * user's approval (`approved`) covers the stored call's arguments, a `needsApproval` rule that
 * cleared the call (`checked`) is asked again about the exact value the tool receives (never a
 * second parse of it, whose failure would read as "no approval needed"), and an approval-bearing
 * `beforeTool` hook (`approvalGate`) covers the arguments it let through (`boundHash`).
 */
const unboundRunReason = async ({
  boundHash,
  declared,
  disposition,
  executed,
  input,
  loadMessages,
  toolCallId,
  toolName,
}: {
  boundHash: string | undefined;
  declared: AnyHarnessToolDefinition;
  disposition: AgentToolInput["disposition"];
  executed: unknown;
  input: unknown;
  loadMessages: () => Promise<ModelMessage[]>;
  toolCallId: string;
  toolName: string;
}): Promise<string | undefined> => {
  const executedHash = hashToolInput(executed);
  const refusal = `A beforeTool hook or the tool's argument check changed the arguments of "${toolName}" to ones its approval does not cover`;
  if (boundHash !== undefined && executedHash !== boundHash) {
    return refusal;
  }
  // The stored call is what every approver decided on, so it runs as decided.
  if (executedHash === hashToolInput(input)) {
    return undefined;
  }
  if (disposition === TOOL_DISPOSITIONS.approved) {
    return refusal;
  }
  // Anything else is asked of the rule here, on the exact value the tool receives.
  if (
    disposition === TOOL_DISPOSITIONS.checked &&
    (await executionNeedsApproval({
      args: executed,
      declared,
      loadMessages,
      toolCallId,
    }))
  ) {
    return refusal;
  }
  return undefined;
};

/**
 * Whether already validated execution arguments need approval. The arguments are not parsed
 * again: a transforming schema can accept a hook's rewrite and fail its own output.
 */
const executionNeedsApproval = async ({
  args,
  declared,
  loadMessages,
  toolCallId,
}: {
  args: unknown;
  declared: AnyHarnessToolDefinition;
  loadMessages: () => Promise<ModelMessage[]>;
  toolCallId: string;
}): Promise<boolean> => {
  const rule = declared.needsApproval;
  if (typeof rule !== "function") {
    return rule === true;
  }
  try {
    // The rule's own copy: an edit it makes never reaches the arguments that run.
    return (await rule(toolArgsCopy(args) as never, {loadMessages, toolCallId})) === true;
  } catch {
    // A rule that cannot decide keeps the call waiting for the user rather than running it.
    return true;
  }
};

/** Whether a call to a tool with a `needsApproval` rule must wait for the user's approval. */
const callNeedsApproval = async ({
  call,
  declared,
  loadMessages,
}: {
  call: PendingToolCall;
  declared: AnyHarnessToolDefinition;
  loadMessages: () => Promise<ModelMessage[]>;
}): Promise<boolean> => {
  if (typeof declared.needsApproval !== "function") {
    return declared.needsApproval === true;
  }
  let parsed: Awaited<ReturnType<typeof parseToolArgs>>;
  try {
    parsed = await parseToolArgs(declared.parameters, call.input);
  } catch {
    return true;
  }
  // The call fails its own argument check when it runs, so there is nothing to approve.
  if (!parsed.success) {
    return false;
  }
  return executionNeedsApproval({
    args: parsed.data,
    declared,
    loadMessages,
    toolCallId: call.toolCallId,
  });
};

const requireAgent = (context: AgentLoopContext, name: string): HarnessAgentDefinition => {
  const agent = context.agents.get(name);
  if (!agent) {
    throw harnessError({
      detail: `Agent "${name}" is not in this harness registry`,
      kind: "notRegistered",
    });
  }
  return agent;
};

const textOf = (parts: ReadonlyArray<HarnessMessagePart>): string =>
  parts
    .filter((part): part is {text: string; type: "text"} => part.type === "text")
    .map((part) => part.text)
    .join("");

const isSystemPromptRecord = (message: Pick<HarnessMessageDocument, "parts">): boolean =>
  message.parts.some((part) => part.type === "system-prompt");

/** What the model-input loaders resolved for one request, by the stored part they replace. */
export interface LoadedModelInputs {
  files: Map<HarnessFilePart, string | Uint8Array | URL>;
  /** What the model sees of a stored tool result whose tool does not describe it this request. */
  storedToolResults: Map<HarnessToolResultPart, ToolResultPart["output"]>;
  toolResults: Map<HarnessToolResultPart, ToolResultPart["output"]>;
}

export const NO_LOADED_INPUTS: LoadedModelInputs = {
  files: new Map(),
  storedToolResults: new Map(),
  toolResults: new Map(),
};

const NO_REPLAYED_OUTPUTS: ReplayedToolOutputs = new Map();

/** The concrete media type of a `data:` URL, or undefined. */
const dataUrlMediaType = (source: string): string | undefined => {
  const match = /^data:([^;,]+)[;,]/.exec(source);
  return match?.[1];
};

/** `image/*` and other wildcards name no type a provider accepts. */
const concreteMediaType = (mediaType: string | undefined): string | undefined =>
  mediaType && !mediaType.includes("*") ? mediaType : undefined;

const isImagePart = (file: HarnessFilePart): boolean =>
  (file.mediaType ?? dataUrlMediaType(file.data ?? file.url ?? "") ?? "").startsWith("image/");

/**
 * A user message: plain text, or text plus the images and files attached to it. Images are
 * image parts; a missing or wildcard image type is left out so the SDK reads it from the bytes.
 */
export const userMessageOf = (
  parts: ReadonlyArray<HarnessMessagePart>,
  loaded: LoadedModelInputs
): ModelMessage => {
  const files = parts.flatMap(
    (part): Array<{file: HarnessFilePart; source: string | Uint8Array | URL}> => {
      if (part.type !== "file") {
        return [];
      }
      const source = loaded.files.get(part) ?? part.data ?? part.url;
      return source ? [{file: part, source}] : [];
    }
  );
  if (files.length === 0) {
    return {content: textOf(parts), role: "user"};
  }
  return {
    content: [
      {text: textOf(parts), type: "text"},
      ...files.map(({file, source}) => {
        const data =
          typeof source === "string" && !source.startsWith("data:") ? new URL(source) : source;
        const declared = concreteMediaType(file.mediaType);
        const inferred = typeof source === "string" ? dataUrlMediaType(source) : undefined;
        if (isImagePart(file)) {
          const mediaType = declared ?? inferred;
          return {image: data, ...(mediaType ? {mediaType} : {}), type: "image" as const};
        }
        return {
          data,
          ...(file.filename ? {filename: file.filename} : {}),
          mediaType: declared ?? inferred ?? "application/octet-stream",
          type: "file" as const,
        };
      }),
    ],
    role: "user",
  };
};

/**
 * Runs the model-input loaders for one request: each stored file part, and each tool result the
 * running turn recorded. Earlier turns' tool results are not offered, so their files stay out.
 */
const loadModelInputs = async ({
  conversation,
  history,
  loaders,
  signal,
  turnTaskId,
}: {
  conversation: HarnessConversationDocument;
  history: ReadonlyArray<Pick<HarnessMessageDocument, "parts" | "turnTaskId">>;
  loaders: HarnessModelInputLoader[];
  signal: AbortSignal;
  turnTaskId: mongoose.Types.ObjectId;
}): Promise<LoadedModelInputs> => {
  if (loaders.length === 0) {
    return NO_LOADED_INPUTS;
  }
  const loaded: LoadedModelInputs = {
    files: new Map(),
    storedToolResults: new Map(),
    toolResults: new Map(),
  };
  const context = {conversation, signal, turnTaskId};
  for (const message of history) {
    const isThisTurn = Boolean(message.turnTaskId?.equals(turnTaskId));
    for (const part of message.parts) {
      for (const loader of loaders) {
        if (part.type === "file" && loader.loadFile && !loaded.files.has(part)) {
          const source = await loader.loadFile({...context, part});
          if (source !== undefined) {
            loaded.files.set(part, source);
          }
        }
        if (part.type === "tool-result" && loader.storedToolResult && !part.isError) {
          const stored = loader.storedToolResult({conversation, part});
          if (stored !== undefined && !loaded.storedToolResults.has(part)) {
            loaded.storedToolResults.set(part, stored);
          }
        }
        if (
          part.type === "tool-result" &&
          isThisTurn &&
          loader.loadToolResult &&
          !loaded.toolResults.has(part)
        ) {
          const output = await loader.loadToolResult({...context, part});
          if (output !== undefined) {
            loaded.toolResults.set(part, output);
          }
        }
      }
    }
  }
  return loaded;
};

/** What the model reads in place of a file an assistant message holds. */
const generatedFilePlaceholder = (mediaType: string | undefined): string =>
  mediaType?.startsWith("image/") ? "[Generated image]" : "[Generated file]";

/** Convert the stored transcript to AI SDK messages. Aborted (partial) messages are skipped. */
const toModelMessages = (
  history: ReadonlyArray<
    Pick<HarnessMessageDocument, "aborted" | "parts" | "role"> &
      Partial<Pick<HarnessMessageDocument, "turnTaskId">>
  >,
  loaded: LoadedModelInputs = NO_LOADED_INPUTS,
  /** Old results' outputs through their tools (`replayToolModelOutputs`), awaited beforehand. */
  replayed: ReplayedToolOutputs = NO_REPLAYED_OUTPUTS
): ModelMessage[] => {
  const messages: ModelMessage[] = [];
  for (const message of history) {
    // Aborted partials and recorded system prompts are never replayed to the model.
    if (message.aborted || isSystemPromptRecord(message)) {
      continue;
    }
    const boundary = message.parts.find((part) => part.type === "boundary");
    if (boundary?.type === "boundary") {
      const label =
        boundary.kind === "reset" ? "Handoff note:" : "Summary of the earlier conversation:";
      messages.push({content: `${label}\n${boundary.text}`, role: "user"});
    } else if (message.role === HARNESS_MESSAGE_ROLES.user) {
      messages.push(userMessageOf(message.parts, loaded));
    } else if (message.role === HARNESS_MESSAGE_ROLES.system) {
      messages.push({content: textOf(message.parts), role: "system"});
    } else if (message.role === HARNESS_MESSAGE_ROLES.assistant) {
      const content: Array<TextPart | ToolCallPart> = [];
      for (const part of message.parts) {
        if (part.type === "text" && part.text) {
          content.push({text: part.text, type: "text"});
        } else if (part.type === "file") {
          // The model sees a placeholder for a file it made (a generated image), never its bytes,
          // as the legacy engine did: an image-only reply still has content in the next request.
          content.push({text: generatedFilePlaceholder(part.mediaType), type: "text"});
        } else if (part.type === "tool-call") {
          content.push({
            input: part.input,
            toolCallId: part.toolCallId,
            toolName: part.toolName,
            type: "tool-call",
          });
        }
      }
      if (content.length > 0) {
        messages.push({content, role: "assistant"});
      }
    } else {
      const content: ToolContent = message.parts
        .filter((part): part is HarnessToolResultPart => part.type === "tool-result")
        .map(
          (part): ToolResultPart => ({
            output: part.isError
              ? {type: "error-text", value: String(part.output)}
              : (loaded.toolResults.get(part) ??
                toolModelOutputOf({part, replayed}) ??
                loaded.storedToolResults.get(part) ?? {
                  type: "json",
                  value: (part.output ?? null) as JSONValue,
                }),
            toolCallId: part.toolCallId,
            toolName: part.toolName,
            type: "tool-result",
          })
        );
      if (content.length > 0) {
        messages.push({content, role: "tool"});
      }
    }
  }
  return dropUnpairedToolParts(messages);
};

/**
 * A request must not carry a tool call without its result or a result without its call; a
 * provider rejects it. A fork cut at a tool call (or between parallel results) leaves such
 * pairs, so the unpaired parts are left out of what the model sees.
 */
const dropUnpairedToolParts = (messages: ModelMessage[]): ModelMessage[] => {
  // Paired in order, so a call whose id an earlier, answered call used is still unanswered.
  const refs: Array<ToolPartRef<object>> = [];
  for (const message of messages) {
    if (!Array.isArray(message.content)) {
      continue;
    }
    for (const part of message.content) {
      if (part.type === "tool-call" || part.type === "tool-result") {
        refs.push({
          kind: part.type === "tool-call" ? "call" : "result",
          ref: part,
          toolCallId: part.toolCallId,
        });
      }
    }
  }
  const pairs = pairToolParts(refs);
  const paired = new Set<object>([...pairs.keys(), ...pairs.values()]);
  const kept: ModelMessage[] = [];
  for (const message of messages) {
    if (message.role === "assistant" && Array.isArray(message.content)) {
      const content = message.content.filter(
        (part) => part.type !== "tool-call" || paired.has(part)
      );
      if (content.length > 0) {
        kept.push({...message, content});
      }
    } else if (message.role === "tool") {
      const content = message.content.filter(
        (part) => part.type !== "tool-result" || paired.has(part)
      );
      if (content.length > 0) {
        kept.push({...message, content});
      }
    } else {
      kept.push(message);
    }
  }
  return kept;
};

/** AI SDK tools without `execute`: the model's calls come back to the turn, which runs them. */
const buildToolSet = (
  available: Map<string, AnyHarnessToolDefinition>,
  allowed: ReadonlyArray<string>
): ToolSet | undefined => {
  const tools = [...available.values()].filter((tool) => allowed.includes(tool.name));
  if (tools.length === 0) {
    return undefined;
  }
  return Object.fromEntries(
    tools.map((tool) => [
      tool.name,
      aiTool({description: tool.description, inputSchema: tool.parameters as never}),
    ])
  );
};

/** How an `LLM` span names the system prompt it sent. */
interface SystemPromptSpan {
  hash: string;
  /** The `system` message holding the text; unset when it is the snapshot's instructions. */
  messageSeq?: number;
  sections: HarnessSystemPromptPart["sections"];
}

/**
 * Decide how a request's effective system prompt is recorded. When it differs from the
 * last recorded prompt (or, before any, from the conversation's instructions), `write`
 * appends a `system` message with a `system-prompt` part inside the request's commit, so
 * the transcript holds exactly what the model saw. `span` names it by hash and seq.
 */
const promptRecord = ({
  conversation,
  history,
  models,
  sections,
  system,
}: {
  conversation: HarnessConversationDocument;
  history: ReadonlyArray<HarnessMessageDocument>;
  models: HarnessModels;
  sections: HarnessSystemPromptPart["sections"];
  system: string;
}): {span: SystemPromptSpan; write: HarnessCommitWrites} => {
  const hash = hashText(system);
  const last = [...history].reverse().find(isSystemPromptRecord);
  const lastPart = last?.parts.find(
    (part): part is HarnessSystemPromptPart => part.type === "system-prompt"
  );
  const baseline = lastPart ? lastPart.hash : hashText(conversation.agent.instructions);
  const span: SystemPromptSpan = {hash, messageSeq: lastPart ? last?.seq : undefined, sections};
  if (hash === baseline) {
    return {span, write: async () => {}};
  }
  const conversationId = String(conversation._id);
  return {
    span,
    write: async ({session, task}) => {
      const seq = await allocateSeqs({conversationId, count: 1, models, session});
      const part: HarnessSystemPromptPart = {hash, sections, text: system, type: "system-prompt"};
      await insertMessages({
        messages: [
          {
            conversationId: conversation._id,
            parts: [part],
            role: HARNESS_MESSAGE_ROLES.system,
            seq,
            turnTaskId: task._id,
          },
        ],
        models,
        session,
      });
      span.messageSeq = seq;
    },
  };
};

/** The files in a response's content, with each one's provider metadata. */
const generatedFilesOf = (content: ReadonlyArray<{type: string}>): HarnessGeneratedFile[] =>
  content.flatMap((part) => {
    if (part.type !== "file") {
      return [];
    }
    const {file, providerMetadata} = part as unknown as {
      file: {base64: string; mediaType: string};
      providerMetadata?: ProviderMetadata;
    };
    return [
      {
        base64: file.base64,
        mediaType: file.mediaType,
        ...(providerMetadata ? {providerMetadata} : {}),
      },
    ];
  });

/**
 * The file parts a response's generated files are kept as: what the first loader with
 * `storeOutputFiles` returns, or none.
 */
const storeOutputFiles = async ({
  context,
  files,
  loaders,
}: {
  context: HarnessModelInputContext;
  files: HarnessGeneratedFile[];
  loaders: HarnessModelInputLoader[];
}): Promise<HarnessFilePart[]> => {
  if (files.length === 0) {
    return [];
  }
  for (const loader of loaders) {
    const stored = await loader.storeOutputFiles?.({...context, files});
    if (stored) {
      return stored;
    }
  }
  return [];
};

/** What the turn keeps from one model response. */
interface ModelResponse {
  /** Files the model returned in its answer. */
  files: HarnessGeneratedFile[];
  finishReason: string;
  /** Why the answer failed the conversation's `outputSchema`, when it did. */
  invalidOutput?: string;
  /** Parsed structured output, when the conversation requests one. */
  output?: unknown;
  text: string;
  toolCalls: ReadonlyArray<{input: unknown; toolCallId: string; toolName: string}>;
  usage: {inputTokens?: number; outputTokens?: number};
}

/**
 * The SDK parses structured output only for a final answer (`stop`, or text without tool
 * calls); otherwise reading it throws. Missing output is the caller's to report.
 */
const structuredOutputOf = (generated: {output: unknown}): unknown => {
  try {
    return generated.output;
  } catch (error: unknown) {
    if (NoOutputGeneratedError.isInstance(error)) {
      return undefined;
    }
    throw error;
  }
};

const describeInvalidOutput = (agentName: string, error: NoObjectGeneratedError): string => {
  const cause = error.cause ? `: ${errorMessage(error.cause)}` : "";
  return `Agent "${agentName}" output does not match its schema (${error.message})${cause}`;
};

/** Parse the final answer against the agent's `output` schema. */
const parseStructuredOutput = (
  agent: HarnessAgentDefinition,
  text: string
): {error?: string; output?: unknown} => {
  if (!agent.output) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(normalizeLlmJsonTextForStructuredOutput(text));
  } catch (error: unknown) {
    return {error: `Agent "${agent.name}" output is not JSON: ${errorMessage(error)}`};
  }
  const result = agent.output.safeParse(parsed);
  if (!result.success) {
    return {
      error: `Agent "${agent.name}" output does not match its schema: ${result.error.message}`,
    };
  }
  return {output: result.data};
};

const loadConversation = (
  models: HarnessModels,
  conversationId: string
): Promise<HarnessConversationDocument> =>
  models.conversation.findExactlyOne({_id: conversationId});

/**
 * Steering submissions waiting for this turn's next model request, and the commit write
 * that stores them as user messages (before the assistant answer) and removes them from
 * the queue. Entries whose message already exists are only removed.
 */
const pendingSteering = async ({
  conversation,
  models,
}: {
  conversation: HarnessConversationDocument;
  models: HarnessModels;
}): Promise<{entries: HarnessQueuedSubmission[]; write: HarnessCommitWrites}> => {
  const steer = conversation.queued.filter(
    (entry) => entry.whenBusy === HARNESS_WHEN_BUSY.steer && entry.requestId
  );
  if (steer.length === 0) {
    return {entries: [], write: async () => {}};
  }
  const requestIds = steer.map((entry) => entry.requestId as string);
  const delivered = new Set(
    (
      await models.message
        .find({conversationId: conversation._id, requestId: {$in: requestIds}})
        .select({requestId: 1})
        .lean()
    ).map((message) => message.requestId)
  );
  const entries = steer.filter((entry) => !delivered.has(entry.requestId));
  const conversationId = String(conversation._id);
  return {
    entries,
    write: async ({session, task}) => {
      if (entries.length > 0) {
        const first = await allocateSeqs({conversationId, count: entries.length, models, session});
        await insertMessages({
          messages: entries.map((entry, index) => ({
            conversationId: conversation._id,
            parts: [{text: String(entry.content ?? ""), type: "text"}],
            requestId: entry.requestId,
            role: HARNESS_MESSAGE_ROLES.user,
            seq: first + index,
            turnTaskId: task._id,
          })),
          models,
          session,
        });
      }
      await models.conversation.updateOne(
        {_id: conversation._id},
        {$pull: {queued: {requestId: {$in: requestIds}}}},
        {session}
      );
    },
  };
};

/** The provider options the model-input loaders give one model request, merged; undefined for none. */
const providerOptionsFor = ({
  conversation,
  loaders,
  model,
}: {
  conversation: HarnessConversationDocument;
  loaders: HarnessModelInputLoader[];
  model: LanguageModel;
}): ProviderMetadata | undefined => {
  const modelId = typeof model === "string" ? model : model.modelId;
  let merged: ProviderMetadata | undefined;
  for (const loader of loaders) {
    const options = loader.providerOptions?.({conversation, modelId});
    if (options) {
      merged = {...merged, ...options};
    }
  }
  return merged;
};

/**
 * Stream one model request, writing its text as coalesced `delta` events on the
 * conversation stream while it arrives. Each attempt streams under a fresh `requestKey`,
 * so a client can drop the text of an attempt that failed. Deltas are flushed before the
 * response returns, so they precede the commit's `message.created`.
 */
const streamModelRequest = async ({
  context,
  conversationId,
  messages,
  model,
  onText,
  providerOptions,
  rt,
  sealer,
  step,
  system,
  toolChoice,
  tools,
}: {
  context: AgentLoopContext;
  conversationId: string;
  messages: ModelMessage[];
  model: LanguageModel;
  providerOptions: ProviderMetadata | undefined;
  rt: HarnessTaskRuntime<AgentTurnState, HarnessTurnResult>;
  /** Seals this request's text the moment the turn is stopped. */
  sealer?: HarnessDeltaSealer;
  step: number;
  /** Receives each piece of text as it streams, so a failure can keep what was shown. */
  onText?: (text: string) => void;
  system: string | undefined;
  /** The conversation's tool policy, sent only with tools. */
  toolChoice: HarnessToolChoice | undefined;
  tools: ToolSet | undefined;
}): Promise<ModelResponse> => {
  const deltas = new HarnessDeltaWriter({
    models: context.models,
    options: context.streaming,
    source: {conversationId, requestKey: randomUUID(), step, turnTaskId: rt.taskId},
  });
  sealer?.track(deltas);
  try {
    const streamed = streamText({
      abortSignal: rt.signal,
      // Retries and fallbacks are the harness's; the SDK must not retry on its own.
      maxRetries: 0,
      messages,
      model,
      // Errors are rethrown below, where the harness classifies and retries them.
      onError: streamErrorReadByCaller,
      ...(providerOptions ? {providerOptions} : {}),
      system,
      ...(tools && toolChoice ? {toolChoice} : {}),
      tools,
    });
    for await (const part of streamed.fullStream) {
      if (part.type === "text-delta") {
        deltas.push(part.text);
        onText?.(part.text);
      } else if (part.type === "error") {
        throw part.error;
      } else if (part.type === "abort") {
        throw rt.signal.reason ?? new Error("Model request aborted");
      }
    }
    const [content, text, toolCalls, finishReason, usage] = await Promise.all([
      streamed.content,
      streamed.text,
      streamed.toolCalls,
      streamed.finishReason,
      streamed.usage,
    ]);
    return {files: generatedFilesOf(content), finishReason, text, toolCalls, usage};
  } finally {
    await (rt.signal.aborted ? deltas.seal() : deltas.close());
    sealer?.release(deltas);
  }
};

/**
 * A tool's arguments checked by its `parameters`, asynchronously when the schema can (async zod
 * refinements, an AI SDK tool's async validator), so an async check is awaited, never skipped.
 */
const parseToolArgs = async (
  parameters: AnyHarnessToolDefinition["parameters"],
  input: unknown
): Promise<ReturnType<AnyHarnessToolDefinition["parameters"]["safeParse"]>> =>
  typeof parameters.safeParseAsync === "function"
    ? parameters.safeParseAsync(input)
    : parameters.safeParse(input);

/** How often an abort re-reads the event log for a stopped request's `sealed` marker. */
const SEAL_POLL_MS = 25;
/** Room for the stopped runner's last writes after it notices the abort. */
const SEAL_MARGIN_MS = 1000;

/**
 * Wait until the stopped turn's running `request` phase has written everything it streamed
 * (its `sealed` delta). The runner notices the abort at once on this instance and at its next
 * lease heartbeat elsewhere, which comes before its lease expires; a runner that died has
 * nothing more to write, so the wait ends when its lease does.
 */
const waitForSealedDeltas = async ({
  conversationId,
  models,
  taskId,
}: {
  conversationId: string;
  models: HarnessModels;
  taskId: string;
}): Promise<void> => {
  const task = await models.task.findById(taskId).select({lease: 1, status: 1}).lean();
  const expiresAt = task?.lease?.expiresAt;
  if (task?.status !== HARNESS_TASK_STATUSES.running || !expiresAt) {
    return;
  }
  const deadline = DateTime.fromJSDate(expiresAt).plus({milliseconds: SEAL_MARGIN_MS});
  while (DateTime.now() < deadline) {
    const sealed = await models.event.exists({
      "payload.sealed": true,
      "payload.turnTaskId": taskId,
      streamId: conversationId,
      type: HARNESS_EVENT_TYPES.delta,
    });
    if (sealed) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, SEAL_POLL_MS));
  }
  aiLog.warn(`Harness turn ${taskId} did not seal its streamed text before its lease expired`);
};

/**
 * Build the built-in `terreno.agent.turn@1` and `terreno.agent.tool@1` task definitions.
 *
 * A turn alternates two replay-safe phases. `request` calls the model (with retries and
 * fallbacks) and commits the assistant message and its LLM span with the checkpoint.
 * `tools` runs each tool call as a child task, waits for all of them, and commits the
 * tool result messages. The loop ends when the model answers without tool calls, or once
 * `maxSteps` model requests have been made.
 */
export const createAgentTasks = (context: AgentLoopContext): AgentTasks => {
  const {models} = context;
  const compaction = createCompactionTask(context);
  const hasFinalizers = (): boolean => (context.turnFinalizers ?? []).length > 0;

  /**
   * The caller's key for a task on a conversation that runs on one: the key bound to the id its
   * owning turn was submitted with, on that turn's conversation (a subagent's turn reads its
   * parent chat's), else the conversation's. `isMissing` when the task needs a key and no source
   * in this process has it.
   */
  const turnApiKey = async ({
    conversation,
    taskId,
  }: {
    conversation: HarnessConversationDocument;
    taskId?: string;
  }): Promise<{apiKey?: string; isMissing: boolean; requiresApiKey: boolean}> => {
    const binding = await turnKeyBinding({conversation, models, taskId});
    if (!binding.requiresApiKey) {
      return {isMissing: false, requiresApiKey: false};
    }
    const apiKey = apiKeyFor({binding, sources: context.apiKeySources ?? []});
    return apiKey
      ? {apiKey, isMissing: false, requiresApiKey: true}
      : {isMissing: true, requiresApiKey: true};
  };

  /** Tools the host's sources offer this conversation, resolved from the stored conversation. */
  const conversationToolsOf = (
    conversation: HarnessConversationDocument,
    turnTaskId: string | undefined
  ): Promise<AnyHarnessToolDefinition[]> =>
    conversationToolsFor({conversation, sources: context.conversationTools ?? [], turnTaskId});

  /** Start a conversation-owned compaction without waiting, unless one is already running. */
  const startBackgroundCompaction = async ({
    conversationId,
    turnTaskId,
    userId,
  }: {
    conversationId: string;
    /** The turn that saw the context fill up: the compaction summarizes on that turn's key. */
    turnTaskId: string;
    userId?: mongoose.Types.ObjectId;
  }): Promise<void> => {
    await startConversationCompaction({
      definition: compaction as unknown as HarnessTaskDefinition,
      input: {conversationId, turnTaskId} satisfies CompactionInput,
      models,
      userId,
    });
  };

  /**
   * Free the conversation inside a turn's terminal commit, so `idle` lands with the
   * outcome. Fenced on this turn; the runner's post-commit release covers thrown failures.
   */
  const releaseConversationIn: HarnessCommitWrites = async ({session, task}) => {
    await models.conversation.updateOne(
      {
        _id: (task.input as AgentTurnInput).conversationId,
        activeTurnTaskId: task._id,
        status: "busy",
      },
      {$set: {status: "idle"}, $unset: {activeTurnTaskId: 1}},
      {session}
    );
    await dropTurnAttachments({models, session, turnTaskId: task._id});
  };

  /**
   * Puts back the client call a failed turn answered when the turn left no output: the call
   * waits on the conversation again, the answer leaves the transcript (soft-deleted), and the
   * host's restore writers undo what they projected, all in the failure commit. Runs after
   * `releaseConversationIn`. A turn that made any assistant message keeps its answer.
   */
  const restoreAnsweredCall: HarnessCommitWrites = async ({session, task}) => {
    const {answered, conversationId} = task.input as AgentTurnInput;
    if (!answered) {
      return;
    }
    const hasOutput = await models.message
      .exists({conversationId, role: HARNESS_MESSAGE_ROLES.assistant, turnTaskId: task._id})
      .session(session);
    if (hasOutput) {
      return;
    }
    const restored = await models.conversation.updateOne(
      {_id: conversationId, pendingToolCall: null, status: "idle"},
      {$set: {pendingToolCall: answered}},
      {session}
    );
    if (restored.modifiedCount === 0) {
      return;
    }
    await models.message.updateMany(
      {
        conversationId,
        role: HARNESS_MESSAGE_ROLES.tool,
        toolCallId: answered.toolCallId,
        turnTaskId: task._id,
      },
      {$set: {deleted: true}},
      {session}
    );
    for (const writer of context.answerRestoreWriters ?? []) {
      await writer({
        conversationId: new mongoose.Types.ObjectId(String(conversationId)),
        pending: answered,
        session,
        turnTaskId: task._id,
      });
    }
  };

  /** The release for a failed turn: frees the conversation, then restores an answered ask the turn left unused. */
  const releaseFailedConversationIn: HarnessCommitWrites = async (writeContext) => {
    await releaseConversationIn(writeContext);
    await restoreAnsweredCall(writeContext);
  };

  /** Ends the turn on a call that waits for the client, recording the call on the conversation. */
  const releaseWithPending =
    (pending: HarnessPendingToolCall): HarnessCommitWrites =>
    async ({session, task}) => {
      await models.conversation.updateOne(
        {
          _id: (task.input as AgentTurnInput).conversationId,
          activeTurnTaskId: task._id,
          status: "busy",
        },
        {
          $set: {pendingToolCall: {...pending, turnTaskId: task._id}, status: "idle"},
          $unset: {activeTurnTaskId: 1},
        },
        {session}
      );
      await dropTurnAttachments({models, session, turnTaskId: task._id});
    };

  /** Extensions a conversation uses, from its snapshot. */
  const conversationExtensions = (
    conversation: HarnessConversationDocument
  ): HarnessExtensionDefinition[] =>
    resolveExtensions(context.extensions, conversation.agent.extensions ?? []);

  /** Hook api for a tool call: memos are scoped to the turn task that owns the call. */
  const toolHookApi = async ({
    apiKey,
    conversationId,
    extensions,
    rt,
  }: {
    apiKey: string | undefined;
    conversationId: string;
    extensions: ReadonlyArray<HarnessExtensionDefinition>;
    rt: HarnessTaskRuntime<unknown, AgentToolResult>;
  }): Promise<HarnessHookApi> => {
    let turnTaskId = rt.taskId;
    if (extensions.length > 0) {
      const self = await models.task.findExactlyOne({_id: rt.taskId});
      turnTaskId = String(self.ownership.id ?? rt.taskId);
    }
    return {
      ...(apiKey ? {apiKey} : {}),
      conversationId,
      memo: internalRuntime(rt as HarnessTaskRuntime<unknown, unknown>).memoFor(turnTaskId),
      readDoc: createDocReader({docs: context.docs, models}),
      signal: rt.signal,
      taskId: rt.taskId,
      turnTaskId,
    };
  };

  /**
   * The stored transcript as one model request of a turn sends it: the boundary and history, each
   * file and tool result through the model-input loaders, and each result through its tool's
   * `toModelOutput`. The request and the tool calls it makes read the same messages through this.
   */
  const modelTranscriptOf = async ({
    apiKey,
    boundary,
    conversation,
    history,
    signal,
    tools,
    turnTaskId,
  }: {
    /** The turn's key, redacted from each older result its tool serializes again. */
    apiKey: string | undefined;
    boundary?: HarnessMessageDocument;
    conversation: HarnessConversationDocument;
    history: HarnessMessageDocument[];
    signal: AbortSignal;
    tools: ReadonlyMap<string, AnyHarnessToolDefinition>;
    turnTaskId: string;
  }): Promise<ModelMessage[]> => {
    const loaded = await loadModelInputs({
      conversation,
      history,
      loaders: context.modelInputLoaders ?? [],
      signal,
      turnTaskId: new mongoose.Types.ObjectId(turnTaskId),
    });
    const transcript = boundary ? [boundary, ...history] : history;
    const replayed = await replayToolModelOutputs({apiKey, history: transcript, tools});
    return toModelMessages(transcript, loaded, replayed);
  };

  /**
   * The messages the model request that made a call was sent, before the hooks' rewrites: the
   * transcript up to the assistant message of `turnTaskId` that holds `toolCallId`, loaded for
   * the turn whose request made it. A call id an earlier turn also used never selects that turn's
   * message. An approved call runs in the answer's turn, which made no message holding it, so it
   * gets the latest message that does: the transcript its turn's request saw.
   */
  const callContextMessages = async ({
    apiKey,
    conversation,
    signal,
    toolCallId,
    tools,
    turnTaskId,
  }: {
    apiKey: string | undefined;
    conversation: HarnessConversationDocument;
    signal: AbortSignal;
    toolCallId: string;
    tools: ReadonlyMap<string, AnyHarnessToolDefinition>;
    turnTaskId: string;
  }): Promise<ModelMessage[]> => {
    const {boundary, messages} = await loadContextHistory({
      conversationId: String(conversation._id),
      models,
    });
    const holdsCall = (message: HarnessMessageDocument): boolean =>
      message.role === HARNESS_MESSAGE_ROLES.assistant &&
      message.parts.some((part) => part.type === "tool-call" && part.toolCallId === toolCallId);
    // Chain order, not seq: a fork's ancestors number their messages on their own. The turn's
    // latest step made the calls that run now, so its last message with the id is the one.
    const ownIndex = messages.findLastIndex(
      (message) => holdsCall(message) && String(message.turnTaskId) === turnTaskId
    );
    const callIndex = ownIndex === -1 ? messages.findLastIndex(holdsCall) : ownIndex;
    const callMessage = callIndex === -1 ? undefined : messages[callIndex];
    return modelTranscriptOf({
      apiKey,
      boundary,
      conversation,
      history: callIndex === -1 ? messages : messages.slice(0, callIndex),
      signal,
      tools,
      turnTaskId: callMessage?.turnTaskId ? String(callMessage.turnTaskId) : turnTaskId,
    });
  };

  /**
   * The first two checks of the tool-call gate, shared by a turn's fan-out and each call task:
   * the caller's key must be present on a conversation that needs one, and the turn's tools must
   * resolve. A resolution error throws, so no call runs without the approval rule its tool
   * declares.
   */
  const openToolGate = async ({
    agent,
    conversation,
    turnTaskId,
  }: {
    agent: HarnessAgentDefinition;
    conversation: HarnessConversationDocument;
    turnTaskId: string | undefined;
  }): Promise<
    | {
        apiKey?: string;
        available: Map<string, AnyHarnessToolDefinition>;
        dynamicNames: Set<string>;
        isMissingKey: false;
      }
    | {isMissingKey: true}
  > => {
    const key = await turnApiKey({conversation, taskId: turnTaskId});
    if (key.isMissing) {
      return {isMissingKey: true};
    }
    const dynamicTools = await conversationToolsOf(conversation, turnTaskId);
    return {
      ...(key.apiKey ? {apiKey: key.apiKey} : {}),
      available: resolveTools(agent, conversationExtensions(conversation), dynamicTools),
      dynamicNames: new Set(dynamicTools.map((dynamic) => dynamic.name)),
      isMissingKey: false,
    };
  };

  /** The gate's third check for a step's call: what it does, decided once and stored. */
  const decideToolCall = async ({
    call,
    declared,
    isApproved,
    loadMessages,
  }: {
    call: PendingToolCall;
    declared: AnyHarnessToolDefinition | undefined;
    isApproved: boolean;
    loadMessages: () => Promise<ModelMessage[]>;
  }): Promise<ToolDisposition> => {
    if (!declared) {
      return TOOL_DISPOSITIONS.unknown;
    }
    if (isApproved) {
      return TOOL_DISPOSITIONS.approved;
    }
    if (!declared.execute) {
      return TOOL_DISPOSITIONS.client;
    }
    if (!declared.needsApproval) {
      return TOOL_DISPOSITIONS.run;
    }
    return (await callNeedsApproval({call, declared, loadMessages}))
      ? TOOL_DISPOSITIONS.approval
      : TOOL_DISPOSITIONS.checked;
  };

  /** The turn a tool call task belongs to: its owner. */
  const ownerTurnOf = async (taskId: string): Promise<string | undefined> => {
    const owner = await models.task.findById(taskId).select({ownership: 1}).lean();
    return owner?.ownership?.kind === "task" && owner.ownership.id
      ? String(owner.ownership.id)
      : undefined;
  };

  /**
   * `value` with the caller's key of the turn redacted: the one choke point every error of a turn
   * or tool call passes before it is stored on a task, a span or an event, logged, or streamed. A
   * host's resolver, tool source, tool, hook or loader that read the key can echo it.
   */
  const redactTurnKey = async <T>({
    conversationId,
    turnTaskId,
    value,
  }: {
    conversationId: string;
    turnTaskId: string | undefined;
    value: T;
  }): Promise<T> => {
    const conversation = await models.conversation.findById(conversationId);
    if (!conversation) {
      return value;
    }
    const {apiKey} = await turnApiKey({conversation, taskId: turnTaskId});
    return redactCredential(value, apiKey);
  };

  /**
   * What a turn stores for an answer that failed its structured output (the SDK's schema check, a
   * JSON parse, or the agent's own schema): these diagnostics quote the model's answer, so a
   * sensitive conversation (D35) gets the fixed placeholder, logged under an opaque ref, as a
   * failed model call does; any other gets the diagnostic with the turn's key redacted. The turn's
   * LLM span then records the failure (`status: "error"`) under the same ref, and on a sensitive
   * conversation without the answer's text or calls.
   */
  const structuredOutputFailure = async ({
    conversationId,
    diagnostic,
    turnTaskId,
  }: {
    conversationId: string;
    diagnostic: string;
    turnTaskId: string;
  }): Promise<{error: string; errorRef?: string; isSensitive: boolean}> => {
    if (await isSensitiveModelCall({conversationId, models, taskId: turnTaskId})) {
      const {error, errorRef} = redactModelFailure({
        cause: undefined,
        context: {turnTaskId: logToken(turnTaskId)},
        label: "structured output",
        placeholder: SENSITIVE_STRUCTURED_OUTPUT_PLACEHOLDER,
      });
      return {error, errorRef, isSensitive: true};
    }
    return {
      error: await redactTurnKey({conversationId, turnTaskId, value: diagnostic}),
      isSensitive: false,
    };
  };

  /** A phase whose thrown error leaves with the turn's key redacted. */
  const redactingErrors =
    <Input extends {conversationId: string}, State, Result>(
      run: (
        task: HarnessTaskView<Input, State>,
        rt: HarnessTaskRuntime<State, Result>
      ) => Promise<void>,
      turnTaskIdOf: (rt: HarnessTaskRuntime<State, Result>) => Promise<string | undefined>
    ) =>
    async (
      task: HarnessTaskView<Input, State>,
      rt: HarnessTaskRuntime<State, Result>
    ): Promise<void> => {
      try {
        await run(task, rt);
      } catch (error: unknown) {
        if (isHarnessSuspendSignal(error)) {
          throw error;
        }
        throw await redactTurnKey({
          conversationId: task.input.conversationId,
          turnTaskId: await turnTaskIdOf(rt),
          value: error,
        });
      }
    };

  const runTool = async (
    task: HarnessTaskView<AgentToolInput, unknown>,
    rt: HarnessTaskRuntime<unknown, AgentToolResult>
  ): Promise<void> => {
    const {
      agentName,
      conversationId,
      disposition,
      enabled,
      input,
      inputHash,
      toolCallId,
      toolName,
    } = task.input;
    // A tool call task is owned by its turn, so the call passes its turn's gate (the turn's key,
    // the tools its turn saw) and its errors leave with that turn's key redacted.
    const turnTaskId = await ownerTurnOf(rt.taskId);
    const fail = async (error: string): Promise<void> =>
      rt.commit({
        terminal: {
          error: await redactTurnKey({conversationId, turnTaskId, value: error}),
          status: "failed",
        },
      });
    const agent = context.agents.get(agentName);
    let extensions: HarnessExtensionDefinition[] = [];
    let tool: AnyHarnessToolDefinition | undefined;
    let loadMessages: () => Promise<ModelMessage[]> = async () => [];
    // The owning turn's key, through the same binding the gate checked: hooks and the tool get it.
    let apiKey: string | undefined;
    try {
      if (enabled && agent) {
        const conversation = await loadConversation(models, conversationId);
        extensions = conversationExtensions(conversation);
        // A recovered call checks the key and its tools again before it runs.
        const gate = await openToolGate({agent, conversation, turnTaskId});
        if (gate.isMissingKey) {
          await fail(HARNESS_API_KEY_MISSING_ERROR);
          return;
        }
        tool = gate.available.get(toolName);
        apiKey = gate.apiKey;
        const tools = gate.available;
        loadMessages = () =>
          callContextMessages({
            apiKey: gate.apiKey,
            conversation,
            signal: rt.signal,
            toolCallId,
            tools,
            turnTaskId: turnTaskId ?? rt.taskId,
          });
      }
    } catch (error: unknown) {
      await fail(errorMessage(error));
      return;
    }
    // A call the gate refused for want of a tool stays refused for that reason, even when a tool
    // of that name resolves now.
    if (!tool || disposition === TOOL_DISPOSITIONS.unknown) {
      await fail(`Unknown tool "${toolName}"`);
      return;
    }
    // A decision to run covers the input it was made for and no other.
    const isBound =
      disposition === TOOL_DISPOSITIONS.approved || disposition === TOOL_DISPOSITIONS.checked;
    if (isBound && inputHash !== hashToolInput(input)) {
      await fail(`Tool "${toolName}" was not approved for these arguments`);
      return;
    }
    if (!mayRunDecided({declared: tool, disposition})) {
      await fail(`Tool "${toolName}" needs the user's approval, which this call does not have`);
      return;
    }
    const run = tool.execute;
    if (!run) {
      await fail(`Tool "${toolName}" runs on the client and has no server execute`);
      return;
    }
    // The tool's argument check runs once on the stored call: hooks, an approval gate and the
    // tool all see the value it returns.
    const parsed = await parseToolArgs(tool.parameters, input);
    if (!parsed.success) {
      await fail(`Invalid arguments for tool "${toolName}": ${parsed.error.message}`);
      return;
    }
    const streamed: string[] = [];
    const stager = createDocStager({docs: context.docs, models});
    let handoff: string | undefined;
    let value: unknown;
    try {
      const api = await toolHookApi({apiKey, conversationId, extensions, rt});
      // Taken before any hook sees the arguments: a hook may edit them in place.
      const checkedHash = hashToolInput(parsed.data);
      const before = await runBeforeTool({
        api,
        approvalFor: internalRuntime(rt as HarnessTaskRuntime<unknown, unknown>).approvalFor,
        call: {args: parsed.data, toolCallId, toolName},
        extensions,
      });
      if (before.blocked !== undefined) {
        await fail(before.blocked);
        return;
      }
      // Only a hook's rewrite is checked again; an unchanged call runs the value checked above.
      const isRewritten = hashToolInput(before.args) !== checkedHash;
      let executed: unknown = parsed.data;
      if (isRewritten) {
        const reparsed = await parseToolArgs(tool.parameters, before.args);
        if (!reparsed.success) {
          await fail(
            `Invalid arguments for tool "${toolName}" after beforeTool hooks: ${reparsed.error.message}`
          );
          return;
        }
        executed = reparsed.data;
      }
      const refusal = await unboundRunReason({
        boundHash: before.boundHash,
        declared: tool,
        disposition,
        executed,
        input,
        loadMessages,
        toolCallId,
        toolName,
      });
      if (refusal) {
        await fail(refusal);
        return;
      }
      const args = {data: executed};
      let returned: unknown;
      try {
        // Whether the chat is sensitive, so a tool that calls a model itself keeps its content
        // out of spans, traces and logs as the turn does. Read inside the try: a failed read is
        // this tool's error, which the model sees, not a failure of the whole step.
        const sensitive = await isSensitiveTaskConversation({
          conversationId,
          models,
          taskId: rt.taskId,
        });
        // `args.data` was parsed by this tool's own `parameters`, which match its `execute` args.
        returned = await run(args.data as never, {
          ...(apiKey ? {apiKey} : {}),
          conversationId,
          doc: stager.doc,
          env: rt.env,
          loadDoc: stager.load,
          loadMessages,
          output: (text: string) => {
            streamed.push(String(text));
          },
          readDoc: api.readDoc,
          sensitive,
          signal: rt.signal,
          taskId: rt.taskId,
          toolCallId,
        });
      } catch (error: unknown) {
        throw new ToolExecuteError(toolName, error);
      }
      const control = returned instanceof ToolControl ? returned : undefined;
      if (control?.handoff?.trim()) {
        handoff = control.handoff;
      }
      value = toJsonValue(
        await runAfterTool({
          api,
          call: {args: args.data, toolCallId, toolName},
          extensions,
          result: toJsonValue(control ? control.result : returned),
        })
      );
    } catch (error: unknown) {
      // An abort or an approval wait is the harness's business; any other throw is
      // reported to the model.
      if (rt.signal.aborted || isHarnessSuspendSignal(error)) {
        throw error;
      }
      await fail(
        error instanceof ToolExecuteError || error instanceof HarnessExtensionError
          ? error.message
          : `Tool "${toolName}" failed: ${errorMessage(error)}`
      );
      return;
    }
    // The turn's key leaves everything a successful call keeps or sends on (its value, model
    // output, streamed text, handoff and staged documents) here, where the outcome is committed:
    // a tool holds the key (`api.apiKey`) and may echo it in what it returns, not only in a throw.
    value = redactCredentialInData(value, apiKey);
    const result: AgentToolResult = {value};
    const modelOutput = redactCredentialInData(
      await recordToolModelOutput({
        call: {input, toolCallId},
        output: value,
        tool,
      }),
      apiKey
    );
    if (modelOutput !== undefined) {
      result.modelOutput = modelOutput;
    }
    const docWrites = redactCredentialInData(stager.writes(), apiKey);
    if (docWrites.length > 0) {
      result.docs = docWrites;
    }
    if (handoff) {
      result.handoff = redactCredentialInData(handoff, apiKey);
    }
    if (streamed.length > 0) {
      result.streamedOutput = redactCredentialInData(streamed.join(""), apiKey);
    }
    // The task's span shows what the tool returned; staged document values stay in the
    // stored outcome only, since they may hold data the trace should not carry.
    const traced: AgentToolResult = {...result};
    delete traced.docs;
    delete traced.modelOutput;
    await internalRuntime(rt as HarnessTaskRuntime<unknown, unknown>).commitWithWrites(
      {terminal: {result, status: "completed"}},
      undefined,
      {traceOutput: traced}
    );
  };

  const tool = defineTask<AgentToolInput, unknown, AgentToolResult>({
    // The replay choice is the tool's, so it picks the phase; both phases run the same code.
    initial: (input) => ({phase: input.replay === "safe" ? "executeSafe" : "execute"}),
    name: AGENT_TOOL_TASK_NAME,
    onInterrupt: "fail",
    phases: {
      execute: {run: redactingErrors(runTool, (rt) => ownerTurnOf(rt.taskId))},
      executeSafe: {
        replay: "safe",
        run: redactingErrors(runTool, (rt) => ownerTurnOf(rt.taskId)),
      },
    },
    // A failing tool is reported to the model, not retried.
    retry: {maxAttempts: 1},
    spanKind: "TOOL",
    spanName: (input) => input.toolName,
    version: 1,
  });

  const requestPhase = async (
    task: HarnessTaskView<AgentTurnInput, AgentTurnState>,
    rt: HarnessTaskRuntime<AgentTurnState, HarnessTurnResult>,
    sealer: HarnessDeltaSealer
  ): Promise<void> => {
    const {conversationId} = task.input;
    // Set after a context-overflow error: this request is the single retry, so a second
    // overflow fails the turn. Kept in task state because waiting on the compaction replays
    // this phase from its start.
    const overflowRetried = task.state.overflowCompaction === true;
    const conversation = await loadConversation(models, conversationId);
    const agent = requireAgent(context, conversation.agent.name);
    // A conversation on the caller's key never falls back to server credentials: without the
    // key in this process, the turn ends here and no model is resolved.
    const key = await turnApiKey({conversation, taskId: rt.taskId});
    if (key.isMissing) {
      await internalRuntime(rt as HarnessTaskRuntime<unknown, unknown>).commitWithWrites(
        {terminal: {error: HARNESS_API_KEY_MISSING_ERROR, status: "failed"}},
        releaseFailedConversationIn
      );
      return;
    }
    if (!context.resolveModel) {
      throw harnessError({
        detail: publicDetail("Harness.open needs a models resolver to run agents"),
        kind: "configInvalid",
      });
    }
    const extensions = conversationExtensions(conversation);
    // A finished compaction becomes the history's boundary before this request reads it.
    await placeCompaction({conversationId, models});
    if (overflowRetried) {
      const compactionId = await rt.createTask(
        compaction as unknown as HarnessTaskDefinition<never, unknown, unknown>,
        {conversationId} as never,
        {key: `overflow-compaction:${task.state.step}`}
      );
      const [outcome] = await rt.waitForTasks([compactionId]);
      const compacted = outcome?.result as CompactionResult | undefined;
      if (outcome?.status === "completed" && compacted) {
        await placeCompaction({
          candidate: {result: compacted, taskId: compactionId},
          conversationId,
          models,
        });
      } else {
        aiLog.warn("Compaction after a context overflow did not complete", {
          conversationId: logToken(conversationId),
        });
      }
    }
    let {boundary, messages: history} = await loadContextHistory({conversationId, models});
    const thresholds = contextThresholds(agent.context);
    if (thresholds) {
      const estimate = await estimateHistoryTokens({boundary, history, models});
      if (estimate >= thresholds.blockingAt) {
        // Too close to the window to send: wait for a compaction, place it, and reload.
        const compactionId = await rt.createTask(
          compaction as unknown as HarnessTaskDefinition<never, unknown, unknown>,
          {conversationId} as never,
          {key: `budget-compaction:${task.state.step}`}
        );
        const [outcome] = await rt.waitForTasks([compactionId]);
        const result = outcome?.result as CompactionResult | undefined;
        if (outcome?.status === "completed" && result) {
          await placeCompaction({
            candidate: {result, taskId: compactionId},
            conversationId,
            models,
          });
        } else {
          aiLog.warn("Compaction before the request did not complete", {
            conversationId: logToken(conversationId),
          });
        }
        ({boundary, messages: history} = await loadContextHistory({conversationId, models}));
        // Compaction cannot shrink the turn's own messages. A request that is still estimated
        // past the window would only be rejected by the provider, so stop here.
        const contextWindow = agent.context?.contextWindow ?? 0;
        if ((await estimateHistoryTokens({boundary, history, models})) >= contextWindow) {
          await internalRuntime(rt as HarnessTaskRuntime<unknown, unknown>).commitWithWrites(
            {
              terminal: {
                error: errorMessage(
                  harnessError({
                    detail: `The request is estimated past the ${contextWindow}-token context window even after compaction, so the turn was stopped`,
                    kind: "contextOverflow",
                  })
                ),
                status: "failed",
              },
            },
            releaseFailedConversationIn
          );
          return;
        }
      } else if (estimate >= thresholds.backgroundAt) {
        await startBackgroundCompaction({
          conversationId,
          turnTaskId: rt.taskId,
          userId: conversation.userId,
        });
      }
    }
    // The prompt record may predate the boundary, so look it up across the whole transcript.
    const [lastPromptRecord] = await models.message
      .find({conversationId, "parts.type": "system-prompt"})
      .sort({seq: -1})
      .limit(1);
    const dynamicTools = await conversationToolsOf(conversation, rt.taskId);
    const resolvedTools = resolveTools(agent, extensions, dynamicTools);
    const tools = buildToolSet(resolvedTools, [
      ...conversation.agent.tools,
      ...dynamicTools.map((dynamic) => dynamic.name),
    ]);
    const steering = await pendingSteering({conversation, models});
    // Steering messages join this request after the stored transcript; the commit stores them.
    const transcript = [
      ...(await modelTranscriptOf({
        apiKey: key.apiKey,
        boundary,
        conversation,
        history,
        signal: rt.signal,
        tools: resolvedTools,
        turnTaskId: rt.taskId,
      })),
      ...steering.entries.map(
        (entry): ModelMessage => ({content: String(entry.content ?? ""), role: "user"})
      ),
    ];
    const step = task.state.step + 1;
    const internals = internalRuntime(rt as HarnessTaskRuntime<unknown, unknown>);
    const api: HarnessHookApi = {
      ...(key.apiKey ? {apiKey: key.apiKey} : {}),
      conversationId,
      memo: rt.memo,
      readDoc: createDocReader({docs: context.docs, models}),
      signal: rt.signal,
      taskId: rt.taskId,
      turnTaskId: rt.taskId,
    };
    const built = await buildSystemPrompt({
      api,
      extensions,
      input: {
        agentName: agent.name,
        conversationId,
        messages: [...transcript],
        step,
      },
      instructions: conversation.agent.instructions,
    });
    const {request: modelRequest, rewrittenBy} = await runBeforeModelRequest({
      api,
      extensions,
      request: {messages: [...transcript], system: built.text},
    });
    const {messages, system} = modelRequest;
    const prompt = promptRecord({
      conversation,
      history: lastPromptRecord ? [lastPromptRecord] : [],
      models,
      sections: built.sections,
      system,
    });
    const spanInput = {
      // The transcript is stored permanently; the span names the slice that was sent so
      // its size stays bounded however long the conversation grows.
      messages: {
        count: messages.length,
        fromSeq: (boundary ?? history[0])?.seq,
        // A hook replaced the messages: name exactly what was sent by hash.
        ...(rewrittenBy.length > 0 ? {hash: hashText(JSON.stringify(messages))} : {}),
        toSeq: history.at(-1)?.seq,
      },
      models: [conversation.agent.model, ...(conversation.agent.fallbackModels ?? [])],
      ...(rewrittenBy.length > 0 ? {rewrittenBy} : {}),
      system: prompt.span,
      tools: tools ? Object.keys(tools) : [],
    };
    const commit = internals.commitWithWrites;
    const startedAt = DateTime.now();
    const resolveModel = context.resolveModel;
    const {outputSchema} = conversation.agent;
    // The route's tool policy (`toolChoice`), carried on the conversation like its other settings.
    const toolChoice = conversation.agent.toolChoice;
    const output = outputSchema
      ? Output.object({schema: jsonSchema(JSON.parse(outputSchema))})
      : undefined;
    // The text the last attempt streamed before it failed: the reply the user saw, which a
    // failed turn keeps.
    let attemptText = "";
    const requestModel = () =>
      callModelWithFallback({
        call: async (model): Promise<ModelResponse> => {
          const providerOptions = providerOptionsFor({
            conversation,
            loaders: context.modelInputLoaders ?? [],
            model,
          });
          if (!output) {
            attemptText = "";
            return streamModelRequest({
              context,
              conversationId,
              messages,
              model,
              onText: (piece) => {
                attemptText += piece;
              },
              providerOptions,
              rt,
              sealer,
              step,
              system,
              toolChoice,
              tools,
            });
          }
          try {
            const generated = await generateText({
              abortSignal: rt.signal,
              // Retries and fallbacks are the harness's; the SDK must not retry on its own.
              maxRetries: 0,
              messages,
              // Same fence and preamble cleanup AIService applies before `Output` parsing.
              model: output ? withStrippedJsonFencesModel(model) : model,
              output,
              ...(providerOptions ? {providerOptions} : {}),
              system,
              ...(tools && toolChoice ? {toolChoice} : {}),
              tools,
            });
            return {
              files: generatedFilesOf(generated.content),
              finishReason: generated.finishReason,
              output: output ? structuredOutputOf(generated) : undefined,
              text: generated.text,
              toolCalls: generated.toolCalls,
              usage: generated.usage,
            };
          } catch (error: unknown) {
            // The model answered, but not with the requested structure: that is the
            // turn's outcome, not a model failure to retry or fall back from.
            if (!NoObjectGeneratedError.isInstance(error)) {
              throw error;
            }
            return {
              files: [],
              finishReason: error.finishReason ?? "stop",
              invalidOutput: describeInvalidOutput(conversation.agent.name, error),
              text: error.text ?? "",
              toolCalls: [],
              usage: error.usage ?? {inputTokens: undefined, outputTokens: undefined},
            };
          }
        },
        context: {
          conversationId: String(conversationId),
          ...(key.requiresApiKey ? {apiKey: key.apiKey, requiresApiKey: true} : {}),
        },
        models: [conversation.agent.model, ...(conversation.agent.fallbackModels ?? [])],
        random: context.random,
        resolveModel,
        retry: agent.modelRetry,
        signal: rt.signal,
      });
    let call: Awaited<ReturnType<typeof requestModel>>;
    try {
      call = await requestModel();
    } catch (error: unknown) {
      if (!(error instanceof HarnessModelCallError) || rt.signal.aborted) {
        throw error;
      }
      const overflowed = isContextOverflowError(error.cause);
      if (overflowed && !overflowRetried) {
        // The provider rejected the request as too large: record that, and the next
        // request compacts first and is the only retry.
        await commit(
          {phase: "request", state: {...task.state, overflowCompaction: true}},
          async () => {}
        );
        return;
      }
      // A provider's error text can quote the request, so a call on a sensitive conversation (D35)
      // stores and sends a fixed text, and the log gets an opaque reference the span also carries.
      const redacted = (await isSensitiveTaskConversation({
        conversationId,
        models,
        taskId: rt.taskId,
      }))
        ? redactModelFailure({
            attempts: error.attempts,
            cause: error,
            context: {turnTaskId: logToken(rt.taskId)},
            label: "turn",
          })
        : undefined;
      const failure = redacted
        ? redacted.error
        : overflowed
          ? errorMessage(
              harnessError({
                detail: publicDetail(
                  "The conversation is too long for the model even after compaction, so the turn was stopped"
                ),
                kind: "contextOverflow",
              })
            )
          : error.message;
      // Record every failed attempt on an error LLM span with the failed outcome.
      const last = error.attempts.at(-1);
      await commit({terminal: {error: failure, status: "failed"}}, async (context) => {
        await prompt.write(context);
        // The reply the model started before it failed stays in the transcript, marked
        // `status: "error"`, as the legacy engine keeps it on the history's reply row.
        if (attemptText.trim()) {
          await insertMessages({
            messages: [
              {
                conversationId: conversation._id,
                parts: [{text: attemptText, type: "text"}],
                role: HARNESS_MESSAGE_ROLES.assistant,
                seq: await allocateSeqs({
                  conversationId,
                  count: 1,
                  models,
                  session: context.session,
                }),
                status: "error",
                turnTaskId: context.task._id,
              },
            ],
            models,
            session: context.session,
          });
        }
        const endedAt = DateTime.now();
        await createSpans({
          model: models.span,
          redactContent: redacted !== undefined,
          session: context.session,
          spans: [
            {
              durationMs: endedAt.diff(startedAt).toMillis(),
              endedAt: endedAt.toJSDate(),
              error: failure,
              input: contentFree(spanInput),
              kind: "LLM",
              name: last ? `${last.provider}/${last.modelId}` : "model",
              // A sensitive call's attempts were already stripped of their error text.
              output: contentFree({
                attempts: redacted ? redacted.attempts : error.attempts,
                ...(redacted ? {errorRef: redacted.errorRef} : {}),
                ...(overflowed ? {code: HARNESS_ERRORS.contextOverflow.code} : {}),
              }),
              parentSpanId: context.task.rootSpanId,
              startedAt: startedAt.toJSDate(),
              startOffsetMs: startedAt.diff(context.traceStartedAt).toMillis(),
              status: "error",
              traceId: context.task.traceId,
            },
          ],
        });
        await releaseConversationIn(context);
        if (!attemptText.trim()) {
          await restoreAnsweredCall(context);
        }
      });
      return;
    }
    // A fallback that answered after a failed attempt keeps no provider text on a sensitive
    // conversation (D35).
    // A sensitive conversation's successful call keeps no text or tool arguments on its span
    // either, as the legacy engine's telemetry records no outputs for it (T6).
    const isSensitiveTurn = await isSensitiveTaskConversation({
      conversationId,
      models,
      taskId: rt.taskId,
    });
    const {result} = call;
    const text = result.text ?? "";
    const toolCalls: PendingToolCall[] = result.toolCalls.map((toolCall) => ({
      input: toolCall.input,
      toolCallId: toolCall.toolCallId,
      toolName: toolCall.toolName,
    }));
    // Stored before the commit: a replayed request stores its files again, as it calls again.
    const fileParts = await storeOutputFiles({
      context: {
        conversation,
        signal: rt.signal,
        turnTaskId: new mongoose.Types.ObjectId(rt.taskId),
      },
      files: result.files,
      loaders: context.modelInputLoaders ?? [],
    });
    const parts: HarnessMessagePart[] = [
      ...(text ? [{text, type: "text" as const}] : []),
      ...fileParts,
      ...toolCalls.map((toolCall): HarnessToolCallPart => ({...toolCall, type: "tool-call"})),
    ];

    /** The turn's writes; `failure` makes its LLM span record a failed structured output. */
    const writesWith =
      (failure?: {error: string; errorRef?: string; isSensitive: boolean}): HarnessCommitWrites =>
      async (writeContext) => {
        const {session, task: turn, traceStartedAt} = writeContext;
        await steering.write(writeContext);
        await prompt.write(writeContext);
        const seq = await allocateSeqs({conversationId, count: 1, models, session});
        await insertMessages({
          messages: [
            {
              conversationId: conversation._id,
              parts,
              role: HARNESS_MESSAGE_ROLES.assistant,
              seq,
              turnTaskId: turn._id,
            },
          ],
          models,
          session,
        });
        const endedAt = DateTime.now();
        const {inputTokens, outputTokens} = result.usage;
        const isRedacted = isSensitiveTurn || failure?.isSensitive === true;
        // A sensitive call's output keeps the finish reason and attempts without their errors,
        // and none of the reply's text or tool calls.
        const llmOutput = {
          attempts: isRedacted ? withoutAttemptErrors(call.attempts) : call.attempts,
          finishReason: result.finishReason,
          ...(failure?.errorRef ? {errorRef: failure.errorRef} : {}),
          ...(isRedacted ? {} : {text, toolCalls}),
        };
        await createSpans({
          model: models.span,
          redactContent: isRedacted,
          session,
          spans: [
            {
              durationMs: endedAt.diff(startedAt).toMillis(),
              endedAt: endedAt.toJSDate(),
              input: contentFree(spanInput),
              kind: "LLM",
              name: `${call.model.provider}/${call.model.modelId}`,
              ...(failure ? {error: failure.error} : {}),
              output: isRedacted ? contentFree(llmOutput) : llmOutput,
              parentSpanId: turn.rootSpanId,
              startedAt: startedAt.toJSDate(),
              startOffsetMs: startedAt.diff(traceStartedAt).toMillis(),
              status: failure ? "error" : "ok",
              traceId: turn.traceId,
              usage: {
                costUsd: costUsd({
                  inputTokens,
                  modelId: call.model.modelId,
                  outputTokens,
                  priceMap: context.priceMap(),
                }),
                inputTokens,
                model: call.model.modelId,
                outputTokens,
              },
            },
          ],
        });
      };
    const writes = writesWith();

    if (toolCalls.length > 0) {
      await commit({phase: "tools", state: {step, text, toolCalls}}, writes);
      return;
    }
    const finalWritesWith =
      (failure?: Parameters<typeof writesWith>[0]): HarnessCommitWrites =>
      async (writeContext) => {
        await writesWith(failure)(writeContext);
        await releaseConversationIn(writeContext);
      };
    const finalWrites = finalWritesWith();
    const structured = outputSchema
      ? {error: result.invalidOutput, output: result.output}
      : parseStructuredOutput(agent, text);
    if (structured.error) {
      const failure = await structuredOutputFailure({
        conversationId,
        diagnostic: structured.error,
        turnTaskId: rt.taskId,
      });
      await commit({terminal: {error: failure.error, status: "failed"}}, finalWritesWith(failure));
      return;
    }
    if (hasFinalizers()) {
      await commit(
        {
          phase: "finalize",
          state: {
            finish: {
              finishReason: "stop",
              ...(structured.output !== undefined ? {output: structured.output} : {}),
            },
            step,
            text,
          },
        },
        writes
      );
      return;
    }
    const done: HarnessTurnResult = {finishReason: "stop", steps: step, text};
    if (structured.output !== undefined) {
      done.output = structured.output;
    }
    await commit({terminal: {result: done, status: "completed"}}, finalWrites);
  };

  const runTools = async (
    task: HarnessTaskView<AgentTurnInput, AgentTurnState>,
    rt: HarnessTaskRuntime<AgentTurnState, HarnessTurnResult>
  ): Promise<void> => {
    const {conversationId} = task.input;
    const {step, text} = task.state;
    const toolCalls = task.state.toolCalls ?? [];
    const conversation = await loadConversation(models, conversationId);
    const agent = requireAgent(context, conversation.agent.name);

    // Every call of the step passes one gate, in order: the caller's key (a resumed turn, which
    // an approved call starts, must not commit effects the request phase would refuse), the
    // turn's tools (a resolution error fails the turn, so no call skips its tool's approval rule),
    // then one stored decision per call. Each call task checks the key, its tool and that
    // decision again before it runs.
    const gate = await openToolGate({agent, conversation, turnTaskId: rt.taskId});
    if (gate.isMissingKey) {
      await internalRuntime(rt as HarnessTaskRuntime<unknown, unknown>).commitWithWrites(
        {terminal: {error: HARNESS_API_KEY_MISSING_ERROR, status: "failed"}},
        releaseFailedConversationIn
      );
      return;
    }
    const {available, dynamicNames} = gate;
    // A tool's approval rule can depend on the call's arguments and transcript, so each call's is
    // decided once and stored before any call runs: a replay reuses it, and never asks a rule
    // that changed since, so a call held for approval stays held and a started sibling keeps its
    // task.
    // Two calls of one step under one id cannot be told apart by their results, their approval
    // or a replay, so the step fails before any of them runs.
    const repeated = repeatedCallId(toolCalls);
    if (repeated !== undefined) {
      await internalRuntime(rt as HarnessTaskRuntime<unknown, unknown>).commitWithWrites(
        {
          terminal: {
            error: `The model made more than one tool call with the id "${repeated}" in one step`,
            status: "failed",
          },
        },
        releaseFailedConversationIn
      );
      return;
    }
    const identityOf = (call: PendingToolCall): Omit<ToolCallDecision, "disposition"> =>
      toolCallIdentity({call, index: toolCalls.indexOf(call), step, turnTaskId: rt.taskId});
    if (!task.state.dispositions) {
      const dispositions: ToolCallDecision[] = [];
      for (const [index, call] of toolCalls.entries()) {
        const disposition = await decideToolCall({
          call,
          declared: available.get(call.toolName),
          isApproved: isResumedApproval({call, index, resume: task.input.resume, step}),
          loadMessages: () =>
            callContextMessages({
              apiKey: gate.apiKey,
              conversation,
              signal: rt.signal,
              toolCallId: call.toolCallId,
              tools: available,
              turnTaskId: rt.taskId,
            }),
        });
        dispositions.push({...identityOf(call), disposition});
      }
      await internalRuntime(rt as HarnessTaskRuntime<unknown, unknown>).commitWithWrites(
        {phase: "tools", state: {...task.state, dispositions}},
        async () => {}
      );
      return;
    }
    const {dispositions} = task.state;
    const dispositionOf = (call: PendingToolCall): ToolDisposition =>
      decisionFor({decisions: dispositions, identity: identityOf(call)});
    const waitingKind = (call: PendingToolCall): HarnessPendingToolCall["kind"] | undefined =>
      waitingKindOf(dispositionOf(call));
    // The first call that waits on the client ends the turn after the step's other calls
    // finish; later waiting calls get their tool's `supersededResult` and never run.
    const firstWaitingIndex = toolCalls.findIndex((call) => waitingKind(call) !== undefined);
    const waitingCall = firstWaitingIndex >= 0 ? toolCalls[firstWaitingIndex] : undefined;
    const runCalls = toolCalls.filter((call) => waitingKind(call) === undefined);
    const supersededCalls = toolCalls.filter(
      (call, index) => waitingKind(call) !== undefined && index !== firstWaitingIndex
    );

    const ids: string[] = [];
    for (const call of runCalls) {
      const declared = available.get(call.toolName);
      ids.push(
        await rt.createTask(
          tool,
          {
            agentName: agent.name,
            conversationId,
            disposition: dispositionOf(call),
            enabled:
              Boolean(declared) &&
              (conversation.agent.tools.includes(call.toolName) || dynamicNames.has(call.toolName)),
            input: call.input,
            inputHash: hashToolInput(call.input),
            replay: declared?.replay ?? "never",
            toolCallId: call.toolCallId,
            toolName: call.toolName,
          },
          // Keyed by the call's place in the step, not in the filtered list, so it is stable.
          {key: `${toolCalls.indexOf(call)}:${call.toolCallId}`}
        )
      );
    }
    const outcomes = await rt.waitForTasks(ids);

    const runResults = runCalls.map((call, index): HarnessToolResultPart => {
      const outcome = outcomes[index] as HarnessChildOutcome;
      const isError = outcome.status !== "completed";
      const modelOutput = isError
        ? undefined
        : (outcome.result as AgentToolResult | undefined)?.modelOutput;
      return {
        isError,
        ...(modelOutput !== undefined ? {modelOutput} : {}),
        output: isError
          ? (outcome.error ?? `Tool call ${outcome.status}`)
          : ((outcome.result as AgentToolResult | undefined)?.value ?? null),
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        type: "tool-result",
      };
    });
    const supersededResults = supersededCalls.map((call): HarnessToolResultPart => {
      const declared = available.get(call.toolName);
      const hasResult = declared?.supersededResult !== undefined;
      return {
        isError: !hasResult,
        output: hasResult
          ? toJsonValue(declared.supersededResult)
          : "Not run: another tool call is waiting for the client",
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        type: "tool-result",
      };
    });
    const results = [...runResults, ...supersededResults];

    const writes: HarnessCommitWrites = async ({session, task: turn}) => {
      if (results.length === 0) {
        return;
      }
      const first = await allocateSeqs({conversationId, count: results.length, models, session});
      // A tool's staged documents land with its result message, stamped with its seq. A
      // document another writer changed after the tool loaded it is not overwritten: that
      // tool's result becomes an error the model can act on.
      const parts = [...results];
      for (const [index, outcome] of outcomes.entries()) {
        const staged = (outcome as HarnessChildOutcome).result as AgentToolResult | undefined;
        if (outcome?.status !== "completed" || !staged?.docs?.length) {
          continue;
        }
        if ((await findStaleDocWrites({models, session, writes: staged.docs})).length > 0) {
          const {modelOutput: _modelOutput, ...conflicted} = parts[index] as HarnessToolResultPart;
          parts[index] = {
            ...conflicted,
            isError: true,
            output: `${HARNESS_ERRORS.docConflict.code}: a document this tool changed was changed by another call since the tool read it, so nothing it wrote was saved; call it again`,
          };
          continue;
        }
        await applyDocWrites({
          docs: context.docs,
          models,
          seq: first + index,
          session,
          task: turn,
          writes: staged.docs,
        });
      }
      await insertMessages({
        messages: parts.map((part, index) => ({
          conversationId: conversation._id,
          parts: [part],
          role: HARNESS_MESSAGE_ROLES.tool,
          seq: first + index,
          status: part.isError ? ("error" as const) : ("ok" as const),
          toolCallId: part.toolCallId,
          toolName: part.toolName,
          turnTaskId: turn._id,
        })),
        models,
        session,
      });
    };

    const commit = internalRuntime(rt as HarnessTaskRuntime<unknown, unknown>).commitWithWrites;
    // The stored decision alone makes a call wait: a tool set that changed since cannot drop it.
    const waitingKindOfCall = waitingCall ? waitingKind(waitingCall) : undefined;
    if (waitingCall && waitingKindOfCall) {
      const pending: HarnessPendingToolCall = {
        input: waitingCall.input,
        kind: waitingKindOfCall,
        // The conversation holds this turn's surface while the turn runs; the call keeps it.
        ...(conversation.surface ? {surface: conversation.surface} : {}),
        toolCallId: waitingCall.toolCallId,
        toolName: waitingCall.toolName,
      };
      if (hasFinalizers()) {
        await commit(
          {phase: "finalize", state: {finish: {finishReason: "client-tool", pending}, step, text}},
          writes
        );
        return;
      }
      const release = releaseWithPending(pending);
      await commit(
        {terminal: {result: {finishReason: "client-tool", steps: step, text}, status: "completed"}},
        async (writeContext) => {
          await writes(writeContext);
          await release(writeContext);
        }
      );
      return;
    }
    const notes = outcomes
      .map((outcome) => (outcome as HarnessChildOutcome).result as AgentToolResult | undefined)
      .map((result) => result?.handoff)
      .filter((note): note is string => Boolean(note));
    if (notes.length > 0) {
      // The tool results, boundary and event commit together; the "handoff" phase then
      // queues the continue and ends the turn, so a crash between them replays only that.
      await commit({phase: "handoff", state: {step, text}}, async (writeContext) => {
        await writes(writeContext);
        await writeResetBoundary({
          boundaryRequestId: `handoff-boundary:${writeContext.task._id}`,
          conversationId,
          models,
          note: notes.join("\n\n"),
          session: writeContext.session,
        });
      });
      return;
    }
    if (step >= conversation.agent.maxSteps && hasFinalizers()) {
      await commit(
        {phase: "finalize", state: {finish: {finishReason: "max-steps"}, step, text}},
        writes
      );
      return;
    }
    if (step >= conversation.agent.maxSteps) {
      await commit(
        {terminal: {result: {finishReason: "max-steps", steps: step, text}, status: "completed"}},
        async (writeContext) => {
          await writes(writeContext);
          await releaseConversationIn(writeContext);
        }
      );
      return;
    }
    await commit({phase: "request", state: {step, text}}, writes);
  };

  /** Second half of a handoff: queue "Continue." and end the turn. Safe to replay. */
  const handoff = async (
    task: HarnessTaskView<AgentTurnInput, AgentTurnState>,
    rt: HarnessTaskRuntime<AgentTurnState, HarnessTurnResult>
  ): Promise<void> => {
    const {conversationId} = task.input;
    const {step, text} = task.state;
    const commit = internalRuntime(rt as HarnessTaskRuntime<unknown, unknown>).commitWithWrites;
    await commit(
      {terminal: {result: {finishReason: "handoff", steps: step, text}, status: "completed"}},
      async (writeContext) => {
        await queueResetContinue({
          conversationId,
          models,
          requestId: `handoff:${writeContext.task._id}`,
          session: writeContext.session,
        });
        await releaseConversationIn(writeContext);
      }
    );
  };

  /**
   * A model request. When the turn is stopped, everything it streamed is written to the event
   * log and sealed, so the abort can record the full partial reply before a queued turn starts.
   */
  const request = async (
    task: HarnessTaskView<AgentTurnInput, AgentTurnState>,
    rt: HarnessTaskRuntime<AgentTurnState, HarnessTurnResult>
  ): Promise<void> => {
    const sealer = new HarnessDeltaSealer({
      conversationId: task.input.conversationId,
      models,
      options: context.streaming,
      turnTaskId: rt.taskId,
    });
    const onAbort = (): void => {
      void sealer.seal();
    };
    rt.signal.addEventListener("abort", onAbort, {once: true});
    let isFenced = false;
    try {
      await requestPhase(task, rt, sealer);
    } catch (error: unknown) {
      isFenced = error instanceof HarnessCommitConflictError;
      throw error;
    } finally {
      rt.signal.removeEventListener("abort", onAbort);
      // Only a phase stopped by an abort (or whose commit an abort fenced before this runner
      // heard of it) seals, so the abort's wait ends as soon as its text is written. A phase that
      // suspends (waiting on a compaction) or fails some other way did not stop a stream: a
      // marker it left would end a later abort's wait before that request's text is written.
      if (rt.signal.aborted || isFenced) {
        await sealer.seal();
      }
    }
  };

  /**
   * Last phase of a turn whose transcript is committed: the host's finalizers run (on any
   * instance, replayed after a crash), then the outcome commits and frees the conversation.
   */
  const finalize = async (
    task: HarnessTaskView<AgentTurnInput, AgentTurnState>,
    rt: HarnessTaskRuntime<AgentTurnState, HarnessTurnResult>
  ): Promise<void> => {
    const {conversationId} = task.input;
    const {finish, step, text} = task.state;
    const finishReason = finish?.finishReason ?? "stop";
    const conversation = await loadConversation(models, conversationId);
    const {apiKey, requiresApiKey} = await turnApiKey({conversation, taskId: task.id});
    let finalized: Record<string, unknown> | undefined;
    // Writes finalizers hand to the outcome's own commit: they land with it, or not at all when
    // an abort or a lost lease fences the turn first.
    const outcomeWrites: HarnessTurnOutcomeWrite[] = [];
    for (const finalizer of context.turnFinalizers ?? []) {
      const writes: HarnessTurnOutcomeWrite[] = [];
      try {
        const returned = await finalizer({
          ...(apiKey ? {apiKey} : {}),
          conversation,
          finishReason,
          onOutcomeCommit: (write) => {
            writes.push(write);
          },
          requiresApiKey,
          ...(finish?.pending
            ? {
                pendingToolCall: {
                  ...finish.pending,
                  turnTaskId: new mongoose.Types.ObjectId(String(task.id)),
                },
              }
            : {}),
          signal: rt.signal,
          text,
          turnTaskId: new mongoose.Types.ObjectId(String(task.id)),
        });
        if (returned) {
          finalized = {...finalized, ...returned};
        }
        outcomeWrites.push(...writes);
      } catch (error: unknown) {
        if (rt.signal.aborted) {
          throw rt.signal.reason ?? error;
        }
        // A finalizer reads the reply, so its error can quote it (or the key): the log gets
        // fixed text and an opaque ref only.
        logFailureRef({
          context: {conversationId: logToken(conversationId), turnTaskId: logToken(task.id)},
          error,
          level: "warn",
          message: "A turn finalizer failed; the turn completes without it",
        });
      }
    }
    const result: HarnessTurnResult = {finishReason, steps: step, text};
    if (finish?.output !== undefined) {
      result.output = finish.output;
    }
    if (finalized) {
      result.finalized = finalized;
    }
    const commit = internalRuntime(rt as HarnessTaskRuntime<unknown, unknown>).commitWithWrites;
    const release = finish?.pending ? releaseWithPending(finish.pending) : releaseConversationIn;
    await commit({terminal: {result, status: "completed"}}, async (writeContext) => {
      await release(writeContext);
      for (const write of outcomeWrites) {
        await write({session: writeContext.session});
      }
    });
  };

  const turnIdOf = async (rt: {taskId: string}): Promise<string> => rt.taskId;
  const turn = defineTask<AgentTurnInput, AgentTurnState, HarnessTurnResult>({
    abort: async (task, {reason}) => {
      await markUnansweredToolCallsAborted({
        conversationId: task.input.conversationId,
        models,
        turnTaskId: task.id,
      });
      // The host's handlers run while the conversation is still busy, so what they record about
      // the stopped turn is in place before a queued turn starts. A stopped model request first
      // writes all the text it streamed, so they see the whole partial reply.
      const handlers = context.turnAbortHandlers ?? [];
      if (handlers.length > 0 && task.phase === "request") {
        await waitForSealedDeltas({
          conversationId: task.input.conversationId,
          models,
          taskId: task.id,
        });
      }
      for (const handler of handlers) {
        await handler({conversationId: task.input.conversationId, reason, turnTaskId: task.id});
      }
    },
    initial: (input) =>
      input.resume
        ? {phase: "tools", state: {step: 0, text: "", toolCalls: [input.resume]}}
        : {phase: "request", state: {step: 0, text: ""}},
    name: AGENT_TURN_TASK_NAME,
    phases: {
      // Finalizers are idempotent, so a crash while finalizing runs them again.
      finalize: {replay: "safe", run: redactingErrors(finalize, turnIdOf)},
      // A model request has no side effect, so an interrupted one is simply re-requested.
      handoff: {replay: "safe", run: redactingErrors(handoff, turnIdOf)},
      request: {replay: "safe", run: redactingErrors(request, turnIdOf)},
      // Tool children are idempotent per phase visit, so re-running the fan-out is safe.
      tools: {replay: "safe", run: redactingErrors(runTools, turnIdOf)},
    },
    // Model retries and fallbacks happen inside `request`; a turn that still fails, fails.
    retry: {maxAttempts: 1},
    version: 1,
  });
  // A phase that throws fails the turn in the runner's commit, which frees the conversation and
  // puts back an answered call the turn left unused, like the turn's own failure commits.
  withFailureWrites(turn, releaseFailedConversationIn);

  return {compact: compaction, tool, turn};
};
