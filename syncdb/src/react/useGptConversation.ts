import {useCallback, useEffect, useRef, useState} from "react";

import {baseUrl as defaultBaseUrl} from "../config/baseUrl";
import {generateObjectId} from "../mutations/entityIds";
import type {AuthProvider} from "../types";
import {readSseEvents} from "./sseReader";

const VIEW_HEADER = "x-terreno-chat-view";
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
  /** True for a result whose call an earlier turn streamed; the transcript gets no call row. */
  isResultOnly?: boolean;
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
  interrupt?: boolean;
  prompt: string;
}

export interface UseGptConversationResult {
  abort: (options?: {scope?: "all" | "foreground"}) => Promise<void>;
  answerAsk: (response: GptConversationAskResponse) => Promise<void>;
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
  view: GptConversationView | undefined;
}

class NoRetryError extends GptConversationError {}

const emptyView = (historyId?: string): GptConversationView => ({
  historyId,
  messages: [],
  queued: 0,
  status: "idle",
});

/** Turns the reply in flight into transcript rows: its tool calls and results, then its text. */
const finalizeStreaming = (view: GptConversationView, status: string): GptConversationView => {
  const {streaming, ...rest} = view;
  const hasParts = (streaming?.parts?.length ?? 0) > 0;
  const isEmpty = !streaming?.text && !streaming?.toolCalls.length && !hasParts;
  if (!streaming || (isEmpty && status !== "interrupted")) {
    return {...rest, status: "idle"};
  }
  const rows: GptConversationMessage[] = [];
  for (const call of streaming.toolCalls) {
    if (!call.isResultOnly) {
      rows.push({
        args: call.args,
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        type: "tool-call",
      });
    }
    if (call.result !== undefined) {
      rows.push({
        result: call.result,
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        type: "tool-result",
      });
    }
  }
  if (streaming.text || hasParts || status === "interrupted") {
    rows.push({
      ...(hasParts ? {content: streaming.parts} : {}),
      status,
      text: streaming.text,
      type: "assistant",
    });
  }
  return {...rest, messages: [...view.messages, ...rows], status: "idle"};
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

/** Applies one non-`view` legacy frame to the view. */
const applyLegacyFrame = (
  view: GptConversationView,
  frame: Record<string, unknown>,
  submitted?: unknown
): GptConversationView => {
  const streaming = view.streaming ?? {text: "", toolCalls: []};
  if (frame.ask && typeof frame.ask === "object") {
    return applyAskFrame(view, frame.ask as AskFrame);
  }
  const resolved = frame.askResolved as {action: string; toolCallId: string} | undefined;
  if (resolved && typeof resolved === "object") {
    return applyAskResolvedFrame({...resolved, submitted, view});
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
    toolCalls.push({args: call.args, toolCallId: call.toolCallId, toolName: call.toolName});
    return {...view, status: "busy", streaming: {...streaming, toolCalls}};
  }
  const outcome = frame.toolResult as
    | {result?: unknown; toolCallId: string; toolName?: string}
    | undefined;
  if (outcome && typeof outcome === "object") {
    const isKnown = streaming.toolCalls.some((c) => c.toolCallId === outcome.toolCallId);
    // A resumed approval streams a result for a call the paused turn made, so there is no
    // call to attach it to; keep the result as a call of its own so it still shows.
    const toolCalls = isKnown
      ? streaming.toolCalls.map((c) =>
          c.toolCallId === outcome.toolCallId ? {...c, result: outcome.result} : c
        )
      : [
          ...streaming.toolCalls,
          {
            args: {},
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

const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      {once: true}
    );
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
  // Read at request time, so a changed key or model applies to the next request.
  const extraRef = useRef({body: options.body, headers: options.headers});
  extraRef.current = {body: options.body, headers: options.headers};
  // The answer this client sent, so `{askResolved}` can show what the user chose.
  const submittedRef = useRef<unknown>(undefined);

  // Follow the history id the caller passes in.
  useEffect(() => {
    historyIdRef.current = historyId;
  }, [historyId]);

  // Close the stream and stop reconnecting when the screen unmounts.
  useEffect(() => {
    return () => {
      controllerRef.current?.abort();
    };
  }, []);

  const buildHeaders = useCallback(
    async (extra: Record<string, string> = {}): Promise<Record<string, string>> => {
      const headers: Record<string, string> = {
        [VIEW_HEADER]: "1",
        ...extraRef.current.headers,
        ...extra,
      };
      const token = await authProvider?.getToken();
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }
      return headers;
    },
    [authProvider]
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
      state: {lastAsk?: AskFrame; lastEventId?: string; progressed: boolean; sawView: boolean}
    ): Promise<boolean> => {
      let isDone = false;
      if (!response.body) {
        return false;
      }
      await readSseEvents({
        body: response.body,
        onEvent: (event) => {
          const isNewEventId = event.id !== undefined && event.id !== state.lastEventId;
          if (event.id !== undefined) {
            state.lastEventId = event.id;
          }
          let frame: Record<string, unknown>;
          try {
            frame = JSON.parse(event.data) as Record<string, unknown>;
          } catch {
            return;
          }
          if (!frame || typeof frame !== "object") {
            return;
          }
          // A resume that only repeats its opening view (same event id) made no progress, so the
          // reconnect budget keeps counting instead of retrying forever.
          const isOpenerOnly = Object.keys(frame).every(
            (key) => key === "resumed" || key === "historyId"
          );
          if (isNewEventId || (frame.view === undefined && !isOpenerOnly)) {
            state.progressed = true;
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
            // An error frame ends the reply; nothing follows it to resume.
            isDone = true;
            setError(new GptConversationError({message: frame.error}));
            setView((prev) => (prev ? finalizeStreaming(prev, "complete") : prev));
            return;
          }
          if (frame.done === true) {
            isDone = true;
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
              setView((prev) =>
                applyLegacyFrame(
                  prev ?? emptyView(historyIdRef.current),
                  frame,
                  submittedRef.current
                )
              );
            }
            return;
          }
          setView((prev) =>
            applyLegacyFrame(prev ?? emptyView(historyIdRef.current), frame, submittedRef.current)
          );
        },
        signal,
      });
      return isDone;
    },
    []
  );

  /** Runs a request, then resumes the history stream until `done`. */
  const run = useCallback(
    async (
      start: (signal: AbortSignal, onIssued: () => void) => Promise<Response>,
      startedWithPost: boolean
    ): Promise<void> => {
      const previousIssued = pendingRef.current?.issued;
      releasePrevious();
      const controller = new AbortController();
      controllerRef.current = controller;
      const runId = ++runRef.current;
      const isCurrent = (): boolean => runRef.current === runId && !controller.signal.aborted;
      const state = {
        lastAsk: undefined as AskFrame | undefined,
        lastEventId: undefined as string | undefined,
        progressed: false,
        sawView: false,
      };
      setError(undefined);
      setIsStreaming(true);
      let attempts = 0;
      let isDone = false;
      // The POST failed without a response: the server may never have seen it.
      let neverAnswered = false;
      try {
        let response: Response;
        let markIssued: () => void = () => {};
        const issued = new Promise<void>((resolve) => {
          markIssued = resolve;
        });
        const starting = (async (): Promise<Response> => {
          // A request sent while the one before it is still going out follows it, so the server
          // receives them in the order the user sent them.
          await previousIssued;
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
          // A send cut before any response is resumed by its minted id, like a later drop.
          if (!isCurrent()) {
            return;
          }
          if (!startedWithPost || !historyIdRef.current) {
            throw startError;
          }
          console.debug("Chat request failed before a response; resuming", startError);
          neverAnswered = true;
          response = new Response("", {status: 200});
        }
        // A newer run or a chat switch let this one go while its request was going out.
        if (!isCurrent()) {
          void response.body?.cancel().catch(noop);
          return;
        }
        for (;;) {
          if (!response.ok) {
            if (response.status === 404 && !startedWithPost && attempts === 0) {
              // Nothing is in flight to resume.
              return;
            }
            let title = `Request failed (${response.status})`;
            let parsed: unknown;
            try {
              parsed = await response.json();
              title = (parsed as {title?: string}).title ?? title;
            } catch {
              // keep the status text
            }
            const failure = {body: parsed, message: title, status: response.status};
            if (response.status < 500) {
              throw new NoRetryError(failure);
            }
            throw new GptConversationError(failure);
          }
          state.progressed = false;
          try {
            isDone = await consume(response, controller.signal, state);
          } catch (readError) {
            // A connection that errors mid-stream (offline, reset) is a drop to resume, like a
            // clean close before `done`; the reconnect budget below decides when to give up.
            if (!isCurrent()) {
              return;
            }
            console.debug("Chat stream read failed; resuming", readError);
          }
          if (isDone || !isCurrent()) {
            return;
          }
          if (state.progressed) {
            attempts = 0;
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
            try {
              const extra: Record<string, string> = {};
              if (state.lastEventId !== undefined) {
                extra["Last-Event-ID"] = state.lastEventId;
              }
              response = await fetch(`${baseUrl}/gpt/histories/${id}/stream`, {
                headers: await buildHeaders(extra),
                method: "GET",
                signal: controller.signal,
              });
              if (response.status === 404 && neverAnswered) {
                // The history does not exist, so the server never received the send: send it
                // again with the same minted id.
                neverAnswered = false;
                response = await start(controller.signal, noop);
              }
              if (response.ok) {
                neverAnswered = false;
              }
              break;
            } catch (fetchError) {
              if (!isCurrent()) {
                return;
              }
              if (attempts >= MAX_RECONNECTS) {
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
        if (runRef.current === runId) {
          setIsStreaming(false);
          setView((prev) => (prev?.streaming && !isDone ? {...prev, status: "idle"} : prev));
        }
      }
    },
    [baseUrl, buildHeaders, consume, releasePrevious]
  );

  const postPrompt = useCallback(
    (body: Record<string, unknown>) =>
      async (signal: AbortSignal, onIssued: () => void): Promise<Response> => {
        const headers = await buildHeaders({"Content-Type": "application/json"});
        const sent = fetch(`${baseUrl}/gpt/prompt`, {
          body: JSON.stringify({...extraRef.current.body, ...body}),
          headers,
          method: "POST",
          signal,
        });
        onIssued();
        return sent;
      },
    [baseUrl, buildHeaders]
  );

  const send = useCallback(
    async ({attachments, interrupt, prompt}: GptConversationSendInput): Promise<void> => {
      // A new chat mints its id, so a send cut before any frame can still be resumed by it.
      if (!historyIdRef.current) {
        historyIdRef.current = generateObjectId();
      }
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
      await run(postPrompt(body), true);
    },
    [postPrompt, run]
  );

  const answerAsk = useCallback(
    async (response: GptConversationAskResponse): Promise<void> => {
      const {toolCallId: _toolCallId, ...submitted} = response;
      submittedRef.current = submitted;
      await run(postPrompt({askResponse: response, historyId: historyIdRef.current}), true);
    },
    [postPrompt, run]
  );

  const reconnect = useCallback(async (): Promise<void> => {
    const id = historyIdRef.current;
    if (!id) {
      return;
    }
    await run(async (signal, onIssued) => {
      const headers = await buildHeaders();
      const sent = fetch(`${baseUrl}/gpt/histories/${id}/stream`, {
        headers,
        method: "GET",
        signal,
      });
      onIssued();
      return sent;
    }, false);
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

  return {abort, answerAsk, error, isStreaming, reconnect, reset, send, view};
};
