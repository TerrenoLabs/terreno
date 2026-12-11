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

/** An `{image}` or `{file}` frame of the reply in flight, as the stream sent it. */
export type GptChatViewMedia =
  | {image: {mimeType: string; url: string}}
  | {file: {filename: string; mimeType: string; url: string}};

export interface GptChatViewStreaming {
  /** Images and files the turn's tools sent so far, so a client that joins late shows them. */
  media?: GptChatViewMedia[];
  text: string;
  toolCalls: GptChatViewToolCall[];
}

/** The whole chat a client renders: the projected transcript plus the reply in flight. */
export interface GptChatViewState {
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
  | {messages: GptHistoryPrompt[]; type: "turnEnd"}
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
    case "media":
      return {
        ...view,
        status: "busy",
        streaming: {...streaming, media: [...(streaming.media ?? []), event.media]},
      };
    case "busy":
      return {...view, status: "busy"};
    case "messages":
      return {...view, messages: event.messages};
    case "turnEnd": {
      const {streaming: _streaming, ...rest} = view;
      return {...rest, messages: event.messages, status: "idle"};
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
  const image = frame.image as {mimeType?: unknown; url?: unknown} | undefined;
  if (image && typeof image.url === "string" && typeof image.mimeType === "string") {
    return {media: {image: {mimeType: image.mimeType, url: image.url}}, type: "media"};
  }
  const file = frame.file as {filename?: unknown; mimeType?: unknown; url?: unknown} | undefined;
  if (
    file &&
    typeof file.url === "string" &&
    typeof file.mimeType === "string" &&
    typeof file.filename === "string"
  ) {
    return {
      media: {file: {filename: file.filename, mimeType: file.mimeType, url: file.url}},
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
  conversationId,
  fileStorageService,
  historyId,
}: {
  conversationId: mongoose.Types.ObjectId;
  fileStorageService?: GptRouteOptions["fileStorageService"];
  historyId: mongoose.Types.ObjectId;
}): Promise<{messages: GptHistoryPrompt[]; pendingAsk?: GptViewPendingAsk}> => {
  const history = await GptHistory.findById(historyId)
    .select({"pendingAsk.toolCallId": 1, prompts: 1, userId: 1})
    .lean();
  const prompts = (history?.prompts ?? []) as GptHistoryPrompt[];
  const toolCallId = history?.pendingAsk?.toolCallId;
  const pending = toolCallId
    ? (
        await registerHarnessConversation()
          .findById(conversationId)
          .select({pendingToolCall: 1})
          .lean()
      )?.pendingToolCall
    : undefined;
  const turnTaskId =
    pending && (pending.askId ?? pending.toolCallId) === toolCallId
      ? pending.turnTaskId
      : undefined;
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

export interface ViewTracker {
  /** Folds a stream frame into the view; does not send anything. */
  apply: (frame: object) => void;
  /** Marks a turn as running, before any text or tool frame arrives. */
  markBusy: () => void;
  /** Sends the view as it stands, reloading the transcript and queue count first. */
  send: (meta?: {id?: number}) => Promise<void>;
  /** Ends the turn: reloads the transcript, clears the streaming reply, and sends the view. */
  /**
   * Ends the turn: the view goes idle with the transcript and the pending ask reloaded from the
   * history. The ask is always the history's current one, never the ending turn's own, so a
   * replayed older turn cannot show an ask the user already answered (D46).
   */
  sendTurnEnd: (params?: {id?: number}) => Promise<void>;
  /** Seeds the reply in flight from text already streamed. */
  seedStreaming: (text: string) => void;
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
  const refresh = async (): Promise<void> => {
    const [{messages, pendingAsk}, queued] = await Promise.all([
      loadViewMessages({conversationId, fileStorageService, historyId}),
      loadQueuedCount(conversationId),
    ]);
    view = reduceGptChatView(view, {messages, type: "messages"});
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
    markBusy: () => {
      view = reduceGptChatView(view, {type: "busy"});
    },
    seedStreaming: (text) => {
      view = reduceGptChatView(view, {text, type: "replaceText"});
    },
    send: async (meta) => {
      await refresh();
      write({view}, meta);
    },
    sendTurnEnd: async ({id} = {}) => {
      await refresh();
      view = reduceGptChatView(view, {messages: view.messages, type: "turnEnd"});
      write({view}, id === undefined ? undefined : {id});
    },
  };
};
