import {APIError, isAPIError, logger} from "@terreno/api";
import {Duration} from "luxon";
import mongoose from "mongoose";

import {HARNESS_ERRORS} from "../harness/errors";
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
import {clearPendingAsk, loadPendingCall} from "./harnessChatAsks";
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
  return deltas
    .map((event) => event.payload as {requestKey?: string; text?: string})
    .filter((payload) => payload.requestKey === lastKey)
    .map((payload) => payload.text ?? "")
    .join("");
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
  if (pending?.toolCallId === toolCallId) {
    return;
  }
  await clearPendingAsk({historyId, toolCallId});
};

/**
 * Saves what an aborted turn leaves on the history: the reply it was streaming as an
 * `interrupted` row (also added to the conversation, so the next turn's model request
 * sees it), and a cancelled result for every tool call it left unanswered.
 */
export const finalizeInterruptedTurn = async ({
  conversationId,
  historyId,
  turnTaskId,
}: {
  conversationId: mongoose.Types.ObjectId;
  historyId: mongoose.Types.ObjectId;
  turnTaskId: string;
}): Promise<void> => {
  await clearUnanswerableAsk({conversationId, historyId});
  const messageModel = registerHarnessMessage();
  const messages = await messageModel.find({conversationId, turnTaskId}).sort({seq: 1});
  const streamed = await streamedTextOf({conversationId, turnTaskId});
  const lastAssistant = messages.filter((message) => message.role === "assistant").at(-1);
  const isStreamedCommitted =
    lastAssistant !== undefined && textOf(lastAssistant.parts) === streamed;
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
  const isCommittedCutOff = isStreamedCommitted && streamed !== "" && openCalls.length > 0;
  if (streamed === "" && openCalls.length === 0) {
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
        await messageModel.create(
          [
            {
              conversationId,
              parts: [{text: streamed, type: "text"}],
              role: "assistant",
              seq: conversation.seq,
              turnTaskId,
            },
          ],
          {session}
        );
        push.push({status: "interrupted", streamId: turnTaskId, text: streamed, type: "assistant"});
      } else if (isCommittedCutOff && committedRowIndex >= 0) {
        set[`prompts.${committedRowIndex}.status`] = "interrupted";
      }
      for (const call of openCalls) {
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
  } finally {
    await session.endSession();
  }
};

/**
 * Aborts one task, tolerating one that ended on its own. When the abort does not return within
 * `waitMs` (a task whose runner does not stop), it goes on: the task is marked aborted by the
 * request itself and the caller does not wait for the runner.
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
}): Promise<boolean> => {
  const aborting = harness
    .abort(taskId, {reason, userId})
    .then(() => true)
    .catch((error: unknown) => {
      const code = isAPIError(error) ? error.code : undefined;
      if (
        code === HARNESS_ERRORS.taskTerminal.code ||
        code === HARNESS_ERRORS.commitConflict.code
      ) {
        return false;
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
  return true;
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
  userId,
  waitMs,
}: {
  conversationId: mongoose.Types.ObjectId;
  harness: Harness;
  historyId: mongoose.Types.ObjectId;
  reason?: string;
  scope?: AbortScope;
  userId?: mongoose.Types.ObjectId;
  waitMs?: number;
}): Promise<InterruptResult> => {
  const wait = waitMs === undefined ? DEFAULT_INTERRUPT_WAIT : Duration.fromMillis(waitMs);
  const taskModel = registerHarnessTask();
  const conversation = await registerHarnessConversation()
    .findById(conversationId)
    .select({activeTurnTaskId: 1, status: 1})
    .lean();
  const activeId = conversation?.activeTurnTaskId
    ? String(conversation.activeTurnTaskId)
    : undefined;
  const active = activeId ? await taskModel.findById(activeId).select({status: 1}).lean() : null;
  let isForegroundAborted = false;
  if (activeId && active && !HARNESS_TERMINAL_STATUSES.has(active.status)) {
    isForegroundAborted = await abortTask({
      harness,
      reason,
      taskId: activeId,
      userId,
      waitMs: wait,
    });
    if (isForegroundAborted) {
      await finalizeInterruptedTurn({conversationId, historyId, turnTaskId: activeId});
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
      if (await abortTask({harness, reason, taskId: String(task._id), userId, waitMs: wait})) {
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
  submit,
}: {
  conversation: HarnessConversationHandle;
  isClosed: () => boolean;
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
  const sent = await conversation.send({...submit, whenBusy: "queue"});
  if (sent.turnTaskId) {
    return sent.turnTaskId;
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
    await sleep(QUEUE_POLL_INTERVAL);
  }
  return undefined;
};
