import {createHash} from "node:crypto";
import {Duration} from "luxon";
import mongoose from "mongoose";

import {isKeptInPieces, loadAttachmentPieces} from "../harness/attachmentPieces";
import {HarnessEventHub} from "../harness/eventHub";
import {registerHarnessEvent} from "../harness/models/harnessEvent";
import type {GptRouteOptions} from "../types";
import {
  HARNESS_EVENT_TYPES,
  HARNESS_MESSAGE_ROLES,
  type HarnessMessagePart,
} from "../types/harness";
import {type ChatTurnEvent, ownedUploadKeys} from "./chatTurn";
import {storedImageOf, withoutStoredImage} from "./generateImageTool";
import {logFailureRef, signedUrlOrStored} from "./safeLog";
import {storedFileOf, withoutStoredFile} from "./toolFiles";

/** The payload fields of the `delta`, `tool.*` and `turn.*` events a chat stream reads. */
export interface TurnEventPayload {
  args?: unknown;
  /** The committed message of a `message.created` event. */
  message?: {parts?: HarnessMessagePart[]; role?: string; turnTaskId?: unknown};
  outcome?: {
    error?: string;
    result?: {finalized?: unknown; finishReason?: string; value?: unknown};
    status?: string;
  };
  requestKey?: string;
  status?: string;
  text?: string;
  toolCallId?: string;
  toolName?: string;
  turnTaskId?: string;
}

/** An event as a chat stream reads it from the log. */
export interface TurnEvent {
  payload?: unknown;
  seq: number;
  type: string;
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** The `{image}` and `{file}` frames a tool's output asks for, beside its `{toolResult}`. */
const mediaFramesOf = (value: unknown): ChatTurnEvent[] => {
  const output = asRecord(value);
  const frames: ChatTurnEvent[] = [];
  // A pieces name in a tool's own output is never followed: only the file the server recorded
  // beside the result (`storedFileOf`) can name pieces.
  const image = asRecord(output?.image);
  if (
    typeof image?.url === "string" &&
    typeof image.mimeType === "string" &&
    !isKeptInPieces(image.url)
  ) {
    frames.push({image: {mimeType: image.mimeType, url: image.url}});
  }
  const file = asRecord(output?.file);
  if (
    typeof file?.url === "string" &&
    typeof file.mimeType === "string" &&
    typeof file.filename === "string" &&
    !isKeptInPieces(file.url)
  ) {
    frames.push({file: {filename: file.filename, mimeType: file.mimeType, url: file.url}});
  }
  return frames;
};

/**
 * A media frame stamped with the call whose result sent it, so a view files it under that call
 * rather than the latest one (parallel calls stream every call before their results).
 */
const withToolCallId = (frame: ChatTurnEvent, toolCallId: string): ChatTurnEvent => {
  if (!toolCallId) {
    return frame;
  }
  if ("image" in frame) {
    return {image: {...frame.image, toolCallId}};
  }
  if ("file" in frame) {
    return {file: {...frame.file, toolCallId}};
  }
  return frame;
};

/** The turn an event belongs to: its own `turnTaskId`, or that of the message it created. */
export const turnTaskIdOfEvent = (payload: TurnEventPayload): string | undefined => {
  if (payload.turnTaskId) {
    return payload.turnTaskId;
  }
  const messageTurn = payload.message?.turnTaskId;
  return messageTurn ? String(messageTurn) : undefined;
};

/** The `{image}` frames of the images the model returned inline in a committed answer. */
const answerImageFramesOf = (payload: TurnEventPayload): ChatTurnEvent[] => {
  if (payload.message?.role !== HARNESS_MESSAGE_ROLES.assistant) {
    return [];
  }
  return (payload.message.parts ?? []).flatMap((part): ChatTurnEvent[] =>
    part.type === "file" && part.url && part.mediaType?.startsWith("image/")
      ? [
          {
            image: {
              ...(part.gcsKey ? {gcsKey: part.gcsKey} : {}),
              mimeType: part.mediaType,
              url: part.url,
            },
          },
        ]
      : []
  );
};

/** What a stream has sent of a turn's reply so far. */
export interface TurnFrameState {
  /** uiBlocks replies are one document sent at the end, so no draft text is sent. */
  isHoldingText: boolean;
  requestKey?: string;
  sentText: string;
}

/**
 * The frames one event of the followed turn adds to a stream: text for a `delta` (a retried model
 * request restarts the reply with `{replace: "text"}`), `{toolCall}` for `tool.started`, and
 * `{toolResult}` plus its media for `tool.finished`. Other events add none.
 */
export const framesOfEvent = ({
  event,
  state,
}: {
  event: TurnEvent;
  state: TurnFrameState;
}): ChatTurnEvent[] => {
  const payload = (event.payload ?? {}) as TurnEventPayload;
  if (event.type === HARNESS_EVENT_TYPES.delta && payload.text) {
    const isNewRequest = state.requestKey !== undefined && payload.requestKey !== state.requestKey;
    state.requestKey = payload.requestKey;
    if (state.isHoldingText) {
      return [];
    }
    state.sentText = isNewRequest ? payload.text : state.sentText + payload.text;
    return [isNewRequest ? {replace: "text", text: state.sentText} : {text: payload.text}];
  }
  if (event.type === HARNESS_EVENT_TYPES.toolStarted) {
    return [
      {
        toolCall: {
          args: payload.args ?? {},
          toolCallId: payload.toolCallId ?? "",
          toolName: payload.toolName ?? "",
        },
      },
    ];
  }
  if (event.type === HARNESS_EVENT_TYPES.messageCreated) {
    return answerImageFramesOf(payload);
  }
  if (event.type === HARNESS_EVENT_TYPES.toolFinished) {
    const isOk = payload.outcome?.status === "completed";
    const recorded = isOk ? (payload.outcome?.result?.value ?? null) : undefined;
    const result = isOk
      ? withoutStoredFile(withoutStoredImage(recorded))
      : (payload.outcome?.error ?? `Tool call ${payload.outcome?.status ?? "ended"}`);
    // A generated image or a returned file is sent before its result, as on the legacy engine.
    const generated = storedImageOf(recorded);
    const file = storedFileOf(recorded);
    const toolCallId = payload.toolCallId ?? "";
    const stamp = (frame: ChatTurnEvent): ChatTurnEvent => withToolCallId(frame, toolCallId);
    return [
      ...(generated ? [stamp({image: generated})] : []),
      ...(file ? [stamp({file})] : []),
      {toolResult: {result, toolCallId, toolName: payload.toolName ?? ""}},
      ...(isOk ? mediaFramesOf(result).map(stamp) : []),
    ];
  }
  return [];
};

/**
 * A file frame whose bytes were kept in pieces, with its `url` the `data:` URL the legacy engine
 * streams and an `id` derived from the pieces' name, the same on every replay, which a client keys
 * the frame by. Pieces that expired send the frame in place marked `expired` with an empty `url`,
 * so every replay keeps the same frame indices and the client shows the download as expired
 * rather than twice. Other frames pass through unchanged.
 */
const inlineKeptFile = async (
  frame: ChatTurnEvent,
  conversationId: mongoose.Types.ObjectId
): Promise<ChatTurnEvent> => {
  if (!("file" in frame) || !isKeptInPieces(frame.file.url)) {
    return frame;
  }
  const id = `kept-${createHash("sha256").update(frame.file.url).digest("hex").slice(0, 24)}`;
  const bytes = await loadAttachmentPieces({conversationId, part: {url: frame.file.url}});
  if (!bytes) {
    return {file: {...frame.file, expired: true, id, url: ""}};
  }
  const url = `data:${frame.file.mimeType};base64,${Buffer.from(bytes).toString("base64")}`;
  return {file: {...frame.file, id, url}};
};

/**
 * Frames ready to send: a file kept in pieces inlined as its `data:` URL, and a stored image's or
 * file's `url` replaced by a signed URL for its
 * `gcsKey`, which is never persisted. Only a key the chat's owner uploaded (a `FileAttachment`
 * of `ownerId`) is signed, so a tool result that names another user's object never gets a URL
 * for it; any other key, and every key without storage that signs, sends the stored URL. Other
 * frames pass through unchanged.
 */
export const signFrames = async ({
  conversationId,
  fileStorageService,
  frames,
  ownerId,
}: {
  /** The conversation the frames are of: only pieces it kept are inlined. */
  conversationId: mongoose.Types.ObjectId;
  fileStorageService: GptRouteOptions["fileStorageService"];
  frames: ChatTurnEvent[];
  ownerId: mongoose.Types.ObjectId | undefined;
}): Promise<ChatTurnEvent[]> => {
  if (frames.some((frame) => "file" in frame && isKeptInPieces(frame.file.url))) {
    frames = await Promise.all(frames.map((frame) => inlineKeptFile(frame, conversationId)));
  }
  const keys = frames.flatMap((frame) => {
    if ("file" in frame && frame.file.gcsKey !== undefined) {
      return [frame.file.gcsKey];
    }
    if ("image" in frame && frame.image.gcsKey !== undefined) {
      return [frame.image.gcsKey];
    }
    return [];
  });
  if (keys.length === 0) {
    return frames;
  }
  const canSign = Boolean(fileStorageService && "getSignedUrl" in fileStorageService);
  const owned = canSign ? await ownedUploadKeys(keys, ownerId) : new Set<string>();
  const urlOf = async (gcsKey: string, stored: string): Promise<string> => {
    if (!owned.has(gcsKey) || !fileStorageService || !("getSignedUrl" in fileStorageService)) {
      return stored;
    }
    return signedUrlOrStored({
      gcsKey,
      getSignedUrl: (key) => fileStorageService.getSignedUrl(key),
      stored,
    });
  };
  return Promise.all(
    frames.map(async (frame) => {
      if ("file" in frame && frame.file.gcsKey !== undefined) {
        const {gcsKey, ...file} = frame.file;
        return {file: {...file, url: await urlOf(gcsKey, file.url)}};
      }
      if (!("image" in frame) || frame.image.gcsKey === undefined) {
        return frame;
      }
      const {gcsKey, ...image} = frame.image;
      return {image: {...image, url: await urlOf(gcsKey, image.url)}};
    })
  );
};

/**
 * Where a client is in a turn's stream: the event seq and the index of the frame within that
 * event's frames. One event can send several frames (a tool result and its image, or a turn's
 * last text, ask and `done`), so the seq alone cannot say which of them the client has.
 */
export interface EventCursor {
  index: number;
  seq: number;
}

const EVENT_ID_PATTERN = /^(\d+)(?:\.(\d+))?$/;

/**
 * Reads a `Last-Event-ID`: `seq` is the event's first frame, `seq.k` its frame k. A number past
 * `Number.MAX_SAFE_INTEGER` names no event (it cannot be told from its neighbors), so such an id
 * is no cursor at all.
 */
export const parseEventCursor = (text: string | undefined): EventCursor | undefined => {
  const match = EVENT_ID_PATTERN.exec((text ?? "").trim());
  if (!match) {
    return undefined;
  }
  const cursor = {index: match[2] === undefined ? 0 : Number(match[2]), seq: Number(match[1])};
  return Number.isSafeInteger(cursor.seq) && Number.isSafeInteger(cursor.index)
    ? cursor
    : undefined;
};

/** Whether `frame` is a reply text frame (appended or replacing), not an ask, error or status. */
export const isReplyTextFrame = (frame: object): frame is {replace?: unknown; text: string} =>
  typeof (frame as {text?: unknown}).text === "string" && !("ask" in frame);

/**
 * A turn's ending frames (finished or stopped) in fixed slots: the first is the reply text frame,
 * or undefined when the client's text needs none. Whether it needs one depends on the text the
 * stream sent, which a resume rebuilds from deltas that expire, so the slot is always numbered:
 * every writer takes an id for an empty slot without sending a frame, and the error, ask and
 * blocks frames after it keep their ids on every stream of the turn (D84).
 */
export const endingSlots = <F extends object>(frames: F[]): Array<F | undefined> =>
  frames[0] !== undefined && isReplyTextFrame(frames[0]) ? frames : [undefined, ...frames];

/**
 * Numbers the frames a stream writes for each event: the first frame of event `seq` gets the id
 * `seq`, the next `seq.1`, and so on. Every writer of a turn's frames (the POST stream and the
 * resume) numbers them this way, so a resume knows exactly which frames of an event a client has.
 */
export const createFrameIds = (): ((seq: number) => EventCursor & {id: string}) => {
  let lastSeq: number | undefined;
  let index = 0;
  return (seq) => {
    index = seq === lastSeq ? index + 1 : 0;
    lastSeq = seq;
    return {id: index === 0 ? String(seq) : `${seq}.${index}`, index, seq};
  };
};

/** A replayed frame with the seq of the event that made it. */
export interface ReplayedFrame {
  frame: ChatTurnEvent;
  /**
   * The frame shows media of a committed message (a model's inline image), which the history
   * already holds, so a view built from the history does not add it again.
   */
  isInHistory?: boolean;
  seq: number;
}

/**
 * Replays a turn's events up to `maxSeq` (all when omitted): the frames they make, in order, and
 * the state a stream that sent them is in. Used to seed a stream that joins a turn mid-way, so it
 * keeps the turn's tool calls, results and media, not only its text.
 */
export const replayTurn = async ({
  conversationId,
  isHoldingText,
  maxSeq,
  turnTaskId,
}: {
  conversationId: mongoose.Types.ObjectId;
  isHoldingText: boolean;
  maxSeq?: number;
  turnTaskId: string;
}): Promise<{frames: ReplayedFrame[]; seq: number; state: TurnFrameState}> => {
  const events = await registerHarnessEvent()
    .find({
      $or: [
        {"payload.turnTaskId": turnTaskId},
        {
          "payload.message.turnTaskId": mongoose.isValidObjectId(turnTaskId)
            ? new mongoose.Types.ObjectId(turnTaskId)
            : turnTaskId,
        },
      ],
      streamId: conversationId,
      type: {
        $in: [
          HARNESS_EVENT_TYPES.delta,
          HARNESS_EVENT_TYPES.messageCreated,
          HARNESS_EVENT_TYPES.toolStarted,
          HARNESS_EVENT_TYPES.toolFinished,
          HARNESS_EVENT_TYPES.turnStarted,
          HARNESS_EVENT_TYPES.turnFinished,
        ],
      },
      ...(maxSeq === undefined ? {} : {seq: {$lte: maxSeq}}),
    })
    .sort({seq: 1})
    .lean();
  const state: TurnFrameState = {isHoldingText, sentText: ""};
  const frames: ReplayedFrame[] = [];
  let seq = 0;
  for (const event of events) {
    // The stream's terminal handler sends a finished turn's last frames, so the replay stops
    // before `turnFinished` and the tail reads it, even when it landed while this replayed.
    if (event.type === HARNESS_EVENT_TYPES.turnFinished) {
      break;
    }
    seq = event.seq;
    const isInHistory = event.type === HARNESS_EVENT_TYPES.messageCreated;
    for (const frame of framesOfEvent({event, state})) {
      frames.push({frame, ...(isInHistory ? {isInHistory} : {}), seq: event.seq});
    }
  }
  return {frames, seq, state};
};

/** The longest a stream waits for the next event while the shared tail is open. */
const TAIL_WAIT = Duration.fromObject({seconds: 1});
/** Without the tail, a stream polls from this interval, doubling up to `POLL_MAX`. */
const POLL_MIN = Duration.fromObject({milliseconds: 50});
const POLL_MAX = Duration.fromObject({milliseconds: 500});

/** One change stream on the event log, shared by every chat stream in this process. */
const chatEventHub = new HarnessEventHub();

export interface EventWaiter {
  close: () => void;
  /** Resolves when the conversation may have a new event, or after a bounded wait. */
  wait: () => Promise<void>;
}

/**
 * Wakes a chat stream when its conversation logs an event. It rides the process's shared change
 * stream on the event log; a stream still reads the log itself, so a wake is only a hint, and
 * each wait is bounded. When the tail cannot open, it polls with backoff instead.
 */
export const createEventWaiter = async (
  conversationId: mongoose.Types.ObjectId
): Promise<EventWaiter> => {
  let hasNews = false;
  let wake: (() => void) | undefined;
  let unsubscribe: (() => void) | undefined;
  let pollDelay = POLL_MIN;
  const notify = (): void => {
    hasNews = true;
    wake?.();
  };
  try {
    unsubscribe = await chatEventHub.subscribe({
      deliver: notify,
      fail: () => {
        unsubscribe = undefined;
        notify();
      },
      streamId: String(conversationId),
    });
  } catch (error: unknown) {
    logFailureRef({
      error,
      level: "debug",
      message: "Chat stream polls the event log: the event tail is unavailable",
    });
  }
  return {
    close: () => {
      unsubscribe?.();
      unsubscribe = undefined;
      // A stream that stops while it waits goes on at once instead of after the wait.
      wake?.();
    },
    wait: async () => {
      if (hasNews) {
        hasNews = false;
        pollDelay = POLL_MIN;
        return;
      }
      const delay = unsubscribe ? TAIL_WAIT : pollDelay;
      if (!unsubscribe) {
        pollDelay = Duration.fromMillis(Math.min(pollDelay.toMillis() * 2, POLL_MAX.toMillis()));
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          wake = undefined;
          resolve();
        }, delay.toMillis());
        wake = (): void => {
          clearTimeout(timer);
          wake = undefined;
          resolve();
        };
      });
      if (hasNews) {
        pollDelay = POLL_MIN;
      }
      hasNews = false;
    },
  };
};
