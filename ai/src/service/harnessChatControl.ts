import {APIError, isAPIError, logger} from "@terreno/api";
import {Duration} from "luxon";
import mongoose from "mongoose";

import {HARNESS_ERRORS} from "../harness/errors";
import {liveTextOfTurn} from "../harness/events";
import type {HarnessConversationHandle} from "../harness/harness";
import {registerHarnessConversation} from "../harness/models/harnessConversation";
import {registerHarnessEvent} from "../harness/models/harnessEvent";
import {registerHarnessMessage} from "../harness/models/harnessMessage";
import {registerHarnessTask} from "../harness/models/harnessTask";
import {GptHistory} from "../models/gptHistory";
import type {GptRouteOptions} from "../types";
import {
  HARNESS_EVENT_TYPES,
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

/** Tool calls of the turn that have no tool result message. */
const openToolCallsOf = (messages: ReadonlyArray<HarnessMessageDocument>): OpenToolCall[] => {
  const answered = new Set<string>();
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type === "tool-result") {
        answered.add(part.toolCallId);
      }
    }
  }
  return messages
    .filter((message) => message.role === "assistant")
    .flatMap((message) => message.parts)
    .flatMap((part) =>
      part.type === "tool-call" && !answered.has(part.toolCallId)
        ? [{toolCallId: part.toolCallId, toolName: part.toolName}]
        : []
    );
};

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
  if (!toolCallId) {
    return;
  }
  const pending = await loadPendingCall(conversationId);
  if (pending && askIdOf(pending) === toolCallId) {
    return;
  }
  await clearPendingAsk({historyId, toolCallId});
};

/** The request id of the assistant message that holds a stopped turn's partial reply. */
const interruptedReplyKey = (turnTaskId: string): string => `interrupted:${turnTaskId}`;

/**
 * The frames an aborted turn's stream ends with before `{done}`: the rest of the partial reply the
 * interrupt recorded, when it holds more than the turn's deltas sent (a stop that outlasted the
 * runner's delta writes records what the runner streamed from memory), then `{interrupted}`. The
 * POST stream and every resume send these same frames, so their ids match.
 */
export const interruptedTurnFrames = async ({
  conversationId,
  sentText,
  turnTaskId,
}: {
  conversationId: mongoose.Types.ObjectId;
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

/**
 * Grows the partial reply an earlier call recorded for this turn to `streamed`, in place: the
 * same message (so it keeps its place before any later turn's messages) and the same
 * `interrupted` row. A shorter or equal text changes nothing.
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
      await registerHarnessMessage().updateOne(
        {_id: recorded._id},
        {$set: {parts: [{text: streamed, type: "text"}]}},
        {session}
      );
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
  const history = await GptHistory.findById(historyId).select({prompts: 1}).lean();
  const rows = history?.prompts ?? [];
  const answeredRows = new Set(
    rows.filter((row) => row.type === "tool-result").map((row) => row.toolCallId)
  );
  const openCalls = openToolCallsOf(messages).filter((call) => !answeredRows.has(call.toolCallId));
  const committedRowIndex = rows.findLastIndex(
    (row) =>
      row.type === "assistant" && String(row.streamId) === turnTaskId && row.status === "complete"
  );
  const isCommittedCutOff =
    !recorded && isStreamedCommitted && streamed !== "" && openCalls.length > 0;
  if (streamed === "" && openCalls.length === 0) {
    // A turn stopped before it streamed anything still ends with a Stopped reply, as on the
    // legacy engine, so every client and a reload show how it ended. Only the history gets the
    // row: an empty assistant message would give the model nothing to read.
    const hasReplyRow = rows.some(
      (row) => row.type === "assistant" && String(row.streamId) === turnTaskId
    );
    if (!hasReplyRow) {
      await GptHistory.updateOne(
        {
          _id: historyId,
          prompts: {$not: {$elemMatch: {streamId: turnTaskId, type: "assistant"}}},
        },
        {
          $push: {
            prompts: {status: "interrupted", streamId: turnTaskId, text: "", type: "assistant"},
          },
        }
      );
    }
    return;
  }
  // A block reply is committed with no text until the chat finalizer stores it. Stopped before
  // that, its row ends Stopped and still empty, so the draft never reaches the history.
  const heldRowIndex = rows.findLastIndex(
    (row) =>
      row.type === "assistant" &&
      String(row.streamId) === turnTaskId &&
      row.status === "complete" &&
      !row.text
  );
  if (!recorded && isStreamedCommitted && isHeld && openCalls.length === 0 && heldRowIndex >= 0) {
    await GptHistory.updateOne(
      {
        _id: historyId,
        [`prompts.${heldRowIndex}.streamId`]: turnTaskId,
        [`prompts.${heldRowIndex}.text`]: "",
      },
      {$set: {[`prompts.${heldRowIndex}.status`]: "interrupted"}}
    );
    return;
  }
  if (isStreamedCommitted && !isCommittedCutOff && openCalls.length === 0) {
    return;
  }
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const set: Record<string, unknown> = {};
      const push: Array<Record<string, unknown>> = [];
      if (streamed !== "" && !isStreamedCommitted) {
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
      } else if (isCommittedCutOff && committedRowIndex >= 0) {
        set[`prompts.${committedRowIndex}.status`] = "interrupted";
      }
      // Read again inside the transaction: another call (or a retry of this one) may have saved
      // a cancelled result since the read above, and a second one must not be added.
      const current = await GptHistory.findById(historyId)
        .select({prompts: 1})
        .session(session)
        .lean();
      const answeredNow = new Set(
        (current?.prompts ?? [])
          .filter((row) => row.type === "tool-result")
          .map((row) => row.toolCallId)
      );
      for (const call of openCalls.filter((open) => !answeredNow.has(open.toolCallId))) {
        push.push({
          result: INTERRUPTED_TOOL_RESULT,
          text: `Tool result: ${call.toolName}`,
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          type: "tool-result",
        });
      }
      // Text beside a tool call is not part of the reply, so the projection gave it no row. As on
      // the legacy engine, the stopped turn still ends with an interrupted reply, after its tool
      // rows, holding no text.
      if (isCommittedCutOff && committedRowIndex < 0) {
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
type AbortOutcome = "ended" | "stopped" | "timeout";

/**
 * Aborts one task, tolerating one that ended on its own. When the abort does not return within
 * `waitMs` (a task whose runner does not stop, or whose abort handler does not return), it reports
 * `timeout` and goes on; the abort keeps running and a later failure of it is only logged.
 */
const abortTask = async ({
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
}): Promise<AbortOutcome> => {
  const aborting = harness
    .abort(taskId, {reason, userId})
    .then((): AbortOutcome => "stopped")
    .catch((error: unknown): AbortOutcome => {
      const code = isAPIError(error) ? error.code : undefined;
      if (
        code === HARNESS_ERRORS.taskTerminal.code ||
        code === HARNESS_ERRORS.commitConflict.code
      ) {
        return "ended";
      }
      throw error;
    });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), waitMs.toMillis());
  });
  const settled = await Promise.race([aborting, timeout]);
  clearTimeout(timer);
  if (settled !== "timeout") {
    return settled;
  }
  logger.warn(`Task ${taskId} did not stop within ${waitMs.toMillis()}ms of the abort`);
  aborting.catch((error: unknown) => {
    logger.warn(
      `Abort of task ${taskId} failed: ${error instanceof Error ? error.message : error}`
    );
  });
  return "timeout";
};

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
    if (isForegroundAborted) {
      await finalizeInterruptedTurn({conversationId, historyId, turnTaskId: activeId});
    }
    // The abort outlasted the wait: the turn ends aborted now, after its partial reply is
    // recorded, and frees the conversation, so the prompt that stopped it runs next instead of
    // queueing behind it. The abort keeps running; when its handler records more of the reply,
    // it updates the same interrupted row.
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
      if (outcome !== "ended") {
        background += 1;
      }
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
  stopRunningTurn,
  submit,
}: {
  conversation: HarnessConversationHandle;
  isClosed: () => boolean;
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
  // The turn Send now stops is the one running before its prompt queues: once it queues, the
  // turn that starts next is the prompt's own, which nothing may stop.
  const running = stopRunningTurn
    ? (
        await registerHarnessConversation()
          .findById(conversation.document._id)
          .select({activeTurnTaskId: 1})
          .lean()
      )?.activeTurnTaskId
    : undefined;
  const sent = await conversation.send({
    ...submit,
    ...(stopRunningTurn ? {queueFirst: true} : {}),
    whenBusy: "queue",
  });
  if (sent.turnTaskId) {
    return sent.turnTaskId;
  }
  if (stopRunningTurn && running) {
    await stopRunningTurn(String(running));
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
