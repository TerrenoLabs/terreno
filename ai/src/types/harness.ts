import type {FindExactlyOnePlugin, FindOneOrNonePlugin, PermissionMethod, z} from "@terreno/api";
import type {LanguageModel, ModelMessage, ProviderMetadata, ToolResultPart} from "ai";
import type {Duration, DurationLike} from "luxon";
import type mongoose from "mongoose";

import type {ExecutionEnv} from "../harness/executionEnv";
import type {ObsPromptRef} from "./observability";

/**
 * A prompt version a task used, recorded on its `ObsTrace.prompts`. A `PromptVersionRef`
 * from `promptRegistry.get` fits as-is; its `body` is ignored and its `includes` (shared
 * prompts it referenced) are recorded right after it.
 */
export interface HarnessPromptRef extends ObsPromptRef {
  includes?: ObsPromptRef[];
}

/** A registry prompt passed as instructions: its `body` is used and its version recorded. */
export interface HarnessPromptInstructions extends HarnessPromptRef {
  body: string;
}

/** Fields written onto the task's `ObsTrace`, shared by every child task and subagent. */
export interface HarnessTraceOptions {
  /** Marks the trace's content as sensitive. */
  sensitive?: boolean;
  /** Client session identifier recorded on the trace. */
  sessionId?: string;
  /** App-defined scope (tenant, workspace) for metering; indexed with `created`. */
  scope?: string;
  /** App-defined labels for grouping traces. */
  tags?: string[];
}

/** Every lifecycle status a harness task can hold. */
export const HARNESS_TASK_STATUSES = {
  aborted: "aborted",
  completed: "completed",
  failed: "failed",
  interrupted: "interrupted",
  pending: "pending",
  running: "running",
  waiting: "waiting",
} as const;

export type HarnessTaskStatus = (typeof HARNESS_TASK_STATUSES)[keyof typeof HARNESS_TASK_STATUSES];

/** Statuses after which a task never runs again. */
export const HARNESS_TERMINAL_STATUSES: ReadonlySet<HarnessTaskStatus> = new Set([
  HARNESS_TASK_STATUSES.aborted,
  HARNESS_TASK_STATUSES.completed,
  HARNESS_TASK_STATUSES.failed,
]);

export type HarnessTerminalStatus = "aborted" | "completed" | "failed";

/** Whether a phase (or tool) may re-run after it was interrupted mid-flight. */
export type HarnessReplayPolicy = "never" | "safe";

/** What an interrupted `replay: "never"` phase does; see `onInterrupt` on `defineTask`. */
export const HARNESS_INTERRUPT_ACTIONS = {
  fail: "fail",
  park: "park",
} as const;

export type HarnessInterruptAction =
  (typeof HARNESS_INTERRUPT_ACTIONS)[keyof typeof HARNESS_INTERRUPT_ACTIONS];

/** Span kinds a task's own audit span may take. */
export type HarnessTaskSpanKind = "AGENT" | "CHAIN" | "TOOL";

export type HarnessOwnershipKind = "conversation" | "root" | "task";

export interface HarnessOwnership {
  id?: mongoose.Types.ObjectId;
  kind: HarnessOwnershipKind;
}

/** How a thrown phase is retried. Every field is optional; see `HARNESS_RETRY_DEFAULTS`. */
export interface HarnessRetryPolicy {
  /** Base delay before the first retry; doubles on every later failure. */
  backoffMs?: number;
  /** Runs allowed per phase visit (first run included) before the task fails. */
  maxAttempts?: number;
  /** Upper bound on any single retry delay, before jitter. */
  maxBackoffMs?: number;
}

/** Retry policy applied to fields a task definition leaves out. */
export const HARNESS_RETRY_DEFAULTS = {
  backoffMs: 1000,
  maxAttempts: 3,
  maxBackoffMs: 60_000,
} as const;

export interface HarnessLease {
  acquiredAt?: Date;
  expiresAt?: Date;
  owner?: string;
  token?: string;
}

/** What a `waiting` task is blocked on. */
export const HARNESS_WAIT_KINDS = {
  event: "event",
  sleep: "sleep",
  tasks: "tasks",
} as const;

export type HarnessWaitKind = (typeof HARNESS_WAIT_KINDS)[keyof typeof HARNESS_WAIT_KINDS];

/** How `rt.waitForTasks` resolves: when every child settles, or at the first failure. */
export const HARNESS_WAIT_POLICIES = {
  all: "all",
  failFast: "failFast",
} as const;

export type HarnessWaitPolicy = (typeof HARNESS_WAIT_POLICIES)[keyof typeof HARNESS_WAIT_POLICIES];

/** How one `rt.waitFor` / `rt.sleep` call resolved. */
export const HARNESS_WAIT_RESOLUTIONS = {
  /** A sleep reached its `timeoutAt`. */
  elapsed: "elapsed",
  /** An event was delivered. */
  event: "event",
  /** An event wait reached its `timeoutAt` first. */
  timeout: "timeout",
} as const;

export type HarnessWaitResolution =
  (typeof HARNESS_WAIT_RESOLUTIONS)[keyof typeof HARNESS_WAIT_RESOLUTIONS];

/**
 * Durable record of one `rt.waitFor` / `rt.sleep` call, stored on the task under
 * `waits["<step>:<call index>"]` so a re-run of the same phase visit returns what the
 * call returned the first time.
 */
export interface HarnessWaitCall {
  /** Event id delivered to the call (`resolution: "event"`). */
  eventId?: mongoose.Types.ObjectId;
  /** Event name for an event wait. */
  key?: string;
  kind: "event" | "sleep";
  resolution?: HarnessWaitResolution;
  resolvedAt?: Date;
  /** When the call first ran; the resume span starts here. */
  startedAt: Date;
  timeoutAt?: Date;
}

export interface HarnessWaiting {
  key?: string;
  kind?: HarnessWaitKind;
  policy?: HarnessWaitPolicy;
  taskIds?: mongoose.Types.ObjectId[];
  timeoutAt?: Date;
}

/** Recorded by `harness.abort` before any handler runs; blocks new claims of the task. */
export interface HarnessAbortRequest {
  at: Date;
  /** Until when one aborter holds the right to run the handler and commit the abort. */
  handlerClaimExpiresAt?: Date;
  reason: string;
  userId?: mongoose.Types.ObjectId;
}

export interface HarnessOutcome {
  error?: string;
  result?: unknown;
  status: HarnessTerminalStatus;
}

export interface HarnessTaskDocument extends mongoose.Document<mongoose.Types.ObjectId> {
  abortRequested?: HarnessAbortRequest;
  /** Owning tasks from the root down to the parent; empty for a root task. */
  ancestorIds?: mongoose.Types.ObjectId[];
  attempt: number;
  background: boolean;
  /** Times a runner claimed the task; numbers each runnable visit for job dispatch. */
  claims?: number;
  created: Date;
  deleted: boolean;
  input?: unknown;
  lease?: HarnessLease;
  name: string;
  outcome?: HarnessOutcome;
  ownership: HarnessOwnership;
  phase: string;
  requestId?: string;
  /** Idempotency keys of callers whose request was coalesced onto this task. */
  requestIdAliases?: string[];
  retry?: HarnessRetryPolicy;
  rootSpanId: mongoose.Types.ObjectId;
  rootTaskId: mongoose.Types.ObjectId;
  runAt?: Date;
  state?: unknown;
  status: HarnessTaskStatus;
  /** Events received by `harness.sendEvent`; orders the task's inbox. */
  eventSeq: number;
  /** Phase commits so far; identifies the current phase visit. */
  step: number;
  traceId: mongoose.Types.ObjectId;
  updated: Date;
  userId?: mongoose.Types.ObjectId;
  version: number;
  waiting?: HarnessWaiting;
  /** `rt.waitFor` / `rt.sleep` calls of the current phase visit, by `<step>:<call index>`. */
  waits?: Record<string, HarnessWaitCall>;
}

export interface HarnessTaskStatics
  extends FindExactlyOnePlugin<HarnessTaskDocument>,
    FindOneOrNonePlugin<HarnessTaskDocument> {}

export interface HarnessTaskModel extends mongoose.Model<HarnessTaskDocument>, HarnessTaskStatics {}

/** Singleton lease that decides which `InProcessRunner` drains tasks. */
export interface HarnessOwnerDocument extends mongoose.Document<mongoose.Types.ObjectId> {
  created: Date;
  expiresAt: Date;
  key: string;
  owner: string;
  updated: Date;
}

export interface HarnessOwnerModel
  extends mongoose.Model<HarnessOwnerDocument>,
    FindExactlyOnePlugin<HarnessOwnerDocument>,
    FindOneOrNonePlugin<HarnessOwnerDocument> {}

/** Read-only view of a task handed to each phase. */
export interface HarnessTaskView<In, State> {
  attempt: number;
  id: string;
  input: In;
  name: string;
  phase: string;
  state: State;
  userId?: string;
  version: number;
}

/** Move to another phase, optionally replacing state (omitted state is kept). */
export interface HarnessPhaseCommit<State> {
  /** Document writes that land in this commit's transaction. */
  docs?: HarnessDocsWriter;
  phase: string;
  state?: State;
}

export type HarnessTerminalCommit<Out> =
  | {docs?: HarnessDocsWriter; terminal: {result?: Out; status: "completed"}}
  | {docs?: HarnessDocsWriter; terminal: {error: string; status: "failed"}};

export type HarnessCommit<State, Out> = HarnessPhaseCommit<State> | HarnessTerminalCommit<Out>;

/** Options for `rt.createTask`. */
export interface HarnessChildTaskOptions {
  /**
   * Stored on the child. A background task belongs to its owner but not to the owner's
   * current conversation turn (turn-abort semantics ship with conversations).
   */
  background?: boolean;
  /**
   * Stable name for this child within the current attempt of the current phase visit.
   * Defaults to the call's position (`0`, `1`, ...). A re-run of the same attempt (wake,
   * crash replay) gets the child created first instead of a duplicate; a retry creates a
   * fresh child.
   */
  key?: string;
}

/** Settled child as returned by `rt.waitForTasks`, in the order of the ids passed. */
export interface HarnessChildOutcome {
  error?: string;
  id: string;
  name: string;
  result?: unknown;
  status: HarnessTerminalStatus;
}

export interface HarnessWaitForOptions {
  /** Resolve with `undefined` when no event arrives within this long. Default: wait forever. */
  timeout?: DurationLike;
}

export interface HarnessSendEventOptions {
  /** Idempotency key, unique per task: a repeated send returns the event sent first. */
  requestId?: string;
}

/** An event sent to a task by `harness.sendEvent`, buffered until a `rt.waitFor` takes it. */
export interface HarnessInboxEventDocument extends mongoose.Document<mongoose.Types.ObjectId> {
  /** `<step>:<call index>` of the `rt.waitFor` call that received it. */
  consumedKey?: string;
  consumedAt?: Date;
  created: Date;
  name: string;
  payload?: unknown;
  requestId?: string;
  /** Position in the task's inbox (1, 2, ...); delivery is FIFO per event name. */
  seq: number;
  taskId: mongoose.Types.ObjectId;
  updated: Date;
}

export interface HarnessInboxEventModel
  extends mongoose.Model<HarnessInboxEventDocument>,
    FindExactlyOnePlugin<HarnessInboxEventDocument>,
    FindOneOrNonePlugin<HarnessInboxEventDocument> {}

export interface HarnessWaitForTasksOptions {
  /** Default `all`. */
  policy?: HarnessWaitPolicy;
}

/** Runtime surface handed to phases. */
export interface HarnessTaskRuntime<State, Out> {
  /**
   * Ask a human to approve. Creates a `HarnessApproval` (once per call per phase visit) in
   * the same transaction that parks the task `waiting` on the approval's own event, then
   * returns the decision once a permitted user approves or rejects it, or
   * `{approved: false, expired: true}` once `timeout` passes. Who may decide comes from the
   * definition's `approvals[key].approvers` (default `[Permissions.IsAdmin]`).
   */
  approval: HarnessApprovalRequest;
  /** Persist the checkpoint (or terminal outcome) and its audit span in one transaction. */
  commit: (next: HarnessCommit<State, Out>) => Promise<void>;
  /** Create a child task owned by this task, in the same trace. Returns the child id. */
  createTask: <ChildIn, ChildState, ChildOut>(
    definition: HarnessTaskDefinition<ChildIn, ChildState, ChildOut>,
    input: ChildIn,
    options?: HarnessChildTaskOptions
  ) => Promise<string>;
  /**
   * Execution environment from `Harness.open({env})`, when one was given. Phase 1 ships the
   * `ExecutionEnv` interface only; implementations land with coding agents.
   */
  env?: ExecutionEnv;
  /**
   * Run `agent` as a subagent: a conversation owned by this task whose turn is a child
   * task, nested under this task's span as an `AGENT` span. Returns the final assistant
   * text, or, when `output` (or the agent's own `output`) is set, the parsed object.
   * Until the turn settles the task commits `waiting` and the phase stops; it re-runs
   * when the turn ends, and this call then finds the same conversation and returns.
   * Call it sequentially; for parallel fan-out use `createTask` + `waitForTasks`.
   * Throws `HarnessSubagentError` when the turn fails, is aborted, or its output does not
   * match the schema.
   */
  runAgent: <Result = string>(
    agent: HarnessAgentDefinition,
    options: HarnessRunAgentOptions<Result>
  ) => Promise<Result>;
  /**
   * Durable decision storage scoped to this task. `rt.memo(key)` reads the stored value
   * (`undefined` when unset); `rt.memo(key, value)` stores `value` unless the key is
   * already set, and returns whichever value is stored: the first write wins, across
   * concurrent calls, replays, and restarts.
   */
  memo: HarnessMemo;
  /**
   * Append `text` to the task's event stream as an `output` event (permanent). A phase
   * that re-runs (replay, retry) sends its output again.
   */
  output: (text: string) => Promise<void>;
  /** The latest committed value of a document (`initial()` when never written). */
  readDoc: HarnessDocReader;
  /** Aborted when the task is aborted or this run loses its lease; stop work promptly. */
  signal: AbortSignal;
  /**
   * Return once `duration` has passed. Until then the task commits `waiting` (kind
   * `sleep`), gives up its lease, and the phase stops; it re-runs at `timeoutAt`, and this
   * call then returns.
   */
  sleep: (duration: DurationLike) => Promise<void>;
  taskId: string;
  /**
   * Return the payload of the oldest undelivered `event` sent to this task with
   * `harness.sendEvent`, or `undefined` once `timeout` passes first. Until then the task
   * commits `waiting` (kind `event`), gives up its lease, and the phase stops; it re-runs
   * when the event arrives or the timeout passes. A re-run of the same phase visit gets
   * the same result from the same call.
   */
  waitFor: <T = unknown>(event: string, options?: HarnessWaitForOptions) => Promise<T | undefined>;
  /**
   * Return child outcomes once they settle under `policy`. Until then the task commits
   * `waiting`, gives up its lease, and the phase stops; it re-runs from its checkpoint
   * when the children settle, and this call then returns the outcomes.
   */
  waitForTasks: (
    ids: ReadonlyArray<mongoose.Types.ObjectId | string>,
    options?: HarnessWaitForTasksOptions
  ) => Promise<HarnessChildOutcome[]>;
}

/**
 * Read or first-write a durable memo. Values must be JSON-serializable; `undefined` as the
 * value means "read".
 */
export interface HarnessMemo {
  <T = unknown>(key: string): Promise<T | undefined>;
  <T>(key: string, value: T): Promise<T>;
}

/** Options for `rt.runAgent`. */
export interface HarnessRunAgentOptions<Result> {
  /** The subagent's user message. A non-string value is sent as JSON. */
  input: unknown;
  /**
   * Replaces the agent's instructions for this subagent conversation only. A registry
   * prompt (`promptRegistry.get`) is used by its `body` and recorded on the trace.
   */
  instructions?: HarnessPromptInstructions | string;
  /** Prompt versions this subagent used, recorded on the task's `ObsTrace.prompts`. */
  prompts?: HarnessPromptRef[];
  /**
   * Structured output schema; defaults to the agent's own `output`. Requested through the
   * AI SDK's `Output.object`, then validated with this schema before it is returned.
   */
  output?: z.ZodType<Result>;
}

/** Runtime handed to a task's `abort` handler. */
export interface HarnessAbortRuntime {
  /** Why the task is being aborted. */
  reason: string;
  taskId: string;
  /** Who requested the abort, when known. */
  userId?: string;
}

export interface HarnessPhaseDefinition<In, State, Out> {
  /** Defaults to `never`: an interrupted phase is parked, not re-run. */
  replay?: HarnessReplayPolicy;
  run(task: HarnessTaskView<In, State>, rt: HarnessTaskRuntime<State, Out>): Promise<void>;
}

export interface HarnessTaskDefinitionInput<In, State, Out> {
  /**
   * Who may decide each `rt.approval(key)` of this definition, by key. A key left out
   * defaults to `[Permissions.IsAdmin]`. Kept in code, never stored: the HTTP routes look
   * the policy up by the approval's `name@version` and `key` at request time.
   */
  approvals?: Readonly<Record<string, HarnessApprovalPolicy>>;
  /**
   * Compensation handler run before the task is marked `aborted`, after every task it
   * owns is already aborted. A throw is recorded on the abort span; the abort proceeds.
   */
  abort?(task: HarnessTaskView<In, State>, rt: HarnessAbortRuntime): Promise<void>;
  initial(input: In): {phase: string; state?: State};
  name: string;
  /**
   * What an interrupted `replay: "never"` phase does. `park` (default) sets `interrupted`
   * and waits for `resolveInterrupted`; `fail` ends the task `failed` with an
   * "Interrupted, not retried" error so a waiting owner can carry on (agent tool calls).
   */
  onInterrupt?: HarnessInterruptAction;
  phases: Record<string, HarnessPhaseDefinition<In, State, Out>>;
  retry?: HarnessRetryPolicy;
  /** Kind of the task's own audit span. Default `CHAIN`. */
  spanKind?: HarnessTaskSpanKind;
  /** Name of the task's own audit span. Default `name@version`. */
  spanName?: (input: In) => string;
  version: number;
}

export interface HarnessTaskDefinition<In = unknown, State = unknown, Out = unknown>
  extends HarnessTaskDefinitionInput<In, State, Out> {
  key: string;
  kind: "task";
}

/** Options for `harness.abort`. */
export interface HarnessAbortOptions {
  /** Why the task is aborted; required and recorded in each abort span and outcome. */
  reason: string;
  /** Who requested the abort; recorded as `abortedBy`. */
  userId?: mongoose.Types.ObjectId | string;
}

export interface HarnessCreateTaskOptions {
  /** Prompt versions the task uses, recorded on its `ObsTrace.prompts`. */
  prompts?: HarnessPromptRef[];
  /** Idempotency key: a second create with the same id returns the existing task. */
  requestId?: string;
  /** Scope and tags for the task's `ObsTrace`; child tasks and subagents share it. */
  trace?: HarnessTraceOptions;
  userId?: mongoose.Types.ObjectId | string;
}

/** How an interrupted task is resolved by an operator. */
export const HARNESS_RESOLVE_ACTIONS = {
  abort: "abort",
  complete: "complete",
  retry: "retry",
} as const;

export type HarnessResolveAction =
  (typeof HARNESS_RESOLVE_ACTIONS)[keyof typeof HARNESS_RESOLVE_ACTIONS];

export interface HarnessResolveInterruptedOptions {
  action: HarnessResolveAction;
  /** Why the operator chose this action; required and recorded in the audit span. */
  reason: string;
  /** Result stored on the task for `complete`. */
  result?: unknown;
  /** Operator who resolved the task; recorded as `decidedBy`. */
  userId?: mongoose.Types.ObjectId | string;
}

export interface HarnessTestHooks {
  /** Runs inside the commit transaction after every write, before it commits. */
  beforeCommitEnd?: (context: {
    phase: string;
    session: mongoose.ClientSession;
    taskId: string;
  }) => Promise<void> | void;
  /**
   * While it returns true every lease renewal (owner and task) is skipped and owner
   * acquisition fails, as if the process had frozen. Simulates a crash in tests.
   */
  isHeartbeatSuspended?: () => boolean;
  /**
   * How long recovery waits on the abort of a turn a Send now recorded before it ends the turn
   * without it (default 10 seconds).
   */
  queuedStopWait?: Duration;
  /** Replaces `Math.random` for retry jitter so backoff delays are deterministic. */
  random?: () => number;
}

/** Lease settings a runner applies to the owner lease and every task lease it takes. */
export interface HarnessLeaseSettings {
  /** How long a lease lives without a renewal. */
  duration: Duration;
  /** How often the holder renews; must be shorter than `duration`. */
  heartbeat: Duration;
  /** Runner instance id written into every lease it holds. */
  owner: string;
}

/** A task a runner may claim now, as listed for dispatch. */
export interface HarnessRunnableTask {
  attempt: number;
  /** Claims so far; changes every time the task becomes runnable again after a claim. */
  claims: number;
  phase: string;
  taskId: string;
}

export interface HarnessRunTaskOptions {
  /** Stop after this many phases and hand a still-running task back as `pending`. */
  maxPhases?: number;
}

/**
 * What the harness hands a runner: hold the owner lease, recover tasks whose lease
 * expired, claim one runnable task, then run it to a stop.
 */
export interface HarnessRunnerContext {
  /** Take or renew the singleton `HarnessOwner` lease; false when another owner holds it. */
  acquireOwnerLease: (lease: HarnessLeaseSettings) => Promise<boolean>;
  claimNext: (lease: HarnessLeaseSettings) => Promise<HarnessTaskDocument | null>;
  /** Claim one task by id when it is runnable now; null when it is not (or another runner won). */
  claimTask: (taskId: string, lease: HarnessLeaseSettings) => Promise<HarnessTaskDocument | null>;
  /** Oldest runnable tasks first, at most `limit`, without claiming them. */
  listRunnable: (limit: number) => Promise<HarnessRunnableTask[]>;
  /**
   * Resume or park every `running` task whose lease expired. Returns how many were made
   * runnable again.
   */
  recoverExpired: () => Promise<number>;
  /** Give up the owner lease so a standby can take over without waiting for expiry. */
  releaseOwnerLease: (lease: HarnessLeaseSettings) => Promise<void>;
  runTask: (
    task: HarnessTaskDocument,
    lease: HarnessLeaseSettings,
    options?: HarnessRunTaskOptions
  ) => Promise<void>;
}

/** Decides who executes runnable tasks and when. */
export interface HarnessRunner {
  start: (context: HarnessRunnerContext) => Promise<void>;
  stop: () => Promise<void>;
  /** Hint that new work may be runnable now. */
  wake: () => void;
}

// ---------------------------------------------------------------------------------------
// Agents, tools, conversations
// ---------------------------------------------------------------------------------------

/** Names a model; `Harness.open({models})` turns it into a `LanguageModel`. */
export interface HarnessModelRef {
  modelId: string;
  provider: string;
}

/** What a model resolver learns about the request it resolves for. */
export interface HarnessModelResolverContext {
  /**
   * The caller's own key for this turn, from `harness.addApiKeySource`. Set whenever
   * `requiresApiKey` is: a turn that needs a key the harness cannot find fails with
   * `per-request-api-key-missing` before the resolver is called.
   */
  apiKey?: string;
  conversationId: string;
  /** The conversation runs on the caller's key; never fall back to server credentials. */
  requiresApiKey?: boolean;
}

/** Resolves a model reference to a Vercel AI SDK `LanguageModel`. */
export type HarnessModelResolver = (
  ref: HarnessModelRef,
  context?: HarnessModelResolverContext
) => LanguageModel;

/** Where a turn's per-request key comes from, by conversation and the turn's request id. */
export interface HarnessApiKeyContext {
  conversationId: string;
  /** The id the turn was submitted with (`send`, `submit` or `answerClientTool`). */
  requestId?: string;
}

/**
 * Returns the caller's key for a turn, held in memory only, or undefined when this process does
 * not hold it. Added with `harness.addApiKeySource`.
 */
export type HarnessApiKeySource = (context: HarnessApiKeyContext) => string | undefined;

/** The terminal error of a turn that needs the caller's key on a runner that does not hold it. */
export const HARNESS_API_KEY_MISSING_ERROR = "per-request-api-key-missing";

/** Defaults for an agent's model-call retries (per model, before fallbacks). */
export const HARNESS_MODEL_RETRY_DEFAULTS = {
  backoffMs: 500,
  maxAttempts: 3,
  maxBackoffMs: 8000,
} as const;

/** Model requests one turn may make when an agent leaves `maxSteps` out. */
export const HARNESS_AGENT_DEFAULT_MAX_STEPS = 10;

/** What a tool's `execute` receives besides its arguments. */
export interface HarnessToolApi {
  /**
   * The originating turn's per-request key (`turnKeyBinding`), set when the conversation runs on
   * the caller's key and this process holds it. Anything here that calls a model uses it, never
   * the server's credentials.
   */
  apiKey?: string;
  conversationId: string;
  /**
   * A document handle. Writes are validated now and staged; they commit with the turn's
   * record of this tool's result, and a tool that throws stages nothing. `get` and `update`
   * need the value loaded first with `loadDoc`, unless the doc was `set` already.
   * Throws `harness-doc-not-registered` for a definition missing from the registry.
   */
  doc: HarnessDocAccessor;
  /** Load the committed value so `get` and `update` work, then return the handle. */
  loadDoc: HarnessDocLoader;
  /** The latest committed value of a document (`initial()` when never written). */
  readDoc: HarnessDocReader;
  /** Execution environment from `Harness.open({env})`, when one was given. */
  env?: ExecutionEnv;
  /**
   * The model messages that led to this call, as the AI SDK passes them to a tool's `execute`:
   * the conversation's context up to (not including) the assistant message that made the call,
   * read when called, so an approved or recovered call sees the same transcript. Files that
   * only a model-input loader can supply are left out.
   */
  loadMessages: () => Promise<ModelMessage[]>;
  /** Append progress text; recorded on the tool's span (`output.streamedOutput`). */
  output: (text: string) => void;
  /**
   * Whether the conversation is sensitive (its turns' traces are flagged). A tool that calls a
   * model passes it on (`AIService`'s `sensitive`), so the call keeps the chat's content out of
   * spans, traces and logs as the turn's own model calls do.
   */
  sensitive: boolean;
  /** Aborted when the turn is aborted or this run loses its lease. */
  signal: AbortSignal;
  /** The tool call's own task id. */
  taskId: string;
  /** The id the model gave this call, which its `tool-call` and `tool-result` parts carry. */
  toolCallId: string;
}

/**
 * A tool's per-call approval rule. Declared as a method so a tool typed with its own arguments
 * still fits where any tool is accepted, as `execute` does.
 */
export type HarnessApprovalRule<Args> = {
  rule(
    args: Args,
    call: {loadMessages: () => Promise<ModelMessage[]>; toolCallId: string}
  ): boolean | Promise<boolean>;
}["rule"];

export interface HarnessToolDefinitionInput<Args, Result> {
  description: string;
  /**
   * Runs the call on the server. A tool without `execute` is a client-side tool: the call
   * ends the turn (`finishReason: "client-tool"`) and waits for `answerClientTool`.
   */
  execute?: (args: Args, api: HarnessToolApi) => Promise<Result>;
  /** Letters, digits, `_` and `-`, at most 64 characters (provider limit). */
  name: string;
  /**
   * With `execute`: the call pauses the turn like a client tool, and runs only once
   * `answerClientTool` answers `{approved: true}`. Any other answer is the call's result.
   * A function decides per call, from the call's checked arguments: it returns whether this call
   * needs approval. A call whose arguments fail the schema does not pause, and a function that
   * throws pauses the call.
   */
  needsApproval?: boolean | HarnessApprovalRule<Args>;
  /** Zod schema for the arguments. Sent to the model and checked before `execute`. */
  parameters: z.ZodType<Args>;
  /** Default `never`: an interrupted call is reported to the model, not re-run. */
  replay?: HarnessReplayPolicy;
  /**
   * Result recorded for this tool's call when it is not the first call in a step that waits
   * on the client; the model sees it instead of an answer. Default: an error string.
   */
  supersededResult?: unknown;
  /**
   * Turns a result into what the model sees of it, for results the model should see as content
   * (files, images) or without some fields while the transcript keeps plain JSON. It runs once,
   * when the call's result is recorded, and may be async; what it returns is stored on the result
   * (`HarnessToolResultPart.modelOutput`) and sent on every later request and to compaction, even
   * when the tool is no longer offered. One that throws or rejects gives the model a fixed
   * `error-text`, never the raw result.
   */
  toModelOutput?(
    result: unknown,
    call?: {input: unknown; toolCallId: string}
  ): ToolResultPart["output"] | PromiseLike<ToolResultPart["output"]>;
}

export interface HarnessToolDefinition<Args = unknown, Result = unknown>
  extends HarnessToolDefinitionInput<Args, Result> {
  kind: "tool";
  replay: HarnessReplayPolicy;
}

/**
 * Any tool, whatever its argument and result types. `execute` arguments are contravariant, so
 * `never` accepts every tool in heterogeneous lists without an explicit `any`. A Zod schema's
 * output is covariant, so `parameters` widens to `unknown` instead.
 */
export interface AnyHarnessToolDefinition
  extends Omit<HarnessToolDefinition<never, unknown>, "parameters"> {
  parameters: z.ZodType<unknown>;
}

/** Who a conversation belongs to, as a conversation tool source sees it. */
export interface HarnessConversationToolScope {
  conversationId: string;
  historyId?: string;
  /** The model the conversation's turns run on (its agent snapshot's primary model). */
  modelId?: string;
  /** The chat surface the conversation's turns run on; compact trims the ask tools. */
  surface?: "compact" | "full";
  /**
   * The turn the tools are resolved for, when a turn resolves them. A tool that depends on what
   * the turn's own request brought (its per-request key) reads it, so a request queued behind the
   * turn never changes the running turn's tools.
   */
  turnTaskId?: string;
  userId?: string;
}

/**
 * Tools added to every conversation of a harness, resolved at each step on whichever
 * instance runs it. They need not be named in the agent's snapshot.
 */
export type HarnessConversationToolSource = (
  scope: HarnessConversationToolScope
) => MaybePromise<ReadonlyArray<AnyHarnessToolDefinition>>;

/** How an agent keeps a long conversation within its model's context window. */
export interface HarnessAgentContextOptions {
  /** Model that writes compaction summaries; default the agent's own model. */
  compactionModel?: HarnessModelRef;
  /** Tokens the model accepts per request. Default 128,000 for compaction chunking. */
  contextWindow?: number;
  /** Tokens kept free for the reply; a request estimated past `contextWindow - reserveTokens` waits for compaction. Default 16,384. */
  reserveTokens?: number;
  /** Tokens before the reserve at which a background compaction starts. Default 32,768. */
  backgroundTokens?: number;
  /**
   * The agent backend's own summarizer. When set, compaction calls it instead of any AI SDK
   * model; `compactionModel` is then unused. A conversation on the caller's own API key never
   * reaches it (it could answer on server credentials): the keyed model resolver summarizes that
   * conversation with the key of the turn that started the compaction.
   */
  summarize?: (input: {
    prompt: string;
    signal: AbortSignal;
  }) => Promise<{text: string; usage?: {inputTokens?: number; outputTokens?: number}}>;
}

export interface HarnessAgentDefinitionInput {
  /** Long-conversation settings; see `HarnessAgentContextOptions`. */
  context?: HarnessAgentContextOptions;
  /** Tried in order once the primary model's retryable failures exhaust `modelRetry`. */
  fallbackModels?: HarnessModelRef[];
  /** System prompt for every request. */
  instructions: string;
  /** Model requests one turn may make. Default `HARNESS_AGENT_DEFAULT_MAX_STEPS`. */
  maxSteps?: number;
  model: HarnessModelRef;
  /** Retries per model for 429 / 5xx / network errors. See `HARNESS_MODEL_RETRY_DEFAULTS`. */
  modelRetry?: HarnessRetryPolicy;
  /** Unique within a harness registry. */
  name: string;
  /**
   * Extensions every conversation with this agent uses, in order, by name or definition.
   * Each must be listed in the harness registry.
   */
  extensions?: ReadonlyArray<HarnessExtensionDefinition | string>;
  /** When set, the final answer is parsed as JSON and validated; the turn result carries it. */
  output?: z.ZodType;
  tools?: ReadonlyArray<AnyHarnessToolDefinition>;
}

export interface HarnessAgentDefinition extends Omit<HarnessAgentDefinitionInput, "extensions"> {
  /** Extension names, in order. */
  extensions: ReadonlyArray<string>;
  kind: "agent";
  maxSteps: number;
  tools: ReadonlyArray<AnyHarnessToolDefinition>;
}

// ---------------------------------------------------------------------------------------
// Extensions, hooks, wraps
// ---------------------------------------------------------------------------------------

/** What every hook and section receives besides its own arguments. */
export interface HarnessHookApi {
  /**
   * The originating turn's per-request key (`turnKeyBinding`), set when the conversation runs on
   * the caller's key and this process holds it. Anything here that calls a model uses it, never
   * the server's credentials.
   */
  apiKey?: string;
  conversationId: string;
  /**
   * Durable memo scoped to the turn task (also from tool hooks, which run in the tool
   * call's task), so a decision survives a re-run of the request or the tool call.
   */
  memo: HarnessMemo;
  /** The latest committed value of a document (`initial()` when never written). */
  readDoc: HarnessDocReader;
  /** Aborted when the turn is aborted or this run loses its lease. */
  signal: AbortSignal;
  /** The task running the hook: the turn for sections and `beforeModelRequest`, the tool call for tool hooks. */
  taskId: string;
  /** The turn task. Memo keys are scoped to it. */
  turnTaskId: string;
}

/** What a `beforeTool` hook receives: the hook api plus approvals. */
export interface HarnessToolHookApi extends HarnessHookApi {
  /**
   * `rt.approval` of the tool call's task. Approvers come from the hook's own extension
   * (`approvals[key]`, default `[Permissions.IsAdmin]`). Until the decision the tool call
   * waits; the call (and this hook) re-runs from the top once it is decided, so memoize
   * the decision by `toolCallId`.
   */
  approval: HarnessApprovalRequest;
}

/** The request a `beforeModelRequest` hook may rewrite. */
export interface HarnessModelRequest {
  /** AI SDK messages built from the transcript. */
  messages: ModelMessage[];
  /** Effective system prompt: agent instructions plus extension sections. */
  system: string;
}

/** A tool call as tool hooks see it. */
export interface HarnessToolCall {
  /** Arguments, already validated against the tool's `parameters`. */
  args: unknown;
  toolCallId: string;
  toolName: string;
}

/** `beforeTool` outcome: keep going, refuse the call, or replace its arguments. */
export type HarnessBeforeToolResult = {args: unknown} | {block: string} | undefined;

type MaybePromise<T> = Promise<T> | T;

export interface HarnessHookHandlers {
  /** Return a replacement result, or `undefined` to keep it. Runs only after `execute` returns. */
  afterTool: (call: HarnessToolCall, result: unknown, api: HarnessHookApi) => MaybePromise<unknown>;
  /** Return a replacement request, or `undefined` to keep it. */
  beforeModelRequest: (
    request: HarnessModelRequest,
    api: HarnessHookApi
  ) => MaybePromise<HarnessModelRequest | undefined>;
  /** `{block}` refuses the call (the reason is the model's error result); `{args}` rewrites. */
  beforeTool: (
    call: HarnessToolCall,
    api: HarnessToolHookApi
  ) => MaybePromise<HarnessBeforeToolResult>;
}

export const HARNESS_HOOK_KINDS = {
  afterTool: "afterTool",
  beforeModelRequest: "beforeModelRequest",
  beforeTool: "beforeTool",
} as const;

export type HarnessHookKind = keyof HarnessHookHandlers;

/** One hook, made by `hook(kind, fn)`. */
export type HarnessHook = {
  [K in HarnessHookKind]: {hook: K; kind: "hook"; run: HarnessHookHandlers[K]};
}[HarnessHookKind];

/** What a section builder receives about the request it contributes to. */
export interface HarnessSectionInput {
  agentName: string;
  conversationId: string;
  /** Messages about to be sent (before `beforeModelRequest` hooks). */
  messages: ReadonlyArray<ModelMessage>;
  /** 1 for the turn's first model request, 2 for the next, ... */
  step: number;
}

/** A named piece of the system prompt, rebuilt before every model request. */
export interface HarnessSection {
  build: (input: HarnessSectionInput, api: HarnessHookApi) => MaybePromise<string | undefined>;
  kind: "section";
  name: string;
}

/** Replaces the winning tool of `toolName` with a decorated tool, made by `wrapTool`. */
export interface HarnessToolWrap {
  kind: "wrap";
  toolName: string;
  wrap: (tool: AnyHarnessToolDefinition) => AnyHarnessToolDefinition;
}

export interface HarnessExtensionDefinitionInput {
  /** Who may decide each `api.approval(key)` this extension's `beforeTool` hooks request. */
  approvals?: Readonly<Record<string, HarnessApprovalPolicy>>;
  hooks?: ReadonlyArray<HarnessHook>;
  /** Unique within a harness registry; agents and conversations reference it by name. */
  name: string;
  sections?: ReadonlyArray<HarnessSection>;
  /** Added to the agent's tools; a later tool with the same name replaces an earlier one. */
  tools?: ReadonlyArray<AnyHarnessToolDefinition>;
  wraps?: ReadonlyArray<HarnessToolWrap>;
}

export interface HarnessExtensionDefinition {
  approvals: Readonly<Record<string, HarnessApprovalPolicy>>;
  hooks: ReadonlyArray<HarnessHook>;
  kind: "extension";
  name: string;
  sections: ReadonlyArray<HarnessSection>;
  tools: ReadonlyArray<AnyHarnessToolDefinition>;
  wraps: ReadonlyArray<HarnessToolWrap>;
}

/** Durable memo row; unique per `(taskId, key)`. */
export interface HarnessMemoDocument extends mongoose.Document<mongoose.Types.ObjectId> {
  created: Date;
  key: string;
  taskId: mongoose.Types.ObjectId;
  updated: Date;
  value?: unknown;
}

export interface HarnessMemoModel
  extends mongoose.Model<HarnessMemoDocument>,
    FindExactlyOnePlugin<HarnessMemoDocument>,
    FindOneOrNonePlugin<HarnessMemoDocument> {}

export const HARNESS_CONVERSATION_STATUSES = {
  busy: "busy",
  idle: "idle",
} as const;

export type HarnessConversationStatus =
  (typeof HARNESS_CONVERSATION_STATUSES)[keyof typeof HARNESS_CONVERSATION_STATUSES];

export const HARNESS_MESSAGE_ROLES = {
  assistant: "assistant",
  system: "system",
  tool: "tool",
  user: "user",
} as const;

export type HarnessMessageRole = (typeof HARNESS_MESSAGE_ROLES)[keyof typeof HARNESS_MESSAGE_ROLES];

export interface HarnessTextPart {
  text: string;
  type: "text";
}

export interface HarnessToolCallPart {
  input: unknown;
  toolCallId: string;
  toolName: string;
  type: "tool-call";
}

/**
 * The effective system prompt of a model request, recorded on a `system` message when it
 * differs from the last one recorded. Never sent to the model as a message.
 */
export interface HarnessSystemPromptPart {
  /** sha256 of `text`. */
  hash: string;
  /** Extension sections that contributed, in prompt order. */
  sections: Array<{extension: string; name: string}>;
  text: string;
  type: "system-prompt";
}

/** An attachment on a user message: an image or a file, by url and/or durable storage key. */
export interface HarnessFilePart {
  /**
   * The bytes as a `data:` URL, for a file nothing stored. A file stored by `gcsKey` never keeps
   * its bytes here; a model-input loader resolves it on each request.
   */
  data?: string;
  filename?: string;
  gcsKey?: string;
  mediaType?: string;
  type: "file";
  url?: string;
}

export interface HarnessToolResultPart {
  /**
   * Files answered with the result and kept beside it, never inside `output`: the turn that
   * recorded the result hands them to its model-input loaders. Later turns do not read them.
   */
  attachments?: HarnessFilePart[];
  isError: boolean;
  /**
   * What the model sees of a successful result, from the tool's `toModelOutput` when the result
   * was recorded. Replay and compaction send this instead of `output`, so fields the tool's
   * serializer left out never reach a provider. Absent when the tool has no `toModelOutput`.
   */
  modelOutput?: ToolResultPart["output"];
  output: unknown;
  toolCallId: string;
  toolName: string;
  type: "tool-result";
}

/** Marks where model history restarts: a compaction summary or a reset handoff note. */
export interface HarnessBoundaryPart {
  /** Messages with `seq` up to this are replaced by `text` in the model's history. */
  coversToSeq: number;
  kind: "compaction" | "reset";
  text: string;
  type: "boundary";
}

export type HarnessMessagePart =
  | HarnessBoundaryPart
  | HarnessFilePart
  | HarnessSystemPromptPart
  | HarnessTextPart
  | HarnessToolCallPart
  | HarnessToolResultPart;

/** Agent config snapshotted onto a conversation when it is created. */
export interface HarnessConversationAgent {
  extensions: string[];
  fallbackModels: HarnessModelRef[];
  instructions: string;
  maxSteps: number;
  model: HarnessModelRef;
  name: string;
  /**
   * JSON Schema (serialized) the final answer must match, requested from the model as
   * structured output. Set by `rt.runAgent` with an `output` schema.
   */
  outputSchema?: string;
  /**
   * How the model may call tools (`auto`, `none`, `required`), sent with every request that
   * offers tools. Unset is the provider's default (`auto`).
   */
  toolChoice?: HarnessToolChoice;
  tools: string[];
}

/** The model's tool policy on a request that offers tools, as the AI SDK names it. */
export type HarnessToolChoice = "auto" | "none" | "required";

/** What `send` does with a message that arrives while a turn is running. */
export const HARNESS_WHEN_BUSY = {
  /** Run it as its own turn once the active turn (and any earlier queued ones) finish. */
  queue: "queue",
  /** Add it to the active turn: its next model request includes the message. */
  steer: "steer",
} as const;

export type HarnessWhenBusy = (typeof HARNESS_WHEN_BUSY)[keyof typeof HARNESS_WHEN_BUSY];

/** A submission waiting on a conversation: queued for a later turn, or steering the active one. */
export interface HarnessQueuedSubmission {
  attachments?: unknown[];
  content?: unknown;
  prompts?: unknown[];
  requestId?: string;
  settings?: unknown;
  /**
   * Send now: the turn that was running when the entry was queued, recorded by the same commit.
   * Whoever finds the entry still waiting on that turn (the sender, its retry, recovery) stops it.
   */
  stopTurnTaskId?: string;
  submittedAt?: Date;
  trace?: unknown;
  whenBusy?: HarnessWhenBusy;
}

/** A tool call that ended a turn and waits for the client's answer. */
export interface HarnessPendingToolCall {
  /**
   * The id clients answer the call by, when it is not `toolCallId`: an approval migrated from a
   * legacy chat keeps the approval id its clients hold.
   */
  askId?: string;
  input?: unknown;
  /** `client`: the tool has no `execute`. `approval`: the tool runs once approved. */
  kind: "approval" | "client";
  /**
   * The chat surface of the turn that made the call (the conversation's `surface` while that turn
   * ran), so the ask is rebuilt for the screen it was made for after later turns change it.
   */
  surface?: string;
  toolCallId: string;
  toolName: string;
  /** The turn that made the call. */
  turnTaskId?: mongoose.Types.ObjectId;
}

/**
 * One piece of a file kept beside a tool result (`HarnessToolResultPart.attachments`) while the
 * answering turn runs. A file is split across pieces so that no answer, however many files it
 * has, has to fit in one Mongo document; the turn's terminal commit deletes them.
 */
export interface HarnessAttachmentPieceDocument extends mongoose.Document<mongoose.Types.ObjectId> {
  /** The conversation that kept the file: a read for any other conversation finds nothing. */
  conversationId: mongoose.Types.ObjectId;
  /** The piece's bytes. */
  data: Buffer;
  /** When Mongo removes a piece whose answer never committed (TTL). */
  expiresAt: Date;
  /** The file the piece belongs to. */
  fileKey: string;
  /** The piece's place in the file, from 0. */
  index: number;
}

export type HarnessAttachmentPieceModel = mongoose.Model<HarnessAttachmentPieceDocument>;

export interface HarnessConversationDocument extends mongoose.Document<mongoose.Types.ObjectId> {
  activeTurnTaskId?: mongoose.Types.ObjectId;
  /** Set when the conversation's deletion starts: no turn starts or queues on it after that. */
  closed?: boolean;
  /** The compaction task that holds this conversation's single compaction slot. */
  compactionTaskId?: mongoose.Types.ObjectId;
  /**
   * The history deletes that closed the conversation and have not finished, each with the time
   * (the database's clock) it closed it: a delete whose soft delete fails removes its own and, in
   * the same write, reopens it when none is left (D78). One left past any delete's duration was
   * abandoned by its process, and a later delete or send finishes or undoes it.
   */
  deletesInFlight?: Array<{at: Date; id: string}>;
  /** How many abandoned-delete sweeps in a row failed to finish this conversation's delete. */
  deleteSweepFailures?: number;
  /**
   * Before this time (the database's clock) the abandoned-delete sweep leaves the conversation,
   * after it failed to finish its delete; one minute, doubling per failure, at most an hour.
   */
  deleteSweepRetryAt?: Date;
  agent: HarnessConversationAgent;
  created: Date;
  deleted: boolean;
  /** The `GptHistory` that projects this conversation; read by tools resolved on any instance. */
  historyId?: mongoose.Types.ObjectId;
  /** True when the chat runs on a per-request API key that only one process holds. */
  requiresApiKey?: boolean;
  /** The chat surface of the latest turn; the ask tools are built for it on any instance. */
  surface?: "compact" | "full";
  /**
   * Whether the `/gpt` chat's replies are block documents, set when the chat starts from its
   * route's `uiBlocks`. Unset on a conversation from before the field.
   */
  uiBlocks?: boolean;
  /** The `GptHistory` this conversation was migrated from, when it came from the legacy engine. */
  migratedFrom?: mongoose.Types.ObjectId;
  /** Highest message `seq` the migration wrote; later messages mean the harness has run on it. */
  migratedSeq?: number;
  /**
   * True when a legacy reply the migration copied ran under a sensitive trace, or when that is
   * unknown (D35, D56).
   */
  migratedSensitive?: boolean;
  /** True once a fork reads this conversation's messages by reference (D58). */
  hasForks?: boolean;
  /** Which `rt.runAgent` call of the owning task created this subagent conversation. */
  ownerKey?: string;
  ownership: HarnessOwnership;
  /** The client-side tool call the conversation waits on; cleared by `answerClientTool`. */
  pendingToolCall?: HarnessPendingToolCall;
  /** Set on a fork: the conversation it reads by reference, up to and including `seq`. */
  parent?: {conversationId: mongoose.Types.ObjectId; seq: number};
  queued: HarnessQueuedSubmission[];
  /** Highest message `seq` handed out so far. */
  seq: number;
  status: HarnessConversationStatus;
  updated: Date;
  userId?: mongoose.Types.ObjectId;
}

export interface HarnessConversationModel
  extends mongoose.Model<HarnessConversationDocument>,
    FindExactlyOnePlugin<HarnessConversationDocument>,
    FindOneOrNonePlugin<HarnessConversationDocument> {}

export interface HarnessMessageDocument extends mongoose.Document<mongoose.Types.ObjectId> {
  aborted: boolean;
  conversationId: mongoose.Types.ObjectId;
  created: Date;
  deleted: boolean;
  parts: HarnessMessagePart[];
  /** Submitter's idempotency key, on user messages that came from `submit` / `send`. */
  requestId?: string;
  role: HarnessMessageRole;
  seq: number;
  status?: "error" | "ok";
  toolCallId?: string;
  toolName?: string;
  turnTaskId?: mongoose.Types.ObjectId;
  updated: Date;
}

export interface HarnessMessageModel
  extends mongoose.Model<HarnessMessageDocument>,
    FindExactlyOnePlugin<HarnessMessageDocument>,
    FindOneOrNonePlugin<HarnessMessageDocument> {}

/**
 * Runs inside every commit that inserts conversation messages, in the commit's transaction
 * and after the rows are inserted. Every write must pass `session`; a throw aborts the whole
 * commit (no message, no event, no task change).
 */
export type HarnessCommitWriter = (context: {
  conversationId: mongoose.Types.ObjectId;
  messages: HarnessMessageDocument[];
  session: mongoose.ClientSession;
}) => Promise<void>;

/** Result of a completed `terreno.agent.turn` task. */
export interface HarnessTurnResult {
  /**
   * `stop` when the model answered without tool calls; `max-steps` when the cap ended it;
   * `handoff` when a tool reset the context and queued a fresh turn; `client-tool` when the
   * turn ended on a call that waits for `answerClientTool`.
   */
  finishReason: "client-tool" | "handoff" | "max-steps" | "stop";
  /** What the turn finalizers returned, merged in registration order. */
  finalized?: Record<string, unknown>;
  /** Parsed structured output, when the agent declares `output`. */
  output?: unknown;
  /** Model requests made in the turn. */
  steps: number;
  /** Text of the last assistant message. */
  text: string;
}

/** A write a turn finalizer runs inside the turn's outcome commit, in its transaction. */
export type HarnessTurnOutcomeWrite = (context: {session: mongoose.ClientSession}) => Promise<void>;

/** What a turn finalizer sees: the finished turn, before its outcome is committed. */
export interface HarnessTurnFinalizeContext {
  /** The turn's per-request key, when the conversation needs one and this process holds it. */
  apiKey?: string;
  conversation: HarnessConversationDocument;
  finishReason: HarnessTurnResult["finishReason"];
  /**
   * Hands a write to the transaction that commits the turn's outcome (and frees the
   * conversation, recording `pendingToolCall`). It lands with that commit or not at all, so an
   * abort or a lost lease that fences the turn first leaves none of it behind. Use it for state
   * that must agree with the outcome, such as a projected ask.
   */
  onOutcomeCommit: (write: HarnessTurnOutcomeWrite) => void;
  /** The call the turn ends waiting on, when `finishReason` is `client-tool`. */
  pendingToolCall?: HarnessPendingToolCall;
  /**
   * Whether this turn runs on the caller's key, as its submission's requirement was when it was
   * accepted; the conversation's `requiresApiKey` is the default for later requests.
   */
  requiresApiKey?: boolean;
  /** Aborts when the turn is aborted while finalizing. */
  signal: AbortSignal;
  /** Text of the last assistant message. */
  text: string;
  turnTaskId: mongoose.Types.ObjectId;
}

/**
 * Runs once a turn's last message is committed and before its outcome (and `turn.finished`)
 * is, on whichever instance runs the turn, with or without a client attached. A crash while
 * finalizing replays it, so a finalizer must be idempotent. A throw is logged and the turn
 * still completes. What it returns is merged into the turn result's `finalized`, which the
 * `turn.finished` event carries to every reader.
 */
/** What a model-input loader may read while the running turn builds a model request. */
export interface HarnessModelInputContext {
  conversation: HarnessConversationDocument;
  signal: AbortSignal;
  turnTaskId: mongoose.Types.ObjectId;
}

/** A file the model returned in its answer, such as an image from an image-output model. */
export interface HarnessGeneratedFile {
  base64: string;
  mediaType: string;
  /** The provider's metadata for the file, such as Gemini's `thought` flag on a draft image. */
  providerMetadata?: ProviderMetadata;
}

/**
 * Resolves stored references when a turn builds each model request, so bytes and signed URLs
 * are never stored in the transcript. Each hook returns undefined to keep the default.
 */
export interface HarnessModelInputLoader {
  /**
   * The file parts an answer's generated files are kept as on the assistant message, for example
   * uploaded and referenced by `gcsKey`. The first loader that returns parts keeps them; with
   * none, the files are dropped, so their bytes never reach the transcript.
   */
  storeOutputFiles?: (
    context: HarnessModelInputContext & {files: HarnessGeneratedFile[]}
  ) => Promise<HarnessFilePart[] | undefined>;
  /**
   * Provider options for one model request, such as the output modalities an image model needs.
   * Called with the model the request goes to (fallbacks included); several loaders' options merge.
   */
  providerOptions?: (context: {
    conversation: HarnessConversationDocument;
    modelId: string;
  }) => ProviderMetadata | undefined;
  /** The source a stored file part is sent from on this request: a URL or the bytes. */
  loadFile?: (
    context: HarnessModelInputContext & {part: HarnessFilePart}
  ) => Promise<string | Uint8Array | URL | undefined>;
  /**
   * The model output of a tool result the running turn recorded. Results of earlier turns never
   * pass through here, so files loaded for one turn are not sent again.
   */
  loadToolResult?: (
    context: HarnessModelInputContext & {part: HarnessToolResultPart}
  ) => Promise<ToolResultPart["output"] | undefined>;
  /**
   * The model output of a stored, successful tool result of any turn, used when the request does
   * not offer a tool whose `toModelOutput` describes it (the tool went away since). Return
   * undefined to send the stored output as JSON.
   */
  storedToolResult?: (context: {
    conversation: HarnessConversationDocument;
    part: HarnessToolResultPart;
  }) => ToolResultPart["output"] | undefined;
}

/** Durable work a harness instance retries from its runner's heartbeat (`addRecoverySweep`). */
export type HarnessRecoverySweep = () => Promise<unknown>;

export type HarnessTurnFinalizer = (
  context: HarnessTurnFinalizeContext
) => Promise<Record<string, unknown> | undefined>;

/** What a restore writer sees: the answered call a failed turn puts back. */
export interface HarnessAnswerRestoreContext {
  conversationId: mongoose.Types.ObjectId;
  /** The call the conversation waits on again, as it was before the answer. */
  pending: HarnessPendingToolCall;
  /** The transaction of the failed turn's outcome commit. */
  session: mongoose.ClientSession;
  /** The failed turn. */
  turnTaskId: mongoose.Types.ObjectId;
}

/**
 * Runs inside the commit of a turn that failed before any output after an answer to a client
 * call: the harness puts the call back on the conversation and removes the answer, and the
 * writer puts back what the host projected from them, so the same answer can be sent again.
 */
export type HarnessAnswerRestoreWriter = (context: HarnessAnswerRestoreContext) => Promise<void>;

/** What a turn abort handler sees: the aborted turn, before the abort commits. */
export interface HarnessTurnAbortContext {
  conversationId: string;
  reason: string;
  turnTaskId: string;
}

/**
 * Work every aborted agent turn does before its abort commits and frees the conversation, so a
 * queued turn that starts next sees it. It must be idempotent and safe to run concurrently with
 * itself: a forced abort (`forceAbort`) runs it while the abort it overtook may still be inside
 * the same handler, and waits on it for at most 2 seconds.
 */
export type HarnessTurnAbortHandler = (context: HarnessTurnAbortContext) => Promise<void>;

/** Per-turn conversation settings, written when the turn claims the conversation. */
export interface HarnessTurnSettings {
  /** The agent instructions this turn runs with. */
  instructions?: string;
  /** Model requests this turn (and every later one) may make: the agent's `maxSteps`. */
  maxSteps?: number;
  /**
   * The model this turn (and every later turn that names none) runs on: written to the
   * conversation's `agent.model.modelId` when the turn starts, so a queued turn never changes the
   * model of the turn running before it. The agent's provider is kept.
   */
  modelId?: string;
  /**
   * The turn runs on the caller's key: the conversation is marked `requiresApiKey` when this turn
   * starts, so a request that queues with a key never changes the turn running before it.
   */
  requiresApiKey?: boolean;
  /** Chat surface of the turn. */
  surface?: string;
  /** How the model may call tools on this turn and every later one: the agent's `toolChoice`. */
  toolChoice?: HarnessToolChoice;
}

export interface HarnessSubmitOptions {
  /**
   * Host writes that land with the submission's acceptance: in the transaction that starts its
   * turn, or the one that queues it. They are durable as soon as the submission is, and never
   * when it is refused (a lost claim, a closed conversation, a repeat).
   */
  acceptWrites?: (session: mongoose.ClientSession) => Promise<void>;
  /** Images and files that join the user message beside its text (`submit` only). */
  attachments?: HarnessFilePart[];
  content: string;
  /** Prompt versions the turn uses, recorded on its `ObsTrace.prompts`. */
  prompts?: HarnessPromptRef[];
  /** Idempotency key: a repeated submit returns the turn task it started. */
  requestId: string;
  /** Instructions and surface written to the conversation when this turn starts, never before. */
  settings?: HarnessTurnSettings;
  /** Fields written onto the turn's `ObsTrace`. */
  trace?: HarnessTraceOptions;
}

export interface HarnessAnswerClientToolOptions {
  /** Images and files that join the user message `content` adds. */
  attachments?: HarnessFilePart[];
  /** A user message recorded right after the answer, in the same new turn. */
  content?: string;
  /** Prompt versions the resumed turn uses, recorded on its `ObsTrace.prompts`. */
  prompts?: HarnessPromptRef[];
  /** Idempotency key: a repeated answer returns the turn task it started. */
  requestId: string;
  /** Instructions and surface written to the conversation when the resumed turn starts. */
  settings?: HarnessTurnSettings;
  /** Fields written onto the resumed turn's `ObsTrace`. */
  trace?: HarnessTraceOptions;
  /** The tool's result; for an approval tool `{approved: boolean, reason?: string}`. */
  result: unknown;
  /** Files kept beside the result for the answering turn's model-input loaders (see `HarnessToolResultPart.attachments`). */
  resultAttachments?: HarnessFilePart[];
  /**
   * Writes that settle what the consumed call stood for (a host's record of the ask), run in
   * the transaction that claims the call and starts the turn. Nothing the started turn writes can
   * exist yet, so a later call that reuses the provider's id is never settled by them.
   */
  startWrites?: (session: mongoose.ClientSession) => Promise<void>;
  toolCallId: string;
  /**
   * The turn that made the call. A provider can reuse a call id in a later turn, so an answer
   * that names its turn is refused (409) when the call waiting now is another turn's. `null`
   * names a call no turn made (one migrated from a legacy chat).
   */
  turnTaskId?: string | null;
}

export interface HarnessSendOptions extends HarnessSubmitOptions {
  /**
   * With `whenBusy: "queue"`, put the submission ahead of every queued one, so it is the next
   * turn to start (the prompt that interrupts the running turn). Default false: last in line.
   */
  queueFirst?: boolean;
  /**
   * With `whenBusy: "queue"`, record the running turn on the entry as the turn to stop, in the
   * commit that queues it (Send now). The caller still stops it; when the caller dies first, a
   * retry or recovery stops it from that record. Default false.
   */
  stopRunning?: boolean;
  /** What to do when a turn is already running. */
  whenBusy: HarnessWhenBusy;
}

/** How `send` handled a submission. */
export const HARNESS_SUBMIT_DISPOSITIONS = {
  /** Waiting for the active turn (and earlier queued submissions) to finish. */
  queued: "queued",
  /** Started a new turn. */
  started: "started",
  /** Joined the active turn; its next model request includes the message. */
  steered: "steered",
} as const;

export type HarnessSubmitDisposition =
  (typeof HARNESS_SUBMIT_DISPOSITIONS)[keyof typeof HARNESS_SUBMIT_DISPOSITIONS];

export interface HarnessSubmitResult {
  conversationId: string;
  disposition: HarnessSubmitDisposition;
  requestId: string;
  /**
   * A queued submission's turn that was running when it joined the queue, read by the write
   * that queued it: the turn it waits on, which Send now stops. Unset on a repeat.
   */
  queuedBehind?: string;
  /** The turn that runs (or ran) the message; unset while it is queued. */
  turnTaskId?: string;
}

// ---------------------------------------------------------------------------------------
// Documents (`defineDoc`)
// ---------------------------------------------------------------------------------------

/** Options of `defineDoc`. */
export interface HarnessDocDefinitionInput<T> {
  /** How a fork of the conversation starts this document. */
  fork: "asOf" | "current" | "fresh";
  /** `rewindable` keeps a version per write. */
  history: "latest" | "rewindable";
  /** The value before the first write. */
  initial: () => T;
  /** Unique within a harness registry. */
  kind: string;
  /** Checked on every write. */
  schema: z.ZodType<T>;
  /** What `scopeId` names: a conversation id or a task id. */
  scope: "conversation" | "task";
  /** Bump when `schema` changes shape; stored on each row. */
  version: number;
}

export interface HarnessDocDefinition<T = unknown> extends HarnessDocDefinitionInput<T> {
  entryKind: "doc";
}

/** Any document definition, whatever its value type. */
export interface AnyHarnessDocDefinition
  extends Omit<HarnessDocDefinition<never>, "initial" | "schema"> {
  initial: () => unknown;
  schema: z.ZodType<unknown>;
}

/** Read and stage writes for one document. */
export interface HarnessDocHandle<T> {
  /** The staged value, else the loaded one. Throws when neither is available. */
  get: () => T;
  set: (value: T) => void;
  update: (fn: (value: T) => T) => void;
}

/** `tx.doc` / `api.doc`: a handle for `(definition, scopeId)`. */
export type HarnessDocAccessor = <T>(
  definition: HarnessDocDefinition<T>,
  scopeId: string
) => HarnessDocHandle<T>;

/** Loads the committed value, then returns the handle. */
export type HarnessDocLoader = <T>(
  definition: HarnessDocDefinition<T>,
  scopeId: string
) => Promise<HarnessDocHandle<T>>;

/** Latest committed value outside a commit. */
export type HarnessDocReader = <T>(
  definition: HarnessDocDefinition<T>,
  scopeId: string
) => Promise<T>;

/** What a commit's `docs` callback receives. */
export interface HarnessDocsTransaction {
  doc: HarnessDocAccessor;
  load: HarnessDocLoader;
}

export type HarnessDocsWriter = (tx: HarnessDocsTransaction) => Promise<void> | void;

/** Stored document; unique per `(kind, scopeId)`. */
export interface HarnessDocDocument extends mongoose.Document<mongoose.Types.ObjectId> {
  created: Date;
  kind: string;
  /** Counts committed writes; a write based on a loaded value is fenced on it. Absent means 0. */
  revision?: number;
  scopeId: string;
  seq: number;
  updated: Date;
  value?: unknown;
  version: number;
}

export interface HarnessDocModel
  extends mongoose.Model<HarnessDocDocument>,
    FindExactlyOnePlugin<HarnessDocDocument>,
    FindOneOrNonePlugin<HarnessDocDocument> {}

/** One recorded value of a `history: "rewindable"` document. */
export interface HarnessDocVersionDocument extends mongoose.Document<mongoose.Types.ObjectId> {
  created: Date;
  kind: string;
  scopeId: string;
  seq: number;
  value?: unknown;
}

export type HarnessDocVersionModel = mongoose.Model<HarnessDocVersionDocument>;

// ---------------------------------------------------------------------------------------
// Event log (SSE source)
// ---------------------------------------------------------------------------------------

/** Every `HarnessEvent` type. Conversation streams and task streams carry different ones. */
/** The agent a GPT chat runs as; the harness registry must list it. */
export const GPT_CHAT_AGENT_NAME = "terreno.gpt.chat";

export const HARNESS_EVENT_TYPES = {
  /** Task stream: an approval was approved, rejected, or expired. */
  approvalDecided: "approval.decided",
  /** Task stream: `rt.approval` created a pending approval. */
  approvalRequested: "approval.requested",
  /** Conversation stream: a compaction boundary was committed to the transcript. */
  contextCompacted: "context.compacted",
  /** Conversation stream: a reset boundary was committed to the transcript. */
  contextReset: "context.reset",
  /** Conversation stream (the parent's): `fork` created a child conversation. */
  conversationForked: "conversation.forked",
  /** Conversation stream: coalesced model text while a request streams; expires. */
  delta: "delta",
  /** Stream of the document's scope: a `defineDoc` document was written. */
  docUpdated: "doc.updated",
  /** Conversation stream: a transcript message was committed. */
  messageCreated: "message.created",
  /** Conversation stream: `send` queued a message or added it to the active turn. */
  messageQueued: "message.queued",
  /** Task stream: text a phase sent with `rt.output`. */
  output: "output",
  /** Task stream: a task was created or committed a new status or phase. */
  taskStatus: "task.status",
  /** Conversation stream: a tool call's task ended. */
  toolFinished: "tool.finished",
  /** Conversation stream: a tool call's task was created. */
  toolStarted: "tool.started",
  /** Conversation stream: a turn task ended. */
  turnFinished: "turn.finished",
  /** Conversation stream: a turn task was created. */
  turnStarted: "turn.started",
} as const;

export type HarnessEventType = (typeof HARNESS_EVENT_TYPES)[keyof typeof HARNESS_EVENT_TYPES];

/** One entry of a conversation's or task tree's event log. */
export interface HarnessEventDocument extends mongoose.Document<mongoose.Types.ObjectId> {
  created: Date;
  /** Set on `delta` events only; Mongo deletes the row after it. */
  expiresAt?: Date;
  payload?: unknown;
  /** Position in the stream: strictly increasing from 1, unique per stream. */
  seq: number;
  /** Conversation id, or root task id for a task tree. */
  streamId: mongoose.Types.ObjectId;
  /** Task the event is about, when there is one. */
  taskId?: mongoose.Types.ObjectId;
  /** On task-stream events: the task and every task above it. */
  taskPath: mongoose.Types.ObjectId[];
  type: HarnessEventType;
}

export interface HarnessEventModel extends mongoose.Model<HarnessEventDocument> {}

/** Hands out a stream's event `seq`s. */
export interface HarnessEventStreamDocument extends mongoose.Document<mongoose.Types.ObjectId> {
  seq: number;
}

export interface HarnessEventStreamModel extends mongoose.Model<HarnessEventStreamDocument> {}

/** How a streaming model request is written to the event log. */
export interface HarnessStreamingOptions {
  /** Flush a delta once this many characters are buffered. Default 200. */
  deltaFlushChars?: number;
  /** Flush buffered text at least this often while a request streams. Default 250 ms. */
  deltaFlushInterval?: DurationLike;
  /** How long `delta` events are kept. Default 1 hour. */
  deltaTtl?: DurationLike;
}

// ---------------------------------------------------------------------------------------
// Approvals
// ---------------------------------------------------------------------------------------

/** Lifecycle of a `HarnessApproval`. */
export const HARNESS_APPROVAL_STATUSES = {
  approved: "approved",
  expired: "expired",
  pending: "pending",
  rejected: "rejected",
} as const;

export type HarnessApprovalStatus =
  (typeof HARNESS_APPROVAL_STATUSES)[keyof typeof HARNESS_APPROVAL_STATUSES];

/** A human decision requested by `rt.approval` (or a `beforeTool` hook's `api.approval`). */
export interface HarnessApprovalDocument extends mongoose.Document<mongoose.Types.ObjectId> {
  /** `<step>:<n>` of the wait call that requested it; unique per task. */
  callKey: string;
  created: Date;
  decidedAt?: Date;
  decidedBy?: mongoose.Types.ObjectId;
  /** `name@version:key` of the requesting task definition and approval key. */
  definitionKey: string;
  /** Inbox event the decision sends to the task. */
  event: string;
  expiresAt?: Date;
  /** Extension whose `approvals` hold the approvers (hook approvals only). */
  extension?: string;
  /** Approval key; selects the approvers policy. */
  key: string;
  payload?: unknown;
  /** Hash of the key and payload it was requested with; a request that differs is not covered. */
  payloadHash?: string;
  reason?: string;
  rootTaskId: mongoose.Types.ObjectId;
  status: HarnessApprovalStatus;
  summary?: string;
  taskId: mongoose.Types.ObjectId;
  title: string;
  traceId: mongoose.Types.ObjectId;
  updated: Date;
}

export interface HarnessApprovalModel
  extends mongoose.Model<HarnessApprovalDocument>,
    FindExactlyOnePlugin<HarnessApprovalDocument>,
    FindOneOrNonePlugin<HarnessApprovalDocument> {}

/**
 * One approver check, in the `@terreno/api` permission shape: `(method, user, approval)`.
 * `method` is `list`, `read`, or `update` (approve / reject). Every check of a policy must
 * pass (AND), like modelRouter permissions.
 */
export type HarnessApprover = PermissionMethod<HarnessApprovalDocument>;

/** Who may decide one approval key. An empty `approvers` list means nobody (over HTTP). */
export interface HarnessApprovalPolicy {
  approvers: ReadonlyArray<HarnessApprover>;
}

/** Options for `rt.approval` / `api.approval`. */
export interface HarnessApprovalOptions {
  /**
   * What the decision covers (JSON the caller controls, such as a tool call's arguments).
   * The approval stores a hash of its key and `bind`; a replay that asks the same call again
   * with a different `bind` gets `approved: false`. Default: the key alone. `payload` is never
   * compared, so it may hold a timestamp or a random id (D49).
   */
  bind?: unknown;
  /**
   * Called once, after the approval is first stored, with the stored document (send an
   * email or push with `@terreno/comms`). Best-effort: a throw is logged and ignored, and a
   * crash right after the commit skips it.
   */
  notify?: (approval: HarnessApprovalDocument) => Promise<void> | void;
  /** What the approver reviews (JSON), stored once when the approval is first requested. */
  payload?: unknown;
  /** Short explanation shown under the title. */
  summary?: string;
  /** Expire the approval when nobody decides within this long. Must be positive. */
  timeout?: DurationLike;
  title: string;
}

/** What `rt.approval` returns. */
export interface HarnessApprovalResult {
  approvalId: string;
  approved: boolean;
  /** ISO time of the decision; unset when expired. */
  decidedAt?: string;
  /** User id of the decider; unset when expired or decided without a user. */
  decidedBy?: string;
  /** True when `timeout` passed before a decision. */
  expired?: boolean;
  reason?: string;
}

export type HarnessApprovalRequest = (
  key: string,
  options: HarnessApprovalOptions
) => Promise<HarnessApprovalResult>;

/** Options for `harness.decideApproval`. */
export interface HarnessDecideApprovalOptions {
  approved: boolean;
  /** Why; recorded on the approval and its span. */
  reason?: string;
  /** Who decided; recorded as `decidedBy`. */
  userId?: mongoose.Types.ObjectId | string;
}
