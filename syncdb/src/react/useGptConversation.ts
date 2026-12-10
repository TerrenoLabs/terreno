import {useCallback, useEffect, useRef, useState} from "react";

import {baseUrl as defaultBaseUrl} from "../config/baseUrl";
import {generateObjectId} from "../mutations/entityIds";
import type {AuthProvider} from "../types";
import {readSseEvents, type SseEvent} from "./sseReader";

const VIEW_HEADER = "x-terreno-chat-view";
const REQUEST_ID_HEADER = "x-request-id";
const MAX_RECONNECTS = 5;
const BACKOFF_SECONDS = [1, 2, 4, 4, 4];

const noop = (): void => {};

export interface GptConversationMessage {
  [key: string]: unknown;
  status?: string;
  text?: string;
  type: string;
}

export interface GptConversationToolCall {
  args?: unknown;
  /**
   * True when the call arrived after the reply in flight had text. The legacy chat shows rows in
   * arrival order, so such a call goes after the reply's text rather than before it.
   */
  isCallAfterText?: boolean;
  /** True for a result whose call an earlier turn streamed; the transcript gets no call row. */
  isResultOnly?: boolean;
  /** True when the result arrived after the reply in flight had text; it goes after that text. */
  isResultAfterText?: boolean;
  result?: unknown;
  toolCallId: string;
  toolName: string;
}

/** The chat a screen renders; mirrors the server's `{view}` frame. */
export interface GptConversationView {
  historyId?: string;
  messages: GptConversationMessage[];
  pendingAsk?: {[key: string]: unknown; toolCallId: string};
  queued?: number;
  status?: "idle" | "busy";
  streaming?: {
    /** Image and file parts a legacy server streamed with the reply. */
    parts?: Array<Record<string, unknown>>;
    /**
     * The saved reply row a legacy resume continues, and its index in `messages`. Finishing the
     * reply writes it back at that index, so message indexes keep matching the stored rows.
     */
    seed?: {index: number; row: GptConversationMessage};
    text: string;
    toolCalls: GptConversationToolCall[];
  };
}

export interface GptConversationAskResponse {
  action: string;
  content?: unknown;
  reason?: string;
  toolCallId: string;
}

export interface UseGptConversationOptions {
  authProvider?: AuthProvider;
  baseUrl?: string;
  /** Extra JSON fields merged into every `/gpt/prompt` body, such as `model`. */
  body?: Record<string, unknown>;
  /** Extra headers on every request, such as `x-ai-api-key`. */
  headers?: Record<string, string>;
  historyId?: string;
}

/** A failed request, with the HTTP status and parsed JSON body the server answered with. */
export class GptConversationError extends Error {
  readonly body?: unknown;
  readonly status?: number;

  constructor({body, message, status}: {body?: unknown; message: string; status?: number}) {
    super(message);
    this.name = "GptConversationError";
    this.body = body;
    this.status = status;
  }
}

export interface GptConversationSendInput {
  attachments?: Array<Record<string, unknown>>;
  /** From `bindSend()` when the user pressed send; without it the send is bound now. */
  binding?: GptConversationSendBinding;
  interrupt?: boolean;
  prompt: string;
}

export interface GptConversationDetachedSendInput {
  attachments?: Array<Record<string, unknown>>;
  /** From `bindSend()` when the user pressed send; without it the send is bound now. */
  binding?: GptConversationSendBinding;
  historyId?: string;
  prompt: string;
}

export interface UseGptConversationResult {
  abort: (options?: {scope?: "all" | "foreground"}) => Promise<void>;
  answerAsk: (response: GptConversationAskResponse) => Promise<void>;
  /**
   * Fixes a send's model, key, request id and signed-in user now, when the user presses send,
   * for a send that goes out later (after its attachments are read). Pass the result to one
   * `send` or `sendDetached`. That send never goes out under an account that signed in after.
   */
  bindSend: () => GptConversationSendBinding;
  error: Error | undefined;
  isStreaming: boolean;
  reconnect: () => Promise<void>;
  /**
   * Drops the view and any stream, and points the hook at another chat (or a new one).
   * `initial` seeds the view with the saved rows of a chat the screen already holds.
   */
  reset: (
    historyId?: string,
    initial?: {messages: GptConversationMessage[]; pendingAsk?: GptConversationView["pendingAsk"]}
  ) => void;
  send: (input: GptConversationSendInput) => Promise<void>;
  /**
   * Sends a prompt to a chat other than the one on screen, such as the chat the user typed it in
   * before switching. Retries a send cut before any response under the same request id, rejects
   * with a `GptConversationError` when the server refuses it, and leaves the view alone. Without
   * `historyId` it starts a new chat.
   */
  sendDetached: (input: GptConversationDetachedSendInput) => Promise<void>;
  view: GptConversationView | undefined;
}

class NoRetryError extends GptConversationError {}

/**
 * What a send was made with, fixed when the user sent it: its extra body fields (such as the
 * model) and headers (such as the provider key). Every retry of the send reuses them, so a
 * setting changed afterwards applies to the next send only.
 */
interface Submission {
  body?: Record<string, unknown>;
  headers?: Record<string, string>;
  /**
   * The `x-request-id` the send and every retry of it carry. The server echoes it in the
   * `{started}` frame of the turn it started, which is the only proof the send was delivered.
   */
  requestId: string;
  /**
   * The user signed in when it was sent. A send and its retries go out only while that user is
   * still signed in, so a prompt is never saved under the account that signs in after.
   */
  owner?: Promise<string | null>;
}

/** What `bindSend` fixed for one send: its settings, request id and signed-in user. */
export type GptConversationSendBinding = Readonly<Submission>;

/** The send was dropped because another user signed in before it could go out again. */
const sessionChangedError = (): NoRetryError =>
  new NoRetryError({message: "The signed-in account changed before the message was sent"});

/** A send's controller, so a change of signed-in user can stop it at once. */
interface BoundSend {
  controller: AbortController;
  owner: Promise<string | null>;
}

/** The error a refused request carries: its status, and the title and body the server sent. */
const failureOf = async (
  response: Response
): Promise<{body: unknown; message: string; status: number}> => {
  let message = `Request failed (${response.status})`;
  let body: unknown;
  try {
    body = await response.json();
    message = (body as {title?: string}).title ?? message;
  } catch {
    // keep the status text
  }
  return {body, message, status: response.status};
};

const emptyView = (historyId?: string): GptConversationView => ({
  historyId,
  messages: [],
  queued: 0,
  status: "idle",
});

/**
 * Turns the reply in flight into transcript rows in the order the legacy chat showed them: tool
 * calls and results that arrived before the reply had text, then its text, then the rest.
 */
const finalizeStreaming = (view: GptConversationView, status: string): GptConversationView => {
  const {streaming, ...rest} = view;
  const hasParts = (streaming?.parts?.length ?? 0) > 0;
  const isEmpty = !streaming?.text && !streaming?.toolCalls.length && !hasParts;
  const seed = streaming?.seed;
  if (!streaming || (isEmpty && status !== "interrupted" && !seed)) {
    return {...rest, status: "idle"};
  }
  // A call or result the transcript already holds (a resumed reply replays them) stays once.
  const known = new Set(
    view.messages.map((message) => `${message.type}:${String(message.toolCallId ?? "")}`)
  );
  const rows: GptConversationMessage[] = [];
  const rowsAfterText: GptConversationMessage[] = [];
  for (const call of streaming.toolCalls) {
    if (!call.isResultOnly && !known.has(`tool-call:${call.toolCallId}`)) {
      (call.isCallAfterText ? rowsAfterText : rows).push({
        args: call.args,
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        type: "tool-call",
      });
    }
    if (call.result !== undefined && !known.has(`tool-result:${call.toolCallId}`)) {
      (call.isResultAfterText ? rowsAfterText : rows).push({
        result: call.result,
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        type: "tool-result",
      });
    }
  }
  if (seed) {
    // The saved row keeps its place and its other fields (stream id, rating, trace).
    const keepsStopped = seed.row.status === "interrupted";
    const reply: GptConversationMessage = {
      ...seed.row,
      ...(hasParts ? {content: streaming.parts} : {}),
      status: keepsStopped ? "interrupted" : status,
      text: streaming.text || seed.row.text,
    };
    const messages = [
      ...view.messages.slice(0, seed.index),
      ...rows,
      reply,
      ...rowsAfterText,
      ...view.messages.slice(seed.index),
    ];
    return {...rest, messages, status: "idle"};
  }
  if (streaming.text || hasParts || status === "interrupted") {
    rows.push({
      ...(hasParts ? {content: streaming.parts} : {}),
      status,
      text: streaming.text,
      type: "assistant",
    });
  }
  return {...rest, messages: [...view.messages, ...rows, ...rowsAfterText], status: "idle"};
};

/** The index of the latest user message, or -1. */
const lastUserIndex = (messages: GptConversationMessage[]): number => {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.type === "user") {
      return index;
    }
  }
  return -1;
};

/**
 * A legacy resume streams the saved reply again from its start. Takes that reply's row out of
 * the transcript into the reply in flight, so it is shown once and finished in place.
 */
const adoptSavedReply = (view: GptConversationView, streamId?: string): GptConversationView => {
  if (view.streaming?.seed) {
    return view;
  }
  const lastUser = lastUserIndex(view.messages);
  const index = view.messages.findIndex(
    (message, i) =>
      i > lastUser &&
      message.type === "assistant" &&
      (streamId !== undefined && message.streamId !== undefined
        ? message.streamId === streamId
        : message.status === "streaming")
  );
  const row = view.messages[index];
  if (!row) {
    return view;
  }
  const streaming = view.streaming ?? {text: "", toolCalls: []};
  return {
    ...view,
    messages: [...view.messages.slice(0, index), ...view.messages.slice(index + 1)],
    status: "busy",
    streaming: {...streaming, seed: {index, row}, text: streaming.text || (row.text ?? "")},
  };
};

/**
 * A legacy resume sends the reply's saved images again once it finishes, so the images the
 * dropped stream showed are let go rather than shown twice. Files a tool streamed are not sent
 * again, so they stay; only `{image}` frames make parts with no filename.
 */
const withoutLiveImages = (view: GptConversationView): GptConversationView => {
  const parts = view.streaming?.parts;
  if (!view.streaming || !parts?.length) {
    return view;
  }
  const kept = parts.filter((part) => part.type !== "image" || part.filename !== undefined);
  return {...view, streaming: {...view.streaming, parts: kept}};
};

/** The saved rows of a history as the view shows them, from `GET /gpt/histories/:id`. */
const savedView = ({
  body,
  historyId,
  streamId,
}: {
  body: unknown;
  historyId: string;
  /** When known, the reply must be this stream's, not another turn's. */
  streamId?: string;
}): GptConversationView | undefined => {
  const envelope = body as {data?: unknown} | null;
  const history = (
    envelope && typeof envelope === "object" && "data" in envelope ? envelope.data : body
  ) as {pendingAsk?: GptConversationView["pendingAsk"]; prompts?: unknown} | null;
  if (!history || !Array.isArray(history.prompts)) {
    return undefined;
  }
  const messages = history.prompts as GptConversationMessage[];
  const lastUser = lastUserIndex(messages);
  if (lastUser === -1 || lastUser === messages.length - 1) {
    return undefined;
  }
  if (
    streamId !== undefined &&
    !messages.some((row, index) => index > lastUser && row.streamId === streamId)
  ) {
    return undefined;
  }
  return {
    historyId,
    messages,
    ...(history.pendingAsk ? {pendingAsk: history.pendingAsk} : {}),
    queued: 0,
    status: "idle",
  };
};

interface AskFrame {
  input?: Record<string, unknown>;
  kind: string;
  origin?: string;
  simple?: Record<string, unknown>;
  toolCallId: string;
}

/** Commits the reply so far, then adds the pending ask as a tool-call row. */
const applyAskFrame = (view: GptConversationView, ask: AskFrame): GptConversationView => {
  const committed = finalizeStreaming(view, "complete");
  return {
    ...committed,
    messages: [
      ...committed.messages,
      {
        args: ask.input ?? {},
        ask: {kind: ask.kind, status: "pending"},
        toolCallId: ask.toolCallId,
        toolName: `ask_${ask.kind}`,
        type: "tool-call",
      },
    ],
    pendingAsk: {
      input: ask.input ?? {},
      ...(ask.simple ? {simple: ask.simple} : {}),
      toolCallId: ask.toolCallId,
    },
    status: "busy",
    streaming: {text: "", toolCalls: []},
  };
};

/** Marks an ask answered or cancelled and adds its result row right after it. */
const applyAskResolvedFrame = ({
  action,
  submitted,
  toolCallId,
  view,
}: {
  action: string;
  submitted?: unknown;
  toolCallId: string;
  view: GptConversationView;
}): GptConversationView => {
  const index = view.messages.findIndex((message) => message.toolCallId === toolCallId);
  const row = view.messages[index];
  if (!row) {
    return view;
  }
  const response =
    submitted ??
    (action === "cancel" ? {action: "cancel", reason: "user_sent_message"} : undefined);
  const priorAsk = (row.ask ?? {}) as Record<string, unknown>;
  const toolName = String(row.toolName ?? "");
  const {pendingAsk: _cleared, ...rest} = view;
  return {
    ...rest,
    messages: [
      ...view.messages.slice(0, index),
      {
        ...row,
        ask: {
          ...priorAsk,
          ...(response ? {response} : {}),
          status: action === "cancel" ? "cancelled" : "answered",
        },
      },
      {result: response ?? {action}, toolCallId, toolName, type: "tool-result"},
      ...view.messages.slice(index + 1),
    ],
  };
};

/**
 * The server view names a pending ask by id only, and marks only `ask_<kind>` rows, so a host
 * tool that waits for approval has no ask on its row. The `{ask}` frame sent just before the
 * view carries the full ask; put it on the row so the approval controls show.
 */
const withAskMarker = (view: GptConversationView, ask: AskFrame): GptConversationView => {
  if (view.pendingAsk?.toolCallId !== ask.toolCallId) {
    return view;
  }
  const row = view.messages.find((message) => message.toolCallId === ask.toolCallId);
  if (row?.ask) {
    return view;
  }
  if (!row) {
    return applyAskFrame(view, ask);
  }
  return {
    ...view,
    messages: view.messages.map((message) =>
      message === row
        ? {...message, ask: {kind: ask.kind, origin: ask.origin, status: "pending"}}
        : message
    ),
    pendingAsk: {
      input: ask.input ?? {},
      ...(ask.simple ? {simple: ask.simple} : {}),
      toolCallId: ask.toolCallId,
    },
  };
};

/** The answer this client sent to one ask, so its `{askResolved}` shows what the user chose. */
interface SubmittedAnswer {
  answer: unknown;
  toolCallId: string;
}

/** Applies one non-`view` legacy frame to the view. */
const applyLegacyFrame = (
  view: GptConversationView,
  frame: Record<string, unknown>,
  submitted?: SubmittedAnswer
): GptConversationView => {
  const streaming = view.streaming ?? {text: "", toolCalls: []};
  if (frame.ask && typeof frame.ask === "object") {
    return applyAskFrame(view, frame.ask as AskFrame);
  }
  const resolved = frame.askResolved as {action: string; toolCallId: string} | undefined;
  if (resolved && typeof resolved === "object") {
    // Only the ask this client answered shows its answer; any other resolution is its own.
    const answer = submitted?.toolCallId === resolved.toolCallId ? submitted.answer : undefined;
    return applyAskResolvedFrame({...resolved, submitted: answer, view});
  }
  const media = (frame.image ?? frame.file) as
    | {filename?: string; mimeType?: string; url: string}
    | undefined;
  if (media && typeof media === "object") {
    const isImage = frame.image !== undefined || media.mimeType?.startsWith("image/") === true;
    const part = {
      filename: media.filename,
      mimeType: media.mimeType,
      type: isImage ? "image" : "file",
      url: media.url,
    };
    return {
      ...view,
      status: "busy",
      streaming: {...streaming, parts: [...(streaming.parts ?? []), part]},
    };
  }
  if (typeof frame.text === "string") {
    const text = frame.replace === undefined ? streaming.text + frame.text : frame.text;
    return {...view, status: "busy", streaming: {...streaming, text}};
  }
  const call = frame.toolCall as GptConversationToolCall | undefined;
  if (call && typeof call === "object") {
    const toolCalls = streaming.toolCalls.filter((c) => c.toolCallId !== call.toolCallId);
    toolCalls.push({
      args: call.args,
      isCallAfterText: streaming.text !== "",
      toolCallId: call.toolCallId,
      toolName: call.toolName,
    });
    return {...view, status: "busy", streaming: {...streaming, toolCalls}};
  }
  const outcome = frame.toolResult as
    | {result?: unknown; toolCallId: string; toolName?: string}
    | undefined;
  if (outcome && typeof outcome === "object") {
    const isKnown = streaming.toolCalls.some((c) => c.toolCallId === outcome.toolCallId);
    const isResultAfterText = streaming.text !== "";
    // A resumed approval streams a result for a call the paused turn made, so there is no
    // call to attach it to; keep the result as a call of its own so it still shows.
    const toolCalls = isKnown
      ? streaming.toolCalls.map((c) =>
          c.toolCallId === outcome.toolCallId
            ? {...c, isResultAfterText, result: outcome.result}
            : c
        )
      : [
          ...streaming.toolCalls,
          {
            args: {},
            isResultAfterText,
            isResultOnly: true,
            result: outcome.result,
            toolCallId: outcome.toolCallId,
            toolName: outcome.toolName ?? "",
          },
        ];
    return {...view, status: "busy", streaming: {...streaming, toolCalls}};
  }
  if (frame.interrupted === true) {
    return finalizeStreaming(view, "interrupted");
  }
  if (frame.done === true) {
    const pendingAsk = frame.pendingAsk as {toolCallId: string} | undefined;
    const next = finalizeStreaming(view, "complete");
    if (!pendingAsk) {
      return next;
    }
    return {...next, pendingAsk: {...(view.pendingAsk ?? {}), ...pendingAsk}};
  }
  return view;
};

/**
 * Where a run is in following its turn's stream. Every transition:
 *
 * | From | Event | To |
 * | --- | --- | --- |
 * | `sendPending` | the first frame of this send's own response, unless it names another send | `confirmed` |
 * | `sendPending` | a frame on a new chat's resume that shows the reply | `confirmed` |
 * | `sendPending` | `{started}` or `{resumed}` naming another send | `sendPending`, sent again |
 * | `sendPending` | `{done}` on a resume that showed no reply | `sendPending`, then the saved reply or a resend |
 * | `sendPending` | the saved history holds the reply | `done` |
 * | `sendPending`, `confirmed` | `{error}` | `errorSeen` |
 * | `confirmed`, `errorSeen` | `{done}` | `done` |
 * | `sendPending`, `confirmed`, `errorSeen` | close or transport error before `{done}` | `dropped` |
 * | `dropped` | the next response opens (a resend or a resume) | the phase it dropped from |
 * | any but `done` | the run gives up or is let go | `dropped` |
 * | `done` | any frame, close or transport error | `done` |
 *
 * An HTTP 200 alone confirms nothing: only a frame does. `dropped` resumes `sendPending` by
 * sending the same request id again (or, for a new chat, by its minted id), and resumes
 * `confirmed` and `errorSeen` from the last event id: after an error the restored ask and final
 * view are still coming. A run that gives up or is let go stays `dropped`. `reconnect()` has no
 * send to confirm, so it starts `confirmed`.
 */
type TurnPhase = "sendPending" | "confirmed" | "errorSeen" | "done" | "dropped";

type TurnEvent = "confirm" | "error" | "done" | "drop" | "reopen" | "saved";

/** Applies one event to the run's phase; an event a phase does not take leaves it as it is. */
const advance = (state: StreamState, event: TurnEvent): TurnPhase => {
  const {phase} = state;
  if (phase === "done") {
    return phase;
  }
  if (event === "drop") {
    if (phase !== "dropped") {
      state.droppedFrom = phase;
      state.phase = "dropped";
    }
  } else if (event === "reopen") {
    if (phase === "dropped") {
      state.phase = state.droppedFrom ?? "sendPending";
    }
  } else if (event === "confirm") {
    if (phase === "sendPending") {
      state.phase = "confirmed";
    }
  } else if (event === "saved") {
    if (phase === "sendPending") {
      state.phase = "done";
    }
  } else if (event === "error") {
    if (phase === "sendPending" || phase === "confirmed") {
      state.phase = "errorSeen";
      state.hasFailed = true;
    }
  } else if (phase === "confirmed" || phase === "errorSeen") {
    state.phase = "done";
  }
  return state.phase;
};

/** What one run has read so far, across the responses it resumes. */
interface StreamState {
  /** The phase a `dropped` run resumes. */
  droppedFrom?: Exclude<TurnPhase, "done" | "dropped">;
  /** True once the run reached `errorSeen`; it stays set after `done`. */
  hasFailed?: boolean;
  /** True while the response being read is this send's own, not a resume of the history. */
  isOwnResponse: boolean;
  phase: TurnPhase;
  /** The request id a `{started}` frame must echo for this run's send to count as delivered. */
  expectedRequestId?: string;
  /**
   * True once the latest response's `{started}` frame named another send: the response is not
   * this send's, so nothing more of it is shown and the send goes out again.
   */
  isForeignResponse?: boolean;
  lastAsk?: AskFrame;
  lastEventId?: string;
  /** True when the latest response added something the run had not shown yet. */
  progressed: boolean;
  /** True once a frame showed the reply: the server has the prompt and is answering it. */
  sawReply: boolean;
  sawView: boolean;
  /** Ids of tool calls, results and media the run has shown, so a replay is not progress. */
  seenItems: Set<string>;
  /** Set by a legacy resume opener: the next text frame holds the whole reply so far. */
  replaceNextText?: boolean;
  /** True once the latest response sent any reply text. */
  responseHadText: boolean;
  /** The reply the run follows, from the server's `{started}` or `{resumed}` frame. */
  streamId?: string;
  textLength: number;
}

/** Whether a tool, media, or ask frame adds an item this run has not shown. */
const isNewReplyItem = (frame: Record<string, unknown>, state: StreamState): boolean => {
  const call = frame.toolCall as {toolCallId?: string} | undefined;
  const outcome = frame.toolResult as {toolCallId?: string} | undefined;
  const media = (frame.image ?? frame.file) as {url?: string} | undefined;
  const ask = frame.ask as {toolCallId?: string} | undefined;
  const resolved = frame.askResolved as {toolCallId?: string} | undefined;
  const key = call
    ? `call:${call.toolCallId}`
    : outcome
      ? `result:${outcome.toolCallId}`
      : media
        ? `media:${media.url}`
        : ask
          ? `ask:${ask.toolCallId}`
          : resolved
            ? `resolved:${resolved.toolCallId}`
            : undefined;
  if (key === undefined) {
    return true;
  }
  if (state.seenItems.has(key)) {
    return false;
  }
  state.seenItems.add(key);
  return true;
};

/** Whether a server view shows a reply (or one in flight) after the latest user message. */
const viewShowsReply = (view: GptConversationView): boolean => {
  if (view.status === "busy" || view.streaming) {
    return true;
  }
  const last = view.messages.at(-1);
  return last !== undefined && last.type !== "user";
};

/**
 * Reads a `/gpt/prompt` response up to its `{started}` frame, then stops. Returns whether that
 * frame echoes `requestId`, the only proof the server started a turn for this send. A legacy
 * `{resumed}` frame whose stream id is `requestId` proves it too. Rejects
 * with the message of an `{error}` frame that comes first.
 */
const isStartedFor = async (response: Response, requestId: string): Promise<boolean> => {
  if (!response.body) {
    return false;
  }
  const controller = new AbortController();
  let isMatch = false;
  let isDecided = false;
  let failure: string | undefined;
  const reading = readSseEvents({
    body: response.body,
    onEvent: (event) => {
      // The rest of a chunk still arrives after the abort; the first answer stands.
      if (isDecided) {
        return;
      }
      let parsed: Record<string, unknown> | undefined;
      try {
        parsed = JSON.parse(event.data) as Record<string, unknown>;
      } catch {
        return;
      }
      if (typeof parsed?.error === "string") {
        isDecided = true;
        failure = parsed.error;
        controller.abort();
        return;
      }
      // A legacy server answers a repeat of a delivered send with its saved reply, opened by a
      // `{resumed}` frame whose stream id is the send's request id.
      const isLegacyRepeat = parsed?.resumed === true && typeof parsed.streamId === "string";
      if (parsed?.started !== true && !isLegacyRepeat) {
        return;
      }
      isDecided = true;
      isMatch = isLegacyRepeat ? parsed.streamId === requestId : parsed.requestId === requestId;
      controller.abort();
    },
    signal: controller.signal,
  });
  try {
    await reading;
  } catch (readError) {
    // A read that fails after the first answer changes nothing; before it, the caller retries.
    if (!isDecided) {
      throw readError;
    }
  }
  if (failure !== undefined) {
    throw new GptConversationError({message: failure});
  }
  return isMatch;
};

const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, {once: true});
  });

/**
 * One durable GPT chat over `/gpt/prompt` and `/gpt/histories/:id/stream`.
 * Opts into `{view}` frames; with a server that sends none (legacy engine) the
 * view is built from `text`, tool, and `done` frames. A dropped stream resumes
 * with `Last-Event-ID` (backoff 1, 2, 4 s; at most 5 tries).
 */
export const useGptConversation = (
  options: UseGptConversationOptions = {}
): UseGptConversationResult => {
  const {authProvider, historyId} = options;
  const baseUrl = options.baseUrl ?? defaultBaseUrl;
  const [view, setView] = useState<GptConversationView | undefined>(undefined);
  const [isStreaming, setIsStreaming] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);
  const historyIdRef = useRef<string | undefined>(historyId);
  const controllerRef = useRef<AbortController | undefined>(undefined);
  const runRef = useRef(0);
  // The request the latest run is sending: `issued` once it has gone out, `answered` once the
  // server has answered it (or it failed).
  const pendingRef = useRef<{answered: Promise<void>; issued: Promise<void>} | undefined>(
    undefined
  );
  // Read when a send starts, so a changed key or model applies to the next send.
  const extraRef = useRef({body: options.body, headers: options.headers});
  extraRef.current = {body: options.body, headers: options.headers};
  // The answer this client sent, so that ask's `{askResolved}` can show what the user chose.
  const submittedRef = useRef<SubmittedAnswer | undefined>(undefined);
  // Sends still going out or retrying, each bound to the user who sent it.
  const boundSendsRef = useRef<Set<BoundSend>>(new Set());
  // Per chat, the send to it that is still going out (from the screen or detached), so the next
  // send to that chat is posted after it and the server receives them in order.
  const chatIssuedRef = useRef<Map<string, Promise<void>>>(new Map());

  /** Queues a send to `historyId` behind the one before it; returns when that one went out. */
  const queueOnChat = useCallback(
    (historyId: string | undefined, issued: Promise<void>): Promise<void> | undefined => {
      if (!historyId) {
        return undefined;
      }
      const queue = chatIssuedRef.current;
      const previous = queue.get(historyId);
      queue.set(historyId, issued);
      void issued.then(() => {
        if (queue.get(historyId) === issued) {
          queue.delete(historyId);
        }
      });
      return previous;
    },
    []
  );

  const currentUserId = useCallback(
    (): Promise<string | null> =>
      authProvider ? authProvider.getUserId().catch(() => null) : Promise.resolve(null),
    [authProvider]
  );

  // Stop every send of a user who is no longer signed in, including one waiting to retry.
  useEffect(() => {
    if (!authProvider) {
      return;
    }
    return authProvider.onAuthChange(() => {
      void currentUserId().then((userId) => {
        for (const bound of boundSendsRef.current) {
          void bound.owner.then((owner) => {
            if (owner !== userId) {
              bound.controller.abort();
            }
          });
        }
      });
    });
  }, [authProvider, currentUserId]);

  // Close the stream and stop reconnecting when the screen unmounts.
  useEffect(() => {
    return () => {
      controllerRef.current?.abort();
    };
  }, []);

  /** Fixes the settings a send goes out with, for it and every retry of it. */
  const freezeSubmission = useCallback(
    (): Submission => ({
      body: extraRef.current.body ? {...extraRef.current.body} : undefined,
      headers: extraRef.current.headers ? {...extraRef.current.headers} : undefined,
      owner: authProvider ? currentUserId() : undefined,
      requestId: generateObjectId(),
    }),
    [authProvider, currentUserId]
  );

  const buildHeaders = useCallback(
    async (
      extra: Record<string, string> = {},
      submission?: Submission
    ): Promise<Record<string, string>> => {
      const headers: Record<string, string> = {
        [VIEW_HEADER]: "1",
        ...(submission ? submission.headers : extraRef.current.headers),
        ...extra,
      };
      const token = await authProvider?.getToken();
      if (submission?.owner !== undefined) {
        const [owner, userId] = await Promise.all([submission.owner, currentUserId()]);
        if (owner !== userId) {
          throw sessionChangedError();
        }
      }
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }
      return headers;
    },
    [authProvider, currentUserId]
  );

  /**
   * Lets the run before this one go. A request still on its way out is aborted only once the
   * server has answered it, so a prompt sent just before Send now or a chat switch still reaches
   * the server; the run is no longer current, so it never touches the view.
   */
  const releasePrevious = useCallback((): void => {
    const previous = controllerRef.current;
    const pending = pendingRef.current;
    if (!previous) {
      return;
    }
    if (!pending) {
      previous.abort();
      return;
    }
    void pending.answered.then(() => previous.abort());
  }, []);

  /** Reads one response to its end; returns whether `done` arrived. */
  const consume = useCallback(
    async (
      response: Response,
      signal: AbortSignal,
      state: StreamState,
      isCurrent: () => boolean
    ): Promise<boolean> => {
      // A `{done}` frame ends this response, whatever phase it leaves the run in.
      let isDone = false;
      if (!response.body) {
        return false;
      }
      // Stops reading this response alone, when it turns out to answer another send.
      const responseController = new AbortController();
      const stopResponse = (): void => responseController.abort();
      signal.addEventListener("abort", stopResponse, {once: true});
      try {
        const applyEvent = (event: SseEvent): void => {
          // A run the screen let go (another chat, Send now) must not touch its chat or view.
          if (state.isForeignResponse || !isCurrent()) {
            return;
          }
          const isNewEventId = event.id !== undefined && event.id !== state.lastEventId;
          if (event.id !== undefined) {
            state.lastEventId = event.id;
          }
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(event.data) as Record<string, unknown>;
          } catch {
            return;
          }
          if (!parsed || typeof parsed !== "object") {
            return;
          }
          let frame = parsed;
          // A legacy server answers a repeat of a delivered send with `{resumed}` naming the
          // send's request id; one naming another stream is not this send's answer.
          const isForeignResume =
            frame.resumed === true &&
            typeof frame.streamId === "string" &&
            state.isOwnResponse &&
            state.phase === "sendPending" &&
            frame.streamId !== state.expectedRequestId;
          if (
            state.expectedRequestId !== undefined &&
            ((frame.started === true && frame.requestId !== state.expectedRequestId) ||
              isForeignResume)
          ) {
            state.isForeignResponse = true;
            stopResponse();
            return;
          }
          // Any other frame on this send's own response shows the server has the send.
          if (state.isOwnResponse) {
            advance(state, "confirm");
          }
          // On a resume, only the reply itself shows the send arrived (a new chat's minted id
          // names no other turn).
          const showReply = (): void => {
            state.sawReply = true;
            advance(state, "confirm");
          };
          if (isNewEventId) {
            state.progressed = true;
          }
          if (
            (frame.started === true || frame.resumed === true) &&
            typeof frame.streamId === "string"
          ) {
            state.streamId = frame.streamId;
          }
          if (frame.resumed === true && !state.sawView) {
            // A legacy resume streams the reply from its start: the next text replaces the
            // reply so far, and a saved row of that reply is finished in place.
            state.replaceNextText = true;
            const streamId = typeof frame.streamId === "string" ? frame.streamId : undefined;
            setView((prev) => (prev ? adoptSavedReply(withoutLiveImages(prev), streamId) : prev));
          }
          if (typeof frame.text === "string") {
            const isReplace = frame.replace !== undefined || state.replaceNextText === true;
            state.replaceNextText = false;
            if (isReplace && frame.replace === undefined) {
              frame = {...frame, replace: true};
            }
            const textLength = (frame.text as string).length;
            if (textLength > 0) {
              state.responseHadText = true;
            }
            const nextLength = isReplace ? textLength : state.textLength + textLength;
            // A resume that only repeats the reply so far made no progress.
            if (nextLength > state.textLength) {
              state.progressed = true;
              showReply();
            }
            state.textLength = nextLength;
          }
          const isReplyFrame =
            frame.toolCall !== undefined ||
            frame.toolResult !== undefined ||
            frame.image !== undefined ||
            frame.file !== undefined ||
            frame.ask !== undefined ||
            frame.askResolved !== undefined ||
            frame.interrupted === true ||
            typeof frame.error === "string";
          if (isReplyFrame) {
            showReply();
            if (!isNewEventId) {
              state.progressed = isNewReplyItem(frame, state) || state.progressed;
            }
          }
          if (frame.ask !== undefined || frame.interrupted === true) {
            state.textLength = 0;
          }
          if (typeof frame.historyId === "string") {
            const nextId = frame.historyId;
            historyIdRef.current = nextId;
            setView((prev) =>
              prev && prev.historyId !== nextId ? {...prev, historyId: nextId} : prev
            );
          }
          if (frame.view && typeof frame.view === "object") {
            state.sawView = true;
            const next = frame.view as GptConversationView;
            if (next.historyId) {
              historyIdRef.current = next.historyId;
            }
            if (viewShowsReply(next)) {
              showReply();
            }
            state.textLength = next.streaming?.text.length ?? 0;
            setView(state.lastAsk ? withAskMarker(next, state.lastAsk) : next);
            return;
          }
          if (frame.ask && typeof frame.ask === "object") {
            // The view that follows names the ask by id only; keep the full ask for it.
            state.lastAsk = frame.ask as AskFrame;
            const ask = state.lastAsk;
            if (state.sawView) {
              setView((prev) => (prev ? withAskMarker(prev, ask) : prev));
              return;
            }
          }
          if (typeof frame.error === "string") {
            // An error frame ends the reply, but the frames after it still apply until `done`: a
            // failed answer puts its ask back and sends the final view, so a drop resumes.
            advance(state, "error");
            setError(new GptConversationError({message: frame.error}));
            setView((prev) => (prev ? finalizeStreaming(prev, "complete") : prev));
            return;
          }
          if (frame.done === true) {
            isDone = true;
            advance(state, "done");
          }
          // The server owns the transcript once it has sent a view frame.
          if (state.sawView) {
            if (frame.done === true) {
              setView((prev) => (prev ? {...prev, status: "idle"} : prev));
              return;
            }
            // A view is sent only at boundaries; the live reply arrives as text, tool and
            // media frames after it, until the next view replaces them.
            const isLive =
              typeof frame.text === "string" ||
              frame.toolCall !== undefined ||
              frame.toolResult !== undefined ||
              frame.image !== undefined ||
              frame.file !== undefined;
            if (isLive) {
              const live = frame;
              setView((prev) =>
                applyLegacyFrame(
                  prev ?? emptyView(historyIdRef.current),
                  live,
                  submittedRef.current
                )
              );
            }
            return;
          }
          const legacy = frame;
          setView((prev) =>
            applyLegacyFrame(prev ?? emptyView(historyIdRef.current), legacy, submittedRef.current)
          );
        };
        await readSseEvents({
          body: response.body,
          onEvent: (event) => {
            // The reply ended: frames or a transport error after it do not reopen it.
            if (isDone) {
              return;
            }
            applyEvent(event);
            if (isDone) {
              stopResponse();
            }
          },
          signal: responseController.signal,
        });
      } finally {
        signal.removeEventListener("abort", stopResponse);
      }
      return !state.isForeignResponse && isDone;
    },
    []
  );

  /**
   * Shows the saved reply of a history whose stream ended without one, such as a first send
   * whose response was lost after the server already answered it. Returns whether it did.
   */
  const showSavedReply = useCallback(
    async ({
      historyId,
      signal,
      streamId,
      submission,
    }: {
      historyId: string;
      signal: AbortSignal;
      streamId?: string;
      submission?: Submission;
    }): Promise<boolean> => {
      try {
        const response = await fetch(`${baseUrl}/gpt/histories/${historyId}`, {
          headers: await buildHeaders({}, submission),
          method: "GET",
          signal,
        });
        if (!response.ok) {
          return false;
        }
        const saved = savedView({body: await response.json(), historyId, streamId});
        if (!saved) {
          return false;
        }
        setView(saved);
        return true;
      } catch (loadError) {
        console.debug("Could not load the saved chat", loadError);
        return false;
      }
    },
    [baseUrl, buildHeaders]
  );

  /**
   * Runs a request, then resumes the history stream until `done`. `start` must be safe to call
   * again: a send repeats its POST with the same `x-request-id`, which the server deduplicates.
   * `isNewChat` marks the first send of a chat whose id this client just minted.
   */
  const run = useCallback(
    async ({
      chatId,
      isNewChat = false,
      start,
      startedWithPost,
      submission,
    }: {
      /** The chat a send posts to, so it follows a detached send to that chat still going out. */
      chatId?: string;
      isNewChat?: boolean;
      start: (signal: AbortSignal, onIssued: () => void) => Promise<Response>;
      startedWithPost: boolean;
      /** The settings of the send this run carries; its resumes use them too. */
      submission?: Submission;
    }): Promise<void> => {
      const previousIssued = pendingRef.current?.issued;
      releasePrevious();
      const controller = new AbortController();
      controllerRef.current = controller;
      const bound =
        submission?.owner !== undefined ? {controller, owner: submission.owner} : undefined;
      if (bound) {
        boundSendsRef.current.add(bound);
      }
      const runId = ++runRef.current;
      const isCurrent = (): boolean => runRef.current === runId && !controller.signal.aborted;
      const state: StreamState = {
        expectedRequestId: startedWithPost ? submission?.requestId : undefined,
        isOwnResponse: startedWithPost,
        // A send is pending until a frame shows the server has it; a reconnect sends nothing.
        phase: startedWithPost ? "sendPending" : "confirmed",
        progressed: false,
        responseHadText: false,
        sawReply: false,
        sawView: false,
        seenItems: new Set(),
        textLength: 0,
      };
      setError(undefined);
      setIsStreaming(true);
      let attempts = 0;
      // The next attempt sends the request again instead of resuming the history stream.
      let shouldResend = false;
      // The response being read resumes the history stream (it is not the request's own).
      let isResumeResponse = false;
      try {
        let response: Response;
        let markIssued: () => void = () => {};
        const issued = new Promise<void>((resolve) => {
          markIssued = resolve;
        });
        const previousOnChat = queueOnChat(chatId, issued);
        const starting = (async (): Promise<Response> => {
          // A request sent while the one before it is still going out follows it, so the server
          // receives them in the order the user sent them.
          await previousIssued;
          await previousOnChat;
          return start(controller.signal, markIssued);
        })();
        const pending = {answered: starting.then(noop, noop), issued};
        pendingRef.current = pending;
        void pending.answered.then(() => {
          markIssued();
          if (pendingRef.current === pending) {
            pendingRef.current = undefined;
          }
        });
        try {
          response = await starting;
        } catch (startError) {
          if (!isCurrent()) {
            return;
          }
          if (!startedWithPost || !historyIdRef.current || startError instanceof NoRetryError) {
            throw startError;
          }
          console.debug("Chat request failed before a response; resuming", startError);
          // A new chat's first send resumes by its minted id, which only this send knows. On a
          // chat that already exists, the history stream may show an earlier reply or another
          // tab's turn, so only the same request (same `x-request-id`) can prove delivery.
          shouldResend = !isNewChat;
          response = new Response("", {status: 200});
        }
        // A newer run or a chat switch let this one go while its request was going out.
        if (!isCurrent()) {
          void response.body?.cancel().catch(noop);
          return;
        }
        if (startedWithPost && historyIdRef.current && response.status >= 500) {
          // A server error before any frame is a drop like a lost request: the same request id
          // goes out again on a chat that exists, and a new chat resumes by its minted id.
          console.debug("Chat request got a server error before any frame; retrying");
          void response.body?.cancel().catch(noop);
          shouldResend = !isNewChat;
          response = new Response("", {status: 200});
        }
        for (;;) {
          if (!response.ok) {
            if (response.status === 404 && !startedWithPost && attempts === 0) {
              // Nothing is in flight to resume.
              return;
            }
            const failure = await failureOf(response);
            if (response.status < 500) {
              throw new NoRetryError(failure);
            }
            throw new GptConversationError(failure);
          }
          state.progressed = false;
          state.responseHadText = false;
          state.isForeignResponse = false;
          state.isOwnResponse = startedWithPost && !isResumeResponse;
          advance(state, "reopen");
          let isDoneFrame = false;
          try {
            isDoneFrame = await consume(response, controller.signal, state, isCurrent);
          } catch (readError) {
            // A connection that errors mid-stream (offline, reset) is a drop like a clean close
            // before `done`; after `done` it changes nothing.
            if (!isCurrent()) {
              return;
            }
            if (state.phase !== "done") {
              console.debug("Chat stream read failed; resuming", readError);
            }
          }
          if (!isCurrent()) {
            return;
          }
          if (state.isForeignResponse) {
            // The server answered with another send's turn: this send was not delivered.
            console.debug("Chat response named another request; sending again");
            shouldResend = true;
          }
          if (isDoneFrame && state.phase === "sendPending") {
            // A resume ended without showing the reply of a send not yet confirmed: the server
            // may have answered it already, or not have started it yet.
            const id = historyIdRef.current;
            if (
              id &&
              (await showSavedReply({historyId: id, signal: controller.signal, submission}))
            ) {
              advance(state, "saved");
              return;
            }
            if (!isCurrent()) {
              return;
            }
            shouldResend = true;
          }
          if (
            state.phase === "done" &&
            isResumeResponse &&
            !state.sawView &&
            !state.responseHadText &&
            !state.hasFailed
          ) {
            // A legacy resume of a reply that finished during the backoff streams no text: show
            // the saved reply instead of the part this run had read.
            const id = historyIdRef.current;
            if (id) {
              await showSavedReply({
                historyId: id,
                signal: controller.signal,
                streamId: state.streamId,
                submission,
              });
            }
            return;
          }
          if (state.phase === "done") {
            return;
          }
          advance(state, "drop");
          if (state.progressed) {
            attempts = 0;
          }
          // On a chat that already exists, the history stream may show an earlier reply or
          // another tab's turn, so a send not yet confirmed, or confirmed by a response that
          // named no turn, goes out again under the same request id. A new chat resumes by its
          // minted id. After an error the server has the send: resume it, never send it again.
          if (
            startedWithPost &&
            !isNewChat &&
            state.droppedFrom !== "errorSeen" &&
            (state.droppedFrom === "sendPending" || state.streamId === undefined)
          ) {
            shouldResend = true;
          }
          // The stream dropped before `done`: resume it.
          for (;;) {
            if (attempts >= MAX_RECONNECTS) {
              throw new Error("Lost connection to the chat stream");
            }
            await sleep(BACKOFF_SECONDS[attempts] * 1000, controller.signal);
            attempts += 1;
            if (!isCurrent()) {
              return;
            }
            const id = historyIdRef.current;
            if (!id) {
              throw new NoRetryError({message: "Lost connection to the chat stream"});
            }
            let isResend = shouldResend;
            try {
              if (shouldResend) {
                shouldResend = false;
                isResumeResponse = false;
                // Only a frame of its response confirms it; a 200 alone does not.
                response = await start(controller.signal, noop);
              } else {
                isResumeResponse = true;
                const extra: Record<string, string> = {};
                if (state.lastEventId !== undefined) {
                  extra["Last-Event-ID"] = state.lastEventId;
                }
                // Follow the reply this run started, not whichever turn is latest.
                const query = state.streamId
                  ? `?streamId=${encodeURIComponent(state.streamId)}`
                  : "";
                response = await fetch(`${baseUrl}/gpt/histories/${id}/stream${query}`, {
                  headers: await buildHeaders(extra, submission),
                  method: "GET",
                  signal: controller.signal,
                });
                if (response.status === 404 && state.droppedFrom === "sendPending") {
                  // The history does not exist, so the server never received the send: send it
                  // again. It carries the same request id, so a send still on its way is not
                  // saved twice.
                  isResumeResponse = false;
                  isResend = true;
                  response = await start(controller.signal, noop);
                }
              }
              if (response.status >= 500 && attempts < MAX_RECONNECTS) {
                // A server restarting behind its load balancer: back off and try the same
                // request again, within the reconnect budget.
                console.debug("Chat request got a server error; retrying", response.status);
                void response.body?.cancel().catch(noop);
                shouldResend = isResend;
                continue;
              }
              break;
            } catch (fetchError) {
              if (!isCurrent()) {
                return;
              }
              // A resend lost on its way is still unconfirmed: the next try sends it again.
              shouldResend = isResend;
              if (attempts >= MAX_RECONNECTS || fetchError instanceof NoRetryError) {
                throw fetchError;
              }
            }
          }
        }
      } catch (caught) {
        if (isCurrent()) {
          setError(caught instanceof Error ? caught : new Error(String(caught)));
        }
      } finally {
        if (bound) {
          boundSendsRef.current.delete(bound);
        }
        advance(state, "drop");
        if (runRef.current === runId) {
          setIsStreaming(false);
          setView((prev) =>
            prev?.streaming && state.phase !== "done" ? {...prev, status: "idle"} : prev
          );
        }
      }
    },
    [baseUrl, buildHeaders, consume, queueOnChat, releasePrevious, showSavedReply]
  );

  /**
   * A POST to `/gpt/prompt`; each call sends the same body and settings under the same request id.
   */
  const postPrompt = useCallback(
    (body: Record<string, unknown>, submission: Submission) => {
      const payload = JSON.stringify({...submission.body, ...body});
      return async (signal: AbortSignal, onIssued: () => void): Promise<Response> => {
        const headers = await buildHeaders(
          {"Content-Type": "application/json", [REQUEST_ID_HEADER]: submission.requestId},
          submission
        );
        const sent = fetch(`${baseUrl}/gpt/prompt`, {
          body: payload,
          headers,
          method: "POST",
          signal,
        });
        onIssued();
        return sent;
      };
    },
    [baseUrl, buildHeaders]
  );

  const send = useCallback(
    async ({attachments, binding, interrupt, prompt}: GptConversationSendInput): Promise<void> => {
      // A new chat mints its id, so a send cut before any frame can still be resumed by it.
      const isNewChat = !historyIdRef.current;
      if (!historyIdRef.current) {
        historyIdRef.current = generateObjectId();
      }
      // A prompt cancels any ask still pending; that ask shows the cancel, not an older answer.
      submittedRef.current = undefined;
      const body: Record<string, unknown> = {historyId: historyIdRef.current, prompt};
      if (attachments) {
        body.attachments = attachments;
      }
      if (interrupt) {
        body.interrupt = true;
      }
      // Show the user's message at once; a view frame replaces it with the server's copy. Send
      // now keeps the reply it stops, marked interrupted, so "Stopped" shows before the server's.
      setView((prev) => {
        const base =
          interrupt && prev?.status === "busy"
            ? finalizeStreaming(
                {...prev, streaming: prev.streaming ?? {text: "", toolCalls: []}},
                "interrupted"
              )
            : (prev ?? emptyView(historyIdRef.current));
        return {
          ...base,
          messages: [
            ...base.messages,
            {text: prompt, type: "user", ...(attachments?.length ? {content: attachments} : {})},
          ],
          status: "busy",
          streaming: {text: "", toolCalls: []},
        };
      });
      const submission = binding ?? freezeSubmission();
      await run({
        chatId: historyIdRef.current,
        isNewChat,
        start: postPrompt(body, submission),
        startedWithPost: true,
        submission,
      });
    },
    [freezeSubmission, postPrompt, run]
  );

  const sendDetached = useCallback(
    async ({
      attachments,
      binding,
      historyId: target,
      prompt,
    }: GptConversationDetachedSendInput): Promise<void> => {
      const submission = binding ?? freezeSubmission();
      const chatId = target ?? generateObjectId();
      const request = postPrompt(
        {historyId: chatId, prompt, ...(attachments ? {attachments} : {})},
        submission
      );
      // Posted only after the send before it to the same chat has gone out, so the server
      // receives the prompts of a chat the user left in the order they were sent.
      let markIssued: () => void = noop;
      const issued = new Promise<void>((resolve) => {
        markIssued = resolve;
      });
      const previousOnChat = queueOnChat(chatId, issued);
      // Not tied to this chat's stream: a chat switch or Send now here does not cancel it. A
      // change of signed-in user does.
      const controller = new AbortController();
      const bound =
        submission.owner !== undefined ? {controller, owner: submission.owner} : undefined;
      if (bound) {
        boundSendsRef.current.add(bound);
      }
      try {
        await previousOnChat;
        for (let attempt = 0; ; attempt += 1) {
          let response: Response;
          try {
            response = await request(controller.signal, markIssued);
          } catch (sendError) {
            // Cut before any response: send it again; the request id keeps it to one prompt.
            if (attempt + 1 >= MAX_RECONNECTS || sendError instanceof NoRetryError) {
              throw sendError;
            }
            await sleep(BACKOFF_SECONDS[attempt] * 1000, controller.signal);
            continue;
          }
          if (!response.ok) {
            if (response.status >= 500 && attempt + 1 < MAX_RECONNECTS) {
              // A server error is a drop too: send it again under the same request id.
              void response.body?.cancel().catch(noop);
              await sleep(BACKOFF_SECONDS[attempt] * 1000, controller.signal);
              continue;
            }
            throw new GptConversationError(await failureOf(response));
          }
          // The server owns the turn once its `{started}` frame names this send; its reply
          // belongs to the other chat. Any other answer is not this send's: send it again.
          let isStarted: boolean;
          try {
            isStarted = await isStartedFor(response, submission.requestId);
          } catch (readError) {
            // An `{error}` frame is the server's answer. A body that fails before its first
            // frame is a drop like a lost request: send it again under the same request id.
            if (
              readError instanceof GptConversationError ||
              controller.signal.aborted ||
              attempt + 1 >= MAX_RECONNECTS
            ) {
              throw readError;
            }
            console.debug("Detached chat response failed before its first frame; retrying");
            await sleep(BACKOFF_SECONDS[attempt] * 1000, controller.signal);
            continue;
          }
          if (isStarted) {
            return;
          }
          if (attempt + 1 >= MAX_RECONNECTS) {
            throw new GptConversationError({message: "The server did not start the message"});
          }
          await sleep(BACKOFF_SECONDS[attempt] * 1000, controller.signal);
        }
      } finally {
        // A send that failed before it went out must not hold the chat's next send.
        markIssued();
        if (bound) {
          boundSendsRef.current.delete(bound);
        }
      }
    },
    [freezeSubmission, postPrompt, queueOnChat]
  );

  const answerAsk = useCallback(
    async (response: GptConversationAskResponse): Promise<void> => {
      const {toolCallId, ...answer} = response;
      submittedRef.current = {answer, toolCallId};
      const submission = freezeSubmission();
      await run({
        chatId: historyIdRef.current,
        start: postPrompt({askResponse: response, historyId: historyIdRef.current}, submission),
        startedWithPost: true,
        submission,
      });
    },
    [freezeSubmission, postPrompt, run]
  );

  const reconnect = useCallback(async (): Promise<void> => {
    const id = historyIdRef.current;
    if (!id) {
      return;
    }
    await run({
      start: async (signal, onIssued) => {
        const headers = await buildHeaders();
        const sent = fetch(`${baseUrl}/gpt/histories/${id}/stream`, {
          headers,
          method: "GET",
          signal,
        });
        onIssued();
        return sent;
      },
      startedWithPost: false,
    });
  }, [baseUrl, buildHeaders, run]);

  const reset = useCallback<UseGptConversationResult["reset"]>(
    (nextHistoryId, initial) => {
      releasePrevious();
      controllerRef.current = undefined;
      runRef.current += 1;
      historyIdRef.current = nextHistoryId;
      submittedRef.current = undefined;
      setView(
        initial
          ? {
              historyId: nextHistoryId,
              messages: initial.messages,
              ...(initial.pendingAsk ? {pendingAsk: initial.pendingAsk} : {}),
              queued: 0,
              status: "idle",
            }
          : undefined
      );
      setError(undefined);
      setIsStreaming(false);
    },
    [releasePrevious]
  );

  // Follow the history id the caller passes in. Another chat than the one this hook follows is a
  // switch: the stream of the chat left behind is let go, so its late frames cannot point a send
  // back at it. The id this hook minted or the server named for the open chat is not a switch.
  useEffect(() => {
    if (historyId !== historyIdRef.current) {
      reset(historyId);
    }
  }, [historyId, reset]);

  const abort = useCallback(
    async ({scope}: {scope?: "all" | "foreground"} = {}): Promise<void> => {
      const id = historyIdRef.current;
      if (!id) {
        return;
      }
      try {
        const response = await fetch(`${baseUrl}/gpt/histories/${id}/abort`, {
          body: JSON.stringify(scope ? {scope} : {}),
          headers: await buildHeaders({"Content-Type": "application/json"}),
          method: "POST",
        });
        if (!response.ok) {
          setError(new Error(`Abort failed (${response.status})`));
        }
      } catch (caught) {
        setError(caught instanceof Error ? caught : new Error(String(caught)));
      }
    },
    [baseUrl, buildHeaders]
  );

  return {
    abort,
    answerAsk,
    bindSend: freezeSubmission,
    error,
    isStreaming,
    reconnect,
    reset,
    send,
    sendDetached,
    view,
  };
};
