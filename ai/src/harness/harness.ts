import type {RESTMethod, User} from "@terreno/api";
import type {LanguageModel} from "ai";
import {DateTime, Duration, type DurationLike} from "luxon";
import mongoose from "mongoose";
import {getObservabilityApp} from "../observability/observabilityAppRegistry";
import type {ModelPrice} from "../observability/types";
import {logFailureRef, publicDetail, trustModelIdsForLogs} from "../service/safeLog";
import type {
  HarnessAbortOptions,
  HarnessAgentDefinition,
  HarnessAnswerRestoreWriter,
  HarnessApiKeySource,
  HarnessApprovalDocument,
  HarnessCommitWriter,
  HarnessConversationToolSource,
  HarnessCreateTaskOptions,
  HarnessDecideApprovalOptions,
  HarnessDocDefinition,
  HarnessExtensionDefinition,
  HarnessInboxEventDocument,
  HarnessLeaseSettings,
  HarnessModelInputLoader,
  HarnessModelRef,
  HarnessModelResolver,
  HarnessModelResolverContext,
  HarnessRecoverySweep,
  HarnessResolveInterruptedOptions,
  HarnessRunner,
  HarnessSendEventOptions,
  HarnessStreamingOptions,
  HarnessTaskDefinition,
  HarnessTaskDocument,
  HarnessTestHooks,
  HarnessTurnAbortHandler,
  HarnessTurnFinalizer,
} from "../types/harness";
import {
  HARNESS_RESOLVE_ACTIONS,
  HARNESS_TASK_STATUSES,
  HARNESS_TERMINAL_STATUSES,
} from "../types/harness";
import type {ObsSpanModel, ObsTraceModel} from "../types/observability";
import {type AgentTasks, createAgentTasks} from "./agentLoop";
import {
  type ApprovalRegistry,
  decideApprovalRecords,
  HARNESS_RESERVED_EVENT_PREFIX,
  listApprovableApprovals,
  userMayApprove,
} from "./approvals";
import {commitResolution, createTaskRecords, type HarnessModels} from "./commit";
import {
  type ConversationContext,
  conversationAgentSnapshot,
  HarnessConversationHandle,
} from "./conversation";
import {extensionName} from "./defineAgent";
import {taskDefinitionKey} from "./defineTask";
import {
  createDocReader,
  type HarnessDocRegistry,
  listDocHistory,
  rewindDocument,
} from "./documents";
import {harnessError} from "./errors";
import {resolveStreamingOptions} from "./events";
import type {ExecutionEnv} from "./executionEnv";
import {historySearch} from "./historySearch";
import {acquireOwnerLease, releaseOwnerLease} from "./leases";
import {registerHarnessApproval} from "./models/harnessApproval";
import {registerHarnessConversation} from "./models/harnessConversation";
import {registerHarnessDoc} from "./models/harnessDoc";
import {registerHarnessDocVersion} from "./models/harnessDocVersion";
import {registerHarnessEvent, registerHarnessEventStream} from "./models/harnessEvent";
import {registerHarnessInboxEvent} from "./models/harnessInboxEvent";
import {registerHarnessMemo} from "./models/harnessMemo";
import {registerHarnessMessage} from "./models/harnessMessage";
import {registerHarnessOwner} from "./models/harnessOwner";
import {registerHarnessTask} from "./models/harnessTask";
import {
  abortTaskTree,
  forceAbortTask,
  type HarnessEngine,
  settleTaskOwner,
  sweepQueuedConversations,
} from "./ownership";
import {
  type AnyHarnessTaskDefinition,
  assertInFlightVersionsRegistered,
  buildTaskRegistry,
  type HarnessRegistryEntry,
  splitRegistry,
} from "./registry";
import {InProcessRunner} from "./runners/inProcessRunner";
import {
  claimNextTask,
  claimTaskById,
  listRunnableTasks,
  recoverExpiredTasks,
  runClaimedTask,
} from "./runtime";
import {sendEventRecords} from "./waits";

export type {
  AnyHarnessToolDefinition,
  HarnessAbortOptions,
  HarnessAbortRuntime,
  HarnessAgentDefinition,
  HarnessAgentDefinitionInput,
  HarnessAnswerRestoreContext,
  HarnessAnswerRestoreWriter,
  HarnessApprovalDocument,
  HarnessApprovalOptions,
  HarnessApprovalPolicy,
  HarnessApprovalRequest,
  HarnessApprovalResult,
  HarnessApprovalStatus,
  HarnessApprover,
  HarnessBeforeToolResult,
  HarnessChildOutcome,
  HarnessChildTaskOptions,
  HarnessCommit,
  HarnessCommitWriter,
  HarnessConversationAgent,
  HarnessConversationDocument,
  HarnessConversationStatus,
  HarnessConversationToolScope,
  HarnessConversationToolSource,
  HarnessCreateTaskOptions,
  HarnessDecideApprovalOptions,
  HarnessEventDocument,
  HarnessEventType,
  HarnessExtensionDefinition,
  HarnessExtensionDefinitionInput,
  HarnessHook,
  HarnessHookApi,
  HarnessHookHandlers,
  HarnessHookKind,
  HarnessInboxEventDocument,
  HarnessInterruptAction,
  HarnessLeaseSettings,
  HarnessMemo,
  HarnessMemoDocument,
  HarnessMessageDocument,
  HarnessMessagePart,
  HarnessMessageRole,
  HarnessModelInputContext,
  HarnessModelInputLoader,
  HarnessModelRef,
  HarnessModelRequest,
  HarnessModelResolver,
  HarnessOutcome,
  HarnessPhaseCommit,
  HarnessPhaseDefinition,
  HarnessRecoverySweep,
  HarnessReplayPolicy,
  HarnessResolveAction,
  HarnessResolveInterruptedOptions,
  HarnessRetryPolicy,
  HarnessRunAgentOptions,
  HarnessRunnableTask,
  HarnessRunner,
  HarnessRunnerContext,
  HarnessRunTaskOptions,
  HarnessSection,
  HarnessSectionInput,
  HarnessSendEventOptions,
  HarnessSendOptions,
  HarnessStreamingOptions,
  HarnessSubmitDisposition,
  HarnessSubmitOptions,
  HarnessSubmitResult,
  HarnessSystemPromptPart,
  HarnessTaskDefinition,
  HarnessTaskDefinitionInput,
  HarnessTaskDocument,
  HarnessTaskRuntime,
  HarnessTaskSpanKind,
  HarnessTaskStatus,
  HarnessTaskView,
  HarnessTerminalCommit,
  HarnessTestHooks,
  HarnessTextPart,
  HarnessToolApi,
  HarnessToolCall,
  HarnessToolCallPart,
  HarnessToolDefinition,
  HarnessToolDefinitionInput,
  HarnessToolHookApi,
  HarnessToolResultPart,
  HarnessToolWrap,
  HarnessTurnAbortContext,
  HarnessTurnAbortHandler,
  HarnessTurnFinalizeContext,
  HarnessTurnFinalizer,
  HarnessTurnOutcomeWrite,
  HarnessTurnResult,
  HarnessWaitCall,
  HarnessWaitForOptions,
  HarnessWaitForTasksOptions,
  HarnessWaiting,
  HarnessWaitKind,
  HarnessWaitPolicy,
  HarnessWaitResolution,
  HarnessWhenBusy,
} from "../types/harness";
export {
  HARNESS_AGENT_DEFAULT_MAX_STEPS,
  HARNESS_API_KEY_MISSING_ERROR,
  HARNESS_APPROVAL_STATUSES,
  HARNESS_CONVERSATION_STATUSES,
  HARNESS_EVENT_TYPES,
  HARNESS_HOOK_KINDS,
  HARNESS_INTERRUPT_ACTIONS,
  HARNESS_MESSAGE_ROLES,
  HARNESS_MODEL_RETRY_DEFAULTS,
  HARNESS_RESOLVE_ACTIONS,
  HARNESS_RETRY_DEFAULTS,
  HARNESS_SUBMIT_DISPOSITIONS,
  HARNESS_TASK_STATUSES,
  HARNESS_WAIT_KINDS,
  HARNESS_WAIT_POLICIES,
  HARNESS_WAIT_RESOLUTIONS,
  HARNESS_WHEN_BUSY,
} from "../types/harness";
export {
  AI_HARNESS_GROUP,
  HARNESS_APPROVALS_SCREEN,
  HARNESS_RUNS_SCREEN,
  harnessAdminScreens,
} from "./adminScreens";
export {
  AGENT_TOOL_TASK_NAME,
  AGENT_TURN_TASK_NAME,
  COMPACTION_TASK_NAME,
} from "./agentTaskNames";
export {
  type ApprovalGateOptions,
  approvalGate,
  approvalTaskInput,
  HARNESS_DEFAULT_APPROVERS,
  HarnessApprovalConflictError,
} from "./approvals";
export {HarnessCommitConflictError} from "./commit";
export {estimateContextTokens} from "./contextBudget";
export {
  HarnessConversationBusyError,
  HarnessConversationHandle,
  HarnessConversationOwnedError,
} from "./conversation";
export {defineAgent} from "./defineAgent";
export {defineTask} from "./defineTask";
export {defineTool, toolControl} from "./defineTool";
export {HarnessDefinitionError} from "./definitionError";
export {defineDoc} from "./documents";
export {HARNESS_ERRORS, type HarnessErrorKind, type HarnessErrorKindName} from "./errors";
export type {
  ExecutionEnv,
  ExecutionEnvCallOptions,
  ExecutionEnvExecOptions,
  ExecutionEnvExecResult,
} from "./executionEnv";
export {
  defineExtension,
  HarnessExtensionError,
  hook,
  section,
  wrapTool,
} from "./extensions";
export {HarnessApp, type HarnessAppOptions} from "./harnessApp";
export {historySearch} from "./historySearch";
export {
  HarnessModelCallError,
  isRetryableModelError,
  type ModelCallAttempt,
} from "./modelCall";
export type {AnyHarnessTaskDefinition, HarnessRegistryEntry} from "./registry";
export {
  IN_PROCESS_RUNNER_ROLES,
  InProcessRunner,
  type InProcessRunnerOptions,
  type InProcessRunnerRole,
} from "./runners/inProcessRunner";
export {HarnessSubagentError} from "./subagent";

export interface HarnessOpenOptions {
  /**
   * Run inside every commit that inserts conversation messages (user, assistant and tool
   * rows, boundaries), in that commit's transaction. A throw aborts the whole commit. Used
   * to keep a projection (such as a chat history) in step with the transcript.
   */
  commitWriters?: ReadonlyArray<HarnessCommitWriter>;
  /** Handed to phases as `rt.env` and to tools as `api.env` (interface only in Phase 1). */
  env?: ExecutionEnv;
  /**
   * Turns an agent's `{provider, modelId}` into a Vercel AI SDK `LanguageModel`. Required
   * when the registry lists an agent.
   */
  models?: HarnessModelResolver;
  /**
   * Per-model token prices for LLM span `usage.costUsd`. Defaults to the registered
   * `ObservabilityApp`'s `priceMap`.
   */
  priceMap?: Record<string, ModelPrice>;
  /**
   * Every task definition (and version) this process may create or resume, every agent
   * (`defineAgent`) its conversations may use, and every extension (`defineExtension`)
   * those agents and conversations name.
   */
  registry: ReadonlyArray<HarnessRegistryEntry>;
  /** Defaults to a new `InProcessRunner`. */
  runner?: HarnessRunner;
  /** How streamed model text is coalesced into `delta` events. */
  streaming?: HarnessStreamingOptions;
  /** Test-only seams; never set in production code. */
  testHooks?: HarnessTestHooks;
}

export interface HarnessWaitOptions {
  pollInterval?: DurationLike;
  timeout?: DurationLike;
}

/** How often an idle owner looks for queued submissions stranded by a crash. */
const QUEUE_SWEEP_INTERVAL = Duration.fromObject({seconds: 1});

const assertReplicaSet = async (): Promise<void> => {
  const db = mongoose.connection.db;
  if (!db) {
    throw harnessError({
      detail: publicDetail("Harness.open requires a connected mongoose default connection"),
      kind: "configInvalid",
    });
  }
  const hello = await db.command({hello: 1});
  // Replica set members report setName; mongos ("isdbgrid") also supports transactions.
  const isReplicaSet = typeof hello.setName === "string" && hello.setName.length > 0;
  if (!isReplicaSet && hello.msg !== "isdbgrid") {
    throw harnessError({
      detail: publicDetail(
        "Harness.open requires a MongoDB replica set: checkpoints and audit spans commit in one transaction"
      ),
      kind: "replicaSetRequired",
    });
  }
};

const resolveObservabilityModels = (): {span: ObsSpanModel; trace: ObsTraceModel} => {
  const span = mongoose.models.ObsSpan as ObsSpanModel | undefined;
  const trace = mongoose.models.ObsTrace as ObsTraceModel | undefined;
  if (!span || !trace) {
    throw harnessError({
      detail: publicDetail(
        "Harness.open requires the local observability plugin: call createLocalObservabilityPlugin() (or register ObservabilityApp with it) before opening the harness"
      ),
      kind: "configInvalid",
    });
  }
  return {span, trace};
};

/**
 * Durable task engine. Owns the registry and Mongo storage; a pluggable runner decides
 * who executes runnable tasks.
 */
export class Harness {
  private readonly agents: Map<string, HarnessAgentDefinition>;
  private readonly conversationTools: HarnessConversationToolSource[];
  private readonly agentTasks: AgentTasks;
  private readonly definitions: Map<string, HarnessTaskDefinition>;
  private readonly engine: HarnessEngine;
  private readonly extensions: Map<string, HarnessExtensionDefinition>;
  private isStarted = false;
  private nextQueueSweepAt = DateTime.fromMillis(0);
  private readonly docs: HarnessDocRegistry;
  private readonly apiKeySources: HarnessApiKeySource[];
  private readonly modelInputLoaders: HarnessModelInputLoader[];
  private readonly models: HarnessModels;
  private readonly modelResolver: HarnessModelResolver | undefined;
  private readonly runner: HarnessRunner;
  private readonly testHooks: HarnessTestHooks | undefined;
  private readonly turnAbortHandlers: HarnessTurnAbortHandler[];
  private readonly answerRestoreWriters: HarnessAnswerRestoreWriter[];
  private readonly turnFinalizers: HarnessTurnFinalizer[];
  /** Sweeps run detached after each recovery of expired leases (`addRecoverySweep`). */
  private readonly recoverySweeps: HarnessRecoverySweep[] = [];
  /** Recovery sweeps still running, so `stop` waits for them. */
  private readonly sweepsInFlight = new Set<Promise<void>>();

  private constructor({
    agents,
    answerRestoreWriters,
    agentTasks,
    apiKeySources,
    conversationTools,
    definitions,
    docs,
    env,
    extensions,
    modelInputLoaders,
    modelResolver,
    models,
    runner,
    testHooks,
    turnAbortHandlers,
    turnFinalizers,
  }: {
    agents: Map<string, HarnessAgentDefinition>;
    answerRestoreWriters: HarnessAnswerRestoreWriter[];
    agentTasks: AgentTasks;
    apiKeySources: HarnessApiKeySource[];
    conversationTools: HarnessConversationToolSource[];
    definitions: Map<string, HarnessTaskDefinition>;
    docs: HarnessDocRegistry;
    env?: ExecutionEnv;
    extensions: Map<string, HarnessExtensionDefinition>;
    modelInputLoaders: HarnessModelInputLoader[];
    modelResolver?: HarnessModelResolver;
    models: HarnessModels;
    runner: HarnessRunner;
    testHooks?: HarnessTestHooks;
    turnAbortHandlers: HarnessTurnAbortHandler[];
    turnFinalizers: HarnessTurnFinalizer[];
  }) {
    this.agents = agents;
    // Models the registry names are the server's own, so a log line may name them.
    trustModelIdsForLogs(
      [...agents.values()].flatMap((agent) => [
        agent.model.modelId,
        ...(agent.fallbackModels ?? []).map((model) => model.modelId),
        agent.context?.compactionModel?.modelId,
      ])
    );
    this.agentTasks = agentTasks;
    this.apiKeySources = apiKeySources;
    this.conversationTools = conversationTools;
    this.definitions = definitions;
    this.docs = docs;
    this.extensions = extensions;
    this.modelInputLoaders = modelInputLoaders;
    this.modelResolver = modelResolver;
    this.models = models;
    this.runner = runner;
    this.testHooks = testHooks;
    this.turnAbortHandlers = turnAbortHandlers;
    this.answerRestoreWriters = answerRestoreWriters;
    this.turnFinalizers = turnFinalizers;
    this.engine = {
      agents,
      controllers: new Map(),
      definitions,
      docs,
      env,
      extensions,
      models,
      testHooks,
      // The same array `addTurnAbortHandler` adds to, so a forced abort sees later handlers.
      turnAbortHandlers,
      wake: () => runner.wake(),
    };
  }

  /**
   * Validate the environment and build a harness. Throws when the local observability
   * models are missing or the connection is not a replica set.
   */
  static async open(options: HarnessOpenOptions): Promise<Harness> {
    const {span, trace} = resolveObservabilityModels();
    await assertReplicaSet();
    const {agents, docs, extensions, tasks} = splitRegistry([
      ...(options.registry.some(
        (entry) =>
          entry.kind === "extension" && "name" in entry && entry.name === historySearch.name
      )
        ? []
        : [historySearch]),
      ...options.registry,
    ]);
    if (agents.size > 0 && !options.models) {
      throw harnessError({
        detail: publicDetail(
          "Harness.open: the registry lists agents; pass `models` to resolve them"
        ),
        kind: "configInvalid",
      });
    }
    const models: HarnessModels = {
      approval: registerHarnessApproval(),
      commitWriters: options.commitWriters,
      conversation: registerHarnessConversation(),
      doc: registerHarnessDoc(),
      docVersion: registerHarnessDocVersion(),
      event: registerHarnessEvent(),
      eventStream: registerHarnessEventStream(),
      inbox: registerHarnessInboxEvent(),
      memo: registerHarnessMemo(),
      message: registerHarnessMessage(),
      owner: registerHarnessOwner(),
      span,
      task: registerHarnessTask(),
      trace,
    };
    const conversationTools: HarnessConversationToolSource[] = [];
    const turnAbortHandlers: HarnessTurnAbortHandler[] = [];
    const answerRestoreWriters: HarnessAnswerRestoreWriter[] = [];
    const turnFinalizers: HarnessTurnFinalizer[] = [];
    const modelInputLoaders: HarnessModelInputLoader[] = [];
    const apiKeySources: HarnessApiKeySource[] = [];
    const agentTasks = createAgentTasks({
      agents,
      answerRestoreWriters,
      apiKeySources,
      conversationTools,
      docs,
      extensions,
      modelInputLoaders,
      models,
      priceMap: () => options.priceMap ?? getObservabilityApp()?.priceMap,
      random: options.testHooks?.random,
      resolveModel: options.models,
      streaming: resolveStreamingOptions(options.streaming),
      turnAbortHandlers,
      turnFinalizers,
    });
    // The built-in agent tasks are always registered, so in-flight turns resume anywhere.
    const definitions = buildTaskRegistry([
      ...tasks,
      agentTasks.turn as unknown as AnyHarnessTaskDefinition,
      agentTasks.compact as unknown as AnyHarnessTaskDefinition,
      agentTasks.tool as unknown as AnyHarnessTaskDefinition,
    ]);
    // Transactions cannot create collections or indexes on every server version.
    const {commitWriters: _commitWriters, ...modelsToInit} = models;
    await Promise.all(Object.values(modelsToInit).map((model) => model.init()));
    return new Harness({
      agents,
      agentTasks,
      answerRestoreWriters,
      apiKeySources,
      conversationTools,
      definitions,
      docs,
      env: options.env,
      extensions,
      modelInputLoaders,
      modelResolver: options.models,
      models,
      runner: options.runner ?? new InProcessRunner(),
      testHooks: options.testHooks,
      turnAbortHandlers,
      turnFinalizers,
    });
  }

  /**
   * Begin executing runnable tasks. First throws, claiming nothing, when any non-terminal
   * task is pinned to a `name@version` missing from the registry. The runner recovers
   * tasks whose lease expired once it owns execution (immediately, or on takeover when
   * another owner holds the lease).
   */
  async start(): Promise<void> {
    if (this.isStarted) {
      throw harnessError({
        detail: publicDetail("Harness is already started"),
        kind: "alreadyStarted",
      });
    }
    // Claimed before the first await so overlapping start() calls cannot both start the runner.
    this.isStarted = true;
    const {definitions, engine, models, testHooks} = this;
    try {
      await assertInFlightVersionsRegistered({definitions, models});
    } catch (error: unknown) {
      this.isStarted = false;
      throw error;
    }
    await this.runner.start({
      acquireOwnerLease: (lease) => acquireOwnerLease({lease, models, testHooks}),
      claimNext: (lease) => this.claimNextOrSweep(lease),
      claimTask: (taskId, lease) => claimTaskById({definitions, lease, models, taskId}),
      listRunnable: (limit) => listRunnableTasks({definitions, limit, models}),
      recoverExpired: async () => {
        // The sweeps start even when recovery throws, so a failing recovery never disables the
        // abandoned-delete sweep (R24 pregate N3).
        try {
          return await recoverExpiredTasks(engine);
        } finally {
          this.runRecoverySweeps();
        }
      },
      releaseOwnerLease: (lease) => releaseOwnerLease({lease, models}),
      runTask: (task, lease, options) =>
        runClaimedTask({engine, lease, maxPhases: options?.maxPhases, task}),
    });
  }

  /**
   * Claim the next runnable task. When there is none, at most once per
   * `QUEUE_SWEEP_INTERVAL`, start queued submissions stranded on idle conversations (a
   * process died between a turn's end and starting the next queued turn) and claim again.
   */
  private async claimNextOrSweep(lease: HarnessLeaseSettings): Promise<HarnessTaskDocument | null> {
    const {definitions, engine, models} = this;
    const task = await claimNextTask({definitions, lease, models});
    if (task || DateTime.now() < this.nextQueueSweepAt) {
      return task;
    }
    this.nextQueueSweepAt = DateTime.now().plus(QUEUE_SWEEP_INTERVAL);
    if ((await sweepQueuedConversations(engine)) === 0) {
      return null;
    }
    return claimNextTask({definitions, lease, models});
  }

  /**
   * Start every recovery sweep that is not still running from an earlier heartbeat, detached: a
   * slow sweep never delays the runner, and a failing one is logged by ref.
   */
  private runRecoverySweeps(): void {
    if (this.sweepsInFlight.size > 0) {
      return;
    }
    for (const sweep of this.recoverySweeps) {
      const run: Promise<void> = Promise.resolve()
        .then(sweep)
        .then(
          () => undefined,
          (error: unknown) => {
            logFailureRef({error, level: "warn", message: "A harness recovery sweep failed"});
          }
        )
        .finally(() => {
          this.sweepsInFlight.delete(run);
        });
      this.sweepsInFlight.add(run);
    }
  }

  /** Stop claiming work and wait for every phase and recovery sweep in flight to settle. */
  async stop(): Promise<void> {
    if (!this.isStarted) {
      return;
    }
    await this.runner.stop();
    await Promise.allSettled([...this.sweepsInFlight]);
    this.isStarted = false;
  }

  /**
   * Create a root task pinned to `definition`'s `name@version`. With `requestId`, a
   * repeated call returns the task created first.
   */
  async createTask<In, State, Out>(
    definition: HarnessTaskDefinition<In, State, Out>,
    input: In,
    options: HarnessCreateTaskOptions = {}
  ): Promise<HarnessTaskDocument> {
    const registered = this.definitions.get(definition.key);
    if (!registered) {
      throw harnessError({
        detail: `${definition.key} is not in this harness registry`,
        kind: "notRegistered",
      });
    }
    const task = await createTaskRecords({
      definition: registered,
      input,
      models: this.models,
      options,
    });
    this.runner.wake();
    return task;
  }

  /**
   * Abort a task and every non-terminal task it owns, deepest first. Each task's running
   * phase (in this process, or elsewhere within one heartbeat) sees `rt.signal` abort; its
   * `abort` handler runs; then it is committed `aborted` with an `abort` audit span. A
   * failing handler is recorded on that span and the abort proceeds. Throws when `reason`
   * is blank or the task is already terminal.
   */
  async abort(
    taskId: mongoose.Types.ObjectId | string,
    options: HarnessAbortOptions
  ): Promise<HarnessTaskDocument> {
    if (typeof options?.reason !== "string" || !options.reason.trim()) {
      throw harnessError({detail: publicDetail("abort requires a reason"), kind: "invalidRequest"});
    }
    const task = await this.models.task.findExactlyOne({_id: taskId});
    if (HARNESS_TERMINAL_STATUSES.has(task.status)) {
      throw harnessError({
        detail: `Task ${taskId} is already ${task.status}`,
        kind: "taskTerminal",
      });
    }
    return abortTaskTree({
      engine: this.engine,
      reason: options.reason,
      top: task,
      userId: options.userId === undefined ? undefined : String(options.userId),
    });
  }

  /**
   * End a task whose `abort` has not returned (a task or a descendant whose abort handler does
   * not finish): commit it `aborted` now and free its conversation, so a queued turn can start.
   * Only for a task whose abort was requested. For an agent turn, its unanswered tool calls are
   * marked aborted first, as its abort handler does, and the host's turn abort handlers run for
   * at most 2 seconds (so the chat records the stopped reply); a descendant's abort handler does
   * not run. The abort still in flight finds the
   * task terminal and commits nothing. Returns the task; one that already ended is returned as
   * it is.
   */
  async forceAbort(
    taskId: mongoose.Types.ObjectId | string,
    options: HarnessAbortOptions
  ): Promise<HarnessTaskDocument | null> {
    if (typeof options?.reason !== "string" || !options.reason.trim()) {
      throw harnessError({
        detail: publicDetail("forceAbort requires a reason"),
        kind: "invalidRequest",
      });
    }
    return forceAbortTask({
      engine: this.engine,
      reason: options.reason,
      taskId,
      userId: options.userId === undefined ? undefined : String(options.userId),
    });
  }

  /**
   * Send `event` with `payload` to a task. The event is stored durably first, so it is
   * never lost: a task already waiting on `event` (`rt.waitFor`) goes back to `pending`
   * and its `waitFor` returns `payload`; otherwise the event stays buffered until a
   * `rt.waitFor(event)` takes it. Works while no runner is up. Delivery is FIFO per event
   * name. With `requestId` (unique per task), a repeated send returns the event sent
   * first. Throws when the task is terminal or `event` is blank.
   */
  async sendEvent(
    taskId: mongoose.Types.ObjectId | string,
    event: string,
    payload?: unknown,
    options: HarnessSendEventOptions = {}
  ): Promise<HarnessInboxEventDocument> {
    if (typeof event !== "string" || !event.trim()) {
      throw harnessError({
        detail: publicDetail("sendEvent requires an event name"),
        kind: "invalidRequest",
      });
    }
    if (event.startsWith(HARNESS_RESERVED_EVENT_PREFIX)) {
      throw harnessError({
        detail: `sendEvent: event names starting with "${HARNESS_RESERVED_EVENT_PREFIX}" are reserved for the harness (approval decisions use decideApproval)`,
        kind: "invalidRequest",
      });
    }
    const sent = await sendEventRecords({
      event,
      models: this.models,
      payload,
      requestId: options.requestId,
      taskId,
    });
    if (sent.isWoken) {
      this.runner.wake();
    }
    return sent.event;
  }

  /**
   * Approve or reject a pending approval as `userId`, without checking approvers (the
   * `HarnessApp` routes check them first). In one transaction: the approval's status,
   * `decidedBy`, `decidedAt`, `reason`; the event that wakes the waiting `rt.approval`;
   * and the `approval:<key>` audit span. Throws `HarnessApprovalConflictError` when it is
   * already decided or expired, or its task ended.
   */
  async decideApproval(
    approvalId: mongoose.Types.ObjectId | string,
    options: HarnessDecideApprovalOptions
  ): Promise<HarnessApprovalDocument> {
    if (typeof options?.approved !== "boolean") {
      throw harnessError({
        detail: publicDetail("decideApproval requires approved: true or false"),
        kind: "invalidRequest",
      });
    }
    if (!options.approved && !options.reason?.trim()) {
      throw harnessError({
        detail: publicDetail("decideApproval: a rejection requires a reason"),
        kind: "invalidRequest",
      });
    }
    const {approval, isWoken} = await decideApprovalRecords({
      approvalId,
      models: this.models,
      options,
    });
    if (isWoken) {
      this.runner.wake();
    }
    return approval;
  }

  /**
   * Whether `user` passes every approver of `approval` (its definition's or extension's
   * `approvals[key]`, default `[Permissions.IsAdmin]`), called with `method`. False when
   * this registry lacks the approval's `name@version` or extension.
   */
  async mayApprove({
    approval,
    method = "update",
    user,
  }: {
    approval: HarnessApprovalDocument;
    method?: RESTMethod;
    user?: User;
  }): Promise<boolean> {
    return userMayApprove({approval, method, registry: this.approvalRegistry(), user});
  }

  /** Pending, unexpired approvals of live tasks that `user` may approve, oldest first. */
  async approvableApprovals({user}: {user?: User}): Promise<HarnessApprovalDocument[]> {
    return listApprovableApprovals({models: this.models, registry: this.approvalRegistry(), user});
  }

  private approvalRegistry(): ApprovalRegistry {
    return {definitions: this.definitions, extensions: this.extensions};
  }

  /**
   * Decide what happens to an `interrupted` task: `retry` re-queues the same phase,
   * `abort` runs its abort handler (after aborting every task it owns) and ends it
   * `aborted`, `complete` ends it `completed` with `result`. The decision and its reason
   * are audited in a `resolveInterrupted` span. Throws when the task is not
   * `interrupted` or `reason` is empty.
   */
  async resolveInterrupted(
    taskId: mongoose.Types.ObjectId | string,
    options: HarnessResolveInterruptedOptions
  ): Promise<HarnessTaskDocument> {
    if (!Object.values(HARNESS_RESOLVE_ACTIONS).includes(options.action)) {
      throw harnessError({
        detail: `resolveInterrupted action must be one of ${Object.values(HARNESS_RESOLVE_ACTIONS).join(", ")}`,
        kind: "invalidRequest",
      });
    }
    if (typeof options.reason !== "string" || !options.reason.trim()) {
      throw harnessError({
        detail: publicDetail("resolveInterrupted requires a reason"),
        kind: "invalidRequest",
      });
    }
    const task = await this.models.task.findExactlyOne({_id: taskId});
    if (task.status !== HARNESS_TASK_STATUSES.interrupted) {
      throw harnessError({
        detail: `Task ${taskId} is ${task.status}, not interrupted`,
        kind: "taskNotInterrupted",
      });
    }
    if (options.action === HARNESS_RESOLVE_ACTIONS.retry && task.abortRequested?.at) {
      throw harnessError({
        detail: `Task ${taskId} is being aborted; resolve it with abort, not retry`,
        kind: "taskAborting",
      });
    }
    if (
      options.action === HARNESS_RESOLVE_ACTIONS.retry &&
      !this.definitions.has(taskDefinitionKey(task))
    ) {
      throw harnessError({
        detail: `${taskDefinitionKey(task)} is not in this harness registry; register it before retrying`,
        kind: "notRegistered",
      });
    }
    const decidedBy = options.userId === undefined ? undefined : String(options.userId);
    if (options.action === HARNESS_RESOLVE_ACTIONS.abort) {
      return abortTaskTree({
        engine: this.engine,
        override: {
          error: `Aborted after interruption: ${options.reason}`,
          filter: {phase: task.phase, status: HARNESS_TASK_STATUSES.interrupted},
          output: {action: options.action, decidedBy, phase: task.phase, reason: options.reason},
          spanName: "resolveInterrupted",
        },
        reason: options.reason,
        top: task,
        userId: decidedBy,
      });
    }
    const resolved = await commitResolution({
      models: this.models,
      options: {...options, action: options.action},
      task,
      testHooks: this.testHooks,
    });
    if (options.action === HARNESS_RESOLVE_ACTIONS.retry) {
      this.runner.wake();
    } else {
      await settleTaskOwner({engine: this.engine, task: resolved});
    }
    return resolved;
  }

  /**
   * Start a conversation with a registered agent. Its config (model, instructions,
   * extension names, the tool names they resolve to, fallbacks, `maxSteps`) is
   * snapshotted onto the conversation. `extensions` replaces the agent's extension list
   * for this conversation; each must be registered.
   */
  async createConversation({
    agent,
    extensions,
    historyId,
    model,
    uiBlocks,
    userId,
  }: {
    agent: HarnessAgentDefinition;
    extensions?: ReadonlyArray<HarnessExtensionDefinition | string>;
    /** The `GptHistory` that projects the conversation, stored for tool sources. */
    historyId?: mongoose.Types.ObjectId;
    /** Replaces the agent's model in this conversation's snapshot. */
    model?: HarnessModelRef;
    /** Whether the chat's replies are block documents (`HarnessConversationDocument.uiBlocks`). */
    uiBlocks?: boolean;
    userId?: mongoose.Types.ObjectId | string;
  }): Promise<HarnessConversationHandle> {
    if (this.agents.get(agent?.name) !== agent) {
      throw harnessError({
        detail: `Agent "${agent?.name}" is not in this harness registry`,
        kind: "notRegistered",
      });
    }
    const extensionNames = extensions?.map((entry) => extensionName("createConversation", entry));
    if (extensionNames && new Set(extensionNames).size !== extensionNames.length) {
      throw harnessError({
        detail: publicDetail("createConversation: an extension is listed more than once"),
        kind: "invalidRequest",
      });
    }
    for (const name of extensionNames ?? []) {
      if (!this.extensions.has(name)) {
        throw harnessError({
          detail: `Extension "${name}" is not in this harness registry`,
          kind: "notRegistered",
        });
      }
    }
    const snapshot = conversationAgentSnapshot({
      agent,
      extensionNames,
      extensions: this.extensions,
    });
    const document = await this.models.conversation.create({
      agent: model
        ? {...snapshot, model: {modelId: model.modelId, provider: model.provider}}
        : snapshot,
      ...(historyId ? {historyId} : {}),
      ownership: {kind: "root"},
      ...(uiBlocks === undefined ? {} : {uiBlocks}),
      userId,
    });
    return new HarnessConversationHandle(this.conversationContext(), document);
  }

  /**
   * Offer tools to every conversation, resolved at each step from the stored conversation
   * (`userId`, `historyId`), so any instance that runs or resumes a turn builds the same
   * tools. Register before `start`, on every instance.
   */
  addConversationTools(source: HarnessConversationToolSource): void {
    this.conversationTools.push(source);
  }

  /**
   * Run `sweep` after each recovery of expired task leases, from the runner's heartbeat on every
   * instance that recovers (the in-process owner, or each JobsRunner dispatcher), detached and one
   * run at a time. For durable work a request may have abandoned, such as a chat delete only a
   * harness can finish (D85). Register before `start`; adding the same function twice is a no-op.
   */
  addRecoverySweep(sweep: HarnessRecoverySweep): void {
    if (!this.recoverySweeps.includes(sweep)) {
      this.recoverySweeps.push(sweep);
    }
  }

  /**
   * Finish every agent turn with `finalizer` before its outcome commits: it runs on whichever
   * instance runs the turn, with no client attached, and again after a crash while finalizing.
   * Register before `start`, on every instance; adding the same function twice is a no-op.
   */
  addTurnFinalizer(finalizer: HarnessTurnFinalizer): void {
    if (!this.turnFinalizers.includes(finalizer)) {
      this.turnFinalizers.push(finalizer);
    }
  }

  /**
   * Run `handler` when an agent turn is aborted, before the abort commits and frees the
   * conversation, so what it records is in place before a queued turn starts. Register before
   * `start`, on every instance; adding the same function twice is a no-op.
   */
  addTurnAbortHandler(handler: HarnessTurnAbortHandler): void {
    if (!this.turnAbortHandlers.includes(handler)) {
      this.turnAbortHandlers.push(handler);
    }
  }

  /**
   * Run `writer` inside the commit of a turn that failed before any output after an answer to
   * a client call, when the harness puts that call back on the conversation. Register before
   * `start`, on every instance; adding the same function twice is a no-op.
   */
  addAnswerRestoreWriter(writer: HarnessAnswerRestoreWriter): void {
    if (!this.answerRestoreWriters.includes(writer)) {
      this.answerRestoreWriters.push(writer);
    }
  }

  /**
   * Where a turn finds the caller's per-request key (held in memory, never stored). A turn on a
   * conversation with `requiresApiKey` asks each source in order; when none has the key, the
   * turn fails with `per-request-api-key-missing` and no model is resolved. The key reaches the
   * model resolver as `context.apiKey`. Register on every instance; adding one twice is a no-op.
   */
  addApiKeySource(source: HarnessApiKeySource): void {
    if (!this.apiKeySources.includes(source)) {
      this.apiKeySources.push(source);
    }
  }

  /**
   * Resolve stored file references and the running turn's own tool results each time a turn
   * builds a model request, on whichever instance runs it. Register before `start`, on every
   * instance; adding the same loader twice is a no-op.
   */
  addModelInputLoader(loader: HarnessModelInputLoader): void {
    if (!this.modelInputLoaders.includes(loader)) {
      this.modelInputLoaders.push(loader);
    }
  }

  /**
   * The latest committed value of a document, or its `initial()` when it was never
   * written. Throws `harness-doc-not-registered` for a definition missing from the registry.
   */
  async docState<T>(definition: HarnessDocDefinition<T>, scopeId: string): Promise<T> {
    return createDocReader({docs: this.docs, models: this.models})(definition, scopeId);
  }

  /**
   * The recorded versions of a `history: "rewindable"` document, newest first (by seq).
   * Throws `harness-doc-not-rewindable` for a `history: "latest"` document.
   */
  async docHistory<T>(
    definition: HarnessDocDefinition<T>,
    scopeId: string,
    {limit}: {limit?: number} = {}
  ): Promise<Array<{created: Date; seq: number; value: T}>> {
    return listDocHistory({definition, docs: this.docs, limit, models: this.models, scopeId});
  }

  /**
   * Set a rewindable document to its latest version with `seq <= toSeq` (or `initial()`),
   * record that as a new version, and record a `doc.rewind` CHAIN span with
   * `{toSeq, reason, decidedBy}`. Throws `harness-doc-not-rewindable` for `history: "latest"`.
   */
  async rewindDoc<T>(
    definition: HarnessDocDefinition<T>,
    scopeId: string,
    options: {reason: string; toSeq: number; userId: string}
  ): Promise<T> {
    return rewindDocument({definition, docs: this.docs, models: this.models, options, scopeId});
  }

  /**
   * Resolves a model reference with the `models` resolver the harness was opened with, as a turn
   * would; throws what the resolver throws. Lets a host check a model id before storing it.
   */
  resolveModel(ref: HarnessModelRef, context?: HarnessModelResolverContext): LanguageModel {
    if (!this.modelResolver) {
      throw harnessError({
        detail: publicDetail("Harness.open was given no models resolver"),
        kind: "invalidRequest",
      });
    }
    return this.modelResolver(ref, context);
  }

  /** A registered agent by name, or undefined when the registry does not list it. */
  agent(name: string): HarnessAgentDefinition | undefined {
    return this.agents.get(name);
  }

  /** Load a conversation. Throws when it does not exist. */
  async conversation(
    conversationId: mongoose.Types.ObjectId | string
  ): Promise<HarnessConversationHandle> {
    const document = await this.models.conversation.findExactlyOne({_id: conversationId});
    return new HarnessConversationHandle(this.conversationContext(), document);
  }

  private conversationContext(): ConversationContext {
    return {
      compact: this.agentTasks.compact as unknown as HarnessTaskDefinition,
      docs: this.docs,
      models: this.models,
      turn: this.agentTasks.turn as unknown as HarnessTaskDefinition,
      wake: () => this.runner.wake(),
    };
  }

  /** Poll until the task is terminal; throws after `timeout` (default 30 seconds). */
  async waitForTask(
    taskId: mongoose.Types.ObjectId | string,
    options: HarnessWaitOptions = {}
  ): Promise<HarnessTaskDocument> {
    const deadline = DateTime.now().plus(
      Duration.fromDurationLike(options.timeout ?? {seconds: 30})
    );
    const pollMs = Duration.fromDurationLike(options.pollInterval ?? {milliseconds: 50}).toMillis();
    for (;;) {
      const task = await this.models.task.findExactlyOne({_id: taskId});
      if (HARNESS_TERMINAL_STATUSES.has(task.status)) {
        return task;
      }
      if (DateTime.now() >= deadline) {
        throw harnessError({
          detail: `Timed out waiting for task ${taskId} (${taskDefinitionKey(task)}) in status ${task.status}`,
          kind: "waitTimedOut",
        });
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }
}
