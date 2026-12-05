import {afterEach, beforeEach, describe, expect, it} from "bun:test";
import {act, renderHook, waitFor} from "@testing-library/react-native";

import type {AuthProvider} from "../types";
import {useGptConversation} from "./useGptConversation";

const BASE_URL = "http://api.test";
const encoder = new TextEncoder();

interface FetchCall {
  body: Record<string, unknown> | undefined;
  headers: Record<string, string>;
  method: string;
  url: string;
}

interface StreamHandle {
  close: () => void;
  isCancelled: () => boolean;
  push: (chunk: string) => void;
}

interface FakeResponse {
  handle?: StreamHandle;
  response: Response;
}

const frame = (data: object, id?: number): string =>
  `${id === undefined ? "" : `id: ${id}\n`}data: ${JSON.stringify(data)}\n\n`;

/** An SSE response whose chunks the test pushes and closes by hand. */
const openStream = (): FakeResponse => {
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    cancel: () => {
      cancelled = true;
    },
    start: (c) => {
      controller = c;
    },
  });
  const handle: StreamHandle = {
    close: () => {
      try {
        controller?.close();
      } catch {
        // already closed
      }
    },
    isCancelled: () => cancelled,
    push: (chunk) => controller?.enqueue(encoder.encode(chunk)),
  };
  return {
    handle,
    response: new Response(body, {headers: {"content-type": "text/event-stream"}, status: 200}),
  };
};

/** A complete SSE response made of the given chunks. */
const fixedStream = (chunks: string[]): FakeResponse => {
  const fake = openStream();
  for (const chunk of chunks) {
    fake.handle?.push(chunk);
  }
  fake.handle?.close();
  return fake;
};

const jsonResponse = (status: number, body: object = {}): FakeResponse => ({
  response: new Response(JSON.stringify(body), {
    headers: {"content-type": "application/json"},
    status,
  }),
});

const originalFetch = globalThis.fetch;
let calls: FetchCall[] = [];
let responses: FakeResponse[] = [];

const installFetch = (): void => {
  calls = [];
  responses = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    calls.push({
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      headers,
      method: init?.method ?? "GET",
      url: String(input),
    });
    const next = responses.shift();
    if (!next) {
      throw new Error("unexpected fetch");
    }
    return next.response;
  }) as typeof fetch;
};

const authProvider: AuthProvider = {
  getToken: async () => "tok-1",
  getUserId: async () => "u1",
  onAuthChange: () => () => {},
};

const renderConversation = (historyId: string | undefined = "h1") =>
  renderHook(() => useGptConversation({authProvider, baseUrl: BASE_URL, historyId}));

describe("useGptConversation", () => {
  beforeEach(installFetch);
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("sends the prompt with the view header and bearer token, and applies view frames", async () => {
    const stream = openStream();
    responses.push(stream);
    const {result} = renderConversation();

    await act(async () => {
      void result.current.send({prompt: "hello"});
    });

    await waitFor(() => expect(result.current.isStreaming).toBe(true));
    expect(calls[0].method).toBe("POST");
    expect(calls[0].url).toBe(`${BASE_URL}/gpt/prompt`);
    expect(calls[0].headers["x-terreno-chat-view"]).toBe("1");
    expect(calls[0].headers.authorization).toBe("Bearer tok-1");
    expect(calls[0].body?.prompt).toBe("hello");
    expect(calls[0].body?.historyId).toBe("h1");

    await act(async () => {
      stream.handle?.push(
        frame(
          {
            view: {
              historyId: "h1",
              messages: [{text: "hello", type: "user"}],
              queued: 0,
              status: "busy",
              streaming: {text: "Hi", toolCalls: []},
            },
          },
          1
        )
      );
    });
    await waitFor(() => expect(result.current.view?.streaming?.text).toBe("Hi"));
    expect(result.current.view?.messages).toEqual([{text: "hello", type: "user"}]);
    expect(result.current.isStreaming).toBe(true);

    await act(async () => {
      stream.handle?.push(
        frame(
          {
            view: {
              historyId: "h1",
              messages: [
                {text: "hello", type: "user"},
                {status: "complete", text: "Hi there", type: "assistant"},
              ],
              queued: 0,
              status: "idle",
            },
          },
          2
        )
      );
      stream.handle?.push(frame({done: true}, 3));
      stream.handle?.close();
    });
    await waitFor(() => expect(result.current.isStreaming).toBe(false));
    expect(result.current.view?.status).toBe("idle");
    expect(result.current.view?.messages.at(-1)?.text).toBe("Hi there");
    expect(result.current.error).toBeUndefined();
  });

  it("builds the view from text and done frames when the server sends no view frames", async () => {
    responses.push(
      fixedStream([
        frame({historyId: "h1", started: true}),
        frame({text: "Hel"}),
        frame({text: "lo"}),
        frame({done: true}),
      ])
    );
    const {result} = renderConversation();

    await act(async () => {
      await result.current.send({prompt: "hi"});
    });

    await waitFor(() => expect(result.current.isStreaming).toBe(false));
    const last = result.current.view?.messages.at(-1);
    expect(last?.type).toBe("assistant");
    expect(last?.text).toBe("Hello");
    expect(result.current.view?.messages.at(-2)).toMatchObject({text: "hi", type: "user"});
  });

  it("builds tool calls and results into the view from legacy frames", async () => {
    const stream = openStream();
    responses.push(stream);
    const {result} = renderConversation();

    await act(async () => {
      void result.current.send({prompt: "weather?"});
    });
    await act(async () => {
      stream.handle?.push(
        frame({toolCall: {args: {city: "Oslo"}, toolCallId: "c1", toolName: "weather"}})
      );
      stream.handle?.push(
        frame({toolResult: {result: {tempC: 3}, toolCallId: "c1", toolName: "weather"}})
      );
    });

    await waitFor(() => expect(result.current.view?.streaming?.toolCalls).toHaveLength(1));
    expect(result.current.view?.streaming?.toolCalls[0]).toMatchObject({
      args: {city: "Oslo"},
      result: {tempC: 3},
      toolCallId: "c1",
      toolName: "weather",
    });

    await act(async () => {
      stream.handle?.push(frame({text: "It is 3C"}));
      stream.handle?.push(frame({done: true}));
      stream.handle?.close();
    });
    await waitFor(() => expect(result.current.isStreaming).toBe(false));
    expect(result.current.view?.messages.at(-1)?.text).toBe("It is 3C");
  });

  it("reads frames split across network chunks and ignores comments and malformed data", async () => {
    const full = frame({text: "Split"}, 1);
    responses.push(
      fixedStream([
        ": keep-alive\n\n",
        full.slice(0, 9),
        full.slice(9),
        "data: {not json\n\n",
        frame({done: true}, 2),
      ])
    );
    const {result} = renderConversation();

    await act(async () => {
      await result.current.send({prompt: "go"});
    });

    await waitFor(() => expect(result.current.isStreaming).toBe(false));
    expect(result.current.view?.messages.at(-1)?.text).toBe("Split");
    expect(result.current.error).toBeUndefined();
  });

  it("reconnects with Last-Event-ID after the stream drops before done", async () => {
    const first = openStream();
    const second = openStream();
    responses.push(first, second);
    const {result} = renderConversation();

    await act(async () => {
      void result.current.send({prompt: "long"});
    });
    await act(async () => {
      first.handle?.push(frame({text: "part"}, 6));
      first.handle?.push(frame({text: "ial"}, 7));
      first.handle?.close();
    });

    await waitFor(() => expect(calls).toHaveLength(2), {timeout: 4000});
    expect(calls[1].method).toBe("GET");
    expect(calls[1].url).toContain(`${BASE_URL}/gpt/histories/h1/stream`);
    expect(calls[1].headers["last-event-id"]).toBe("7");
    expect(calls[1].headers["x-terreno-chat-view"]).toBe("1");
    expect(calls[1].headers.authorization).toBe("Bearer tok-1");

    await act(async () => {
      second.handle?.push(frame({text: "!"}, 8));
      second.handle?.push(frame({done: true}, 9));
      second.handle?.close();
    });
    await waitFor(() => expect(result.current.isStreaming).toBe(false));
    expect(result.current.error).toBeUndefined();
  }, 8000);

  it("does not reconnect on 401 and sets error", async () => {
    responses.push(jsonResponse(401, {title: "Unauthorized"}));
    const {result} = renderConversation();

    await act(async () => {
      await result.current.send({prompt: "hi"});
    });

    await waitFor(() => expect(result.current.error).toBeDefined());
    expect(result.current.isStreaming).toBe(false);
    expect(calls).toHaveLength(1);
    // A reconnect would need another response; none is queued, so any retry would throw.
    expect(responses).toHaveLength(0);
  });

  it("puts interrupt: true in the request body", async () => {
    responses.push(fixedStream([frame({interrupted: true}), frame({done: true})]));
    const {result} = renderConversation();

    await act(async () => {
      await result.current.send({interrupt: true, prompt: "now"});
    });

    expect(calls[0].body?.interrupt).toBe(true);
    expect(calls[0].body?.prompt).toBe("now");
  });

  it("omits interrupt from the body when not requested", async () => {
    responses.push(fixedStream([frame({done: true})]));
    const {result} = renderConversation();

    await act(async () => {
      await result.current.send({prompt: "plain"});
    });

    expect(calls[0].body?.interrupt).toBeUndefined();
  });

  it("forwards attachments in the body", async () => {
    responses.push(fixedStream([frame({done: true})]));
    const {result} = renderConversation();
    const attachments = [{mimeType: "image/png", url: "https://files.test/a.png"}];

    await act(async () => {
      await result.current.send({attachments, prompt: "look"} as never);
    });

    expect(calls[0].body?.attachments).toEqual(attachments);
  });

  it("marks the reply interrupted in view on an {interrupted: true} frame", async () => {
    responses.push(
      fixedStream([frame({text: "Partial"}), frame({interrupted: true}), frame({done: true})])
    );
    const {result} = renderConversation();

    await act(async () => {
      await result.current.send({prompt: "stop me"});
    });

    await waitFor(() => expect(result.current.isStreaming).toBe(false));
    const last = result.current.view?.messages.at(-1);
    expect(last?.text).toBe("Partial");
    expect(last?.status).toBe("interrupted");
  });

  it("abort posts to /gpt/histories/:id/abort, with scope when given", async () => {
    responses.push(jsonResponse(200, {data: {aborted: {background: 0, foreground: true}}}));
    responses.push(jsonResponse(200, {data: {aborted: {background: 2, foreground: true}}}));
    const {result} = renderConversation();

    await act(async () => {
      await result.current.abort({});
    });
    await act(async () => {
      await result.current.abort({scope: "all"});
    });

    expect(calls[0].method).toBe("POST");
    expect(calls[0].url).toBe(`${BASE_URL}/gpt/histories/h1/abort`);
    expect(calls[0].headers.authorization).toBe("Bearer tok-1");
    expect(calls[0].body?.scope).toBeUndefined();
    expect(calls[1].body?.scope).toBe("all");
  });

  it("answerAsk sends the response to /gpt/prompt for the history", async () => {
    responses.push(fixedStream([frame({done: true})]));
    const {result} = renderConversation();
    const response = {action: "accept", toolCallId: "ask-1"};

    await act(async () => {
      await result.current.answerAsk(response as never);
    });

    expect(calls[0].method).toBe("POST");
    expect(calls[0].url).toBe(`${BASE_URL}/gpt/prompt`);
    expect(calls[0].body?.historyId).toBe("h1");
    expect(calls[0].body?.askResponse).toEqual(response);
  });

  it("reconnect() re-attaches to the history stream", async () => {
    responses.push(fixedStream([frame({text: "Back"}, 4), frame({done: true}, 5)]));
    const {result} = renderConversation();

    await act(async () => {
      await result.current.reconnect();
    });

    expect(calls[0].method).toBe("GET");
    expect(calls[0].url).toContain(`${BASE_URL}/gpt/histories/h1/stream`);
    expect(calls[0].headers["x-terreno-chat-view"]).toBe("1");
    await waitFor(() => expect(result.current.isStreaming).toBe(false));
    expect(result.current.view?.messages.at(-1)?.text).toBe("Back");
  });

  it("closes the reader on unmount and does not reconnect", async () => {
    const stream = openStream();
    responses.push(stream);
    const {result, unmount} = renderConversation();

    await act(async () => {
      void result.current.send({prompt: "bye"});
    });
    await waitFor(() => expect(calls).toHaveLength(1));
    await act(async () => {
      stream.handle?.push(frame({text: "x"}, 1));
    });

    unmount();

    await waitFor(() => expect(stream.handle?.isCancelled()).toBe(true));
    expect(calls).toHaveLength(1);
  });
});
