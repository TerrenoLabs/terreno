import type mongoose from "mongoose";

import {registerHarnessConversation} from "../harness/models/harnessConversation";
import {GptHistory} from "../models/gptHistory";
import type {GptHistoryPrompt, GptRouteOptions} from "../types";
import {type AskIdentityFrame, askIdentityFrame, askIdentityOf} from "./askIdentity";
import {resolveStoredAttachmentUrls} from "./chatTurn";

/** The request header that opts a chat stream into `{view}` frames. */
export const CHAT_VIEW_HEADER = "x-terreno-chat-view";

/**
 * The ask a chat waits on. `turnTaskId` names the turn that asked, so an answer can name the ask
 * itself: a provider may hand out the same call id to a later turn's ask.
 */
export type GptViewPendingAsk = AskIdentityFrame;

export interface GptChatViewToolCall {
  args?: unknown;
  result?: unknown;
  toolCallId: string;
  toolName: string;
}

/**
 * A `{file}` frame's file as the stream sent it. A file kept in pieces carries the `id` a client
 * keys it by, the same on every replay, and once its pieces expired `expired: true` and an empty
 * `url` (D78).
 */
export interface GptChatViewFile {
  expired?: boolean;
  filename: string;
  id?: string;
  mimeType: string;
  url: string;
}

/**
 * An `{image}` or `{file}` frame of the reply in flight, as the stream sent it, with the call of
 * the tool that sent it: the call the frame names, or the turn's latest tool call when it arrived
 * for a frame that names none.
 */
export type GptChatViewMedia = (
  | {image: {mimeType: string; url: string}}
  | {file: GptChatViewFile}
) & {
  toolCallId?: string;
  /** Which of the turn's calls with `toolCallId` sent it, from 1 in call order (D84). */
  toolCallOccurrence?: number;
};

/**
 * A file a tool of the finished turn sent that the transcript does not hold (a `data:` file, kept
 * in pieces, which the history never stores), kept on the idle view beside the call that sent it.
 */
export interface GptChatViewDownload {
  file: GptChatViewFile;
  toolCallId: string;
  /**
   * Which of the turn's calls with `toolCallId` sent the file, from 1 in call order, so a turn
   * whose provider reused a call id still names the one result the file belongs to (D84).
   */
  toolCallOccurrence: number;
}

export interface GptChatViewStreaming {
  /** Images and files the turn's tools sent so far, so a client that joins late shows them. */
  media?: GptChatViewMedia[];
  text: string;
  toolCalls: GptChatViewToolCall[];
}

/** The whole chat a client renders: the projected transcript plus the reply in flight. */
export interface GptChatViewState {
  /**
   * On the idle view a turn ends with: the files its tools sent that `messages` cannot show, by
   * the tool call that sent each, so a client that joins or reloads after the turn keeps them.
   */
  downloads?: GptChatViewDownload[];
  historyId: string;
  messages: GptHistoryPrompt[];
  pendingAsk?: GptViewPendingAsk;
  queued: number;
  status: "idle" | "busy";
  streaming?: GptChatViewStreaming;
}

export type GptChatViewEvent =
  | {text: string; type: "text"}
  | {text: string; type: "replaceText"}
  | {args?: unknown; toolCallId: string; toolName: string; type: "toolCall"}
  | {result: unknown; toolCallId: string; toolName?: string; type: "toolResult"}
  | {media: GptChatViewMedia; type: "media"}
  | {downloads?: GptChatViewDownload[]; messages: GptHistoryPrompt[]; type: "turnEnd"}
  | {messages: GptHistoryPrompt[]; type: "messages"}
  | {queued: number; type: "queued"}
  | {pendingAsk: GptViewPendingAsk | undefined; type: "pendingAsk"}
  | {type: "busy"};

export const createGptChatView = (historyId: string): GptChatViewState => ({
  historyId,
  messages: [],
  queued: 0,
  status: "idle",
});

const streamingOf = (view: GptChatViewState): GptChatViewStreaming =>
  view.streaming ?? {text: "", toolCalls: []};

/** The latest call with `toolCallId` that has no result yet, or -1. */
const openCallIndex = (calls: ReadonlyArray<GptChatViewToolCall>, toolCallId: string): number =>
  calls.findLastIndex((call) => call.toolCallId === toolCallId && !("result" in call));

/** Returns the view after one event; the input view is never mutated. */
export const reduceGptChatView = (
  view: GptChatViewState,
  event: GptChatViewEvent
): GptChatViewState => {
  const streaming = streamingOf(view);
  switch (event.type) {
    case "text":
      return {
        ...view,
        status: "busy",
        streaming: {...streaming, text: streaming.text + event.text},
      };
    case "replaceText":
      return {...view, status: "busy", streaming: {...streaming, text: event.text}};
    case "toolCall": {
      // A frame for a call still waiting on its result is that call again (a replayed frame);
      // a call whose id an answered call already used is a new call (D40).
      const open = openCallIndex(streaming.toolCalls, event.toolCallId);
      const call = {args: event.args, toolCallId: event.toolCallId, toolName: event.toolName};
      return {
        ...view,
        status: "busy",
        streaming: {
          ...streaming,
          toolCalls:
            open >= 0
              ? streaming.toolCalls.map((current, index) => (index === open ? call : current))
              : [...streaming.toolCalls, call],
        },
      };
    }
    case "toolResult": {
      // A result answers the latest call with its id that has no result yet.
      const open = openCallIndex(streaming.toolCalls, event.toolCallId);
      return {
        ...view,
        status: "busy",
        streaming: {
          ...streaming,
          toolCalls: streaming.toolCalls.map((call, index) =>
            index === open ? {...call, result: event.result} : call
          ),
        },
      };
    }
    case "media": {
      // A medium belongs to the call its frame names; a frame that names none (the legacy engine)
      // arrives after its call, so it belongs to the latest call shown.
      const toolCallId = event.media.toolCallId ?? streaming.toolCalls.at(-1)?.toolCallId;
      // It belongs to the latest call with that id: calls are appended in order, so that call's
      // occurrence is the count of the turn's calls with the id so far (from 1, as the client's
      // `askOccurrenceAt` counts).
      const toolCallOccurrence = toolCallId
        ? Math.max(1, streaming.toolCalls.filter((call) => call.toolCallId === toolCallId).length)
        : undefined;
      const media = toolCallId ? {...event.media, toolCallId, toolCallOccurrence} : event.media;
      return {
        ...view,
        status: "busy",
        streaming: {...streaming, media: [...(streaming.media ?? []), media]},
      };
    }
    case "busy":
      return {...view, status: "busy"};
    case "messages":
      return {...view, messages: event.messages};
    case "turnEnd": {
      const {downloads: _downloads, streaming: _streaming, ...rest} = view;
      const downloads = event.downloads ?? unprojectedDownloadsOf(view.streaming);
      return {
        ...rest,
        ...(downloads.length > 0 ? {downloads} : {}),
        messages: event.messages,
        status: "idle",
      };
    }
    case "queued":
      return {...view, queued: event.queued};
    case "pendingAsk": {
      const {pendingAsk: _pendingAsk, ...rest} = view;
      return event.pendingAsk ? {...rest, pendingAsk: event.pendingAsk} : rest;
    }
    default:
      return view;
  }
};

/**
 * Whether the transcript can show `file`: a stored key or a link is projected onto the history,
 * while a `data:` file (kept in pieces) or an expired one exists only in the turn's stream.
 */
const isUnprojectedFile = (file: GptChatViewFile): boolean =>
  file.expired === true || file.url.startsWith("data:");

/** The files of a reply in flight that the transcript will not hold, by the call that sent each. */
const unprojectedDownloadsOf = (
  streaming: GptChatViewStreaming | undefined
): GptChatViewDownload[] =>
  (streaming?.media ?? []).flatMap((media): GptChatViewDownload[] =>
    "file" in media && media.toolCallId && isUnprojectedFile(media.file)
      ? [
          {
            file: media.file,
            toolCallId: media.toolCallId,
            toolCallOccurrence: media.toolCallOccurrence ?? 1,
          },
        ]
      : []
  );

/** The file a download names: its kept id, else its link (the client's `isSameFile`). */
const fileKeyOf = (download: GptChatViewDownload): string =>
  download.file.id !== undefined ? `id:${download.file.id}` : `url:${download.file.url}`;

/**
 * A finished turn's downloads for a late join: every recorded one (each file once per call
 * occurrence, as the client shows each file once on its result row), then each live one that is
 * not a replayed copy of a recorded one. A late join's live view counts call occurrences only
 * from the frames it saw, so a copy is matched to a recorded download of the same call and file,
 * one for one, whatever occurrence it names; a different call's file with the same bytes, or a
 * file with another name, is its own download (R23 codex R8).
 */
const turnDownloads = ({
  live,
  recorded,
}: {
  live: GptChatViewDownload[];
  recorded: GptChatViewDownload[];
}): GptChatViewDownload[] => {
  const seen = new Set<string>();
  const kept = recorded.filter((download) => {
    const key = `${download.toolCallId}\u0000${download.toolCallOccurrence}\u0000${fileKeyOf(download)}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
  const copyKeyOf = (download: GptChatViewDownload): string =>
    `${download.toolCallId}\u0000${fileKeyOf(download)}\u0000${download.file.filename}`;
  const unmatched = new Map<string, number>();
  for (const download of kept) {
    const key = copyKeyOf(download);
    unmatched.set(key, (unmatched.get(key) ?? 0) + 1);
  }
  const added = live.filter((download) => {
    const key = copyKeyOf(download);
    const count = unmatched.get(key) ?? 0;
    if (count > 0) {
      unmatched.set(key, count - 1);
      return false;
    }
    return true;
  });
  return [...kept, ...added];
};

/**
 * The events that decide which call sent a medium: calls, the results that close them, and the
 * media. Replaying them through `reduceGptChatView` counts occurrences exactly as the live view
 * does, so a reused call id and a result from an earlier turn's call name the same occurrence in
 * both (D84).
 */
const CALL_EVENT_TYPES: ReadonlySet<GptChatViewEvent["type"]> = new Set([
  "media",
  "toolCall",
  "toolResult",
]);

/** The downloads the frames of a finished turn carry, for a view that joins after it ended. */
const downloadsOfFrames = (frames: ReadonlyArray<object>): GptChatViewDownload[] => {
  let view = reduceGptChatView(createGptChatView(""), {type: "busy"});
  for (const frame of frames) {
    const event = viewEventOfFrame(frame as Record<string, unknown>);
    if (event && CALL_EVENT_TYPES.has(event.type)) {
      view = reduceGptChatView(view, event);
    }
  }
  return unprojectedDownloadsOf(view.streaming);
};

/** The call a media frame names as the one whose result sent it, when it names one. */
const toolCallOf = (media: {toolCallId?: unknown}): {toolCallId?: string} =>
  typeof media.toolCallId === "string" && media.toolCallId ? {toolCallId: media.toolCallId} : {};

/** Maps a stream frame onto the view event it implies, when it changes the view. */
export const viewEventOfFrame = (frame: Record<string, unknown>): GptChatViewEvent | undefined => {
  if (typeof frame.text === "string") {
    return frame.replace === undefined
      ? {text: frame.text, type: "text"}
      : // A replace frame restarts the reply; `replace: true` replaces what the client shows.
        {text: frame.text, type: "replaceText"};
  }
  const call = frame.toolCall as {args?: unknown; toolCallId?: string; toolName?: string};
  if (call && typeof call === "object") {
    return {
      args: call.args,
      toolCallId: call.toolCallId ?? "",
      toolName: call.toolName ?? "",
      type: "toolCall",
    };
  }
  const image = frame.image as
    | {mimeType?: unknown; toolCallId?: unknown; url?: unknown}
    | undefined;
  if (image && typeof image.url === "string" && typeof image.mimeType === "string") {
    return {
      media: {image: {mimeType: image.mimeType, url: image.url}, ...toolCallOf(image)},
      type: "media",
    };
  }
  const file = frame.file as
    | {
        expired?: unknown;
        filename?: unknown;
        id?: unknown;
        mimeType?: unknown;
        toolCallId?: unknown;
        url?: unknown;
      }
    | undefined;
  if (
    file &&
    typeof file.url === "string" &&
    typeof file.mimeType === "string" &&
    typeof file.filename === "string"
  ) {
    return {
      media: {
        file: {
          ...(file.expired === true ? {expired: true} : {}),
          filename: file.filename,
          ...(typeof file.id === "string" ? {id: file.id} : {}),
          mimeType: file.mimeType,
          url: file.url,
        },
        ...toolCallOf(file),
      },
      type: "media",
    };
  }
  const outcome = frame.toolResult as {result?: unknown; toolCallId?: string; toolName?: string};
  if (outcome && typeof outcome === "object") {
    return {
      result: outcome.result,
      toolCallId: outcome.toolCallId ?? "",
      toolName: outcome.toolName,
      type: "toolResult",
    };
  }
  return undefined;
};

/**
 * The projected transcript rows of a history, with stored attachments signed as the history read
 * path signs them: a view replaces what the client shows, so an unsigned storage URL would break
 * an image in a private bucket. Only the owner streams a history, so the owner's uploads are
 * signed.
 */
const loadViewMessages = async ({
  fileStorageService,
  historyId,
}: {
  fileStorageService?: GptRouteOptions["fileStorageService"];
  historyId: mongoose.Types.ObjectId;
}): Promise<{messages: GptHistoryPrompt[]; pendingAsk?: GptViewPendingAsk}> => {
  // One read: the ask's call id and asking turn come from the same snapshot as the transcript,
  // so an answer and a later ask that reuses the call id cannot pair the old card with a new turn.
  const history = await GptHistory.findById(historyId)
    .select({"pendingAsk.toolCallId": 1, "pendingAsk.turnTaskId": 1, prompts: 1, userId: 1})
    .lean();
  const prompts = (history?.prompts ?? []) as GptHistoryPrompt[];
  const toolCallId = history?.pendingAsk?.toolCallId;
  const turnTaskId = history?.pendingAsk?.turnTaskId;
  return {
    messages: await resolveStoredAttachmentUrls(prompts, history?.userId, fileStorageService),
    ...(toolCallId
      ? {pendingAsk: askIdentityFrame(askIdentityOf({historyId, toolCallId, turnTaskId}))}
      : {}),
  };
};

/** How many submissions wait behind the running turn. */
const loadQueuedCount = async (conversationId: mongoose.Types.ObjectId): Promise<number> => {
  const conversation = await registerHarnessConversation()
    .findById(conversationId)
    .select({queued: 1})
    .lean();
  return conversation?.queued?.length ?? 0;
};

/**
 * The transcript a busy view shows beside the reply in flight. The turn's reply is projected as
 * a complete row when the model's last step commits, before the turn ends (its finalizer may
 * still title the chat), and the stream already shows that text as streaming: the row keeps its
 * place and media but not its text until the turn ends, so the reply is shown once and not as a
 * saved row early (D84), whether or not the replay holds text yet. A row that only held the text
 * is left out only when it ends the transcript; every other row keeps its index, its text blanked,
 * so a view that follows an earlier, finished turn (a resume by its cursor) shows that reply once
 * and never moves a later saved reply, whose index a client rates by (R24 codex R7).
 */
const withoutReplyInFlight = ({
  messages,
  turnTaskId,
  view,
}: {
  messages: GptHistoryPrompt[];
  turnTaskId: string | undefined;
  view: GptChatViewState;
}): GptHistoryPrompt[] => {
  // Also before the replay has any text (a resume from the turn's start frame): the tail sends
  // the reply's deltas as streaming, so the projected row never shows it first (R23 codex R7).
  if (!turnTaskId || view.status !== "busy") {
    return messages;
  }
  const isReplyText = (row: GptHistoryPrompt | undefined): boolean =>
    row?.type === "assistant" && row.streamId === turnTaskId && !!row.text;
  let end = messages.length;
  while (end > 0 && isReplyText(messages[end - 1]) && !messages[end - 1]?.content?.length) {
    end -= 1;
  }
  return messages.slice(0, end).map((row) => (isReplyText(row) ? {...row, text: ""} : row));
};

export interface ViewTracker {
  /** Folds a stream frame into the view; does not send anything. */
  apply: (frame: object) => void;
  /**
   * Marks turn `turnTaskId` as running, before any text or tool frame arrives. Until it ends, the
   * view's transcript leaves out that turn's reply rows the stream shows as the reply in flight.
   */
  markBusy: (turnTaskId: string) => void;
  /** Sends the view as it stands, reloading the transcript and queue count first. */
  send: (meta?: {id?: number}) => Promise<void>;
  /** Ends the turn: reloads the transcript, clears the streaming reply, and sends the view. */
  /**
   * Ends the turn: the view goes idle with the transcript and the pending ask reloaded from the
   * history. The ask is always the history's current one, never the ending turn's own, so a
   * replayed older turn cannot show an ask the user already answered (D46).
   */
  sendTurnEnd: (params?: {id?: number}) => Promise<void>;
  /**
   * Keeps the downloads of a finished turn's replayed frames for the idle view it ends with, for
   * a client that joins after the turn ended (no reply in flight to fold them from).
   */
  recordDownloads: (frames: ReadonlyArray<object>) => void;
  /** Seeds the reply in flight from text already streamed. */
  seedStreaming: (text: string) => void;
  /**
   * Whether the transcript this view last sent shows `image` on a row of turn `turnTaskId`: a
   * model's inline image is projected with its message, so a view built after that message
   * committed already shows it, and its frame must not add it again.
   */
  showsTurnImage: (params: {image: {gcsKey?: string; url?: string}; turnTaskId: string}) => boolean;
}

/**
 * Keeps one stream's view, for clients that sent `x-terreno-chat-view: 1`. Every stream on a
 * history rebuilds the same view from the projection and the turn's events, so two streams show
 * identical views at a turn boundary.
 */
export const createViewTracker = ({
  conversationId,
  fileStorageService,
  historyId,
  write,
}: {
  conversationId: mongoose.Types.ObjectId;
  /** Signs stored attachments in the view's transcript, when storage can sign. */
  fileStorageService?: GptRouteOptions["fileStorageService"];
  historyId: mongoose.Types.ObjectId;
  write: (frame: {view: GptChatViewState}, meta?: {id?: number}) => void;
}): ViewTracker => {
  let view = createGptChatView(String(historyId));
  let recorded: GptChatViewDownload[] | undefined;
  /** The turn in flight, while the view shows its reply as streaming. */
  let runningTurn: string | undefined;
  const refresh = async (): Promise<void> => {
    const [{messages, pendingAsk}, queued] = await Promise.all([
      loadViewMessages({fileStorageService, historyId}),
      loadQueuedCount(conversationId),
    ]);
    view = reduceGptChatView(view, {
      messages: withoutReplyInFlight({messages, turnTaskId: runningTurn, view}),
      type: "messages",
    });
    view = reduceGptChatView(view, {queued, type: "queued"});
    // The ask the chat waits on is stored on the history (a migrated chat's too), so even a
    // first view with no turn to replay shows it as pending.
    view = reduceGptChatView(view, {pendingAsk, type: "pendingAsk"});
  };
  return {
    apply: (frame) => {
      const event = viewEventOfFrame(frame as Record<string, unknown>);
      if (event) {
        view = reduceGptChatView(view, event);
      }
    },
    markBusy: (turnTaskId) => {
      runningTurn = turnTaskId;
      view = reduceGptChatView(view, {type: "busy"});
    },
    recordDownloads: (frames) => {
      recorded = downloadsOfFrames(frames);
    },
    seedStreaming: (text) => {
      view = reduceGptChatView(view, {text, type: "replaceText"});
    },
    send: async (meta) => {
      await refresh();
      write({view}, meta);
    },
    sendTurnEnd: async ({id} = {}) => {
      // The ended turn's reply is the transcript's now.
      runningTurn = undefined;
      await refresh();
      // A late join's view can hold a reply its terminal frames built after the recorded frames:
      // the turn's downloads are both, each file once, named as the recorded frames name it.
      view = reduceGptChatView(view, {
        ...(recorded
          ? {downloads: turnDownloads({live: unprojectedDownloadsOf(view.streaming), recorded})}
          : {}),
        messages: view.messages,
        type: "turnEnd",
      });
      write({view}, id === undefined ? undefined : {id});
    },
    showsTurnImage: ({image, turnTaskId}) =>
      view.messages.some(
        (row) =>
          row.type === "assistant" &&
          row.streamId === turnTaskId &&
          (row.content ?? []).some((part) => {
            const shown = part as {gcsKey?: unknown; url?: unknown};
            return image.gcsKey
              ? shown.gcsKey === image.gcsKey
              : image.url !== undefined && shown.url === image.url;
          })
      ),
  };
};
