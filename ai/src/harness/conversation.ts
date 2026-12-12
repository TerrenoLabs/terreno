import {APIError, isAPIError} from "@terreno/api";
import {DateTime} from "luxon";
import type mongoose from "mongoose";
import {publicDetail} from "../service/safeLog";
import type {
  HarnessAgentDefinition,
  HarnessAnswerClientToolOptions,
  HarnessConversationDocument,
  HarnessCreateTaskOptions,
  HarnessExtensionDefinition,
  HarnessFilePart,
  HarnessMessageDocument,
  HarnessModelRef,
  HarnessPendingToolCall,
  HarnessSendOptions,
  HarnessSubmitOptions,
  HarnessSubmitResult,
  HarnessTaskDefinition,
  HarnessTaskDocument,
  HarnessTurnSettings,
  HarnessWhenBusy,
} from "../types/harness";
import {
  HARNESS_CONVERSATION_STATUSES,
  HARNESS_EVENT_TYPES,
  HARNESS_MESSAGE_ROLES,
  HARNESS_SUBMIT_DISPOSITIONS,
  HARNESS_TERMINAL_STATUSES,
  HARNESS_WHEN_BUSY,
} from "../types/harness";
import type {AgentTurnInput} from "./agentLoop";
import {createTaskRecords, type HarnessModels} from "./commit";
import {startConversationCompaction} from "./compaction";
import {copyDocsToFork, type HarnessDocRegistry} from "./documents";
import {HARNESS_ERRORS, harnessError} from "./errors";
import {appendEvents, type HarnessMessageInput, insertMessages} from "./events";
import {resolveExtensions, resolveTools} from "./extensions";
import {
  type HistorySearchOptions,
  type HistorySearchResult,
  searchConversationHistory,
} from "./historySearch";
import {queueResetContinue, writeResetBoundary} from "./reset";
import {allocateSeqs} from "./seqs";
import {inTransaction} from "./transaction";
import {turnRequestId} from "./turnRequests";

/** A turn is already running and the submission did not say what to do (`submit`). */
export class HarnessConversationBusyError extends APIError {
  readonly activeTurnTaskId?: string;
  readonly conversationId: string;

  constructor(conversationId: string, activeTurnTaskId?: string) {
    super({
      ...HARNESS_ERRORS.conversationBusy,
      detail: `Conversation ${conversationId} is busy with turn task ${activeTurnTaskId ?? "(unknown)"}; wait for it to finish, or send with whenBusy "queue" or "steer"`,
    });
    this.activeTurnTaskId = activeTurnTaskId;
    this.conversationId = conversationId;
  }
}

/** A subagent conversation: only the `rt.runAgent` call that owns it runs its turns. */
export class HarnessConversationOwnedError extends APIError {
  readonly conversationId: string;

  constructor(conversationId: string, ownerTaskId: string) {
    super({
      ...HARNESS_ERRORS.conversationOwned,
      detail: `Conversation ${conversationId} belongs to task ${ownerTaskId}; only rt.runAgent runs its turns`,
    });
    this.conversationId = conversationId;
  }
}

/** Claims a submission tries before giving up on a conversation other writers keep winning. */
const SUBMIT_CLAIM_ATTEMPTS = 3;

/** Thrown inside the submit transaction when another submit claimed the conversation first. */
class LostClaimSignal extends Error {
  constructor() {
    super("Another submit claimed the conversation first");
    this.name = "LostClaimSignal";
  }
}

/** What a conversation handle needs from its harness. */
export interface ConversationContext {
  compact: HarnessTaskDefinition;
  docs: HarnessDocRegistry;
  models: HarnessModels;
  turn: HarnessTaskDefinition;
  /** Tell the runner a new turn is runnable. */
  wake: () => void;
}

/** What starting a turn needs; the engine has no use for the rest of a conversation handle's. */
export type TurnStartContext = Pick<ConversationContext, "models" | "turn" | "wake">;

/**
 * Snapshot an agent's serializable config onto a new conversation: its extension names
 * (the agent's, unless `extensionNames` replaces them) and every tool name they resolve to.
 */
export const conversationAgentSnapshot = ({
  agent,
  extensionNames = agent.extensions,
  extensions,
}: {
  agent: HarnessAgentDefinition;
  extensionNames?: ReadonlyArray<string>;
  extensions: Map<string, HarnessExtensionDefinition>;
}): HarnessConversationDocument["agent"] => ({
  extensions: [...extensionNames],
  fallbackModels: (agent.fallbackModels ?? []).map(({modelId, provider}) => ({
    modelId,
    provider,
  })),
  instructions: agent.instructions,
  maxSteps: agent.maxSteps,
  model: {modelId: agent.model.modelId, provider: agent.model.provider},
  name: agent.name,
  tools: [...resolveTools(agent, resolveExtensions(extensions, extensionNames)).keys()],
});

const assertSubmission = ({content, requestId}: HarnessSubmitOptions): void => {
  if (typeof content !== "string" || !content.trim()) {
    throw harnessError({
      detail: publicDetail("submit requires non-empty content"),
      kind: "invalidRequest",
    });
  }
  if (typeof requestId !== "string" || !requestId.trim()) {
    throw harnessError({
      detail: publicDetail("submit requires a requestId"),
      kind: "invalidRequest",
    });
  }
};

/** The `$set` fields that write a turn's settings onto the conversation as it claims it. */
const settingsSet = (
  settings?: HarnessTurnSettings
): Record<string, string | number | boolean> => ({
  ...(settings?.instructions === undefined ? {} : {"agent.instructions": settings.instructions}),
  ...(Number.isInteger(settings?.maxSteps) && (settings?.maxSteps ?? 0) > 0
    ? {"agent.maxSteps": settings?.maxSteps as number}
    : {}),
  ...(settings?.toolChoice === undefined ? {} : {"agent.toolChoice": settings.toolChoice}),
  ...(typeof settings?.modelId === "string" && settings.modelId
    ? {"agent.model.modelId": settings.modelId}
    : {}),
  ...(settings?.requiresApiKey === true ? {requiresApiKey: true} : {}),
  ...(settings?.surface === undefined ? {} : {surface: settings.surface}),
});

/**
 * Whether a submission runs on the caller's key, decided when it is accepted: its own key, or the
 * chat's default (the conversation's `requiresApiKey`, set once any keyed turn starts). A queued
 * entry keeps what it was accepted with, so a keyed request that starts ahead of it (a Send now)
 * never moves it onto a key it was not sent with.
 */
const acceptedKeyRequirement = ({
  conversation,
  settings,
}: {
  conversation: Pick<HarnessConversationDocument, "requiresApiKey">;
  settings?: HarnessTurnSettings;
}): boolean => settings?.requiresApiKey === true || conversation.requiresApiKey === true;

/**
 * Start a turn for one user message: create the turn task, claim the idle conversation,
 * and insert the message, in one transaction. A direct start is fenced on an empty queue
 * (queued submissions run first); a queued start on its entry being first in line, which
 * it removes. Throws `LostClaimSignal` when another writer changed the conversation first.
 */
/**
 * The filter that matches the conversation while it waits on `pending` itself: the same call id
 * from the same turn. A provider can reuse a call id in a later turn, so the id alone could match
 * a newer call than the one that was read.
 */
const pendingCallFilter = (pending: HarnessPendingToolCall | undefined): Record<string, unknown> =>
  pending
    ? {
        "pendingToolCall.toolCallId": pending.toolCallId,
        "pendingToolCall.turnTaskId": pending.turnTaskId ?? {$exists: false},
      }
    : {"pendingToolCall.toolCallId": {$exists: false}};

const startTurnRecords = async ({
  acceptWrites,
  attachments = [],
  content,
  context,
  conversation,
  isQueued,
  prompts,
  requestId,
  settings,
  trace,
}: {
  acceptWrites?: HarnessSubmitOptions["acceptWrites"];
  attachments?: HarnessFilePart[];
  content: string;
  context: TurnStartContext;
  conversation: HarnessConversationDocument;
  isQueued: boolean;
  prompts?: HarnessCreateTaskOptions["prompts"];
  requestId: string;
  settings?: HarnessTurnSettings;
  trace?: HarnessCreateTaskOptions["trace"];
}): Promise<HarnessTaskDocument> => {
  const {models, turn} = context;
  const conversationId = conversation._id;
  const input: AgentTurnInput = {
    conversationId: String(conversationId),
    // A queued entry carries the requirement it was accepted with; an entry from before that
    // field, or a submission that starts now, is accepted now.
    requiresApiKey:
      isQueued && typeof settings?.requiresApiKey === "boolean"
        ? settings.requiresApiKey
        : acceptedKeyRequirement({conversation, settings}),
  };
  // A prompt that starts while the conversation waits on a client-side call (queued while the
  // turn ran, or submitted once it paused) settles that call first, so the model never sees a
  // user message between a call and its result. A hydrated document reads an unset nested path
  // as `{}`, so only a call with an id is pending.
  const settled = conversation.pendingToolCall?.toolCallId
    ? conversation.pendingToolCall
    : undefined;
  return createTaskRecords({
    definition: turn,
    input,
    models,
    options: {
      ...(prompts ? {prompts} : {}),
      requestId: turnRequestId(String(conversationId), requestId),
      ...(trace ? {trace} : {}),
      userId: conversation.userId,
    },
    ownership: {id: conversationId, kind: "conversation"},
    writes: async ({session, task}) => {
      const claimed = await models.conversation.findOneAndUpdate(
        {
          _id: conversationId,
          // A conversation whose deletion started takes no new turn, from any request.
          closed: {$ne: true},
          status: HARNESS_CONVERSATION_STATUSES.idle,
          ...(isQueued ? {"queued.0.requestId": requestId} : {"queued.0": {$exists: false}}),
          // Fenced on the call read above: a call the previous turn committed after that read
          // loses this claim, and the retry reads and settles it.
          ...pendingCallFilter(settled),
        },
        {
          $inc: {seq: settled ? 2 : 1},
          $set: {
            activeTurnTaskId: task._id,
            status: HARNESS_CONVERSATION_STATUSES.busy,
            ...settingsSet(settings),
          },
          ...(isQueued ? {$pull: {queued: {requestId}}} : {}),
          ...(settled ? {$unset: {pendingToolCall: 1}} : {}),
        },
        {returnDocument: "after", session}
      );
      if (!claimed) {
        throw new LostClaimSignal();
      }
      await insertMessages({
        messages: [
          ...(settled
            ? [
                {
                  conversationId,
                  parts: [
                    {
                      isError: false,
                      output:
                        settled.kind === "approval"
                          ? {approved: false, reason: "user_sent_message"}
                          : {action: "cancel", reason: "user_sent_message"},
                      toolCallId: settled.toolCallId,
                      toolName: settled.toolName,
                      type: "tool-result" as const,
                    },
                  ],
                  role: HARNESS_MESSAGE_ROLES.tool,
                  seq: claimed.seq - 1,
                  status: "ok" as const,
                  toolCallId: settled.toolCallId,
                  toolName: settled.toolName,
                  turnTaskId: task._id,
                },
              ]
            : []),
          {
            conversationId,
            parts: [{text: content, type: "text"}, ...attachments],
            requestId,
            role: HARNESS_MESSAGE_ROLES.user,
            seq: claimed.seq,
            turnTaskId: task._id,
          },
        ],
        models,
        session,
      });
      await acceptWrites?.(session);
    },
  });
};

/** The `{approved, reason?}` answer an approval tool takes, or undefined when `result` is not one. */
const approvalAnswerOf = (result: unknown): {approved: boolean; reason?: string} | undefined => {
  const answer = result as {approved?: unknown; reason?: unknown} | null | undefined;
  if (typeof answer?.approved !== "boolean") {
    return undefined;
  }
  return {
    approved: answer.approved,
    ...(typeof answer.reason === "string" ? {reason: answer.reason} : {}),
  };
};

/**
 * Start the turn that answers a pending client-side tool call: in one transaction, create
 * the turn task, claim the idle conversation (clearing the pending call), and record the
 * answer as the call's tool result plus the optional user message. An approved approval
 * tool records nothing yet: the turn runs the tool first. Throws `LostClaimSignal` when
 * the conversation no longer waits on the call.
 */
const startAnswerRecords = async ({
  attachments = [],
  content,
  context,
  conversation,
  pending,
  prompts,
  requestId,
  result,
  resultAttachments = [],
  settings,
  startWrites,
  trace,
}: {
  attachments?: HarnessFilePart[];
  content?: string;
  context: TurnStartContext;
  conversation: HarnessConversationDocument;
  pending: HarnessPendingToolCall;
  prompts?: HarnessCreateTaskOptions["prompts"];
  requestId: string;
  result: unknown;
  resultAttachments?: HarnessFilePart[];
  settings?: HarnessTurnSettings;
  startWrites?: HarnessAnswerClientToolOptions["startWrites"];
  trace?: HarnessCreateTaskOptions["trace"];
}): Promise<HarnessTaskDocument> => {
  const {models, turn} = context;
  const conversationId = conversation._id;
  const approval = pending.kind === "approval" ? approvalAnswerOf(result) : undefined;
  if (pending.kind === "approval" && !approval) {
    throw harnessError({
      detail: `Tool ${pending.toolName} needs an approval answer: {approved: boolean, reason?: string}`,
      kind: "invalidRequest",
    });
  }
  const isApproved = approval?.approved === true;
  if (isApproved && content) {
    throw harnessError({
      detail: publicDetail(
        "An approved tool call cannot be answered together with a new user message"
      ),
      kind: "invalidRequest",
    });
  }
  // A plain answer to a client call (no new message) can be sent again when the turn it starts
  // fails before any output, so the turn carries the call to put back.
  const isRetryable = pending.kind === "client" && !content;
  const input: AgentTurnInput = {
    ...(isRetryable
      ? {
          answered: {
            ...(pending.askId ? {askId: pending.askId} : {}),
            input: pending.input,
            kind: pending.kind,
            ...(pending.surface ? {surface: pending.surface} : {}),
            toolCallId: pending.toolCallId,
            toolName: pending.toolName,
            ...(pending.turnTaskId ? {turnTaskId: pending.turnTaskId} : {}),
          },
        }
      : {}),
    conversationId: String(conversationId),
    requiresApiKey: acceptedKeyRequirement({conversation, settings}),
    ...(isApproved
      ? {
          resume: {
            input: pending.input,
            toolCallId: pending.toolCallId,
            toolName: pending.toolName,
          },
        }
      : {}),
  };
  return createTaskRecords({
    definition: turn,
    input,
    models,
    options: {
      ...(prompts ? {prompts} : {}),
      requestId: turnRequestId(String(conversationId), requestId),
      ...(trace ? {trace} : {}),
      userId: conversation.userId,
    },
    ownership: {id: conversationId, kind: "conversation"},
    writes: async ({session, task}) => {
      const claimed = await models.conversation.findOneAndUpdate(
        {
          _id: conversationId,
          closed: {$ne: true},
          ...pendingCallFilter(pending),
          status: HARNESS_CONVERSATION_STATUSES.idle,
        },
        {
          $set: {
            activeTurnTaskId: task._id,
            status: HARNESS_CONVERSATION_STATUSES.busy,
            ...settingsSet(settings),
          },
          $unset: {pendingToolCall: 1},
        },
        {returnDocument: "after", session}
      );
      if (!claimed) {
        throw new LostClaimSignal();
      }
      await startWrites?.(session);
      const messages: HarnessMessageInput[] = [];
      const count = (isApproved ? 0 : 1) + (content ? 1 : 0);
      if (count === 0) {
        return;
      }
      let seq = await allocateSeqs({
        conversationId: String(conversationId),
        count,
        models,
        session,
      });
      if (!isApproved) {
        const output = approval ?? result ?? null;
        messages.push({
          conversationId,
          parts: [
            {
              ...(resultAttachments.length > 0 ? {attachments: resultAttachments} : {}),
              isError: false,
              output,
              toolCallId: pending.toolCallId,
              toolName: pending.toolName,
              type: "tool-result",
            },
          ],
          requestId,
          role: HARNESS_MESSAGE_ROLES.tool,
          seq: seq++,
          status: "ok",
          toolCallId: pending.toolCallId,
          toolName: pending.toolName,
          turnTaskId: task._id,
        });
      }
      if (content) {
        messages.push({
          conversationId,
          parts: [{text: content, type: "text"}, ...attachments],
          role: HARNESS_MESSAGE_ROLES.user,
          seq: seq++,
          turnTaskId: task._id,
        });
      }
      await insertMessages({messages, models, session});
    },
  });
};

/**
 * Start the oldest queued submission as a new turn when the conversation is idle. Called
 * whenever a turn ends and after every `send` that queues. Returns the started turn, or
 * null when the conversation is busy or has nothing queued.
 */
export const startNextQueuedTurn = async ({
  context,
  conversationId,
}: {
  context: TurnStartContext;
  conversationId: mongoose.Types.ObjectId | string;
}): Promise<HarnessTaskDocument | null> => {
  const {models, wake} = context;
  for (let attempt = 1; attempt <= SUBMIT_CLAIM_ATTEMPTS; attempt++) {
    const conversation = await models.conversation.findOneOrNone({_id: conversationId});
    const entry = conversation?.queued[0];
    if (!conversation || conversation.status !== HARNESS_CONVERSATION_STATUSES.idle || !entry) {
      return null;
    }
    const requestId = entry.requestId ?? "";
    // An entry whose message already exists was a duplicate append; drop it.
    const delivered = requestId
      ? await models.message.findOneOrNone({conversationId: conversation._id, requestId})
      : null;
    if (!requestId || delivered) {
      await models.conversation.updateOne(
        {_id: conversation._id, "queued.0.requestId": entry.requestId ?? null},
        {$pop: {queued: -1}}
      );
      continue;
    }
    try {
      const task = await startTurnRecords({
        attachments: (entry.attachments ?? []) as HarnessFilePart[],
        content: String(entry.content ?? ""),
        context,
        conversation,
        isQueued: true,
        prompts: entry.prompts?.length
          ? (entry.prompts as HarnessCreateTaskOptions["prompts"])
          : undefined,
        requestId,
        settings: entry.settings as HarnessTurnSettings | undefined,
        trace: entry.trace as HarnessCreateTaskOptions["trace"],
      });
      wake();
      return task;
    } catch (error: unknown) {
      if (!(error instanceof LostClaimSignal)) {
        throw error;
      }
    }
  }
  return null;
};

/**
 * A conversation: its stored config and transcript, plus `submit` / `send` to start a
 * turn. Get one from `harness.createConversation` or `harness.conversation(id)`.
 */
export class HarnessConversationHandle {
  /** The conversation as loaded; call `harness.conversation(id)` again for a fresh copy. */
  readonly document: HarnessConversationDocument;
  private readonly context: ConversationContext;

  constructor(context: ConversationContext, document: HarnessConversationDocument) {
    this.context = context;
    this.document = document;
  }

  get id(): string {
    return String(this.document._id);
  }

  /** Every message, in `seq` order. */
  async messages(): Promise<HarnessMessageDocument[]> {
    return this.context.models.message.find({conversationId: this.document._id}).sort({seq: 1});
  }

  /** Case-insensitive literal search over every original message, newest first. */
  async searchHistory(
    query: string,
    options: HistorySearchOptions = {}
  ): Promise<HistorySearchResult> {
    return searchConversationHistory({conversationId: this.id, options, query});
  }

  /**
   * Start a child conversation that reads this one's messages 1 to `atSeq` by reference;
   * nothing is copied. The child keeps the owner and ownership, and the agent snapshot with
   * any `agent` fields replaced. Its own messages continue at `atSeq + 1`. `atSeq` must be
   * a whole number from 1 to this conversation's last seq, else `harness-invalid-fork-seq`.
   */
  async fork({
    agent,
    atSeq,
  }: {
    agent?: {instructions?: string; model?: HarnessModelRef; tools?: string[]};
    atSeq: number;
  }): Promise<HarnessConversationHandle> {
    const {models} = this.context;
    const parent = await this.load();
    if (!Number.isInteger(atSeq) || atSeq < 1 || atSeq > parent.seq) {
      throw harnessError({
        detail: `fork atSeq ${atSeq} must be a whole number from 1 to ${parent.seq}, the last seq of conversation ${this.id}`,
        kind: "invalidForkSeq",
      });
    }
    const snapshot = parent.toObject().agent;
    const childAgent = {
      ...snapshot,
      ...(agent?.instructions === undefined ? {} : {instructions: agent.instructions}),
      ...(agent?.model
        ? {model: {modelId: agent.model.modelId, provider: agent.model.provider}}
        : {}),
      ...(agent?.tools ? {tools: [...agent.tools]} : {}),
    };
    const child = await inTransaction(async (session) => {
      // Marked on the parent in the fork's own transaction: a migration rollback that deletes the
      // parent's messages filters on it, and the write conflict orders the two (D58).
      const marked = await models.conversation.updateOne(
        {_id: parent._id},
        {$set: {hasForks: true}},
        {session}
      );
      if (marked.matchedCount === 0) {
        throw harnessError({
          detail: `Conversation ${this.id} no longer exists`,
          kind: "notFound",
        });
      }
      const [created] = await models.conversation.create(
        [
          {
            agent: childAgent,
            ownership: {id: parent.ownership?.id, kind: parent.ownership?.kind ?? "root"},
            parent: {conversationId: parent._id, seq: atSeq},
            // The fork sends the parent's transcript, so it needs the caller's key just as the
            // parent does (D4): a turn without it fails closed, never on default credentials.
            ...(parent.requiresApiKey ? {requiresApiKey: true} : {}),
            seq: atSeq,
            userId: parent.userId,
          },
        ],
        {session}
      );
      await copyDocsToFork({
        atSeq,
        childId: String(created?._id),
        docs: this.context.docs,
        models,
        parentId: this.id,
        session,
      });
      await appendEvents({
        events: [
          {
            payload: {atSeq, childId: String(created?._id)},
            type: HARNESS_EVENT_TYPES.conversationForked,
          },
        ],
        models,
        session,
        streamId: this.id,
      });
      return created as HarnessConversationDocument;
    });
    return new HarnessConversationHandle(this.context, child);
  }

  /**
   * Fold the older messages into a summary boundary with the built-in compaction task.
   * The boundary is committed when the task ends if the conversation is idle, else by the
   * next request phase of a turn. At most one compaction runs per conversation: a call
   * while one is in flight returns that task. A repeated `requestId` returns its task,
   * even after it finished, and starts nothing.
   */
  async compact({
    instructions,
    requestId,
  }: {
    instructions?: string;
    requestId?: string;
  } = {}): Promise<HarnessTaskDocument> {
    const {models, wake} = this.context;
    if (instructions !== undefined && typeof instructions !== "string") {
      throw harnessError({
        detail: publicDetail("compact instructions must be a string"),
        kind: "invalidRequest",
      });
    }
    if (requestId !== undefined && (typeof requestId !== "string" || !requestId.trim())) {
      throw harnessError({
        detail: publicDetail("compact requestId must be non-empty"),
        kind: "invalidRequest",
      });
    }
    const conversation = await this.load();
    const {isNew, task} = await startConversationCompaction({
      definition: this.context.compact,
      input: {
        conversationId: this.id,
        ...(instructions ? {instructions} : {}),
      },
      models,
      requestKey: requestId ? `harness-compaction:${this.id}:${requestId}` : undefined,
      userId: conversation.userId,
    });
    if (isNew) {
      wake();
    }
    return task;
  }

  /**
   * Replace the context with a reset boundary holding `note`, queue "Continue." and start
   * the turn that runs it. Only while the conversation is idle (else
   * `HarnessConversationBusyError`). A repeated `requestId` returns the first boundary and
   * writes nothing.
   */
  async reset({
    note,
    requestId,
  }: {
    note: string;
    requestId: string;
  }): Promise<HarnessMessageDocument> {
    if (typeof note !== "string" || !note.trim()) {
      throw harnessError({
        detail: publicDetail("reset requires a non-empty note"),
        kind: "invalidRequest",
      });
    }
    if (typeof requestId !== "string" || !requestId.trim()) {
      throw harnessError({
        detail: publicDetail("reset requires a requestId"),
        kind: "invalidRequest",
      });
    }
    const {models} = this.context;
    const conversationId = this.document._id;
    const boundaryRequestId = `reset:${requestId}`;
    const findRepeat = (): Promise<HarnessMessageDocument | null> =>
      models.message.findOneOrNone({conversationId, requestId: boundaryRequestId});
    const repeat = await findRepeat();
    if (repeat) {
      return repeat;
    }
    const conversation = await this.load();
    if (!(await releaseFinishedTurn({conversation, models})) || conversation.queued.length > 0) {
      throw new HarnessConversationBusyError(this.id, String(conversation.activeTurnTaskId));
    }
    const boundary = await inTransaction(async (session) => {
      // Fence on the conversation staying idle with an empty queue until the commit.
      const fenced = await models.conversation.updateOne(
        {
          _id: conversationId,
          "queued.0": {$exists: false},
          status: HARNESS_CONVERSATION_STATUSES.idle,
        },
        {$set: {status: HARNESS_CONVERSATION_STATUSES.idle}},
        {session}
      );
      if (fenced.matchedCount === 0) {
        return null;
      }
      const written = await writeResetBoundary({
        boundaryRequestId,
        conversationId: this.id,
        models,
        note,
        session,
      });
      await queueResetContinue({
        conversationId: this.id,
        models,
        requestId: `reset-continue:${requestId}`,
        session,
      });
      return written;
    });
    if (!boundary) {
      const winner = await findRepeat();
      if (winner) {
        return winner;
      }
      throw new HarnessConversationBusyError(this.id);
    }
    await startNextQueuedTurn({context: this.context, conversationId});
    return boundary;
  }

  /**
   * Append a user message and start a turn task, in one transaction. A repeated
   * `requestId` returns the turn it started and appends nothing. Throws
   * `HarnessConversationBusyError` while another turn is running (or submissions are
   * queued); use `send` to queue or steer instead.
   */
  async submit(options: HarnessSubmitOptions): Promise<HarnessTaskDocument> {
    assertSubmission(options);
    const {acceptWrites, attachments, content, prompts, requestId, settings, trace} = options;
    const {models, wake} = this.context;
    const conversationId = this.document._id;
    const findRepeat = (): Promise<HarnessTaskDocument | null> =>
      models.task.findOneOrNone({
        deleted: {$in: [false, true]},
        requestId: turnRequestId(this.id, requestId),
      });
    // A lost claim means another submit won the conversation. That turn may already be
    // over (fast models), so look again and retry instead of reporting a stale "busy".
    for (let attempt = 1; attempt <= SUBMIT_CLAIM_ATTEMPTS; attempt++) {
      const existing = await findRepeat();
      if (existing) {
        return existing;
      }
      const conversation = await this.load();
      if (!(await releaseFinishedTurn({conversation, models}))) {
        throw new HarnessConversationBusyError(this.id, String(conversation.activeTurnTaskId));
      }
      if (conversation.queued.length > 0) {
        await startNextQueuedTurn({context: this.context, conversationId});
        continue;
      }
      try {
        const task = await startTurnRecords({
          acceptWrites,
          attachments,
          content,
          context: this.context,
          conversation,
          isQueued: false,
          prompts,
          requestId,
          settings,
          trace,
        });
        wake();
        return task;
      } catch (error: unknown) {
        if (!(error instanceof LostClaimSignal)) {
          throw error;
        }
      }
    }
    const current = await models.conversation.findExactlyOne({_id: conversationId});
    throw new HarnessConversationBusyError(
      this.id,
      current.activeTurnTaskId ? String(current.activeTurnTaskId) : undefined
    );
  }

  /**
   * Answer the client-side tool call the conversation waits on (`finishReason: "client-tool"`):
   * record `result` as the call's tool result and start the next turn. For an approval tool
   * the answer is `{approved, reason?}`: approved runs the tool first; any other answer is its
   * result. `content` adds a user message after the result. A repeated `requestId` returns the
   * turn it started. Throws a 409 when the conversation is not waiting on `toolCallId`.
   */
  async answerClientTool(options: HarnessAnswerClientToolOptions): Promise<HarnessTaskDocument> {
    const {
      attachments,
      content,
      prompts,
      requestId,
      result,
      resultAttachments,
      settings,
      startWrites,
      toolCallId,
      trace,
      turnTaskId,
    } = options;
    if (typeof toolCallId !== "string" || !toolCallId || !requestId?.trim()) {
      throw harnessError({
        detail: publicDetail("answerClientTool requires a toolCallId and a requestId"),
        kind: "invalidRequest",
      });
    }
    const {models, wake} = this.context;
    const existing = await models.task.findOneOrNone({
      deleted: {$in: [false, true]},
      requestId: turnRequestId(this.id, requestId),
    });
    if (existing) {
      return existing;
    }
    const conversation = await this.load();
    await releaseFinishedTurn({conversation, models});
    const pending = conversation.pendingToolCall;
    const notPending = (): Error =>
      harnessError({
        detail: `Conversation ${this.id} is not waiting on tool call ${toolCallId}`,
        kind: "clientToolNotPending",
      });
    // An answer that names the turn that made the call is for that call only.
    const isOtherTurn =
      turnTaskId !== undefined && String(pending?.turnTaskId ?? "") !== (turnTaskId ?? "");
    if (!pending || pending.toolCallId !== toolCallId || isOtherTurn) {
      throw notPending();
    }
    try {
      const task = await startAnswerRecords({
        attachments,
        content,
        context: this.context,
        conversation,
        pending,
        prompts,
        requestId,
        result,
        resultAttachments,
        settings,
        startWrites,
        trace,
      });
      wake();
      return task;
    } catch (error: unknown) {
      if (error instanceof LostClaimSignal) {
        throw notPending();
      }
      throw error;
    }
  }

  /**
   * Submit a user message whatever the conversation is doing. Idle with nothing queued:
   * start a turn now (`started`). Otherwise, by `whenBusy`: `queue` runs it as its own turn
   * after the active turn and every earlier queued submission (`queued`); `steer` adds it
   * to the active turn, whose next model request includes it (`steered`). A steer that
   * arrives after the turn's last model request runs as the next turn instead. Idempotent
   * on `requestId`: a repeat reports where the first submission is now and adds nothing.
   */
  async send(options: HarnessSendOptions): Promise<HarnessSubmitResult> {
    assertSubmission(options);
    const {
      acceptWrites,
      attachments,
      content,
      prompts,
      queueFirst,
      requestId,
      settings,
      stopRunning,
      trace,
      whenBusy,
    } = options;
    if (!Object.values(HARNESS_WHEN_BUSY).includes(whenBusy)) {
      throw harnessError({
        detail: `send whenBusy must be one of ${Object.values(HARNESS_WHEN_BUSY).join(", ")}`,
        kind: "invalidRequest",
      });
    }
    const {models, wake} = this.context;
    for (let attempt = 1; attempt <= SUBMIT_CLAIM_ATTEMPTS; attempt++) {
      const repeat = await this.findSubmission(requestId);
      if (repeat) {
        return repeat;
      }
      const conversation = await this.load();
      const isFree = await releaseFinishedTurn({conversation, models});
      if (isFree && conversation.queued.length === 0) {
        try {
          const task = await startTurnRecords({
            acceptWrites,
            attachments,
            content,
            context: this.context,
            conversation,
            isQueued: false,
            prompts,
            requestId,
            settings,
            trace,
          });
          wake();
          return this.result(HARNESS_SUBMIT_DISPOSITIONS.started, requestId, task._id);
        } catch (error: unknown) {
          if (!(error instanceof LostClaimSignal)) {
            throw error;
          }
          continue;
        }
      }
      const queuedBehind = await this.enqueue({
        acceptWrites,
        attachments,
        content,
        prompts,
        queueFirst: queueFirst === true && whenBusy === HARNESS_WHEN_BUSY.queue,
        requestId,
        settings,
        stopRunning: stopRunning === true && whenBusy === HARNESS_WHEN_BUSY.queue,
        trace,
        // Behind a backlog on an idle conversation there is no turn to steer.
        whenBusy: isFree ? HARNESS_WHEN_BUSY.queue : whenBusy,
      });
      // The turn may have ended meanwhile; start the backlog if nothing runs it.
      await startNextQueuedTurn({context: this.context, conversationId: conversation._id});
      const recorded = await this.findSubmission(requestId).catch((error: unknown) => {
        // A chat closed by a delete after the queue write committed dropped the entry it
        // accepted: the request was queued, and its waiter finds it gone (D84).
        if (isAPIError(error) && error.code === HARNESS_ERRORS.notFound.code) {
          return this.result(HARNESS_SUBMIT_DISPOSITIONS.queued, requestId);
        }
        throw error;
      });
      if (recorded) {
        return recorded.disposition === HARNESS_SUBMIT_DISPOSITIONS.queued && queuedBehind
          ? {...recorded, queuedBehind}
          : recorded;
      }
    }
    const settled = await this.findSubmission(requestId);
    if (!settled) {
      throw harnessError({
        // The request id is the client's own `x-request-id`: it stays out of the error's text.
        detail: `Conversation ${this.id}: could not record a submission`,
        kind: "internal",
      });
    }
    return settled;
  }

  /** Where the submission with `requestId` is now, or null when there is none. */
  private async findSubmission(requestId: string): Promise<HarnessSubmitResult | null> {
    const {models} = this.context;
    const message = await models.message.findOneOrNone({
      conversationId: this.document._id,
      requestId,
    });
    const key = turnRequestId(this.id, requestId);
    if (message?.turnTaskId) {
      const turn = await models.task.findOneOrNone({
        _id: message.turnTaskId,
        deleted: {$in: [false, true]},
      });
      const disposition =
        turn?.requestId === key
          ? HARNESS_SUBMIT_DISPOSITIONS.started
          : HARNESS_SUBMIT_DISPOSITIONS.steered;
      return this.result(disposition, requestId, message.turnTaskId);
    }
    const conversation = await this.load();
    const entry = conversation.queued.find((queued) => queued.requestId === requestId);
    if (entry) {
      const isSteering =
        entry.whenBusy === HARNESS_WHEN_BUSY.steer &&
        conversation.status === HARNESS_CONVERSATION_STATUSES.busy;
      return isSteering
        ? this.result(HARNESS_SUBMIT_DISPOSITIONS.steered, requestId, conversation.activeTurnTaskId)
        : this.result(HARNESS_SUBMIT_DISPOSITIONS.queued, requestId);
    }
    // A turn started by `submit` before messages carried their requestId.
    const turn = await models.task.findOneOrNone({deleted: {$in: [false, true]}, requestId: key});
    return turn ? this.result(HARNESS_SUBMIT_DISPOSITIONS.started, requestId, turn._id) : null;
  }

  /** Add a submission to the queue and announce it, unless its requestId is already there. */
  private async enqueue({
    acceptWrites,
    attachments,
    content,
    prompts,
    queueFirst,
    requestId,
    settings,
    stopRunning,
    trace,
    whenBusy,
  }: {
    acceptWrites?: HarnessSubmitOptions["acceptWrites"];
    attachments?: HarnessFilePart[];
    content: string;
    prompts?: HarnessSubmitOptions["prompts"];
    /** Put the entry ahead of every queued one. */
    queueFirst: boolean;
    requestId: string;
    settings?: HarnessTurnSettings;
    /** Record the running turn on the entry as the turn Send now stops. */
    stopRunning: boolean;
    trace?: HarnessSubmitOptions["trace"];
    whenBusy: HarnessWhenBusy;
  }): Promise<string | undefined> {
    const {models} = this.context;
    const conversationId = this.document._id;
    // The turn running when the entry joined the queue, read by the same write that adds it.
    let runningTurn: string | undefined;
    await inTransaction(async (session) => {
      runningTurn = undefined;
      if ((await models.message.countDocuments({conversationId, requestId}, {session})) > 0) {
        return;
      }
      // Read in the transaction that queues the entry, so the requirement is the chat's as the
      // entry is accepted: a keyed turn that starts meanwhile conflicts with this write.
      const accepting = await models.conversation
        .findById(conversationId)
        .select({requiresApiKey: 1})
        .session(session)
        .lean();
      const entry = {
        ...(attachments?.length ? {attachments} : {}),
        content,
        ...(prompts?.length ? {prompts} : {}),
        requestId,
        settings: {
          ...settings,
          requiresApiKey: acceptedKeyRequirement({conversation: accepting ?? {}, settings}),
        },
        submittedAt: DateTime.now().toJSDate(),
        ...(trace ? {trace} : {}),
        whenBusy,
      };
      const appended = await models.conversation.findOneAndUpdate(
        {_id: conversationId, closed: {$ne: true}, "queued.requestId": {$ne: requestId}},
        {$push: {queued: queueFirst ? {$each: [entry], $position: 0} : entry}},
        {projection: {activeTurnTaskId: 1, status: 1}, returnDocument: "before", session}
      );
      if (appended?.activeTurnTaskId && appended.status === HARNESS_CONVERSATION_STATUSES.busy) {
        runningTurn = String(appended.activeTurnTaskId);
        // The stop is part of the acceptance: a sender that dies before stopping the turn leaves
        // the record for its retry or recovery to apply.
        if (stopRunning) {
          await models.conversation.updateOne(
            {_id: conversationId, "queued.requestId": requestId},
            {$set: {"queued.$.stopTurnTaskId": runningTurn}},
            {session}
          );
        }
      }
      if (!appended) {
        if (
          await models.conversation.exists({_id: conversationId, closed: true}).session(session)
        ) {
          throw harnessError({
            detail: `Conversation ${this.id} is being deleted`,
            kind: "notFound",
          });
        }
        return;
      }
      await appendEvents({
        events: [
          {payload: {content, requestId, whenBusy}, type: HARNESS_EVENT_TYPES.messageQueued},
        ],
        models,
        session,
        streamId: conversationId,
      });
      await acceptWrites?.(session);
    });
    return runningTurn;
  }

  private async load(): Promise<HarnessConversationDocument> {
    const conversation = await this.context.models.conversation.findExactlyOne({
      _id: this.document._id,
    });
    if (conversation.ownership?.kind === "task") {
      throw new HarnessConversationOwnedError(this.id, String(conversation.ownership.id));
    }
    if (conversation.closed) {
      throw harnessError({detail: `Conversation ${this.id} is being deleted`, kind: "notFound"});
    }
    return conversation;
  }

  private result(
    disposition: HarnessSubmitResult["disposition"],
    requestId: string,
    turnTaskId?: mongoose.Types.ObjectId | string
  ): HarnessSubmitResult {
    return {
      conversationId: this.id,
      disposition,
      requestId,
      ...(turnTaskId ? {turnTaskId: String(turnTaskId)} : {}),
    };
  }
}

/**
 * Whether the conversation can take a new turn. A `busy` conversation whose active turn
 * is already terminal (or gone) is set back to `idle`: the runner releases conversations
 * as turns finish, and this covers a release lost to a crash between the turn's commit
 * and that write.
 */
const releaseFinishedTurn = async ({
  conversation,
  models,
}: {
  conversation: HarnessConversationDocument;
  models: HarnessModels;
}): Promise<boolean> => {
  if (conversation.status !== HARNESS_CONVERSATION_STATUSES.busy) {
    return true;
  }
  const activeId = conversation.activeTurnTaskId as mongoose.Types.ObjectId | undefined;
  const active = activeId ? await models.task.findOneOrNone({_id: activeId}) : null;
  if (active && !HARNESS_TERMINAL_STATUSES.has(active.status)) {
    return false;
  }
  await models.conversation.updateOne(
    {
      _id: conversation._id,
      activeTurnTaskId: activeId ?? null,
      status: HARNESS_CONVERSATION_STATUSES.busy,
    },
    {$set: {status: HARNESS_CONVERSATION_STATUSES.idle}, $unset: {activeTurnTaskId: 1}}
  );
  return true;
};
