import {useCallback, useEffect, useRef, useState} from "react";

import {baseUrl as defaultBaseUrl} from "../config/baseUrl";
import type {AuthProvider} from "../types";
import {readSseEvents} from "./sseReader";

const VIEW_HEADER = "x-terreno-chat-view";
const MAX_RECONNECTS = 5;
const BACKOFF_SECONDS = [1, 2, 4, 4, 4];

export interface GptConversationMessage {
  [key: string]: unknown;
  status?: string;
  text?: string;
  type: string;
}

export interface GptConversationToolCall {
  args?: unknown;
  result?: unknown;
  toolCallId: string;
  toolName: string;
}

/** The chat a screen renders; mirrors the server's `{view}` frame. */
export interface GptConversationView {
  historyId?: string;
  messages: GptConversationMessage[];
  pendingAsk?: {toolCallId: string};
  queued?: number;
  status?: "idle" | "busy";
  streaming?: {text: string; toolCalls: GptConversationToolCall[]};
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
  historyId?: string;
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
  send: (input: GptConversationSendInput) => Promise<void>;
  view: GptConversationView | undefined;
}

class NoRetryError extends Error {}

const emptyView = (historyId?: string): GptConversationView => ({
  historyId,
  messages: [],
  queued: 0,
  status: "idle",
});

/** Turns the reply in flight into a transcript row. */
const finalizeStreaming = (view: GptConversationView, status: string): GptConversationView => {
  const {streaming, ...rest} = view;
  if (!streaming || (!streaming.text && streaming.toolCalls.length === 0)) {
    return {...rest, status: "idle"};
  }
  return {
    ...rest,
    messages: [...view.messages, {status, text: streaming.text, type: "assistant"}],
    status: "idle",
  };
};

/** Applies one non-`view` legacy frame to the view. */
const applyLegacyFrame = (
  view: GptConversationView,
  frame: Record<string, unknown>
): GptConversationView => {
  const streaming = view.streaming ?? {text: "", toolCalls: []};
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
    const toolCalls = streaming.toolCalls.map((c) =>
      c.toolCallId === outcome.toolCallId ? {...c, result: outcome.result} : c
    );
    return {...view, status: "busy", streaming: {...streaming, toolCalls}};
  }
  if (frame.interrupted === true) {
    return finalizeStreaming(view, "interrupted");
  }
  if (frame.done === true) {
    const pendingAsk = frame.pendingAsk as {toolCallId: string} | undefined;
    const next = finalizeStreaming(view, "complete");
    return pendingAsk ? {...next, pendingAsk} : next;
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
      const headers: Record<string, string> = {[VIEW_HEADER]: "1", ...extra};
      const token = await authProvider?.getToken();
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }
      return headers;
    },
    [authProvider]
  );

  /** Reads one response to its end; returns whether `done` arrived. */
  const consume = useCallback(
    async (
      response: Response,
      signal: AbortSignal,
      state: {lastEventId?: string; progressed: boolean; sawView: boolean}
    ): Promise<boolean> => {
      let isDone = false;
      if (!response.body) {
        return false;
      }
      await readSseEvents({
        body: response.body,
        onEvent: (event) => {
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
          state.progressed = true;
          if (typeof frame.historyId === "string") {
            historyIdRef.current = frame.historyId;
          }
          if (frame.view && typeof frame.view === "object") {
            state.sawView = true;
            const next = frame.view as GptConversationView;
            if (next.historyId) {
              historyIdRef.current = next.historyId;
            }
            setView(next);
            return;
          }
          if (frame.done === true) {
            isDone = true;
          }
          // The server owns the transcript once it has sent a view frame.
          if (state.sawView) {
            if (frame.done === true) {
              setView((prev) => (prev ? {...prev, status: "idle"} : prev));
            }
            return;
          }
          setView((prev) => applyLegacyFrame(prev ?? emptyView(historyIdRef.current), frame));
        },
        signal,
      });
      return isDone;
    },
    []
  );

  /** Runs a request, then resumes the history stream until `done`. */
  const run = useCallback(
    async (start: () => Promise<Response>, startedWithPost: boolean): Promise<void> => {
      controllerRef.current?.abort();
      const controller = new AbortController();
      controllerRef.current = controller;
      const runId = ++runRef.current;
      const isCurrent = (): boolean => runRef.current === runId && !controller.signal.aborted;
      const state = {
        lastEventId: undefined as string | undefined,
        progressed: false,
        sawView: false,
      };
      setError(undefined);
      setIsStreaming(true);
      let attempts = 0;
      let isDone = false;
      try {
        let response = await start();
        for (;;) {
          if (!response.ok) {
            if (response.status === 404 && !startedWithPost && attempts === 0) {
              // Nothing is in flight to resume.
              return;
            }
            let title = `Request failed (${response.status})`;
            try {
              const body = (await response.json()) as {title?: string};
              title = body.title ?? title;
            } catch {
              // keep the status text
            }
            if (response.status < 500) {
              throw new NoRetryError(title);
            }
            throw new Error(title);
          }
          state.progressed = false;
          isDone = await consume(response, controller.signal, state);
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
              throw new NoRetryError("Lost connection to the chat stream");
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
    [baseUrl, buildHeaders, consume]
  );

  const postPrompt = useCallback(
    (body: Record<string, unknown>) => async (): Promise<Response> =>
      fetch(`${baseUrl}/gpt/prompt`, {
        body: JSON.stringify(body),
        headers: await buildHeaders({"Content-Type": "application/json"}),
        method: "POST",
        signal: controllerRef.current?.signal,
      }),
    [baseUrl, buildHeaders]
  );

  const send = useCallback(
    async ({attachments, interrupt, prompt}: GptConversationSendInput): Promise<void> => {
      const body: Record<string, unknown> = {historyId: historyIdRef.current, prompt};
      if (attachments) {
        body.attachments = attachments;
      }
      if (interrupt) {
        body.interrupt = true;
      }
      // Show the user's message at once; a view frame replaces it with the server's copy.
      setView((prev) => {
        const base = prev ?? emptyView(historyIdRef.current);
        return {
          ...base,
          messages: [...base.messages, {text: prompt, type: "user"}],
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
      await run(postPrompt({askResponse: response, historyId: historyIdRef.current}), true);
    },
    [postPrompt, run]
  );

  const reconnect = useCallback(async (): Promise<void> => {
    const id = historyIdRef.current;
    if (!id) {
      return;
    }
    await run(
      async () =>
        fetch(`${baseUrl}/gpt/histories/${id}/stream`, {
          headers: await buildHeaders(),
          method: "GET",
          signal: controllerRef.current?.signal,
        }),
      false
    );
  }, [baseUrl, buildHeaders, run]);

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

  return {abort, answerAsk, error, isStreaming, reconnect, send, view};
};
