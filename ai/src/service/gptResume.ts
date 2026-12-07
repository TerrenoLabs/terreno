import {logger} from "@terreno/api";
import type express from "express";
import {Duration} from "luxon";
import type mongoose from "mongoose";

import {registerHarnessEvent} from "../harness/models/harnessEvent";
import {GptHistory} from "../models/gptHistory";
import type {GptRouteOptions} from "../types";
import {HARNESS_EVENT_TYPES} from "../types/harness";
import {createViewTracker} from "./gptViewState";
import {
  finalizeStoredReply,
  mediaFramesOf,
  recordPendingAsk,
  replyTextOf,
  type TurnEventPayload,
} from "./harnessChat";

const FIRST_TURN_WAIT = Duration.fromObject({seconds: 10});
const EVENT_POLL_INTERVAL = Duration.fromObject({milliseconds: 40});
const EVENT_PAGE_SIZE = 200;

const sleep = (duration: Duration): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, duration.toMillis());
  });

interface ScannedText {
  requestKey?: string;
  seq: number;
  text: string;
}

interface ResumeParams {
  conversationId: mongoose.Types.ObjectId;
  historyId: mongoose.Types.ObjectId;
  isClosed: () => boolean;
  /** The seq of the last event the client saw (`Last-Event-ID`). */
  lastEventId?: number;
  /** Characters of the in-progress reply the client already shows. */
  offset: number;
  options: GptRouteOptions;
  res: express.Response;
  /** The client sent `x-terreno-chat-view: 1`: it gets `{view}` frames. */
  isView?: boolean;
  /** The turn task to follow; defaults to the one `lastEventId` belongs to, else the latest. */
  turnTaskId?: string;
}

const writeFrame = (res: express.Response, payload: object, id?: number): void => {
  res.write(`${id === undefined ? "" : `id: ${id}\n`}data: ${JSON.stringify(payload)}\n\n`);
};

/** The reply text the turn's delta events spell out, up to `maxSeq` when given. */
const scanText = async ({
  conversationId,
  maxSeq,
  turnTaskId,
}: {
  conversationId: mongoose.Types.ObjectId;
  maxSeq?: number;
  turnTaskId: string;
}): Promise<ScannedText> => {
  const docs = await registerHarnessEvent()
    .find({
      streamId: conversationId,
      type: {$in: [HARNESS_EVENT_TYPES.delta, HARNESS_EVENT_TYPES.turnFinished]},
      ...(maxSeq === undefined ? {} : {seq: {$lte: maxSeq}}),
    })
    .sort({seq: 1})
    .lean();
  const scanned: ScannedText = {seq: 0, text: ""};
  for (const doc of docs) {
    const payload = (doc.payload ?? {}) as TurnEventPayload;
    if (payload.turnTaskId !== turnTaskId) {
      continue;
    }
    scanned.seq = doc.seq;
    if (doc.type !== HARNESS_EVENT_TYPES.delta || !payload.text) {
      continue;
    }
    // A retried model request restarts the reply.
    const isNewRequest =
      scanned.requestKey !== undefined && payload.requestKey !== scanned.requestKey;
    scanned.requestKey = payload.requestKey;
    scanned.text = isNewRequest ? payload.text : scanned.text + payload.text;
  }
  return scanned;
};

/** The turn a resume follows: the requested one, the one the event belongs to, or the latest. */
const findTurn = async ({
  conversationId,
  lastEventId,
  turnTaskId,
}: {
  conversationId: mongoose.Types.ObjectId;
  lastEventId?: number;
  turnTaskId?: string;
}): Promise<string | undefined> => {
  const events = registerHarnessEvent();
  if (turnTaskId) {
    // A stale or foreign id (a legacy stream id, another conversation's turn) is ignored.
    const [known] = await events
      .find({streamId: conversationId, taskId: turnTaskId, type: HARNESS_EVENT_TYPES.turnStarted})
      .select({_id: 1})
      .limit(1)
      .lean();
    if (known) {
      return turnTaskId;
    }
  }
  if (lastEventId !== undefined) {
    const [seen] = await events
      .find({seq: lastEventId, streamId: conversationId})
      .select({payload: 1})
      .limit(1)
      .lean();
    const seenTurn = ((seen?.payload ?? {}) as TurnEventPayload).turnTaskId;
    if (seenTurn) {
      return seenTurn;
    }
  }
  const [latest] = await events
    .find({streamId: conversationId, type: HARNESS_EVENT_TYPES.turnStarted})
    .sort({seq: -1})
    .select({taskId: 1})
    .limit(1)
    .lean();
  return latest?.taskId ? String(latest.taskId) : undefined;
};

/** The text a finished turn left in the history, for replies shown as one document. */
const storedReplyText = async (historyId: mongoose.Types.ObjectId): Promise<string> => {
  const history = await GptHistory.findById(historyId).select({prompts: 1}).lean();
  return (history?.prompts ?? []).findLast((row) => row.type === "assistant")?.text ?? "";
};

/**
 * Re-attaches to a harness-backed conversation's turn from its event log, on any instance.
 * Replays what the client missed (after `lastEventId`, or the reply text from `offset`), then
 * tails live events until the turn finishes and sends `{done}`. The turn itself is run by
 * whichever harness holds its lease, so this only reads.
 */
export const streamHarnessResume = async ({
  conversationId,
  historyId,
  isClosed,
  isView,
  lastEventId,
  offset,
  options,
  res,
  turnTaskId: requestedTurn,
}: ResumeParams): Promise<void> => {
  const historyIdText = String(historyId);
  const isHoldingText = options.uiBlocks !== undefined && options.uiBlocks !== false;
  let turnTaskId = await findTurn({conversationId, lastEventId, turnTaskId: requestedTurn});
  if (!turnTaskId && !isClosed()) {
    // A brand-new chat whose first POST is still being accepted has a history but no turn yet;
    // wait a bounded time for the turn to start instead of reporting an empty, finished chat.
    const history = await GptHistory.findById(historyId).select({prompts: 1}).lean();
    const isFirstTurnPending = (history?.prompts ?? []).length === 0;
    const deadline =
      Date.now() + (options.streamResumeFirstTurnWaitMs ?? FIRST_TURN_WAIT.toMillis());
    while (isFirstTurnPending && !turnTaskId && !isClosed() && Date.now() < deadline) {
      await sleep(EVENT_POLL_INTERVAL);
      turnTaskId = await findTurn({conversationId, lastEventId, turnTaskId: requestedTurn});
    }
  }

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  // A view client learns the history id and the reply so far from the first `{view}` frame.
  const tracker = isView
    ? createViewTracker({
        conversationId,
        historyId,
        write: (frame, meta) => writeFrame(res, frame, meta?.id),
      })
    : undefined;
  if (!tracker) {
    writeFrame(res, {
      historyId: historyIdText,
      resumed: true,
      ...(turnTaskId ? {streamId: turnTaskId} : {}),
    });
  }
  if (!turnTaskId) {
    await tracker?.send();
    writeFrame(res, {done: true, historyId: historyIdText});
    res.end();
    return;
  }

  const events = registerHarnessEvent();
  let cursor: number;
  let sentText: string;
  let requestKey: string | undefined;
  if (lastEventId !== undefined) {
    // The terminal frames (ask, view, done) share the id of the turn's `turnFinished` event. A
    // client cut after one of them but before `done` resumes at that id, so replay the event
    // itself; resuming after it would wait for a finish that is already in the log.
    const [finishedAtCursor] = await events
      .find({seq: lastEventId, streamId: conversationId, type: HARNESS_EVENT_TYPES.turnFinished})
      .select({payload: 1})
      .limit(1)
      .lean();
    const isCutInTerminalFrames =
      ((finishedAtCursor?.payload ?? {}) as TurnEventPayload).turnTaskId === turnTaskId;
    const resumeFrom = isCutInTerminalFrames ? lastEventId - 1 : lastEventId;
    const known = await scanText({conversationId, maxSeq: resumeFrom, turnTaskId});
    cursor = resumeFrom;
    sentText = known.text;
    requestKey = known.requestKey;
    if (tracker) {
      tracker.markBusy();
      if (!isHoldingText) {
        tracker.seedStreaming(known.text);
      }
      await tracker.send();
    }
  } else {
    const scanned = await scanText({conversationId, turnTaskId});
    const [finished] = await events
      .find({
        "payload.turnTaskId": turnTaskId,
        streamId: conversationId,
        type: HARNESS_EVENT_TYPES.turnFinished,
      })
      .sort({seq: -1})
      .limit(1)
      .lean();
    // A finished turn's committed reply is the text; its deltas can have expired.
    const text = finished
      ? isHoldingText
        ? await storedReplyText(historyId)
        : await replyTextOf({conversationId, turnTaskId})
      : scanned.text;
    cursor = finished ? finished.seq - 1 : scanned.seq;
    sentText = isHoldingText ? "" : text;
    requestKey = scanned.requestKey;
    if (tracker) {
      // The first view carries the reply so far, so no text frame replays it.
      if (!finished) {
        tracker.markBusy();
      }
      if (!finished && !isHoldingText) {
        tracker.seedStreaming(text);
      }
      await tracker.send();
    } else if (!isHoldingText && offset > 0) {
      // The client can have loaded a stale placeholder before reconnecting.
      writeFrame(res, {replace: true, text: text.slice(offset)});
    } else if (!isHoldingText && text) {
      writeFrame(res, {text});
    }
  }

  // Every frame the turn sends also updates the view.
  const emit = (frame: object, id?: number): void => {
    tracker?.apply(frame);
    writeFrame(res, frame, id);
  };
  try {
    while (!isClosed()) {
      const page = await events
        .find({seq: {$gt: cursor}, streamId: conversationId})
        .sort({seq: 1})
        .limit(EVENT_PAGE_SIZE)
        .lean();
      for (const event of page) {
        cursor = event.seq;
        const payload = (event.payload ?? {}) as TurnEventPayload;
        if (payload.turnTaskId !== turnTaskId) {
          continue;
        }
        if (event.type === HARNESS_EVENT_TYPES.delta && payload.text) {
          const isNewRequest = requestKey !== undefined && payload.requestKey !== requestKey;
          requestKey = payload.requestKey;
          if (isHoldingText) {
            continue;
          }
          sentText = isNewRequest ? payload.text : sentText + payload.text;
          emit(isNewRequest ? {replace: "text", text: sentText} : {text: payload.text}, event.seq);
          continue;
        }
        if (event.type === HARNESS_EVENT_TYPES.toolStarted) {
          emit(
            {
              toolCall: {
                args: payload.args ?? {},
                toolCallId: payload.toolCallId ?? "",
                toolName: payload.toolName ?? "",
              },
            },
            event.seq
          );
          continue;
        }
        if (event.type === HARNESS_EVENT_TYPES.toolFinished) {
          const isOk = payload.outcome?.status === "completed";
          const result = isOk
            ? (payload.outcome?.result?.value ?? null)
            : (payload.outcome?.error ?? `Tool call ${payload.outcome?.status ?? "ended"}`);
          emit(
            {
              toolResult: {
                result,
                toolCallId: payload.toolCallId ?? "",
                toolName: payload.toolName ?? "",
              },
            },
            event.seq
          );
          for (const frame of isOk ? mediaFramesOf(result) : []) {
            emit(frame, event.seq);
          }
          continue;
        }
        if (event.type !== HARNESS_EVENT_TYPES.turnFinished) {
          continue;
        }
        if (payload.status === "aborted") {
          emit({interrupted: true}, event.seq);
          await tracker?.sendTurnEnd({id: event.seq});
          emit({done: true, historyId: historyIdText}, event.seq);
          res.end();
          return;
        }
        const rawReply = await replyTextOf({conversationId, turnTaskId});
        // A turn whose sender is gone is finished here, so blocks are validated and stored.
        const finalized = isHoldingText
          ? await finalizeStoredReply({
              aiService: options.aiService,
              historyId,
              options,
              reply: rawReply,
            })
          : undefined;
        const reply = finalized ? finalized.stored : rawReply;
        if (reply !== sentText && (reply || sentText)) {
          // Deltas are best effort; the committed reply is what the history holds.
          const isAppend = !isHoldingText && reply.startsWith(sentText);
          emit(
            isAppend
              ? {text: reply.slice(sentText.length)}
              : isHoldingText
                ? {text: reply}
                : {replace: "text", text: reply},
            event.seq
          );
        }
        if (payload.status === "failed") {
          emit({error: payload.outcome?.error ?? "The reply failed"}, event.seq);
        }
        const pendingAsk =
          payload.outcome?.result?.finishReason === "client-tool"
            ? await recordPendingAsk({conversationId, historyId, options})
            : undefined;
        if (pendingAsk) {
          emit({ask: pendingAsk, historyId: historyIdText}, event.seq);
        }
        await tracker?.sendTurnEnd({
          id: event.seq,
          pendingAsk: pendingAsk ? {toolCallId: pendingAsk.toolCallId} : undefined,
        });
        const history = await GptHistory.findById(historyId).select({title: 1}).lean();
        emit(
          {
            done: true,
            historyId: historyIdText,
            ...(pendingAsk ? {pendingAsk: {toolCallId: pendingAsk.toolCallId}} : {}),
            ...(history?.title ? {title: history.title} : {}),
          },
          event.seq
        );
        res.end();
        return;
      }
      if (page.length === 0) {
        await sleep(EVENT_POLL_INTERVAL);
      }
    }
  } catch (error: unknown) {
    logger.error("Error resuming harness stream", {
      error: error instanceof Error ? error.message : String(error),
    });
    writeFrame(res, {error: error instanceof Error ? error.message : "Unknown error"});
  }
  res.end();
};
