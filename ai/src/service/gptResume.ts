import type express from "express";
import {DateTime, Duration} from "luxon";
import mongoose from "mongoose";

import {registerHarnessEvent} from "../harness/models/harnessEvent";
import {GptHistory} from "../models/gptHistory";
import type {GptRouteOptions} from "../types";
import {HARNESS_EVENT_TYPES} from "../types/harness";
import {askIdentityFrame, askIdentityOf} from "./askIdentity";
import {isHoldingStreamText} from "./blockDrafts";
import type {ChatTurnEvent} from "./chatTurn";
import {createViewTracker} from "./gptViewState";
import {finishedTurnFrames} from "./harnessChat";
import {interruptedTurnFrames} from "./harnessChatControl";
import {
  createEventWaiter,
  createFrameIds,
  type EventCursor,
  endingSlots,
  framesOfEvent,
  isReplyTextFrame,
  type ReplayedFrame,
  replayTurn,
  signFrames,
  type TurnEventPayload,
  type TurnFrameState,
  turnTaskIdOfEvent,
} from "./harnessTurnFrames";
import {logFailureRef, RESUME_FAILED_ERROR} from "./safeLog";

/** The `{error}` code a resume stream sends when reading or signing its frames fails. */

const FIRST_TURN_WAIT = Duration.fromObject({seconds: 10});
const EVENT_PAGE_SIZE = 200;

interface ResumeParams {
  conversationId: mongoose.Types.ObjectId;
  historyId: mongoose.Types.ObjectId;
  isClosed: () => boolean;
  /** The last frame the client saw (`Last-Event-ID`: `seq`, or `seq.k` within one event). */
  lastEventId?: EventCursor;
  /** Characters of the in-progress reply the client already shows. */
  offset: number;
  options: GptRouteOptions;
  /** The chat's owner: only stored files they uploaded get signed URLs. */
  ownerId: mongoose.Types.ObjectId;
  res: express.Response;
  /** The client sent `x-terreno-chat-view: 1`: it gets `{view}` frames. */
  isView?: boolean;
  /** The turn task to follow; defaults to the one `lastEventId` belongs to, else the latest. */
  turnTaskId?: string;
}

/** One thing a stream sends for an event: a frame, or (for a view client) the view's turn end. */
/**
 * One thing a resume sends for an event: a frame (numbered with the event's id, unless
 * `isUnnumbered`), or a view client's turn end.
 */
type OutgoingItem =
  | {frame: object; isUnnumbered?: true}
  | {turnEnd: true}
  /** An empty slot of a turn's ending (`endingSlots`): it takes its id and sends nothing. */
  | {isEmptySlot: true};

/**
 * A held reply's terminal frames for a client that shows a placeholder of unknown text: the
 * reply arrives as one whole `{replace: true}`. The frames keep the positions, and so the ids,
 * every other resume gives them: the replace takes the reply text slot (`endingSlots`), filled or
 * empty, so a cursor resume and an offset resume number the same terminal frames alike.
 */
const replacingShown = ({
  items,
  sentText,
}: {
  items: OutgoingItem[];
  sentText: string;
}): OutgoingItem[] => {
  const textAt = items.findIndex(
    (item) => "isEmptySlot" in item || ("frame" in item && isReplyTextFrame(item.frame))
  );
  if (textAt === -1) {
    return [{frame: {replace: true, text: sentText}, isUnnumbered: true}, ...items];
  }
  const slot = items[textAt] as {frame?: {replace?: unknown; text: string}};
  const whole = !slot.frame
    ? sentText
    : slot.frame.replace === undefined
      ? sentText + slot.frame.text
      : slot.frame.text;
  return items.map((item, index) =>
    index === textAt ? {frame: {replace: true, text: whole}} : item
  );
};

const writeFrame = (res: express.Response, payload: object, id?: string): void => {
  res.write(`${id === undefined ? "" : `id: ${id}\n`}data: ${JSON.stringify(payload)}\n\n`);
};

/**
 * The turn a resume follows: the requested one, else the turn the client's last event belongs to.
 * When the cursor belongs to a turn that started after the requested one, the cursor's turn wins.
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
  /** The turn running at the client's cursor: its event's turn, else the latest started by then. */
  const cursorTurn = async (): Promise<string | undefined> => {
    if (lastEventId === undefined) {
      return undefined;
    }
    const [seen] = await events
      .find({seq: lastEventId, streamId: conversationId})
      .select({payload: 1})
      .limit(1)
      .lean();
    const seenTurn = ((seen?.payload ?? {}) as TurnEventPayload).turnTaskId;
    if (seenTurn) {
      return seenTurn;
    }
    return latestTurn(lastEventId);
  };
  const latestTurn = async (atOrBefore?: number): Promise<string | undefined> => {
    const [latest] = await events
      .find({
        streamId: conversationId,
        type: HARNESS_EVENT_TYPES.turnStarted,
        ...(atOrBefore === undefined ? {} : {seq: {$lte: atOrBefore}}),
      })
      .sort({seq: -1})
      .select({taskId: 1})
      .limit(1)
      .lean();
    return latest?.taskId ? String(latest.taskId) : undefined;
  };
  const startSeqOf = async (taskId: string): Promise<number | undefined> => {
    const [started] = await events
      .find({streamId: conversationId, taskId, type: HARNESS_EVENT_TYPES.turnStarted})
      .select({seq: 1})
      .limit(1)
      .lean();
    return started?.seq;
  };
  const atCursor = await cursorTurn();
  // A stale or foreign id (a legacy UUID stream id, another conversation's turn) is ignored.
  if (turnTaskId && mongoose.isObjectIdOrHexString(turnTaskId)) {
    const requestedStart = await startSeqOf(turnTaskId);
    if (requestedStart !== undefined) {
      // A cursor in a later turn wins: the client already saw past the requested turn, whose
      // events before the cursor it has, so following that turn would wait forever.
      const cursorStart = atCursor ? await startSeqOf(atCursor) : undefined;
      if (atCursor && cursorStart !== undefined && cursorStart > requestedStart) {
        return atCursor;
      }
      return turnTaskId;
    }
  }
  return atCursor ?? (lastEventId === undefined ? latestTurn() : undefined);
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
 * The client's `Last-Event-ID` held to the conversation's event stream. A cursor past the
 * stream's last event names frames no stream sent (a client's bad id, or one from another
 * deployment's log): the client is taken to have every frame through that last event, so the
 * stream resumes from there and still sees every later event, the followed turn's end included
 * (D86). A conversation with no events has no cursor to resume from.
 */
const cursorWithinStream = async ({
  conversationId,
  cursor,
}: {
  conversationId: mongoose.Types.ObjectId;
  cursor: EventCursor | undefined;
}): Promise<EventCursor | undefined> => {
  if (!cursor) {
    return undefined;
  }
  const [last] = await registerHarnessEvent()
    .find({streamId: conversationId})
    .sort({seq: -1})
    .select({seq: 1})
    .limit(1)
    .lean();
  if (!last) {
    return undefined;
  }
  return cursor.seq > last.seq ? {index: Number.MAX_SAFE_INTEGER, seq: last.seq} : cursor;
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
  isClosed: isCallerClosed,
  isView,
  lastEventId: requestedCursor,
  offset,
  options,
  ownerId,
  res,
  turnTaskId: requestedTurn,
}: ResumeParams): Promise<void> => {
  // The stream ends when its response closes (the client went away), whatever the caller's
  // `isClosed` says, and a wait on the event tail wakes at once.
  let isResponseClosed = false;
  let waiter: Awaited<ReturnType<typeof createEventWaiter>> | undefined;
  res.once("close", () => {
    isResponseClosed = true;
    waiter?.close();
  });
  const isClosed = (): boolean => isResponseClosed || isCallerClosed();
  const historyIdText = String(historyId);
  const isHoldingText = await isHoldingStreamText({
    conversationId,
    isRouteBlocks: options.uiBlocks !== undefined && options.uiBlocks !== false,
  });
  let lastEventId = await cursorWithinStream({conversationId, cursor: requestedCursor});
  let turnTaskId = await findTurn({
    conversationId,
    lastEventId: lastEventId?.seq,
    turnTaskId: requestedTurn,
  });
  if (!turnTaskId && !isClosed() && lastEventId === undefined) {
    // A brand-new chat whose first POST is still being accepted has a history but no turn yet;
    // wait a bounded time for the turn to start instead of reporting an empty, finished chat.
    turnTaskId = await waitForFirstTurn({conversationId, historyId, isClosed, options});
  }

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  try {
    // Frames of one event are numbered as the POST stream numbers them, so ids match across both.
    const frameIds = createFrameIds();
    const write = (frame: object, seq?: number): void => {
      writeFrame(res, frame, seq === undefined ? undefined : frameIds(seq).id);
    };
    // A view client learns the history id and the reply so far from the first `{view}` frame.
    const tracker = isView
      ? createViewTracker({
          conversationId,
          fileStorageService: options.fileStorageService,
          historyId,
          write: (frame, meta) => write(frame, meta?.id),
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
      // A chat with no turn (an untouched migrated chat) can still wait on an ask.
      const waiting = (
        await GptHistory.findById(historyId)
          .select({"pendingAsk.toolCallId": 1, "pendingAsk.turnTaskId": 1})
          .lean()
      )?.pendingAsk;
      writeFrame(res, {
        done: true,
        historyId: historyIdText,
        ...(waiting?.toolCallId
          ? {
              pendingAsk: askIdentityFrame(
                askIdentityOf({
                  historyId,
                  toolCallId: waiting.toolCallId,
                  turnTaskId: waiting.turnTaskId,
                })
              ),
            }
          : {}),
      });
      res.end();
      return;
    }
    const followed = turnTaskId;

    const events = registerHarnessEvent();
    let cursor: number;
    let state: TurnFrameState;

    /** Everything the stream sends for one event, in order: frames, the view's turn end, `done`. */
    const outgoingOf = async (event: {
      payload?: unknown;
      seq: number;
      type: string;
    }): Promise<{isLast: boolean; items: OutgoingItem[]}> => {
      const payload = (event.payload ?? {}) as TurnEventPayload;
      const frames = await signFrames({
        conversationId,
        fileStorageService: options.fileStorageService,
        frames: framesOfEvent({event: event as never, state}),
        ownerId,
      });
      const items: OutgoingItem[] = frames.map((frame) => ({frame}));
      if (event.type !== HARNESS_EVENT_TYPES.turnFinished) {
        return {isLast: false, items};
      }
      /** The turn's ending frames, as a placeholder-showing client gets them when it does. */
      const endingOf = (frames: object[]): OutgoingItem[] => {
        const ending: OutgoingItem[] = endingSlots(frames).map((frame) =>
          frame ? {frame} : {isEmptySlot: true}
        );
        return isReplacingShown
          ? replacingShown({items: ending, sentText: state.sentText})
          : ending;
      };
      if (payload.status === "aborted") {
        const ending = await interruptedTurnFrames({
          conversationId,
          sentText: state.sentText,
          turnTaskId: followed,
        });
        items.push(
          ...endingOf(ending),
          {turnEnd: true},
          {frame: {done: true, historyId: historyIdText}}
        );
        return {isLast: true, items};
      }
      const finished = await finishedTurnFrames({
        conversationId,
        historyId,
        isHoldingText,
        options,
        payload,
        sentText: state.sentText,
        turnTaskId: followed,
      });
      const {pendingAsk, title} = finished;
      items.push(
        ...endingOf(finished.frames),
        {turnEnd: true},
        {
          frame: {
            done: true,
            historyId: historyIdText,
            ...(pendingAsk ? {pendingAsk: askIdentityFrame(pendingAsk)} : {}),
            ...(title ? {title} : {}),
          },
        }
      );
      return {isLast: true, items};
    };

    /**
     * A non-view resume of a held (blocks) reply whose client may show a placeholder of unknown
     * text (`offset > 0`, or a cursor whose event expired) ends with one whole replace, whether
     * the turn finished or was stopped.
     */
    let isReplacingShown = false;

    /** True for a view client that joined a finished turn: its first view shows the reply. */
    let isReplyInView = false;

    /**
     * Folds replayed frames into the view a client joins with: stored media gets signed URLs
     * (the view keeps only the URL), and a model's inline image, already in the history the view
     * shows, is not added again.
     */
    const foldIntoView = async ({
      frames,
      tracker: view,
    }: {
      frames: ReplayedFrame[];
      tracker: NonNullable<typeof tracker>;
    }): Promise<void> => {
      const signed = await signFrames({
        conversationId,
        fileStorageService: options.fileStorageService,
        frames: frames.filter((replayed) => !replayed.isInHistory).map(({frame}) => frame),
        ownerId,
      });
      for (const frame of signed) {
        view.apply(frame);
      }
    };

    /**
     * Sends one event's items under its seq, updating the view as they go. A committed message's
     * image (`isMessageEvent`) that the view's transcript already shows takes its id without being
     * sent, as a text frame of a reply already in view does.
     */
    const deliver = async (
      items: OutgoingItem[],
      seq: number,
      {isMessageEvent = false}: {isMessageEvent?: boolean} = {}
    ): Promise<void> => {
      for (const item of items) {
        if ("turnEnd" in item) {
          await tracker?.sendTurnEnd({id: seq});
          continue;
        }
        if ("isEmptySlot" in item) {
          frameIds(seq);
          continue;
        }
        if (item.isUnnumbered) {
          // Outside the event's numbered frames: it takes no id, so the ones after it keep theirs.
          writeFrame(res, item.frame);
          continue;
        }
        const image = (item.frame as {image?: {gcsKey?: string; url?: string}}).image;
        if (isMessageEvent && image && tracker?.showsTurnImage({image, turnTaskId: followed})) {
          frameIds(seq);
          continue;
        }
        tracker?.apply(item.frame);
        if (isReplyInView && "text" in item.frame) {
          // The view already shows the reply: the frame is not sent, but its id is used, so
          // the frames after it keep the ids every other stream gives them.
          frameIds(seq);
          continue;
        }
        write(item.frame, seq);
      }
    };

    if (lastEventId !== undefined) {
      // A cursor past the followed turn's end (a later event of no turn, or a cursor held to the
      // stream's last event) has the whole turn: it resumes at the turn's `turnFinished` event
      // with every frame of it seen, so the stream ends as the turn did instead of tailing events
      // that can never finish it (D86).
      const [finishedBefore] = await events
        .find({
          "payload.turnTaskId": followed,
          seq: {$lt: lastEventId.seq},
          streamId: conversationId,
          type: HARNESS_EVENT_TYPES.turnFinished,
        })
        .sort({seq: -1})
        .limit(1)
        .lean();
      if (finishedBefore) {
        lastEventId = {index: Number.MAX_SAFE_INTEGER, seq: finishedBefore.seq};
      }
      // The client has every frame before its cursor's event, and the first `index + 1` frames of
      // that event; a view client gets them folded into its view.
      const known = await replayTurn({
        conversationId,
        isHoldingText,
        maxSeq: lastEventId.seq - 1,
        turnTaskId: followed,
      });
      cursor = lastEventId.seq - 1;
      state = known.state;
      if (tracker) {
        tracker.markBusy(followed);
        await foldIntoView({frames: known.frames, tracker});
      }
      const [cutEvent] = await events
        .find({seq: lastEventId.seq, streamId: conversationId})
        .limit(1)
        .lean();
      const isCutInTurn =
        cutEvent !== undefined &&
        turnTaskIdOfEvent((cutEvent.payload ?? {}) as TurnEventPayload) === followed;
      if (!isCutInTurn) {
        cursor = lastEventId.seq;
        // The cursor's event has expired (deltas live an hour), so what the client shows of this
        // turn is unknown: the text the log still has replaces it, and the frames after it,
        // terminal ones included, finish the reply from there, so it is never shown twice.
        if (cutEvent === undefined && !tracker && !isHoldingText) {
          writeFrame(res, {replace: true, text: state.sentText});
        }
        // A held reply is sent once, at the turn's end, as a whole replace.
        isReplacingShown = cutEvent === undefined && !tracker && isHoldingText;
        await tracker?.send();
      } else {
        cursor = cutEvent.seq;
        const {isLast, items} = await outgoingOf(cutEvent);
        // The view's turn end is a frame only for a view client.
        const sendable = items.filter((item) => tracker || !("turnEnd" in item));
        const seenCount = Math.min(lastEventId.index + 1, sendable.length);
        // The items the client has are folded into the view it is sent, and keep their ids. A
        // committed message's frames are already in the history the view shows, as when the
        // prefix is folded, so a model's inline image is not shown twice.
        const isCutInHistory = cutEvent.type === HARNESS_EVENT_TYPES.messageCreated;
        let isTurnEnd = false;
        let lastSeenId: string | undefined;
        for (const item of sendable.slice(0, seenCount)) {
          lastSeenId = frameIds(cutEvent.seq).id;
          if ("turnEnd" in item) {
            isTurnEnd = true;
          } else if ("frame" in item && !isCutInHistory) {
            tracker?.apply(item.frame);
          }
        }
        if (tracker) {
          await (isTurnEnd ? tracker.sendTurnEnd() : tracker.send());
        }
        const rest = sendable.slice(seenCount);
        await deliver(rest, cutEvent.seq, {isMessageEvent: isCutInHistory});
        const last = sendable.at(-1);
        if (isLast && rest.length === 0 && last && "frame" in last) {
          // The client had the whole turn, `done` included: end this stream the same way.
          writeFrame(res, last.frame, lastSeenId);
        }
        if (isLast) {
          res.end();
          return;
        }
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
        turnTaskId: followed,
      });
      // A finished turn's stream ends as the original did, with its `turnFinished` event's frames
      // computed from the text replayed before it, exactly as a cursor resume computes them: so a
      // terminal frame id names the same frame on every resume. When the deltas expired, those
      // frames carry the whole reply the turn finalized.
      cursor = finished ? finished.seq - 1 : known.seq;
      state = known.state;
      if (tracker) {
        // The first view carries the turn so far (text, tool calls, results), so nothing replays it.
        // A finished turn's view holds its whole reply, so its ending sends no text frame.
        isReplyInView = Boolean(finished) && !isHoldingText;
        if (!finished) {
          tracker.markBusy(followed);
          await foldIntoView({frames: known.frames, tracker});
        } else {
          // The finished view keeps the files its tools sent that the transcript cannot hold.
          tracker.recordDownloads(
            await signFrames({
              conversationId,
              fileStorageService: options.fileStorageService,
              frames: known.frames.map(({frame}) => frame),
              ownerId,
            })
          );
        }
        await tracker.send();
      } else if (isHoldingText && offset > 0) {
        // The held reply is sent once, when the turn has validated it, as a whole replace.
        isReplacingShown = true;
      } else if (!isHoldingText && offset > 0) {
        // The client can have loaded a stale placeholder before reconnecting: the reply so far
        // replaces it, and the terminal frames finish it as they finish any resume.
        writeFrame(res, {replace: true, text: known.state.sentText});
      } else {
        // A client joining without a cursor gets the turn so far: its text, tool calls, results and media,
        // with each run of text in one frame.
        for (const {frame, seq} of coalesceText(known.frames)) {
          const [signed] = await signFrames({
            conversationId,
            fileStorageService: options.fileStorageService,
            frames: [frame],
            ownerId,
          });
          write(signed, seq);
        }
      }
    }

    waiter = await createEventWaiter(conversationId);
    if (isResponseClosed) {
      waiter.close();
    }
    while (!isClosed()) {
      const page = await events
        .find({seq: {$gt: cursor}, streamId: conversationId})
        .sort({seq: 1})
        .limit(EVENT_PAGE_SIZE)
        .lean();
      for (const event of page) {
        cursor = event.seq;
        const payload = (event.payload ?? {}) as TurnEventPayload;
        if (turnTaskIdOfEvent(payload) !== followed) {
          continue;
        }
        const {isLast, items} = await outgoingOf(event);
        await deliver(items, event.seq, {
          isMessageEvent: event.type === HARNESS_EVENT_TYPES.messageCreated,
        });
        if (isLast) {
          res.end();
          return;
        }
      }
      if (page.length === 0) {
        await waiter.wait();
      }
    }
  } catch (error: unknown) {
    // Storage and database errors can carry provider diagnostics or file names: the log gets
    // the error's name and an opaque reference, and the client gets a stable code.
    const errorRef = logFailureRef({error, message: "Error resuming harness stream"});
    writeFrame(res, {error: RESUME_FAILED_ERROR, errorRef});
    writeFrame(res, {done: true, historyId: historyIdText});
  } finally {
    waiter?.close();
  }
  res.end();
};
