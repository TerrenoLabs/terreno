import {APIError, isAPIError} from "@terreno/api";
import {DateTime, Duration} from "luxon";
import mongoose from "mongoose";
import {AGENT_TURN_TASK_NAME} from "../harness/agentTaskNames";
import {type BoundedAbortOutcome, boundedAbort} from "../harness/boundedAbort";
import {HARNESS_ERRORS} from "../harness/errors";
import {liveTextOfTurn} from "../harness/events";
import type {HarnessConversationHandle} from "../harness/harness";
import {registerHarnessConversation} from "../harness/models/harnessConversation";
import {registerHarnessEvent} from "../harness/models/harnessEvent";
import {registerHarnessMessage} from "../harness/models/harnessMessage";
import {registerHarnessTask} from "../harness/models/harnessTask";
import {toolPartRefsOf, unansweredCalls} from "../harness/toolModelOutput";
import {GptHistory} from "../models/gptHistory";
import type {GptRouteOptions} from "../types";
import {
  HARNESS_EVENT_TYPES,
  HARNESS_TASK_STATUSES,
  HARNESS_TERMINAL_STATUSES,
  type HarnessMessageDocument,
  type HarnessMessagePart,
  type HarnessSubmitOptions,
} from "../types/harness";
import {conversationUiBlocksOf, isHeldReplyText, publicReplyText} from "./blockDrafts";
import type {ChatTurnEvent} from "./chatTurn";
import {askIdOf, clearPendingAsk, loadPendingCall} from "./harnessChatAsks";
import {INTERRUPTED_TOOL_RESULT} from "./turnInterrupts";

type Harness = NonNullable<GptRouteOptions["harness"]>;

/** How long a stop request waits for the turn to end before it goes on, as in the legacy engine. */
const DEFAULT_INTERRUPT_WAIT = Duration.fromObject({seconds: 10});
const QUEUE_POLL_INTERVAL = Duration.fromObject({milliseconds: 40});

const INTERRUPT_REASON = "interrupted";

export type AbortScope = "all" | "foreground";

const CONVERSATION_IDLE_ERROR = "harness-conversation-idle";

const sleep = (duration: Duration): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, duration.toMillis());
  });

const textOf = (parts: ReadonlyArray<HarnessMessagePart>): string =>
  parts.map((part) => (part.type === "text" ? part.text : "")).join("");

interface OpenToolCall {
  toolCallId: string;
  toolName: string;
}

/** The text the turn's last model request streamed, which is the reply the abort cut off. */
const streamedTextOf = async ({
  conversationId,
  turnTaskId,
}: {
  conversationId: mongoose.Types.ObjectId;
  turnTaskId: string;
}): Promise<string> => {
  const deltas = await registerHarnessEvent()
    .find({
      "payload.turnTaskId": turnTaskId,
      streamId: conversationId,
      type: HARNESS_EVENT_TYPES.delta,
    })
    .sort({seq: 1})
    .lean();
  // A `sealed` marker carries no text, and a bare one (no request was streaming) no request.
  const lastKey = (
    deltas.filter((event) => !(event.payload as {sealed?: boolean} | undefined)?.sealed).at(-1)
      ?.payload as {requestKey?: string} | undefined
  )?.requestKey;
  const written = deltas
    .map((event) => event.payload as {requestKey?: string; text?: string})
    .filter((payload) => payload.requestKey === lastKey)
    .map((payload) => payload.text ?? "")
    .join("");
  // A stop that outlasted the runner's delta writes reads the text this process streamed but has
  // not written yet: it belongs to the turn's newest request and holds all of its written text.
  return liveTextOfTurn(turnTaskId) || written;
};

/**
 * Tool calls of the turn that have no tool result message, each paired with its own result by
 * order (`unansweredCalls`): a call that reuses an id an earlier step already answered stays open.
 */
const openToolCallsOf = (messages: ReadonlyArray<HarnessMessageDocument>): OpenToolCall[] =>
  unansweredCalls(toolPartRefsOf(messages)).flatMap((part) =>
    part.type === "tool-call" ? [{toolCallId: part.toolCallId, toolName: part.toolName}] : []
  );

/**
 * Clears a pending ask the conversation does not wait on. A turn interrupted while it finalized
 * can have written its ask before its outcome (which records the call) was fenced; answering
 * that ask would always fail, so it must not stay pending.
 */
const clearUnanswerableAsk = async ({
  conversationId,
  historyId,
}: {
  conversationId: mongoose.Types.ObjectId;
  historyId: mongoose.Types.ObjectId;
}): Promise<void> => {
  const history = await GptHistory.findById(historyId).select({pendingAsk: 1}).lean();
  const toolCallId = history?.pendingAsk?.toolCallId;
  const created = history?.pendingAsk?.created;
  if (!toolCallId || !created) {
    return;
  }
  const pending = await loadPendingCall(conversationId);
  if (pending && askIdOf(pending) === toolCallId) {
    return;
  }
  // Only the ask read above: a later turn's ask that reuses its id stays.
  await clearPendingAsk({created, historyId, toolCallId});
};

/** Whether the turn's outcome committed `completed`: a stop that lost that race records nothing. */
const isTurnCompleted = async ({
  session,
  turnTaskId,
}: {
  session: mongoose.ClientSession;
  turnTaskId: string;
}): Promise<boolean> =>
  (await registerHarnessTask()
    .exists({_id: turnTaskId, status: HARNESS_TASK_STATUSES.completed})
    .session(session)) !== null;

/**
 * Whether another agent turn wrote to the conversation after the stopped turn's last message:
 * the next turn's user message carries its own task id, so a turn that started after a forced
 * stop freed the conversation counts once it is committed. A message of no turn (a compaction or
 * reset boundary written during the stopped turn) does not.
 */
const isOvertakenByLaterTurn = async ({
  conversationId,
  lastSeq,
  session,
  turnTaskId,
}: {
  conversationId: mongoose.Types.ObjectId;
  lastSeq: number | undefined;
  session: mongoose.ClientSession;
  turnTaskId: string;
}): Promise<boolean> => {
  if (lastSeq === undefined) {
    return false;
  }
  const writers = (await registerHarnessMessage()
    .distinct("turnTaskId", {
      conversationId,
      seq: {$gt: lastSeq},
      turnTaskId: {$exists: true, $ne: turnTaskId},
    })
    .session(session)) as mongoose.Types.ObjectId[];
  if (writers.length === 0) {
    return false;
  }
  const laterTurn = await registerHarnessTask()
    .exists({_id: {$in: writers}, name: AGENT_TURN_TASK_NAME})
    .session(session);
  return laterTurn !== null;
};

/** The request id of the assistant message that holds a stopped turn's partial reply. */
const interruptedReplyKey = (turnTaskId: string): string => `interrupted:${turnTaskId}`;

/**
 * The frames an aborted turn's stream ends with before `{done}`: the rest of the partial reply the
 * interrupt recorded, when it holds more than the turn's deltas sent (a stop that outlasted the
 * runner's delta writes records what the runner streamed from memory), then `{interrupted}`. The
 * POST stream and every resume send these same frames, so their ids match. A resume whose client
 * shows a placeholder of unknown text over a held reply (`isReplacingShown`) gets the stopped
 * reply as one `{replace: true, text}`, empty for a held draft, as a finished turn's does.
 */
export const interruptedTurnFrames = async ({
  conversationId,
  isReplacingShown = false,
  sentText,
  turnTaskId,
}: {
  conversationId: mongoose.Types.ObjectId;
  /** The client shows a placeholder over a held reply (see `finishedTurnFrames`). */
  isReplacingShown?: boolean;
  sentText: string;
  turnTaskId: string;
}): Promise<ChatTurnEvent[]> => {
  const recorded = await registerHarnessMessage().findOneOrNone({
    conversationId,
    requestId: interruptedReplyKey(turnTaskId),
  });
  // A held block draft is never streamed: the stopped reply's row keeps no text either.
  const saved = recorded
    ? publicReplyText({
        text: textOf(recorded.parts),
        uiBlocks: await conversationUiBlocksOf({conversationId}),
      })
    : "";
  if (isReplacingShown) {
    return [{replace: true, text: saved}, {interrupted: true}];
  }
  if (saved === "" || saved === sentText) {
    return [{interrupted: true}];
  }
  const rest: ChatTurnEvent = saved.startsWith(sentText)
    ? {text: saved.slice(sentText.length)}
    : {replace: "text", text: saved};
  return [rest, {interrupted: true}];
};

const isDuplicateKey = (error: unknown): boolean =>
  (error as {code?: unknown} | null)?.code === 11000;

/** Characters as MongoDB's `$strLenCP` counts them (code points), so both sides compare alike. */
const codePointLength = (text: string): number => [...text].length;

/**
 * Grows the partial reply an earlier call recorded for this turn to `streamed`, in place: the
 * same message (so it keeps its place before any later turn's messages) and the same
 * `interrupted` row. A shorter or equal text changes nothing. The length check is part of the
 * message's write, inside the transaction, so finalizers racing on one stale read cannot commit
 * a shorter text after a longer one: the later write matches nothing and leaves both copies.
 */
const growRecordedReply = async ({
  historyId,
  recorded,
  streamed,
  turnTaskId,
  uiBlocks,
}: {
  historyId: mongoose.Types.ObjectId;
  recorded: HarnessMessageDocument;
  streamed: string;
  turnTaskId: string;
  uiBlocks: boolean | undefined;
}): Promise<void> => {
  if (streamed.length <= textOf(recorded.parts).length) {
    return;
  }
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const grown = await registerHarnessMessage().updateOne(
        {
          _id: recorded._id,
          $expr: {
            $lt: [
              {
                $reduce: {
                  // The text parts' length, as `textOf` reads the recorded reply.
                  in: {
                    $add: [
                      "$$value",
                      {
                        $cond: [
                          {$eq: ["$$this.type", "text"]},
                          {$strLenCP: {$ifNull: ["$$this.text", ""]}},
                          0,
                        ],
                      },
                    ],
                  },
                  initialValue: 0,
                  input: "$parts",
                },
              },
              codePointLength(streamed),
            ],
          },
        },
        {$set: {parts: [{text: streamed, type: "text"}]}},
        {session}
      );
      if (grown.modifiedCount !== 1) {
        return;
      }
      await GptHistory.updateOne(
        {_id: historyId},
        {$set: {"prompts.$[row].text": publicReplyText({text: streamed, uiBlocks})}},
        {
          arrayFilters: [
            {"row.status": "interrupted", "row.streamId": turnTaskId, "row.type": "assistant"},
          ],
          session,
        }
      );
    });
  } finally {
    await session.endSession();
  }
};

/**
 * Saves what an aborted turn leaves on the history: the reply it was streaming as an
 * `interrupted` row (also added to the conversation, so the next turn's model request
 * sees it), and a cancelled result for every tool call it left unanswered. Runs any number of
 * times for one turn (the stop request and the abort's own handler both call it): the reply is
 * recorded once, and a later call that read more of it grows that same message and row.
 */
export const finalizeInterruptedTurn = async ({
  conversationId,
  historyId,
  isRetry = false,
  turnTaskId,
}: {
  conversationId: mongoose.Types.ObjectId;
  historyId: mongoose.Types.ObjectId;
  /** Set on the second try after a concurrent call recorded the reply first. */
  isRetry?: boolean;
  turnTaskId: string;
}): Promise<void> => {
  await clearUnanswerableAsk({conversationId, historyId});
  const messageModel = registerHarnessMessage();
  const replyKey = interruptedReplyKey(turnTaskId);
  const messages = await messageModel.find({conversationId, turnTaskId}).sort({seq: 1});
  const streamed = await streamedTextOf({conversationId, turnTaskId});
  const uiBlocks = await conversationUiBlocksOf({conversationId});
  // What the history may show of the streamed reply: a held block draft shows nothing.
  const isHeld = isHeldReplyText({text: streamed, uiBlocks});
  const recorded = messages.find((message) => message.requestId === replyKey);
  if (recorded) {
    await growRecordedReply({historyId, recorded, streamed, turnTaskId, uiBlocks});
  }
  const lastAssistant = messages
    .filter((message) => message.role === "assistant" && message.requestId !== replyKey)
    .at(-1);
  const isStreamedCommitted =
    recorded !== undefined ||
    (lastAssistant !== undefined && textOf(lastAssistant.parts) === streamed);
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      // The stop is fenced on the turn's outcome: a turn whose completion committed first ended
      // as it finished, so nothing here may mark it stopped.
      if (await isTurnCompleted({session, turnTaskId})) {
        return;
      }
      // A write to the conversation the next turn's start also writes, so a turn that starts
      // while this runs conflicts with it and the retry reads that turn's messages.
      await registerHarnessConversation().updateOne(
        {_id: conversationId},
        {$set: {updated: DateTime.now().toJSDate()}},
        {session}
      );
      const current = await GptHistory.findById(historyId)
        .select({prompts: 1})
        .session(session)
        .lean();
      const rows = current?.prompts ?? [];
      // The calls still open, read in the transaction, so a result committed since counts. A
      // call is matched to its own result by order, never by id alone (D40): a provider can reuse
      // an id an earlier turn or step already answered. The cancelled rows an earlier stop of this
      // turn recorded carry the turn's id, so a retry adds none twice.
      const turnMessages = await messageModel
        .find({conversationId, turnTaskId})
        .sort({seq: 1})
        .session(session);
      const recordedCancels = new Map<string, number>();
      for (const row of rows) {
        if (row.type === "tool-result" && row.streamId === turnTaskId && row.toolCallId) {
          recordedCancels.set(row.toolCallId, (recordedCancels.get(row.toolCallId) ?? 0) + 1);
        }
      }
      const openCalls = openToolCallsOf(turnMessages).filter((call) => {
        const left = recordedCancels.get(call.toolCallId) ?? 0;
        if (left === 0) {
          return true;
        }
        recordedCancels.set(call.toolCallId, left - 1);
        return false;
      });
      // A later turn already wrote (a forced stop freed the conversation before this write):
      // anything appended now would follow that turn's rows, so only an existing row may grow.
      const isOvertaken = await isOvertakenByLaterTurn({
        conversationId,
        lastSeq: turnMessages.at(-1)?.seq,
        session,
        turnTaskId,
      });
      const replyRowIndex = rows.findLastIndex(
        (row) => row.type === "assistant" && String(row.streamId) === turnTaskId
      );
      const set: Record<string, unknown> = {};
      const push: Array<Record<string, unknown>> = [];
      let hasReplyRow = replyRowIndex >= 0;
      if (streamed !== "" && !isStreamedCommitted && !isOvertaken) {
        const conversation = await registerHarnessConversation().findOneAndUpdate(
          {_id: conversationId},
          {$inc: {seq: 1}},
          {returnDocument: "after", session}
        );
        if (!conversation) {
          return;
        }
        // The key makes a second, concurrent recording of this reply fail instead of adding one.
        await messageModel.create(
          [
            {
              conversationId,
              parts: [{text: streamed, type: "text"}],
              requestId: replyKey,
              role: "assistant",
              seq: conversation.seq,
              turnTaskId,
            },
          ],
          {session}
        );
        push.push({
          status: "interrupted",
          streamId: turnTaskId,
          text: isHeld ? "" : streamed,
          type: "assistant",
        });
        hasReplyRow = true;
      } else if (replyRowIndex >= 0 && rows[replyRowIndex]?.status === "complete") {
        // The turn's reply was committed (a block reply the finalizer still held, a reply cut at
        // a tool call, or a whole reply stopped while it was finalized), and the abort won: it
        // ends Stopped, keeping whatever text the history already shows.
        set[`prompts.${replyRowIndex}.status`] = "interrupted";
      }
      for (const call of isOvertaken ? [] : openCalls) {
        push.push({
          result: INTERRUPTED_TOOL_RESULT,
          // Names the stopped turn, so a later stop of it knows this call is answered.
          streamId: turnTaskId,
          text: `Tool result: ${call.toolName}`,
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          type: "tool-result",
        });
      }
      // Every stopped turn ends with one Stopped reply, as on the legacy engine, so a reload or a
      // second browser shows how it ended: a turn stopped before any text, or with only tool
      // calls, gets one with no text, after its tool rows. An empty assistant message would give
      // the model nothing to read, so only the history gets it.
      if (!hasReplyRow && !isOvertaken) {
        push.push({status: "interrupted", streamId: turnTaskId, text: "", type: "assistant"});
      }
      // One update cannot both set a row's field and push to the same array.
      if (Object.keys(set).length > 0) {
        await GptHistory.updateOne({_id: historyId}, {$set: set}, {session});
      }
      if (push.length > 0) {
        await GptHistory.updateOne({_id: historyId}, {$push: {prompts: {$each: push}}}, {session});
      }
    });
  } catch (error: unknown) {
    // Another call recorded the reply between this call's read and its write: grow that one.
    if (isRetry || !isDuplicateKey(error)) {
      throw error;
    }
    await finalizeInterruptedTurn({conversationId, historyId, isRetry: true, turnTaskId});
  } finally {
    await session.endSession();
  }
};

/** How an abort of one task went: it stopped, it had already ended, or it outlasted the wait. */
type AbortOutcome = BoundedAbortOutcome;

/**
 * Aborts one task, tolerating one that ended on its own. When the abort does not return within
 * `waitMs` (a task whose runner does not stop, or whose abort handler does not return), it reports
 * `timeout` and goes on; the abort keeps running and a later failure of it is only logged.
 */
const abortTask = ({
  harness,
  reason,
  taskId,
  userId,
  waitMs,
}: {
  harness: Harness;
  reason: string;
  taskId: string;
  userId?: mongoose.Types.ObjectId;
  waitMs: Duration;
}): Promise<AbortOutcome> =>
  boundedAbort({abort: () => harness.abort(taskId, {reason, userId}), taskId, wait: waitMs});

export interface InterruptResult {
  /** Background tasks of the conversation that were aborted. */
  background: number;
  /** Whether a foreground turn was running and was aborted. */
  isForegroundAborted: boolean;
}

/**
 * Aborts the conversation's running turn and saves what it left on the history. With `all` it
 * also aborts every background task the conversation owns.
 */
export const interruptConversation = async ({
  conversationId,
  harness,
  historyId,
  reason = INTERRUPT_REASON,
  scope = "foreground",
  turnTaskId,
  userId,
  waitMs,
}: {
  conversationId: mongoose.Types.ObjectId;
  harness: Harness;
  historyId: mongoose.Types.ObjectId;
  reason?: string;
  scope?: AbortScope;
  /** The foreground turn to stop; default the conversation's active turn. */
  turnTaskId?: string;
  userId?: mongoose.Types.ObjectId;
  waitMs?: number;
}): Promise<InterruptResult> => {
  const wait = waitMs === undefined ? DEFAULT_INTERRUPT_WAIT : Duration.fromMillis(waitMs);
  const taskModel = registerHarnessTask();
  const conversation = await registerHarnessConversation()
    .findById(conversationId)
    .select({activeTurnTaskId: 1, status: 1})
    .lean();
  const activeId =
    turnTaskId ??
    (conversation?.activeTurnTaskId ? String(conversation.activeTurnTaskId) : undefined);
  const active = activeId ? await taskModel.findById(activeId).select({status: 1}).lean() : null;
  let isForegroundAborted = false;
  if (activeId && active && !HARNESS_TERMINAL_STATUSES.has(active.status)) {
    const outcome = await abortTask({
      harness,
      reason,
      taskId: activeId,
      userId,
      waitMs: wait,
    });
    isForegroundAborted = outcome !== "ended";
    // The stop records the stopped reply itself, with no time limit, before anything frees the
    // conversation: a failure here fails the stop and leaves the turn running. On a timeout the
    // forced abort's turn abort handler and the abort still running write it again; both only
    // grow this row, and once a later turn has written they append nothing.
    if (outcome === "stopped" || outcome === "timeout") {
      await finalizeInterruptedTurn({conversationId, historyId, turnTaskId: activeId});
    }
    // The abort outlasted the wait: the turn ends aborted now and frees the conversation, so the
    // prompt that stopped it runs next instead of queueing behind it.
    if (outcome === "timeout") {
      await harness.forceAbort(activeId, {reason, userId});
    }
  }
  let background = 0;
  if (scope === "all") {
    const owned = await taskModel
      .find({
        background: true,
        "ownership.id": conversationId,
        "ownership.kind": "conversation",
        status: {$nin: [...HARNESS_TERMINAL_STATUSES]},
      })
      .select({_id: 1})
      .lean();
    for (const task of owned) {
      const outcome = await abortTask({
        harness,
        reason,
        taskId: String(task._id),
        userId,
        waitMs: wait,
      });
      if (outcome === "ended") {
        continue;
      }
      // A background task whose abort outlasted the wait ends aborted now, so a reported abort
      // is always a terminal task.
      if (outcome === "timeout") {
        await harness.forceAbort(String(task._id), {reason, userId});
      }
      background += 1;
    }
  }
  return {background, isForegroundAborted};
};

/** 409 for an abort with nothing to stop. */
export const idleConversationError = (): APIError =>
  new APIError({
    code: CONVERSATION_IDLE_ERROR,
    status: 409,
    title: "The conversation has no running turn to abort",
  });

/**
 * Starts the prompt's turn, or queues it on the conversation behind the running one and waits
 * for it to start. Returns the turn's task id, or undefined when the client left first.
 */
export const submitOrQueue = async ({
  conversation,
  isClosed,
  onQueued,
  stopRunningTurn,
  submit,
}: {
  conversation: HarnessConversationHandle;
  isClosed: () => boolean;
  /** Called once when the prompt is queued behind a running turn, before it waits for its own. */
  onQueued?: () => void;
  /**
   * Send now: the prompt queues ahead of every earlier queued prompt, then this stops the
   * running turn, so the turn that starts when it ends is this prompt's.
   */
  stopRunningTurn?: (turnTaskId: string) => Promise<void>;
  submit: HarnessSubmitOptions;
}): Promise<string | undefined> => {
  try {
    return String((await conversation.submit(submit))._id);
  } catch (error: unknown) {
    const isBusy = isAPIError(error) && error.code === HARNESS_ERRORS.conversationBusy.code;
    if (!isBusy) {
      throw error;
    }
  }
  // The queued entry keeps the prompt's own attachments, prompts, trace and settings; they
  // apply when it starts, so queueing never changes the running turn.
  // Send now records its stop with the entry, so a retry or recovery makes the stop when this
  // request dies before `stopRunningTurn` runs (D64).
  const sent = await conversation.send({
    ...submit,
    ...(stopRunningTurn ? {queueFirst: true, stopRunning: true} : {}),
    whenBusy: "queue",
  });
  if (sent.turnTaskId) {
    return sent.turnTaskId;
  }
  onQueued?.();
  // The turn Send now stops is the one the prompt queued behind, read by the write that queued
  // it: a turn that ended before then is not it, and the turn that starts next is the prompt's
  // own, which nothing may stop.
  if (stopRunningTurn && sent.queuedBehind) {
    await stopRunningTurn(sent.queuedBehind);
  }
  const messageModel = registerHarnessMessage();
  while (!isClosed()) {
    const message = await messageModel.findOneOrNone({
      conversationId: conversation.document._id,
      requestId: submit.requestId,
    });
    if (message?.turnTaskId) {
      return String(message.turnTaskId);
    }
    // A prompt dropped from the queue (its chat was deleted) never starts: stop waiting. Its
    // start removes the entry and saves the message in one commit, so a message is checked again.
    const stillQueued = await registerHarnessConversation().exists({
      _id: conversation.document._id,
      "queued.requestId": submit.requestId,
    });
    if (!stillQueued) {
      const started = await messageModel.findOneOrNone({
        conversationId: conversation.document._id,
        requestId: submit.requestId,
      });
      return started?.turnTaskId ? String(started.turnTaskId) : undefined;
    }
    await sleep(QUEUE_POLL_INTERVAL);
  }
  return undefined;
};
