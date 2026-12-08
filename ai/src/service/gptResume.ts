import {logger} from "@terreno/api";
import type express from "express";
import {DateTime, Duration} from "luxon";
import type mongoose from "mongoose";

import {registerHarnessEvent} from "../harness/models/harnessEvent";
import {GptHistory} from "../models/gptHistory";
import type {GptRouteOptions} from "../types";
import {HARNESS_EVENT_TYPES} from "../types/harness";
import type {ChatTurnEvent} from "./chatTurn";
import {createViewTracker} from "./gptViewState";
import {chatFinalizedOf, pendingAskOf, replyTextOf} from "./harnessChat";
import {
  createEventWaiter,
  framesOfEvent,
  type ReplayedFrame,
  replayTurn,
  signFrames,
  type TurnEventPayload,
  type TurnFrameState,
  turnTaskIdOfEvent,
} from "./harnessTurnFrames";

const FIRST_TURN_WAIT = Duration.fromObject({seconds: 10});
const EVENT_PAGE_SIZE = 200;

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

/**
 * The turn a resume follows: the requested one, else the turn the client's last event belongs to.
 * A client that names an event follows the turn running at that event (the latest turn started
 * at or before it), even when that event has expired, and never a turn that started later. Only a
 * client with no cursor follows the latest turn.
 */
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
    .find({
      streamId: conversationId,
      type: HARNESS_EVENT_TYPES.turnStarted,
      ...(lastEventId === undefined ? {} : {seq: {$lte: lastEventId}}),
    })
    .sort({seq: -1})
    .select({taskId: 1})
    .limit(1)
    .lean();
  return latest?.taskId ? String(latest.taskId) : undefined;
};

/** The text a finished turn stored on its own history row, for replies shown as one document. */
const storedReplyText = async ({
  historyId,
  turnTaskId,
}: {
  historyId: mongoose.Types.ObjectId;
  turnTaskId: string;
}): Promise<string | undefined> => {
  const history = await GptHistory.findById(historyId).select({prompts: 1}).lean();
  return (history?.prompts ?? []).findLast(
    (row) => row.type === "assistant" && row.streamId === turnTaskId
  )?.text;
};

/** Joins each run of plain `{text}` frames into one, keeping the last frame's seq. */
const coalesceText = (frames: ReplayedFrame[]): ReplayedFrame[] =>
  frames.reduce<ReplayedFrame[]>((joined, current) => {
    const previous = joined.at(-1);
    const textOf = (frame: ChatTurnEvent): string | undefined => {
      const fields = frame as {replace?: unknown; text?: unknown};
      return typeof fields.text === "string" && fields.replace === undefined
        ? fields.text
        : undefined;
    };
    const before = previous ? textOf(previous.frame) : undefined;
    const after = textOf(current.frame);
    if (before !== undefined && after !== undefined) {
      joined[joined.length - 1] = {frame: {text: before + after}, seq: current.seq};
      return joined;
    }
    joined.push(current);
    return joined;
  }, []);

/** Waits a bounded time for a brand-new chat's first turn to start. */
const waitForFirstTurn = async ({
  conversationId,
  historyId,
  isClosed,
  options,
}: {
  conversationId: mongoose.Types.ObjectId;
  historyId: mongoose.Types.ObjectId;
  isClosed: () => boolean;
  options: GptRouteOptions;
}): Promise<string | undefined> => {
  const history = await GptHistory.findById(historyId).select({prompts: 1}).lean();
  if ((history?.prompts ?? []).length > 0) {
    return undefined;
  }
  const deadline = DateTime.now().plus(
    options.streamResumeFirstTurnWaitMs === undefined
      ? FIRST_TURN_WAIT
      : Duration.fromMillis(options.streamResumeFirstTurnWaitMs)
  );
  const waiter = await createEventWaiter(conversationId);
  try {
    while (!isClosed() && DateTime.now() < deadline) {
      const turnTaskId = await findTurn({conversationId});
      if (turnTaskId) {
        return turnTaskId;
      }
      await waiter.wait();
    }
  } finally {
    waiter.close();
  }
  return undefined;
};

/**
 * Re-attaches to a harness-backed conversation's turn from its event log, on any instance.
 * Replays what the client missed (after `lastEventId`, or the turn so far, or the reply text from
 * `offset`), then tails live events until the turn finishes and sends `{done}`. The turn is run
 * and finalized by whichever harness holds its lease, so this only reads.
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
  if (!turnTaskId && !isClosed() && lastEventId === undefined) {
    // A brand-new chat whose first POST is still being accepted has a history but no turn yet;
    // wait a bounded time for the turn to start instead of reporting an empty, finished chat.
    turnTaskId = await waitForFirstTurn({conversationId, historyId, isClosed, options});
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
  let state: TurnFrameState;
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
    // The client has every frame up to its cursor; a view client gets them folded into its view.
    const known = await replayTurn({conversationId, isHoldingText, maxSeq: resumeFrom, turnTaskId});
    cursor = resumeFrom;
    state = known.state;
    if (tracker) {
      tracker.markBusy();
      for (const {frame} of known.frames) {
        tracker.apply(frame);
      }
      await tracker.send();
    }
  } else {
    const [finished] = await events
      .find({
        "payload.turnTaskId": turnTaskId,
        streamId: conversationId,
        type: HARNESS_EVENT_TYPES.turnFinished,
      })
      .sort({seq: -1})
      .limit(1)
      .lean();
    const known = await replayTurn({
      conversationId,
      isHoldingText,
      maxSeq: finished ? finished.seq - 1 : undefined,
      turnTaskId,
    });
    // A finished turn's committed reply is the text; its deltas can have expired.
    const text = finished
      ? isHoldingText
        ? ""
        : await replyTextOf({conversationId, turnTaskId})
      : known.state.sentText;
    cursor = finished ? finished.seq - 1 : known.seq;
    state = {...known.state, sentText: text};
    if (tracker) {
      // The first view carries the turn so far (text, tool calls, results), so nothing replays it.
      if (!finished) {
        tracker.markBusy();
        for (const {frame} of known.frames) {
          tracker.apply(frame);
        }
      }
      await tracker.send();
    } else if (!isHoldingText && offset > 0) {
      // The client can have loaded a stale placeholder before reconnecting.
      writeFrame(res, {replace: true, text: text.slice(offset)});
    } else if (finished) {
      if (text) {
        writeFrame(res, {text});
      }
    } else {
      // A client joining mid-turn gets the turn so far: its text, tool calls, results and media,
      // with each run of text in one frame.
      for (const {frame, seq} of coalesceText(known.frames)) {
        const [signed] = await signFrames({
          fileStorageService: options.fileStorageService,
          frames: [frame],
        });
        writeFrame(res, signed, seq);
      }
    }
  }

  // Every frame the turn sends also updates the view.
  const emit = (frame: object, id?: number): void => {
    tracker?.apply(frame);
    writeFrame(res, frame, id);
  };
  const waiter = await createEventWaiter(conversationId);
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
        if (turnTaskIdOfEvent(payload) !== turnTaskId) {
          continue;
        }
        const frames = await signFrames({
          fileStorageService: options.fileStorageService,
          frames: framesOfEvent({event, state}),
        });
        for (const frame of frames) {
          emit(frame, event.seq);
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
        // The turn finalized itself before it finished; this stream only sends what it stored.
        const chat = chatFinalizedOf(payload);
        const reply = chat
          ? isHoldingText
            ? ((await storedReplyText({historyId, turnTaskId})) ?? chat.shown)
            : chat.shown
          : await replyTextOf({conversationId, turnTaskId});
        if (reply !== state.sentText && (reply || state.sentText)) {
          // Deltas are best effort; the committed reply is what the history holds.
          const isAppend = !isHoldingText && reply.startsWith(state.sentText);
          emit(
            isAppend
              ? {text: reply.slice(state.sentText.length)}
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
          chat?.ask ??
          (payload.outcome?.result?.finishReason === "client-tool"
            ? await pendingAskOf({conversationId, options})
            : undefined);
        if (pendingAsk) {
          emit({ask: pendingAsk, historyId: historyIdText}, event.seq);
        }
        await tracker?.sendTurnEnd({
          id: event.seq,
          pendingAsk: pendingAsk ? {toolCallId: pendingAsk.toolCallId} : undefined,
        });
        const title =
          chat?.title ??
          (await GptHistory.findById(historyId).select({title: 1}).lean())?.title ??
          undefined;
        emit(
          {
            done: true,
            historyId: historyIdText,
            ...(pendingAsk ? {pendingAsk: {toolCallId: pendingAsk.toolCallId}} : {}),
            ...(title ? {title} : {}),
          },
          event.seq
        );
        res.end();
        return;
      }
      if (page.length === 0) {
        await waiter.wait();
      }
    }
  } catch (error: unknown) {
    logger.error("Error resuming harness stream", {
      error: error instanceof Error ? error.message : String(error),
    });
    writeFrame(res, {error: error instanceof Error ? error.message : "Unknown error"});
  } finally {
    waiter.close();
  }
  res.end();
};
