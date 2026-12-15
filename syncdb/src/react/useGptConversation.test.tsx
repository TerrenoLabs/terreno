import {afterEach, beforeEach, describe, expect, it} from "bun:test";
import {act, renderHook, waitFor} from "@testing-library/react-native";

import type {AuthProvider} from "../types";
import {gptConversationTestHooks} from "./gptConversationTestHooks";
import {
  GptConversationError,
  type GptConversationFollowSaved,
  type GptConversationMessage,
  isShownInChat,
  streamingRows,
  useGptConversation,
} from "./useGptConversation";

const BASE_URL = "http://api.test";
const encoder = new TextEncoder();

interface FetchCall {
  body: Record<string, unknown> | undefined;
  headers: Record<string, string>;
  method: string;
  signal?: AbortSignal;
  signalAborted: boolean | undefined;
  url: string;
}

interface StreamHandle {
  close: () => void;
  /** Fails the body mid-read, as a dropped connection does. */
  cut: () => void;
  isCancelled: () => boolean;
  push: (chunk: string) => void;
}

interface FakeResponse {
  handle?: StreamHandle;
  response: Response;
}

/** Stands for the request id of the send a response answers; the fake fetch fills it in. */
const REQUEST_ID = "__request-id__";

/** Puts the id of the latest send into every `REQUEST_ID` in a response, as the server echoes it. */
const withRequestId = (response: Response, requestId: string): Response => {
  if (!response.body) {
    return response;
  }
  const decoder = new TextDecoder();
  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform: (chunk, controller) => {
        const text = decoder.decode(chunk, {stream: true}).replaceAll(REQUEST_ID, requestId);
        controller.enqueue(encoder.encode(text));
      },
    })
  );
  return new Response(body, {headers: response.headers, status: response.status});
};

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
    cut: () => {
      try {
        controller?.error(new TypeError("network error"));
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
/**
 * Answers to `GET /gpt/histories/:id`, the saved chat. With none queued the fake answers 404 and
 * records nothing, as the hook reads the saved chat after every legacy turn and falls back to the
 * rows it built from the frames.
 */
let histories: FakeResponse[] = [];

const installFetch = (): void => {
  calls = [];
  responses = [];
  histories = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const isSavedChat =
      (init?.method ?? "GET") === "GET" && /\/gpt\/histories\/[^/?]+$/.test(String(input));
    const saved = isSavedChat ? histories.shift() : undefined;
    if (isSavedChat && !saved) {
      return jsonResponse(404, {title: "History not found"}).response;
    }
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    calls.push({
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      headers,
      method: init?.method ?? "GET",
      signal: init?.signal ?? undefined,
      signalAborted: init?.signal?.aborted,
      url: String(input),
    });
    const next = saved ?? responses.shift();
    if (!next) {
      throw new Error("unexpected fetch");
    }
    const response = next.response;
    const lastSend = [...calls]
      .reverse()
      .find((call) => call.headers["x-request-id"] !== undefined);
    if (!(response instanceof Response) || !lastSend) {
      return response;
    }
    return withRequestId(response, lastSend.headers["x-request-id"]);
  }) as typeof fetch;
};

const authProvider: AuthProvider = {
  getToken: async () => "tok-1",
  getUserId: async () => "u1",
  onAuthChange: () => () => {},
};

const renderConversation = (...args: [historyId?: string | undefined]) => {
  const historyId = args.length === 0 ? "h1" : args[0];
  return renderHook(() => useGptConversation({authProvider, baseUrl: BASE_URL, historyId}));
};

/** Opens chat h1 waiting on the ask `toolCallId`, as a screen holding its saved history does. */
const openPendingAsk = async (
  result: {current: ReturnType<typeof useGptConversation>},
  toolCallId: string
): Promise<void> => {
  await act(async () => {
    result.current.reset("h1", {
      messages: [
        {text: "Plan it", type: "user"},
        {
          args: {},
          ask: {kind: "confirm", status: "pending"},
          toolCallId,
          toolName: "ask_confirm",
          type: "tool-call",
        },
      ],
      pendingAsk: {toolCallId},
    });
  });
};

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

  it("shows text frames that follow a view frame while the reply streams", async () => {
    const stream = openStream();
    responses.push(stream);
    const {result} = renderConversation();

    await act(async () => {
      void result.current.send({prompt: "hello"});
    });
    await act(async () => {
      stream.handle?.push(
        frame(
          {
            view: {
              historyId: "h1",
              messages: [{text: "hello", type: "user"}],
              queued: 0,
              status: "busy",
            },
          },
          1
        )
      );
      stream.handle?.push(frame({text: "Think"}, 2));
      stream.handle?.push(frame({text: "ing"}, 3));
    });
    await waitFor(() => expect(result.current.view?.streaming?.text).toBe("Thinking"));
    expect(result.current.view?.messages).toEqual([{text: "hello", type: "user"}]);
  });

  it("keeps a tool result whose call was streamed by an earlier turn", async () => {
    responses.push(
      fixedStream([
        frame({toolResult: {result: {deleted: 2}, toolCallId: "c9", toolName: "deleteTodos"}}),
        frame({done: true}),
      ])
    );
    const {result} = renderConversation();
    await act(async () => {
      await result.current.send({prompt: "go"});
    });
    await waitFor(() => expect(result.current.isStreaming).toBe(false));
    // The call belongs to the paused turn, so only the result is added; a call row here would
    // shift the transcript indexes the ratings use.
    expect(result.current.view?.messages.map((m) => m.type)).toEqual(["user", "tool-result"]);
    expect(result.current.view?.messages.at(-1)).toEqual({
      result: {deleted: 2},
      toolCallId: "c9",
      toolName: "deleteTodos",
      type: "tool-result",
    });
  });

  it("shows the approval controls of a host tool that waits, after the server view arrives", async () => {
    const stream = openStream();
    responses.push(stream);
    const {result} = renderConversation();
    await act(async () => {
      void result.current.send({prompt: "delete them"});
    });

    await act(async () => {
      // The server sends the full ask, then a view that names it by id only.
      stream.handle?.push(
        frame(
          {
            ask: {
              input: {prompt: "Delete 2 todos?"},
              kind: "confirm",
              origin: "approval",
              toolCallId: "call_del",
              toolName: "deleteTodos",
            },
            historyId: "h1",
          },
          5
        )
      );
      stream.handle?.push(
        frame(
          {
            view: {
              historyId: "h1",
              messages: [
                {text: "delete them", type: "user"},
                {args: {}, toolCallId: "call_del", toolName: "deleteTodos", type: "tool-call"},
              ],
              pendingAsk: {toolCallId: "call_del"},
              queued: 0,
              status: "busy",
            },
          },
          5
        )
      );
    });

    await waitFor(() => {
      const row = result.current.view?.messages.find((m) => m.toolCallId === "call_del");
      expect(row?.ask).toMatchObject({kind: "confirm", status: "pending"});
    });
    expect(result.current.view?.pendingAsk?.input).toEqual({prompt: "Delete 2 todos?"});
  });

  it("builds the view from text and done frames when the server sends no view frames", async () => {
    responses.push(
      fixedStream([
        frame({historyId: "h1", requestId: REQUEST_ID, started: true}),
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

    await waitFor(() => expect(result.current.view?.streaming?.rows).toHaveLength(2));
    expect(result.current.view?.streaming?.rows).toEqual([
      {args: {city: "Oslo"}, toolCallId: "c1", toolName: "weather", type: "tool-call"},
      {result: {tempC: 3}, toolCallId: "c1", toolName: "weather", type: "tool-result"},
    ]);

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

  it("mints the chat id for a new chat and sends the first send again to it under its request id when it is cut", async () => {
    responses.push(
      {
        get response(): Response {
          return Promise.reject(new TypeError("Network request failed")) as unknown as Response;
        },
      },
      fixedStream([
        frame({requestId: REQUEST_ID, started: true, streamId: "s1"}, 1),
        frame({text: "Hi"}, 2),
        frame({done: true}, 3),
      ])
    );
    const {result} = renderConversation(undefined);

    await act(async () => {
      void result.current.send({prompt: "hello"});
    });

    await waitFor(() => expect(result.current.isStreaming).toBe(false), {timeout: 4000});
    const mintedId = calls[0].body?.historyId;
    expect(String(mintedId)).toMatch(/^[0-9a-f]{24}$/);
    // The repeat goes to the same minted chat under the same request id, so the server creates
    // the chat if the first try never reached it, and saves the prompt once if it did.
    expect(calls.map((call) => call.method)).toEqual(["POST", "POST"]);
    expect(calls[1].body).toEqual(calls[0].body);
    expect(calls[0].headers["x-request-id"]).toBeTruthy();
    expect(calls[1].headers["x-request-id"]).toBe(calls[0].headers["x-request-id"]);
    expect(result.current.error).toBeUndefined();
    expect(result.current.view?.messages.map((row) => [row.type, row.text])).toEqual([
      ["user", "hello"],
      ["assistant", "Hi"],
    ]);
  }, 8000);

  it("gives each send its own request id", async () => {
    responses.push(fixedStream([frame({done: true})]), fixedStream([frame({done: true})]));
    const {result} = renderConversation();
    await act(async () => {
      await result.current.send({prompt: "one"});
    });
    await act(async () => {
      await result.current.send({prompt: "two"});
    });
    expect(calls[0].headers["x-request-id"]).toBeTruthy();
    expect(calls[1].headers["x-request-id"]).toBeTruthy();
    expect(calls[1].headers["x-request-id"]).not.toBe(calls[0].headers["x-request-id"]);
  });

  it("shows the saved first reply when the lost send was already answered", async () => {
    const answeredChat = (): FakeResponse =>
      jsonResponse(200, {
        data: {
          prompts: [
            {text: "hello", type: "user"},
            {status: "complete", text: "Saved answer", type: "assistant"},
          ],
        },
      });
    // Read once before the repeat (a saved reply means the repeat joins it) and once after it.
    histories.push(answeredChat(), answeredChat());
    responses.push(
      {
        get response(): Response {
          return Promise.reject(new TypeError("Network request failed")) as unknown as Response;
        },
      },
      // A legacy server answers the repeat of a send whose reply is finished with no text.
      fixedStream([frame({resumed: true}), frame({done: true})])
    );
    const {result} = renderConversation(undefined);

    await act(async () => {
      void result.current.send({prompt: "hello"});
    });

    await waitFor(() => expect(result.current.isStreaming).toBe(false), {timeout: 4000});
    expect(calls.map((call) => call.method)).toEqual(["POST", "GET", "POST", "GET"]);
    expect(calls[2].headers["x-request-id"]).toBe(calls[0].headers["x-request-id"]);
    expect(calls[3].url).toBe(`${BASE_URL}/gpt/histories/${calls[0].body?.historyId}`);
    expect(result.current.error).toBeUndefined();
    expect(result.current.view?.messages.map((row) => [row.type, row.text])).toEqual([
      ["user", "hello"],
      ["assistant", "Saved answer"],
    ]);
  }, 8000);

  const lostRequest = (): FakeResponse => ({
    get response(): Response {
      return Promise.reject(new TypeError("Network request failed")) as unknown as Response;
    },
  });

  it.each([
    ["an earlier reply", "Earlier reply"],
    ["another tab's newer turn", "Other tab reply"],
  ])(
    "sends a lost prompt on an existing chat again instead of taking %s as its reply",
    async (_label, otherReply) => {
      responses.push(
        lostRequest(),
        fixedStream([
          frame({historyId: "h1", requestId: REQUEST_ID, started: true, streamId: "s2"}),
          frame({text: "New reply"}),
          frame({done: true}),
        ])
      );
      const {result} = renderConversation();
      await act(async () => {
        result.current.reset("h1", {
          messages: [
            {text: "first", type: "user"},
            {status: "complete", text: otherReply, type: "assistant"},
          ],
        });
      });

      await act(async () => {
        void result.current.send({prompt: "second"});
      });

      await waitFor(() => expect(result.current.isStreaming).toBe(false), {timeout: 4000});
      // A resume of the history stream could show any turn; only the same request proves delivery.
      expect(calls.map((call) => call.method)).toEqual(["POST", "POST"]);
      expect(calls[1].headers["x-request-id"]).toBe(calls[0].headers["x-request-id"]);
      expect(calls[1].body).toEqual(calls[0].body);
      expect(result.current.error).toBeUndefined();
      expect(result.current.view?.messages.map((row) => [row.type, row.text])).toEqual([
        ["user", "first"],
        ["assistant", otherReply],
        ["user", "second"],
        ["assistant", "New reply"],
      ]);
    },
    8000
  );

  it("sends a prompt again whose response closed before any frame, instead of resuming the chat", async () => {
    responses.push(
      // The server sent headers, then the connection closed before its first frame: nothing
      // shows which turn, if any, this send started.
      fixedStream([]),
      fixedStream([
        frame({historyId: "h1", requestId: REQUEST_ID, started: true, streamId: "s2"}),
        frame({text: "New reply"}),
        frame({done: true}),
      ])
    );
    const {result} = renderConversation();
    await act(async () => {
      result.current.reset("h1", {
        messages: [
          {text: "first", type: "user"},
          {status: "complete", text: "Earlier reply", type: "assistant"},
        ],
      });
    });

    await act(async () => {
      void result.current.send({prompt: "second"});
    });

    await waitFor(() => expect(result.current.isStreaming).toBe(false), {timeout: 4000});
    expect(calls.map((call) => call.method)).toEqual(["POST", "POST"]);
    expect(calls[1].headers["x-request-id"]).toBe(calls[0].headers["x-request-id"]);
    expect(result.current.error).toBeUndefined();
    expect(result.current.view?.messages.map((row) => [row.type, row.text])).toEqual([
      ["user", "first"],
      ["assistant", "Earlier reply"],
      ["user", "second"],
      ["assistant", "New reply"],
    ]);
  }, 8000);

  it("sends a prompt again when its started frame names another send's request id", async () => {
    responses.push(
      // The response answers a different send (another tab's turn): not this send's delivery.
      fixedStream([
        frame({historyId: "h1", requestId: "another-send", started: true, streamId: "s9"}),
        frame({text: "Other tab reply"}),
        frame({done: true}),
      ]),
      fixedStream([
        frame({historyId: "h1", requestId: REQUEST_ID, started: true, streamId: "s2"}),
        frame({text: "New reply"}),
        frame({done: true}),
      ])
    );
    const {result} = renderConversation();
    await act(async () => {
      result.current.reset("h1", {
        messages: [
          {text: "first", type: "user"},
          {status: "complete", text: "Earlier reply", type: "assistant"},
        ],
      });
    });

    await act(async () => {
      void result.current.send({prompt: "second"});
    });

    await waitFor(() => expect(result.current.isStreaming).toBe(false), {timeout: 4000});
    expect(calls.map((call) => call.method)).toEqual(["POST", "POST"]);
    expect(calls[1].headers["x-request-id"]).toBe(calls[0].headers["x-request-id"]);
    expect(calls[1].body).toEqual(calls[0].body);
    expect(result.current.error).toBeUndefined();
    expect(result.current.view?.messages.map((row) => [row.type, row.text])).toEqual([
      ["user", "first"],
      ["assistant", "Earlier reply"],
      ["user", "second"],
      ["assistant", "New reply"],
    ]);
  }, 8000);

  it("sendDetached sends again when the started frame names another send's request id", async () => {
    responses.push(
      fixedStream([frame({requestId: "another-send", started: true, streamId: "s9"})]),
      fixedStream([frame({requestId: REQUEST_ID, started: true, streamId: "s2"})])
    );
    const {result} = renderConversation();

    await act(async () => {
      await result.current.sendDetached({historyId: "h9", prompt: "hi"});
    });

    expect(calls.map((call) => call.method)).toEqual(["POST", "POST"]);
    expect(calls[1].headers["x-request-id"]).toBe(calls[0].headers["x-request-id"]);
  }, 8000);

  it("sendDetached takes a legacy repeat's resumed frame that names this send as started", async () => {
    responses.push(
      lostRequest(),
      // A legacy server answers a repeated request id with the saved reply, never `{started}`.
      fixedStream([
        frame({historyId: "h9", resumed: true, streamId: REQUEST_ID}),
        frame({text: "Saved reply"}),
        frame({done: true}),
      ])
    );
    const {result} = renderConversation();

    let failure: unknown;
    await act(async () => {
      await result.current.sendDetached({historyId: "h9", prompt: "hi"}).catch((caught) => {
        failure = caught;
      });
    });

    expect(failure).toBeUndefined();
    expect(calls.map((call) => call.method)).toEqual(["POST", "POST"]);
  }, 8000);

  it("sendDetached sends again when a resumed frame names another stream", async () => {
    responses.push(
      fixedStream([frame({historyId: "h9", resumed: true, streamId: "another-stream"})]),
      fixedStream([frame({requestId: REQUEST_ID, started: true, streamId: "s2"})])
    );
    const {result} = renderConversation();

    await act(async () => {
      await result.current.sendDetached({historyId: "h9", prompt: "hi"});
    });

    expect(calls.map((call) => call.method)).toEqual(["POST", "POST"]);
  }, 8000);

  it("sendDetached resolves once its started frame arrives, even if an error follows in the same chunk", async () => {
    responses.push(
      fixedStream([
        frame({requestId: REQUEST_ID, started: true, streamId: "s2"}) +
          frame({error: "The model failed"}),
      ])
    );
    const {result} = renderConversation();

    let failure: unknown;
    await act(async () => {
      await result.current.sendDetached({historyId: "h9", prompt: "hi"}).catch((caught) => {
        failure = caught;
      });
    });

    // The server started the turn; its later error belongs to the other chat's reply.
    expect(failure).toBeUndefined();
    expect(calls).toHaveLength(1);
  });

  it("keeps sending a lost prompt again after its first resend is lost too", async () => {
    responses.push(
      lostRequest(),
      lostRequest(),
      fixedStream([
        frame({historyId: "h1", requestId: REQUEST_ID, started: true, streamId: "s2"}),
        frame({text: "New reply"}),
        frame({done: true}),
      ])
    );
    const {result} = renderConversation();
    await act(async () => {
      result.current.reset("h1", {
        messages: [
          {text: "first", type: "user"},
          {status: "complete", text: "Earlier reply", type: "assistant"},
        ],
      });
    });

    await act(async () => {
      void result.current.send({prompt: "second"});
    });

    await waitFor(() => expect(result.current.isStreaming).toBe(false), {timeout: 6000});
    // A resume of the history stream could show the earlier turn as this send's reply.
    expect(calls.map((call) => call.method)).toEqual(["POST", "POST", "POST"]);
    expect(new Set(calls.map((call) => call.headers["x-request-id"])).size).toBe(1);
    expect(result.current.error).toBeUndefined();
    expect(result.current.view?.messages.at(-1)).toMatchObject({text: "New reply"});
  }, 10000);

  it("sends a lost answer again with its request id", async () => {
    responses.push(
      lostRequest(),
      fixedStream([frame({askResolved: {action: "accept", toolCallId: "t1"}}), frame({done: true})])
    );
    const {result} = renderConversation();
    await openPendingAsk(result, "t1");

    await act(async () => {
      void result.current.answerAsk({action: "accept", toolCallId: "t1"});
    });

    await waitFor(() => expect(calls).toHaveLength(2), {timeout: 4000});
    expect(calls[1].method).toBe("POST");
    expect(calls[1].headers["x-request-id"]).toBe(calls[0].headers["x-request-id"]);
    await waitFor(() => expect(result.current.isStreaming).toBe(false));
    expect(result.current.error).toBeUndefined();
  }, 8000);

  it("never takes another turn in its new chat as the reply of a first send that lost every frame", async () => {
    // Another tab opened the minted chat and started a turn there: its stream shows that turn.
    const fake = globalThis.fetch;
    let posts = 0;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/stream")) {
        responses.unshift(
          fixedStream([
            frame(
              {
                view: {
                  messages: [{text: "other", type: "user"}],
                  status: "busy",
                  streaming: {text: "<other>", toolCalls: []},
                },
              },
              20
            ),
            frame({text: " more"}, 21),
            frame({done: true}, 22),
          ])
        );
      } else if ((init?.method ?? "GET") === "POST") {
        posts += 1;
        responses.unshift(
          posts === 1
            ? {
                get response(): Response {
                  return Promise.reject(
                    new TypeError("Network request failed")
                  ) as unknown as Response;
                },
              }
            : fixedStream([
                frame({requestId: REQUEST_ID, started: true, streamId: "s1"}, 1),
                frame({text: "Hi"}, 2),
                frame({done: true}, 3),
              ])
        );
      }
      return fake(input as RequestInfo, init);
    }) as typeof fetch;
    const {result} = renderConversation(undefined);

    let rejection: unknown;
    await act(async () => {
      await result.current.send({prompt: "hello"}).catch((caught: unknown) => {
        rejection = caught;
      });
    });

    await waitFor(() => expect(result.current.isStreaming).toBe(false), {timeout: 4000});
    expect(calls.some((call) => call.url.includes("/stream"))).toBe(false);
    expect(calls.map((call) => call.method)).toEqual(["POST", "POST"]);
    expect(calls[1].headers["x-request-id"]).toBe(calls[0].headers["x-request-id"]);
    expect(rejection).toBeUndefined();
    expect(result.current.error).toBeUndefined();
    const view = result.current.view;
    const shown = (view ? [...view.messages, ...streamingRows(view)] : []).map((row) =>
      String(row.text ?? "")
    );
    expect(shown.some((text) => text.includes("<other>"))).toBe(false);
    expect(result.current.view?.messages.at(-1)).toMatchObject({text: "Hi", type: "assistant"});
  }, 8000);

  it("reconnects with Last-Event-ID after the stream drops before done", async () => {
    const first = openStream();
    const second = openStream();
    responses.push(first, second);
    const {result} = renderConversation();

    await act(async () => {
      void result.current.send({prompt: "long"});
    });
    await act(async () => {
      first.handle?.push(
        frame({historyId: "h1", requestId: REQUEST_ID, started: true, streamId: "s1"}, 5)
      );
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

  it("resumes the reply the send started by its stream id", async () => {
    const first = openStream();
    responses.push(
      first,
      fixedStream([
        frame({historyId: "h1", resumed: true, streamId: "s1"}),
        frame({text: "Partial and the rest"}),
        frame({done: true}),
      ])
    );
    const {result} = renderConversation();

    await act(async () => {
      void result.current.send({prompt: "long"});
    });
    await act(async () => {
      first.handle?.push(
        frame({historyId: "h1", requestId: REQUEST_ID, started: true, streamId: "s1"})
      );
      first.handle?.push(frame({text: "Partial"}));
      first.handle?.close();
    });

    await waitFor(() => expect(result.current.isStreaming).toBe(false), {timeout: 4000});
    expect(calls[1].url).toBe(`${BASE_URL}/gpt/histories/h1/stream?streamId=s1`);
    expect(result.current.view?.messages.at(-1)).toMatchObject({
      status: "complete",
      text: "Partial and the rest",
    });
  }, 8000);

  it("replaces the reply so far with the whole reply an offset resume sends", async () => {
    const first = openStream();
    responses.push(
      first,
      fixedStream([
        frame({replace: true, text: "Partial and the"}, 8),
        frame({text: " rest"}, 9),
        frame({done: true, historyId: "h1"}, 10),
      ])
    );
    const {result} = renderConversation();

    await act(async () => {
      void result.current.send({prompt: "long"});
    });
    await act(async () => {
      first.handle?.push(
        frame({historyId: "h1", requestId: REQUEST_ID, started: true, streamId: "s1"}, 6)
      );
      first.handle?.push(frame({text: "Partial"}, 7));
      first.handle?.close();
    });

    await waitFor(() => expect(result.current.isStreaming).toBe(false), {timeout: 4000});
    // The whole reply replaces the text shown, so its opening is neither repeated nor lost.
    expect(result.current.view?.messages.map((row) => row.text)).toEqual([
      "long",
      "Partial and the rest",
    ]);
    expect(result.current.error).toBeUndefined();
  }, 8000);

  it("replaces a stale view's reply with the whole reply an offset resume sends", async () => {
    const stream = openStream();
    responses.push(stream);
    const {result} = renderConversation();

    await act(async () => {
      void result.current.send({prompt: "long"});
    });
    await act(async () => {
      stream.handle?.push(
        frame(
          {
            view: {
              historyId: "h1",
              messages: [{text: "long", type: "user"}],
              queued: 0,
              status: "busy",
              streaming: {text: "Part", toolCalls: []},
            },
          },
          1
        )
      );
      stream.handle?.push(frame({replace: true, text: "Partial reply"}, 2));
    });

    await waitFor(() => expect(result.current.view?.streaming?.text).toBe("Partial reply"));
  });

  it("appends a turn's closing text frame to the text streamed before it", async () => {
    responses.push(
      fixedStream([
        frame({historyId: "h1", requestId: REQUEST_ID, started: true, streamId: "s1"}, 1),
        frame({text: "Hel"}, 2),
        // The closing frame carries only the rest of the finalized reply.
        frame({text: "lo there"}, 3),
        frame({done: true, historyId: "h1"}, 3),
      ])
    );
    const {result} = renderConversation();

    await act(async () => {
      await result.current.send({prompt: "hi"});
    });

    await waitFor(() => expect(result.current.isStreaming).toBe(false));
    expect(result.current.view?.messages.map((row) => row.text)).toEqual(["hi", "Hello there"]);
  });

  it("appends a closing text frame after a view, then keeps the final view's reply once", async () => {
    const stream = openStream();
    responses.push(stream);
    const {result} = renderConversation();

    await act(async () => {
      void result.current.send({prompt: "hi"});
    });
    await act(async () => {
      stream.handle?.push(
        frame(
          {
            view: {
              historyId: "h1",
              messages: [{text: "hi", type: "user"}],
              queued: 0,
              status: "busy",
            },
          },
          1
        )
      );
      stream.handle?.push(frame({text: "Hel"}, 2));
      stream.handle?.push(frame({text: "lo there"}, 3));
    });
    await waitFor(() => expect(result.current.view?.streaming?.text).toBe("Hello there"));

    await act(async () => {
      stream.handle?.push(
        frame(
          {
            view: {
              historyId: "h1",
              messages: [
                {text: "hi", type: "user"},
                {status: "complete", text: "Hello there", type: "assistant"},
              ],
              queued: 0,
              status: "idle",
            },
          },
          3.1
        )
      );
      stream.handle?.push(frame({done: true, historyId: "h1"}, 3.2));
      stream.handle?.close();
    });

    await waitFor(() => expect(result.current.isStreaming).toBe(false));
    expect(result.current.view?.streaming).toBeUndefined();
    expect(result.current.view?.messages.map((row) => row.text)).toEqual(["hi", "Hello there"]);
  });

  it("shows the saved reply when a legacy resume finds the reply already finished", async () => {
    const first = openStream();
    histories.push(
      jsonResponse(200, {
        data: {
          prompts: [
            {text: "long", type: "user"},
            {
              status: "complete",
              streamId: "s1",
              text: "Partial and the rest",
              type: "assistant",
            },
          ],
        },
      })
    );
    responses.push(
      first,
      // The reply finished during the backoff, so the resume has nothing to stream.
      fixedStream([frame({historyId: "h1", resumed: true}), frame({done: true})])
    );
    const {result} = renderConversation();

    await act(async () => {
      void result.current.send({prompt: "long"});
    });
    await act(async () => {
      first.handle?.push(
        frame({historyId: "h1", requestId: REQUEST_ID, started: true, streamId: "s1"})
      );
      first.handle?.push(frame({text: "Partial"}));
      first.handle?.close();
    });

    await waitFor(() => expect(calls).toHaveLength(3), {timeout: 4000});
    expect(calls[2].url).toBe(`${BASE_URL}/gpt/histories/h1`);
    await waitFor(() =>
      expect(result.current.view?.messages.map((row) => [row.type, row.text, row.status])).toEqual([
        ["user", "long", undefined],
        ["assistant", "Partial and the rest", "complete"],
      ])
    );
    expect(result.current.error).toBeUndefined();
  }, 8000);

  it("gives up when every resume only repeats the same opening view", async () => {
    const view = frame({view: {historyId: "h1", messages: []}}, 5);
    responses.push(...Array.from({length: 7}, () => fixedStream([view])));
    const {result} = renderConversation();

    await act(async () => {
      void result.current.send({prompt: "long"});
    });

    await waitFor(() => expect(result.current.error).toBeDefined(), {timeout: 25000});
    // The send plus at most five resumes; a repeated snapshot never resets the budget.
    expect(calls.length).toBeLessThanOrEqual(7);
    expect(result.current.isStreaming).toBe(false);
  }, 30000);

  it("gives up when every drop follows only a legacy resumed opener", async () => {
    const opener = frame({historyId: "h1", resumed: true});
    responses.push(...Array.from({length: 7}, () => fixedStream([opener])));
    const {result} = renderConversation();

    await act(async () => {
      void result.current.send({prompt: "long"});
    });

    await waitFor(() => expect(result.current.error).toBeDefined(), {timeout: 25000});
    expect(calls.length).toBeLessThanOrEqual(7);
    expect(result.current.isStreaming).toBe(false);
  }, 30000);

  it("gives up when every drop follows only a legacy opener that names its stream", async () => {
    const opener = frame({historyId: "h1", resumed: true, streamId: "s1"});
    responses.push(...Array.from({length: 7}, () => fixedStream([opener])));
    const {result} = renderConversation();
    let rejection: unknown;

    await act(async () => {
      void result.current.send({prompt: "long"}).catch((caught: unknown) => {
        rejection = caught;
      });
    });

    await waitFor(() => expect(result.current.error).toBeDefined(), {timeout: 25000});
    expect(calls.length).toBeLessThanOrEqual(7);
    expect(result.current.isStreaming).toBe(false);
    // No frame ever confirmed the send, so its caller hears of it too, shown once in its chat.
    await waitFor(() => expect(rejection).toBe(result.current.error));
    expect(isShownInChat(rejection)).toBe(true);
  }, 30000);

  it("gives up when every legacy resume only repeats the same text", async () => {
    const replay = [frame({historyId: "h1", resumed: true, streamId: "s1"}), frame({text: "par"})];
    responses.push(
      fixedStream([
        frame({historyId: "h1", requestId: REQUEST_ID, started: true, streamId: "s1"}),
        frame({text: "par"}),
      ]),
      ...Array.from({length: 7}, () => fixedStream(replay))
    );
    const {result} = renderConversation();

    await act(async () => {
      void result.current.send({prompt: "long"});
    });

    await waitFor(() => expect(result.current.error).toBeDefined(), {timeout: 25000});
    // The first response shows new text; each repeat after it adds nothing.
    expect(calls.length).toBeLessThanOrEqual(7);
    expect(result.current.view?.streaming?.text ?? result.current.view?.messages.at(-1)?.text).toBe(
      "par"
    );
  }, 30000);

  it("finishes a saved streaming reply in place on a legacy resume", async () => {
    responses.push(
      fixedStream([
        frame({historyId: "h1", resumed: true, streamId: "s1"}),
        frame({text: "partial done"}),
        frame({done: true, historyId: "h1"}),
      ])
    );
    const {result} = renderConversation();
    act(() => {
      result.current.reset("h1", {
        messages: [
          {text: "hi", type: "user"},
          {rating: "up", status: "streaming", streamId: "s1", text: "par", type: "assistant"},
        ],
      });
    });

    await act(async () => {
      await result.current.reconnect();
    });

    await waitFor(() => expect(result.current.isStreaming).toBe(false));
    // Index 1 is still the stored reply row, so ratings keep pointing at it.
    expect(result.current.view?.messages).toEqual([
      {text: "hi", type: "user"},
      {rating: "up", status: "complete", streamId: "s1", text: "partial done", type: "assistant"},
    ]);
  });

  it("shows a saved streaming reply once while a legacy resume streams it again", async () => {
    const stream = openStream();
    responses.push(stream);
    const {result} = renderConversation();
    act(() => {
      result.current.reset("h1", {
        messages: [
          {text: "hi", type: "user"},
          {status: "streaming", text: "par", type: "assistant"},
        ],
      });
    });
    await act(async () => {
      void result.current.reconnect();
    });
    await act(async () => {
      stream.handle?.push(frame({historyId: "h1", resumed: true}));
      stream.handle?.push(frame({text: "partial"}));
    });

    await waitFor(() => expect(result.current.view?.streaming?.text).toBe("partial"));
    expect(result.current.view?.messages).toEqual([{text: "hi", type: "user"}]);
    await act(async () => {
      stream.handle?.push(frame({done: true}));
      stream.handle?.close();
    });
    await waitFor(() => expect(result.current.isStreaming).toBe(false));
    expect(result.current.view?.messages.map((row) => row.text)).toEqual(["hi", "partial"]);
  });

  it("keeps saved tool rows once when a resumed reply replays them", async () => {
    responses.push(
      fixedStream([
        frame({toolCall: {args: {}, toolCallId: "c1", toolName: "todoStats"}}, 4),
        frame({toolResult: {result: {count: 2}, toolCallId: "c1", toolName: "todoStats"}}, 5),
        frame({text: "Two"}, 6),
        frame({done: true}, 7),
      ])
    );
    const {result} = renderConversation();
    act(() => {
      result.current.reset("h1", {
        messages: [
          {text: "count", type: "user"},
          {args: {}, toolCallId: "c1", toolName: "todoStats", type: "tool-call"},
        ],
      });
    });
    await act(async () => {
      await result.current.reconnect();
    });
    await waitFor(() => expect(result.current.isStreaming).toBe(false));
    expect(result.current.view?.messages.map((row) => row.type)).toEqual([
      "user",
      "tool-call",
      "tool-result",
      "assistant",
    ]);
  });

  it("drops a reply that ended with no text, parts or tool calls", async () => {
    responses.push(fixedStream([frame({done: true})]));
    const {result} = renderConversation();
    await act(async () => {
      await result.current.send({prompt: "hi"});
    });
    expect(result.current.view?.messages.map((row) => row.type)).toEqual(["user"]);
  });

  it("keeps an empty reply the user stopped, so its Stopped caption shows", async () => {
    responses.push(fixedStream([frame({interrupted: true}), frame({done: true})]));
    const {result} = renderConversation();
    await act(async () => {
      await result.current.send({prompt: "hi"});
    });
    expect(result.current.view?.messages.at(-1)).toEqual({
      status: "interrupted",
      text: "",
      type: "assistant",
    });
  });

  it("keeps a reply that holds only an image", async () => {
    responses.push(
      fixedStream([
        frame({image: {mimeType: "image/png", url: "https://x/a.png"}}),
        frame({done: true}),
      ])
    );
    const {result} = renderConversation();
    await act(async () => {
      await result.current.send({prompt: "draw"});
    });
    expect(result.current.view?.messages.at(-1)).toMatchObject({
      content: [{type: "image", url: "https://x/a.png"}],
      type: "assistant",
    });
  });

  it("saves a tool call and its result that follow the reply text before it, as the server stores them", async () => {
    responses.push(
      fixedStream([
        frame({text: "Checking"}),
        frame({toolCall: {args: {}, toolCallId: "c1", toolName: "todoStats"}}),
        frame({toolResult: {result: {count: 2}, toolCallId: "c1", toolName: "todoStats"}}),
        frame({done: true}),
      ])
    );
    const {result} = renderConversation();
    await act(async () => {
      await result.current.send({prompt: "count"});
    });
    expect(result.current.view?.messages.map((row) => row.type)).toEqual([
      "user",
      "tool-call",
      "tool-result",
      "assistant",
    ]);
  });

  it("reconnects when the connection errors mid-stream, such as going offline", async () => {
    let failRead: ((reason: unknown) => void) | undefined;
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        controller.enqueue(
          encoder.encode(
            frame({historyId: "h1", requestId: REQUEST_ID, started: true, streamId: "s1"}, 2)
          )
        );
        controller.enqueue(encoder.encode(frame({text: "part"}, 3)));
        failRead = (reason) => controller.error(reason);
      },
    });
    const second = openStream();
    responses.push(
      {response: new Response(body, {headers: {"content-type": "text/event-stream"}, status: 200})},
      second
    );
    const {result} = renderConversation();

    await act(async () => {
      void result.current.send({prompt: "long"});
    });
    await waitFor(() => expect(result.current.view?.streaming?.text).toBe("part"));
    await act(async () => {
      failRead?.(new TypeError("network error"));
    });

    await waitFor(() => expect(calls).toHaveLength(2), {timeout: 4000});
    expect(calls[1].headers["last-event-id"]).toBe("3");
    await act(async () => {
      second.handle?.push(frame({text: "ial"}, 4));
      second.handle?.push(frame({done: true}, 5));
      second.handle?.close();
    });
    await waitFor(() => expect(result.current.isStreaming).toBe(false));
    expect(result.current.error).toBeUndefined();
  }, 8000);

  it("leaves streaming on done even while the response stays open, and ignores frames after it", async () => {
    const stream = openStream();
    responses.push(stream);
    const {result} = renderConversation();

    await act(async () => {
      void result.current.send({prompt: "hello"});
    });
    await act(async () => {
      stream.handle?.push(
        frame({historyId: "h1", requestId: REQUEST_ID, started: true, streamId: "s1"}, 1)
      );
      stream.handle?.push(frame({text: "Hi"}, 2));
      stream.handle?.push(frame({done: true}, 3));
      stream.handle?.push(frame({text: " late"}, 4));
    });

    await waitFor(() => expect(result.current.isStreaming).toBe(false), {timeout: 2000});
    expect(stream.handle?.isCancelled()).toBe(true);
    expect(result.current.view?.messages.at(-1)).toMatchObject({text: "Hi", type: "assistant"});
    expect(calls).toHaveLength(1);
  });

  it("does not reconnect when the connection errors right after done", async () => {
    let failRead: ((reason: unknown) => void) | undefined;
    let pushDone: (() => void) | undefined;
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        controller.enqueue(
          encoder.encode(
            frame({historyId: "h1", requestId: REQUEST_ID, started: true, streamId: "s1"}, 1)
          )
        );
        controller.enqueue(encoder.encode(frame({text: "Hi"}, 2)));
        pushDone = () => controller.enqueue(encoder.encode(frame({done: true}, 3)));
        failRead = (reason) => controller.error(reason);
      },
    });
    responses.push({
      response: new Response(body, {headers: {"content-type": "text/event-stream"}, status: 200}),
    });
    const {result} = renderConversation();

    await act(async () => {
      void result.current.send({prompt: "hello"});
    });
    await waitFor(() => expect(result.current.view?.streaming?.text).toBe("Hi"));
    await act(async () => {
      pushDone?.();
      failRead?.(new TypeError("network error"));
    });

    await waitFor(() => expect(result.current.isStreaming).toBe(false), {timeout: 2000});
    // A reconnect would happen within the first backoff second.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1500));
    });
    expect(calls).toHaveLength(1);
    expect(result.current.error).toBeUndefined();
    expect(result.current.view?.messages.at(-1)).toMatchObject({text: "Hi", type: "assistant"});
  }, 6000);

  it("leaves no abort listeners behind from a read that failed or a backoff that ended", async () => {
    const counts = new Map<AbortSignal, number>();
    const originalAdd = AbortSignal.prototype.addEventListener;
    const originalRemove = AbortSignal.prototype.removeEventListener;
    const track = (signal: AbortSignal, type: string, delta: number): void => {
      if (type === "abort") {
        counts.set(signal, (counts.get(signal) ?? 0) + delta);
      }
    };
    AbortSignal.prototype.addEventListener = function (
      this: AbortSignal,
      ...args: Parameters<AbortSignal["addEventListener"]>
    ): void {
      track(this, args[0], 1);
      originalAdd.apply(this, args);
    } as AbortSignal["addEventListener"];
    AbortSignal.prototype.removeEventListener = function (
      this: AbortSignal,
      ...args: Parameters<AbortSignal["removeEventListener"]>
    ): void {
      track(this, args[0], -1);
      originalRemove.apply(this, args);
    } as AbortSignal["removeEventListener"];
    try {
      let failRead: ((reason: unknown) => void) | undefined;
      const body = new ReadableStream<Uint8Array>({
        start: (controller) => {
          controller.enqueue(
            encoder.encode(
              frame({historyId: "h1", requestId: REQUEST_ID, started: true, streamId: "s1"}, 2)
            )
          );
          failRead = (reason) => controller.error(reason);
        },
      });
      const second = openStream();
      responses.push(
        {
          response: new Response(body, {
            headers: {"content-type": "text/event-stream"},
            status: 200,
          }),
        },
        second
      );
      const {result} = renderConversation();

      await act(async () => {
        void result.current.send({prompt: "long"});
      });
      await waitFor(() => expect(calls).toHaveLength(1));
      await act(async () => {
        failRead?.(new TypeError("network error"));
      });
      await waitFor(() => expect(calls).toHaveLength(2), {timeout: 4000});

      // Only the live read of the resumed stream still listens: on the run's signal, on the
      // read's own, and on the screen's unmount.
      const listening = (): number[] =>
        [...counts.values()].filter((count) => count !== 0).sort((a, b) => a - b);
      expect(listening()).toEqual([1, 1, 1]);
      await act(async () => {
        second.handle?.push(frame({done: true}, 3));
        second.handle?.close();
      });
      await waitFor(() => expect(result.current.isStreaming).toBe(false));
      expect(listening()).toEqual([]);
    } finally {
      AbortSignal.prototype.addEventListener = originalAdd;
      AbortSignal.prototype.removeEventListener = originalRemove;
    }
  }, 8000);

  it("does not reconnect on 401 and sets error", async () => {
    responses.push(jsonResponse(401, {title: "Unauthorized"}));
    const {result} = renderConversation();
    let rejection: unknown;

    await act(async () => {
      await result.current.send({prompt: "hi"}).catch((caught: unknown) => {
        rejection = caught;
      });
    });

    await waitFor(() => expect(result.current.error).toBeDefined());
    // The refused send rejects to its caller with the error its chat shows.
    expect(rejection).toBe(result.current.error);
    expect(isShownInChat(rejection)).toBe(true);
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
    await openPendingAsk(result, "ask-1");
    const response = {action: "accept", toolCallId: "ask-1"};

    await act(async () => {
      await result.current.answerAsk(response as never);
    });

    expect(calls[0].method).toBe("POST");
    expect(calls[0].url).toBe(`${BASE_URL}/gpt/prompt`);
    expect(calls[0].body?.historyId).toBe("h1");
    expect(calls[0].body?.askResponse).toEqual(response);
  });

  it("answerAsk names the turn that asked, from the view's pending ask", async () => {
    responses.push(
      fixedStream([
        frame({
          view: {
            historyId: "h1",
            messages: [{text: "Plan it", type: "user"}],
            pendingAsk: {toolCallId: "ask-1", turnTaskId: "turn-7"},
          },
        }),
        frame({done: true}),
      ])
    );
    responses.push(fixedStream([frame({done: true})]));
    const {result} = renderConversation();
    await act(async () => {
      await result.current.send({prompt: "Plan it"} as never);
    });
    expect(result.current.view?.pendingAsk?.turnTaskId).toBe("turn-7");

    await act(async () => {
      await result.current.answerAsk({action: "accept", toolCallId: "ask-1"} as never);
    });

    expect(calls[1].body?.askResponse).toEqual({
      action: "accept",
      toolCallId: "ask-1",
      turnTaskId: "turn-7",
    });
  });

  it("answerAsk names the turn of a chat opened from its saved history", async () => {
    responses.push(fixedStream([frame({done: true})]));
    const {result} = renderConversation();
    await act(async () => {
      result.current.reset("h1", {
        messages: [{text: "Plan it", type: "user"}],
        pendingAsk: {toolCallId: "ask-1", turnTaskId: "turn-3"},
      });
    });

    await act(async () => {
      await result.current.answerAsk({action: "accept", toolCallId: "ask-1"} as never);
    });

    expect(calls[0].body?.askResponse).toEqual({
      action: "accept",
      toolCallId: "ask-1",
      turnTaskId: "turn-3",
    });
  });

  describe("an answer for an ask that is no longer the one on screen", () => {
    const seedPending = async (
      result: {current: ReturnType<typeof useGptConversation>},
      pendingAsk: {toolCallId: string; turnTaskId?: string}
    ): Promise<void> => {
      await act(async () => {
        result.current.reset("h1", {messages: [{text: "Plan it", type: "user"}], pendingAsk});
      });
    };

    it.each([
      ["another call than the pending ask", {toolCallId: "ask-1"}],
      ["the pending call id of another asking turn", {toolCallId: "ask-2", turnTaskId: "turn-1"}],
      ["another chat than the open one", {historyId: "h2", toolCallId: "ask-2"}],
    ])("is refused before anything is sent when it names %s", async (_name, identity) => {
      const {result} = renderConversation();
      await seedPending(result, {toolCallId: "ask-2", turnTaskId: "turn-3"});

      let refusal: unknown;
      await act(async () => {
        await result.current.answerAsk({action: "accept", ...identity}).catch((caught) => {
          refusal = caught;
        });
      });

      expect(refusal).toBeInstanceOf(GptConversationError);
      expect(calls).toEqual([]);
      expect(result.current.error).toBeUndefined();
      expect(result.current.isStreaming).toBe(false);
    });

    it("goes out for the open chat's pending ask, without the chat it names", async () => {
      responses.push(fixedStream([frame({done: true})]));
      const {result} = renderConversation();
      await seedPending(result, {toolCallId: "ask-2", turnTaskId: "turn-3"});

      await act(async () => {
        await result.current.answerAsk({
          action: "accept",
          historyId: "h1",
          toolCallId: "ask-2",
          turnTaskId: "turn-3",
        });
      });

      expect(calls[0].body?.askResponse).toEqual({
        action: "accept",
        toolCallId: "ask-2",
        turnTaskId: "turn-3",
      });
    });
  });

  it("answerAsk keeps no earlier turn for a later ask that reuses the call id", async () => {
    responses.push(
      fixedStream([
        frame({
          view: {
            historyId: "h1",
            messages: [{text: "Plan it", type: "user"}],
            pendingAsk: {toolCallId: "ask-1", turnTaskId: "turn-7"},
          },
        }),
        // A later view names the same call id with no turn: a call no turn made.
        frame({
          view: {
            historyId: "h1",
            messages: [{text: "Plan it", type: "user"}],
            pendingAsk: {toolCallId: "ask-1"},
          },
        }),
        frame({done: true}),
      ])
    );
    responses.push(fixedStream([frame({done: true})]));
    const {result} = renderConversation();
    await act(async () => {
      await result.current.send({prompt: "Plan it"} as never);
    });
    expect(result.current.view?.pendingAsk?.turnTaskId).toBeUndefined();

    await act(async () => {
      await result.current.answerAsk({action: "accept", toolCallId: "ask-1"} as never);
    });

    expect(calls[1].body?.askResponse).toEqual({action: "accept", toolCallId: "ask-1"});
  });

  describe("an answer whose turn fails and puts its ask back", () => {
    const ASK = {
      input: {options: [{label: "Team", value: "team"}], prompt: "Which plan?"},
      kind: "choice",
      toolCallId: "call_plan",
    };
    const PLAN_ROWS = [
      {text: "Set up my workspace", type: "user"},
      {args: {}, toolCallId: "call_plan", toolName: "ask_choice", type: "tool-call"},
    ];

    it("shows the restored ask and the final view after the error frame, without a reload", async () => {
      responses.push(
        fixedStream([
          frame({askResolved: {action: "accept", toolCallId: "call_plan"}}, 7),
          frame({error: "The model is unavailable"}, 9),
          frame({ask: ASK, historyId: "h1"}, 9.1),
          frame(
            {
              view: {
                historyId: "h1",
                messages: PLAN_ROWS,
                pendingAsk: {toolCallId: "call_plan"},
                queued: 0,
                status: "idle",
              },
            },
            9.2
          ),
          frame({done: true, historyId: "h1", pendingAsk: {toolCallId: "call_plan"}}, 9.3),
        ])
      );
      const {result} = renderConversation();
      await openPendingAsk(result, "call_plan");

      await act(async () => {
        await result.current.answerAsk({action: "accept", toolCallId: "call_plan"} as never);
      });

      expect(result.current.error?.message).toBe("The model is unavailable");
      expect(result.current.view?.pendingAsk?.toolCallId).toBe("call_plan");
      const row = result.current.view?.messages.find((m) => m.toolCallId === "call_plan");
      expect(row?.ask).toMatchObject({kind: "choice", status: "pending"});
      // The error ended the reply: nothing resumes it.
      expect(calls).toHaveLength(1);
    });

    it("shows the restored ask from legacy frames after the error frame", async () => {
      responses.push(
        fixedStream([
          frame({error: "The model is unavailable"}),
          frame({ask: ASK, historyId: "h1"}),
          frame({done: true, historyId: "h1", pendingAsk: {toolCallId: "call_plan"}}),
        ])
      );
      const {result} = renderConversation();
      await openPendingAsk(result, "call_plan");

      await act(async () => {
        await result.current.answerAsk({action: "accept", toolCallId: "call_plan"} as never);
      });

      expect(result.current.error?.message).toBe("The model is unavailable");
      expect(result.current.view?.pendingAsk?.toolCallId).toBe("call_plan");
      expect(calls).toHaveLength(1);
    });

    const restoredTail = (): FakeResponse =>
      fixedStream([
        frame({ask: ASK, historyId: "h1"}, 9),
        frame(
          {
            view: {
              historyId: "h1",
              messages: PLAN_ROWS,
              pendingAsk: {toolCallId: "call_plan"},
              queued: 0,
              status: "idle",
            },
          },
          9.1
        ),
        frame({done: true, historyId: "h1", pendingAsk: {toolCallId: "call_plan"}}, 9.2),
      ]);

    const savedAsk = (): FakeResponse =>
      jsonResponse(200, {
        data: {
          pendingAsk: {toolCallId: "call_plan"},
          prompts: [
            {text: "Plan it", type: "user"},
            {
              args: {},
              ask: {kind: "confirm", status: "pending"},
              toolCallId: "call_plan",
              toolName: "ask_confirm",
              type: "tool-call",
            },
          ],
        },
      });

    it("resumes the stream that closes after the error frame, and shows the restored ask", async () => {
      responses.push(
        fixedStream([
          frame({historyId: "h1", requestId: REQUEST_ID, started: true, streamId: "t1"}, 6),
          frame({askResolved: {action: "accept", toolCallId: "call_plan"}}, 7),
          frame({error: "The model is unavailable"}, 8),
        ]),
        restoredTail()
      );
      const {result} = renderConversation();
      await openPendingAsk(result, "call_plan");

      await act(async () => {
        void result.current.answerAsk({action: "accept", toolCallId: "call_plan"} as never);
      });

      await waitFor(() => expect(calls).toHaveLength(2), {timeout: 4000});
      // The answer is not sent again: the server has it, and the resume carries the rest.
      expect(calls[1].method).toBe("GET");
      expect(calls[1].url).toBe(`${BASE_URL}/gpt/histories/h1/stream?streamId=t1`);
      expect(calls[1].headers["last-event-id"]).toBe("8");
      await waitFor(() => expect(result.current.isStreaming).toBe(false));
      expect(result.current.error?.message).toBe("The model is unavailable");
      expect(result.current.view?.pendingAsk?.toolCallId).toBe("call_plan");
      const row = result.current.view?.messages.find((m) => m.toolCallId === "call_plan");
      expect(row?.ask).toMatchObject({kind: "choice", status: "pending"});
    }, 8000);

    it("resumes the stream whose connection errors after the error frame", async () => {
      let failRead: ((reason: unknown) => void) | undefined;
      const body = new ReadableStream<Uint8Array>({
        start: (controller) => {
          controller.enqueue(
            encoder.encode(
              frame({historyId: "h1", requestId: REQUEST_ID, started: true, streamId: "t1"}, 6)
            )
          );
          controller.enqueue(encoder.encode(frame({error: "The model is unavailable"}, 8)));
          failRead = (reason) => controller.error(reason);
        },
      });
      responses.push(
        {
          response: new Response(body, {
            headers: {"content-type": "text/event-stream"},
            status: 200,
          }),
        },
        restoredTail()
      );
      const {result} = renderConversation();
      await openPendingAsk(result, "call_plan");

      await act(async () => {
        void result.current.answerAsk({action: "accept", toolCallId: "call_plan"} as never);
      });
      await waitFor(() => expect(result.current.error?.message).toBe("The model is unavailable"));
      await act(async () => {
        failRead?.(new TypeError("network error"));
      });

      await waitFor(() => expect(calls).toHaveLength(2), {timeout: 4000});
      expect(calls[1].method).toBe("GET");
      expect(calls[1].headers["last-event-id"]).toBe("8");
      await waitFor(() => expect(result.current.isStreaming).toBe(false));
      expect(result.current.view?.pendingAsk?.toolCallId).toBe("call_plan");
    }, 8000);

    it("neither resumes, reloads nor sends the answer again after a legacy error frame with no started frame, and keeps the ask pending", async () => {
      // Another turn is the chat's latest: neither its stream nor its saved rows are read.
      histories.push(savedAsk());
      responses.push(fixedStream([frame({error: "The model is unavailable"}, 8)]));
      const {result} = renderConversation();
      await openPendingAsk(result, "call_plan");

      await act(async () => {
        void result.current.answerAsk({action: "accept", toolCallId: "call_plan"} as never);
      });

      await waitFor(() => expect(result.current.isStreaming).toBe(false), {timeout: 4000});
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 1500));
      });
      expect(calls.map((call) => call.method)).toEqual(["POST"]);
      expect(histories).toHaveLength(1);
      expect(result.current.error?.message).toBe("The model is unavailable");
      // The legacy engine puts back the ask of an answer whose turn failed before any output.
      expect(result.current.view?.pendingAsk?.toolCallId).toBe("call_plan");
      const row = result.current.view?.messages.find((m) => m.toolCallId === "call_plan");
      expect(row?.ask).toMatchObject({status: "pending"});
    }, 8000);
  });

  it("settles an answer whose legacy response fails after an unnumbered error, and keeps the ask pending", async () => {
    let failRead: ((reason: unknown) => void) | undefined;
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        controller.enqueue(encoder.encode(frame({error: "The model is unavailable"})));
        failRead = (reason) => controller.error(reason);
      },
    });
    responses.push({
      response: new Response(body, {
        headers: {"content-type": "text/event-stream"},
        status: 200,
      }),
    });

    const {result} = renderConversation();
    await openPendingAsk(result, "call_plan");
    let outcome: unknown = "pending";
    await act(async () => {
      void result.current.answerAsk({action: "accept", toolCallId: "call_plan"} as never).then(
        () => {
          outcome = "resolved";
        },
        (caught: unknown) => {
          outcome = caught;
        }
      );
    });
    await waitFor(() => expect(result.current.error?.message).toBe("The model is unavailable"));
    await act(async () => {
      failRead?.(new TypeError("network error"));
    });

    await waitFor(() => expect(outcome).toBe("resolved"), {timeout: 4000});
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1500));
    });
    // The cut may have dropped a failed turn's `{done}`: the answer counts as delivered.
    expect(calls.map((call) => call.method)).toEqual(["POST"]);
    expect(result.current.view?.pendingAsk?.toolCallId).toBe("call_plan");
  }, 8000);

  it.each([
    ["a numbered error and a clean close", true, "close"],
    ["an unnumbered error and a failed connection", false, "fail"],
  ] as const)(
    "settles a legacy send whose response sent %s before naming its turn, never following the chat's latest turn",
    async (_label, isNumbered, end) => {
      // The chat's latest turn is another tab's: a stream with no turn named would show it.
      const fake = globalThis.fetch;
      globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
        if (String(input).includes("/stream")) {
          responses.unshift(fixedStream([frame({text: "<other>"}, 20), frame({done: true}, 21)]));
        }
        return fake(input as RequestInfo, init);
      }) as typeof fetch;
      let failRead: ((reason: unknown) => void) | undefined;
      const body = new ReadableStream<Uint8Array>({
        start: (controller) => {
          controller.enqueue(
            encoder.encode(frame({error: "The model is unavailable"}, isNumbered ? 8 : undefined))
          );
          if (end === "close") {
            controller.close();
          } else {
            failRead = (reason) => controller.error(reason);
          }
        },
      });
      responses.push({
        response: new Response(body, {headers: {"content-type": "text/event-stream"}, status: 200}),
      });
      const {result} = renderConversation();
      await act(async () => {
        result.current.reset("h1", {messages: [{text: "earlier", type: "user"}]});
      });

      let outcome: unknown = "pending";
      await act(async () => {
        void result.current.send({prompt: "hello"}).then(
          () => {
            outcome = "resolved";
          },
          (caught: unknown) => {
            outcome = caught;
          }
        );
      });
      await waitFor(() => expect(result.current.error?.message).toBe("The model is unavailable"));
      await act(async () => {
        failRead?.(new TypeError("network error"));
      });

      await waitFor(() => expect(result.current.isStreaming).toBe(false), {timeout: 4000});
      await waitFor(() => expect(outcome).toBe("resolved"));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 1500));
      });
      expect(calls.some((call) => call.url.includes("/stream"))).toBe(false);
      expect(calls.filter((call) => call.method === "POST")).toHaveLength(1);
      expect(result.current.error?.message).toBe("The model is unavailable");
      const view = result.current.view;
      const shown = (view ? [...view.messages, ...streamingRows(view)] : []).map((row) =>
        String(row.text ?? "")
      );
      expect(shown.some((text) => text.includes("<other>"))).toBe(false);
    },
    8000
  );

  describe("a legacy send another request answers (send-superseded, D86)", () => {
    // The request that took the send's claim over answers it under the send's request id.
    const answeredElsewhere = (): FakeResponse =>
      fixedStream([
        frame({historyId: "h1", resumed: true, streamId: REQUEST_ID}),
        frame({text: "Hi"}),
        frame({done: true}),
      ]);

    it.each([
      [
        "as an error frame on its open stream",
        () => fixedStream([frame({error: "send-superseded"})]),
      ],
      [
        // A server with the durable engine on states `refused` on every error, a legacy chat's too.
        "as an error frame that states refused: false",
        () => fixedStream([frame({error: "send-superseded", refused: false})]),
      ],
      [
        "as a 409 before its stream opened",
        () =>
          jsonResponse(409, {
            detail: "Another request is already answering this send.",
            status: 409,
            title: "send-superseded",
          }),
      ],
    ])(
      "resolves and follows the send's own turn when the answer comes %s",
      async (_how, superseded) => {
        responses.push(superseded(), answeredElsewhere());
        const {result} = renderConversation();
        let rejection: unknown;

        await act(async () => {
          await result.current.send({prompt: "hello"}).catch((caught: unknown) => {
            rejection = caught;
          });
        });

        await waitFor(() => expect(result.current.isStreaming).toBe(false), {timeout: 4000});
        expect(rejection).toBeUndefined();
        expect(result.current.error).toBeUndefined();
        const requestId = calls[0].headers["x-request-id"];
        expect(calls.map((call) => [call.method, call.url])).toEqual([
          ["POST", `${BASE_URL}/gpt/prompt`],
          ["GET", `${BASE_URL}/gpt/histories/h1/stream?streamId=${encodeURIComponent(requestId)}`],
        ]);
        expect(result.current.view?.messages.at(-1)).toMatchObject({text: "Hi", type: "assistant"});
      },
      8000
    );

    it.each([
      ["an error frame", () => fixedStream([frame({error: "send-superseded"})])],
      ["a 409", () => jsonResponse(409, {status: 409, title: "send-superseded"})],
    ])(
      "counts a detached send answered elsewhere by %s as delivered",
      async (_how, superseded) => {
        responses.push(superseded());
        const {result} = renderConversation();
        let failure: unknown;

        await act(async () => {
          await result.current.sendDetached({historyId: "h9", prompt: "hi"}).catch((caught) => {
            failure = caught;
          });
        });

        expect(failure).toBeUndefined();
        expect(calls.map((call) => call.method)).toEqual(["POST"]);
      },
      8000
    );
  });

  describe("a first send whose response opens but closes before any frame", () => {
    const answered = (): FakeResponse =>
      fixedStream([
        frame({requestId: REQUEST_ID, started: true, streamId: "s1"}, 1),
        frame({text: "Hi"}, 2),
        frame({done: true}, 3),
      ]);

    it("sends it again under the same request id, never resuming its new chat's stream", async () => {
      responses.push(fixedStream([]), answered());
      const {result} = renderConversation(undefined);

      await act(async () => {
        void result.current.send({prompt: "hello"});
      });

      await waitFor(() => expect(result.current.isStreaming).toBe(false), {timeout: 4000});
      expect(calls.map((call) => call.method)).toEqual(["POST", "POST"]);
      expect(calls[1].headers["x-request-id"]).toBe(calls[0].headers["x-request-id"]);
      expect(calls[1].body).toEqual(calls[0].body);
      expect(result.current.error).toBeUndefined();
      expect(result.current.view?.messages.at(-1)).toMatchObject({text: "Hi", type: "assistant"});
    }, 8000);

    it("does not post a legacy send again when its saved chat holds the prompt with no reply", async () => {
      // The legacy engine saved the prompt, then failed before its first part and released the
      // request: a repeat under the same request id would run the prompt a second time.
      responses.push(fixedStream([]));
      histories.push(jsonResponse(200, {_id: "h1", prompts: [{text: "hello", type: "user"}]}));
      const {result} = renderConversation();

      await act(async () => {
        void result.current.send({prompt: "hello"});
      });

      await waitFor(() => expect(result.current.isStreaming).toBe(false), {timeout: 4000});
      expect(calls.map((call) => [call.method, call.url])).toEqual([
        ["POST", `${BASE_URL}/gpt/prompt`],
        ["GET", `${BASE_URL}/gpt/histories/h1`],
      ]);
      expect(result.current.error).toBeInstanceOf(GptConversationError);
      expect(result.current.view?.messages.map((row) => [row.type, row.text])).toEqual([
        ["user", "hello"],
      ]);
    }, 8000);

    it("posts a send again when its saved chat runs on the durable engine", async () => {
      responses.push(fixedStream([]), answered());
      histories.push(
        jsonResponse(200, {
          _id: "h1",
          conversationId: "c1",
          prompts: [{text: "hello", type: "user"}],
        })
      );
      const {result} = renderConversation();

      await act(async () => {
        void result.current.send({prompt: "hello"});
      });

      await waitFor(() => expect(result.current.isStreaming).toBe(false), {timeout: 4000});
      expect(calls.filter((call) => call.method === "POST")).toHaveLength(2);
      expect(result.current.error).toBeUndefined();
      expect(result.current.view?.messages.at(-1)).toMatchObject({text: "Hi", type: "assistant"});
    }, 8000);

    it("posts a legacy send again when its saved chat already holds its reply in flight", async () => {
      // The claim is held while the turn runs, so the repeat joins it rather than running again.
      responses.push(fixedStream([]), answered());
      histories.push(
        jsonResponse(200, {
          _id: "h1",
          prompts: [
            {text: "hello", type: "user"},
            {status: "streaming", streamId: "s1", text: "", type: "assistant"},
          ],
        })
      );
      const {result} = renderConversation();

      await act(async () => {
        void result.current.send({prompt: "hello"});
      });

      await waitFor(() => expect(result.current.isStreaming).toBe(false), {timeout: 4000});
      expect(calls.filter((call) => call.method === "POST")).toHaveLength(2);
      expect(result.current.error).toBeUndefined();
    }, 8000);

    it("keeps a resend unconfirmed when its response also closes before any frame", async () => {
      responses.push(
        lostRequest(),
        // The resend's response opens, then closes before any frame.
        fixedStream([]),
        answered()
      );
      const {result} = renderConversation(undefined);

      await act(async () => {
        void result.current.send({prompt: "hello"});
      });

      await waitFor(() => expect(result.current.isStreaming).toBe(false), {timeout: 10000});
      expect(calls.map((call) => call.method)).toEqual(["POST", "POST", "POST"]);
      expect(new Set(calls.map((call) => call.headers["x-request-id"])).size).toBe(1);
      expect(result.current.error).toBeUndefined();
      expect(result.current.view?.messages.at(-1)).toMatchObject({text: "Hi", type: "assistant"});
    }, 12000);

    it("takes a legacy resumed frame that names this send as its answer", async () => {
      responses.push(
        fixedStream([
          frame({historyId: "h1", resumed: true, streamId: REQUEST_ID}),
          frame({text: "Hi"}),
          frame({done: true}),
        ])
      );
      const {result} = renderConversation();

      await act(async () => {
        await result.current.send({prompt: "hello"});
      });

      expect(calls).toHaveLength(1);
      expect(result.current.error).toBeUndefined();
      expect(result.current.view?.messages.at(-1)).toMatchObject({text: "Hi", type: "assistant"});
    });

    it("sends it again when a legacy resumed frame names another stream", async () => {
      responses.push(
        fixedStream([frame({historyId: "h1", resumed: true, streamId: "another-send"})]),
        answered()
      );
      const {result} = renderConversation();

      await act(async () => {
        void result.current.send({prompt: "hello"});
      });

      await waitFor(() => expect(result.current.isStreaming).toBe(false), {timeout: 4000});
      expect(calls.map((call) => call.method)).toEqual(["POST", "POST"]);
      expect(calls[1].headers["x-request-id"]).toBe(calls[0].headers["x-request-id"]);
      expect(result.current.error).toBeUndefined();
      expect(result.current.view?.messages.at(-1)).toMatchObject({text: "Hi", type: "assistant"});
    }, 8000);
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

  describe("an idle chat follows turns sent from another client", () => {
    const renderFollowing = (followVersion: string) =>
      renderHook(
        ({version}: {version: string}) =>
          useGptConversation({
            authProvider,
            baseUrl: BASE_URL,
            followVersion: version,
            historyId: "h1",
          }),
        {initialProps: {version: followVersion}}
      );

    const TURN_TWO_VIEW = {
      historyId: "h1",
      messages: [
        {text: "First", type: "user"},
        {text: "Reply one", type: "assistant"},
        {text: "Second", type: "user"},
        {text: "Reply two", type: "assistant"},
      ],
      status: "idle",
    };

    it("re-reads the chat when its version changes while another client sends", async () => {
      const sender = renderConversation();
      const observer = renderFollowing("v1");
      responses.push(
        fixedStream([
          frame({requestId: REQUEST_ID, started: true}),
          frame({view: TURN_TWO_VIEW}),
          frame({done: true, historyId: "h1"}),
        ])
      );
      await act(async () => {
        await sender.result.current.send({prompt: "Second"});
      });
      expect(observer.result.current.view).toBeUndefined();

      // The synced history row changed: the turn the other client sent ran in this chat.
      responses.push(fixedStream([frame({view: TURN_TWO_VIEW}), frame({done: true})]));
      await act(async () => {
        observer.rerender({version: "v2"});
      });

      await waitFor(() =>
        expect(observer.result.current.view?.messages.at(-1)?.text).toBe("Reply two")
      );
      expect(calls.at(-1)?.method).toBe("GET");
      expect(calls.at(-1)?.url).toBe(`${BASE_URL}/gpt/histories/h1/stream`);
    });

    it("re-reads nothing while the version stays the same", async () => {
      const observer = renderFollowing("v1");
      await act(async () => {
        observer.rerender({version: "v1"});
      });
      expect(calls).toEqual([]);
    });

    it("waits for its own stream to end, then re-reads a version that changed during it", async () => {
      const stream = openStream();
      responses.push(stream);
      const observer = renderFollowing("v1");
      await act(async () => {
        void observer.result.current.reconnect();
      });
      await waitFor(() => expect(observer.result.current.isStreaming).toBe(true));
      await act(async () => {
        observer.rerender({version: "v2"});
      });
      expect(calls).toHaveLength(1);

      responses.push(fixedStream([frame({view: TURN_TWO_VIEW}), frame({done: true})]));
      await act(async () => {
        stream.handle?.push(frame({done: true}));
        stream.handle?.close();
      });

      await waitFor(() =>
        expect(observer.result.current.view?.messages.at(-1)?.text).toBe("Reply two")
      );
      expect(calls).toHaveLength(2);
    });
    it("follows the second of two idle chats opened at the same version", async () => {
      const observer = renderHook(
        ({historyId, version}: {historyId: string; version: string}) =>
          useGptConversation({authProvider, baseUrl: BASE_URL, followVersion: version, historyId}),
        {initialProps: {historyId: "h1", version: "v1"}}
      );
      await act(async () => {
        observer.rerender({historyId: "h2", version: "v1"});
      });
      expect(calls).toEqual([]);

      responses.push(
        fixedStream([frame({view: {...TURN_TWO_VIEW, historyId: "h2"}}), frame({done: true})])
      );
      await act(async () => {
        observer.rerender({historyId: "h2", version: "v2"});
      });
      await waitFor(() =>
        expect(observer.result.current.view?.messages.at(-1)?.text).toBe("Reply two")
      );
      expect(calls.map((call) => call.url)).toEqual([`${BASE_URL}/gpt/histories/h2/stream`]);
    });

    it("follows a chat opened by reset() while the screen still names the chat before it", async () => {
      const observer = renderFollowing("v1");
      await act(async () => {
        observer.result.current.reset("h2", {messages: TURN_TWO_VIEW.messages});
      });
      responses.push(
        fixedStream([frame({view: {...TURN_TWO_VIEW, historyId: "h2"}}), frame({done: true})])
      );
      await act(async () => {
        observer.rerender({version: "v2"});
      });
      await waitFor(() => expect(calls).toHaveLength(1));
      expect(calls[0].url).toBe(`${BASE_URL}/gpt/histories/h2/stream`);
    });

    describe("with the synced row's saved state", () => {
      const renderSaved = (props: {saved?: GptConversationFollowSaved; version: string}) =>
        renderHook(
          ({saved, version}: {saved?: GptConversationFollowSaved; version: string}) =>
            useGptConversation({
              authProvider,
              baseUrl: BASE_URL,
              followSaved: saved,
              followVersion: version,
              historyId: "h1",
            }),
          {initialProps: props}
        );

      it("reads nothing again for the saves of its own turn, during or after its stream", async () => {
        const stream = openStream();
        responses.push(stream);
        const hook = renderSaved({saved: {messageCount: 2}, version: "v1"});
        await act(async () => {
          void hook.result.current.send({prompt: "Second"});
        });
        // The turn saved the user message while it streamed.
        await act(async () => {
          hook.rerender({saved: {messageCount: 3}, version: "v2"});
        });
        await act(async () => {
          stream.handle?.push(frame({requestId: REQUEST_ID, started: true}, 1));
          stream.handle?.push(frame({view: TURN_TWO_VIEW}, 2));
          stream.handle?.push(frame({done: true, historyId: "h1"}, 3));
          stream.handle?.close();
        });
        await waitFor(() => expect(hook.result.current.isStreaming).toBe(false));
        // Its final save lands after `done`, twice over as sync deltas coalesce or not.
        await act(async () => {
          hook.rerender({saved: {messageCount: 4}, version: "v3"});
        });
        await act(async () => {
          hook.rerender({saved: {messageCount: 4}, version: "v4"});
        });
        expect(calls).toHaveLength(1);
        expect(hook.result.current.isStreaming).toBe(false);
      });

      it("reads the chat once for another client's turn after its own", async () => {
        responses.push(
          fixedStream([
            frame({requestId: REQUEST_ID, started: true}, 1),
            frame({view: TURN_TWO_VIEW}, 2),
            frame({done: true, historyId: "h1"}, 3),
          ])
        );
        const hook = renderSaved({saved: {messageCount: 2}, version: "v1"});
        await act(async () => {
          await hook.result.current.send({prompt: "Second"});
        });
        await act(async () => {
          hook.rerender({saved: {messageCount: 4}, version: "v2"});
        });
        expect(calls).toHaveLength(1);

        responses.push(fixedStream([frame({view: TURN_TWO_VIEW}), frame({done: true})]));
        await act(async () => {
          hook.rerender({saved: {messageCount: 5}, version: "v3"});
        });
        await waitFor(() => expect(calls).toHaveLength(2));
        expect(calls[1].url).toBe(`${BASE_URL}/gpt/histories/h1/stream`);
      });

      it("reads the chat when the row holds a pending ask the view does not show", async () => {
        const hook = renderSaved({saved: {messageCount: 0}, version: "v1"});
        await act(async () => {
          hook.result.current.reset("h1", {messages: []});
        });
        responses.push(fixedStream([frame({view: TURN_TWO_VIEW}), frame({done: true})]));
        await act(async () => {
          hook.rerender({saved: {messageCount: 0, pendingAsk: {toolCallId: "a1"}}, version: "v2"});
        });
        await waitFor(() => expect(calls).toHaveLength(1));
      });
    });
  });

  describe("a reconnect whose first read fails", () => {
    const BACK = fixedStream([frame({text: "Back"}, 1), frame({done: true}, 2)]);

    it.each([
      ["a network rejection", lostRequest],
      ["a server error", () => jsonResponse(503, {title: "Unavailable"})],
    ])(
      "reads the stream again after %s, within the retry budget",
      async (_name, failure) => {
        responses.push(failure(), fixedStream([frame({text: "Back"}, 1), frame({done: true}, 2)]));
        const {result} = renderConversation();
        await act(async () => {
          await result.current.reconnect();
        });
        await waitFor(() => expect(result.current.isStreaming).toBe(false), {timeout: 4000});
        expect(calls.map((call) => call.method)).toEqual(["GET", "GET"]);
        expect(result.current.error).toBeUndefined();
        expect(result.current.view?.messages.at(-1)?.text).toBe("Back");
      },
      8000
    );

    it("shows no error when the read after a lost one finds nothing in flight", async () => {
      responses.push(lostRequest(), jsonResponse(404, {title: "No stream"}));
      const {result} = renderConversation();
      await act(async () => {
        await result.current.reconnect();
      });
      await waitFor(() => expect(calls).toHaveLength(2), {timeout: 4000});
      await waitFor(() => expect(result.current.isStreaming).toBe(false));
      expect(result.current.error).toBeUndefined();
    }, 8000);

    it("stops at once when the server refuses the read's credentials", async () => {
      responses.push(jsonResponse(401, {title: "Unauthorized"}), BACK);
      const {result} = renderConversation();
      await act(async () => {
        await result.current.reconnect();
      });
      await waitFor(() => expect(result.current.error).toBeDefined());
      expect(calls).toHaveLength(1);
    });
  });

  it("reconnect() after reset() fetches with a live signal and shows the reply", async () => {
    responses.push(fixedStream([frame({text: "Late"}, 1), frame({done: true}, 2)]));
    const {result} = renderConversation();

    await act(async () => {
      result.current.reset("h1");
    });
    await act(async () => {
      await result.current.reconnect();
    });

    expect(calls[0].signalAborted).toBe(false);
    await waitFor(() => expect(result.current.isStreaming).toBe(false));
    expect(result.current.view?.messages.at(-1)?.text).toBe("Late");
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
  it("merges extra headers and body fields into the prompt request", async () => {
    responses.push(fixedStream([frame({done: true})]));
    const {result} = renderHook(() =>
      useGptConversation({
        authProvider,
        baseUrl: BASE_URL,
        body: {model: "m1"},
        headers: {"x-ai-api-key": "k1"},
        historyId: "h1",
      })
    );
    await act(async () => {
      await result.current.send({prompt: "hi"});
    });
    expect(calls[0].headers["x-ai-api-key"]).toBe("k1");
    expect(calls[0].body?.model).toBe("m1");
    expect(calls[0].body?.prompt).toBe("hi");
  });

  it("resends a lost prompt with the model and key it was sent with, not later settings", async () => {
    responses.push(
      lostRequest(),
      fixedStream([
        frame({requestId: REQUEST_ID, started: true, streamId: "s1"}),
        frame({done: true}),
      ])
    );
    const {rerender, result} = renderHook(
      ({apiKey, model}: {apiKey: string; model: string}) =>
        useGptConversation({
          authProvider,
          baseUrl: BASE_URL,
          body: {model},
          headers: {"x-ai-api-key": apiKey},
          historyId: "h1",
        }),
      {initialProps: {apiKey: "key-1", model: "m1"}}
    );

    await act(async () => {
      void result.current.send({prompt: "hi"});
    });
    await waitFor(() => expect(calls).toHaveLength(1));
    // The user picks another model and key while the lost send waits to be retried.
    rerender({apiKey: "key-2", model: "m2"});

    await waitFor(() => expect(result.current.isStreaming).toBe(false), {timeout: 4000});
    expect(calls).toHaveLength(2);
    expect(calls[1].headers["x-request-id"]).toBe(calls[0].headers["x-request-id"]);
    expect(calls[1].body?.model).toBe("m1");
    expect(calls[1].headers["x-ai-api-key"]).toBe("key-1");
  }, 8000);

  it("sendDetached retries with the model and key it was sent with", async () => {
    responses.push(
      lostRequest(),
      fixedStream([frame({requestId: REQUEST_ID, started: true}), frame({done: true})])
    );
    const {rerender, result} = renderHook(
      ({apiKey, model}: {apiKey: string; model: string}) =>
        useGptConversation({
          authProvider,
          baseUrl: BASE_URL,
          body: {model},
          headers: {"x-ai-api-key": apiKey},
          historyId: "h1",
        }),
      {initialProps: {apiKey: "key-1", model: "m1"}}
    );

    let sending: Promise<void> = Promise.resolve();
    await act(async () => {
      sending = result.current.sendDetached({historyId: "h9", prompt: "hi"});
    });
    await waitFor(() => expect(calls).toHaveLength(1));
    rerender({apiKey: "key-2", model: "m2"});
    await act(async () => {
      await sending;
    });

    expect(calls).toHaveLength(2);
    expect(calls[1].body?.model).toBe("m1");
    expect(calls[1].headers["x-ai-api-key"]).toBe("key-1");
  }, 8000);

  /** An auth provider whose user the test switches, as a logout and another login would. */
  const switchableAuth = (): {provider: AuthProvider; switchTo: (userId: string) => void} => {
    let userId = "u1";
    const listeners = new Set<() => void>();
    return {
      provider: {
        getToken: async () => `tok-${userId}`,
        getUserId: async () => userId,
        onAuthChange: (callback) => {
          listeners.add(callback);
          return () => listeners.delete(callback);
        },
      },
      switchTo: (next) => {
        userId = next;
        for (const listener of listeners) {
          listener();
        }
      },
    };
  };

  describe("a send waits for the account it was made under", () => {
    it("refuses a send whose account lookup never answers, in its chat and to its caller", async () => {
      const provider: AuthProvider = {
        getToken: async () => "tok-1",
        getUserId: () => new Promise<string>(() => {}),
        onAuthChange: () => () => {},
      };
      const {result} = renderHook(() =>
        useGptConversation({authProvider: provider, baseUrl: BASE_URL, sendTimeoutMs: 100})
      );
      let rejection: unknown;
      await act(async () => {
        await result.current.send({prompt: "hi"}).catch((caught: unknown) => {
          rejection = caught;
        });
      });
      expect(calls).toHaveLength(0);
      expect((rejection as Error).message).toBe("Could not confirm the signed-in account");
      expect(isShownInChat(rejection)).toBe(true);
    });

    it("keeps the account and view when a lookup after an auth change fails", async () => {
      let isFailing = false;
      const listeners = new Set<() => void>();
      const provider: AuthProvider = {
        getToken: async () => "tok-1",
        getUserId: async () => {
          if (isFailing) {
            throw new Error("lookup failed");
          }
          return "u1";
        },
        onAuthChange: (callback) => {
          listeners.add(callback);
          return () => listeners.delete(callback);
        },
      };
      responses.push(
        fixedStream([
          frame({historyId: "h1", requestId: REQUEST_ID, started: true, streamId: "s1"}),
          frame({text: "Hello"}),
          frame({done: true}),
        ])
      );
      const {result} = renderHook(() =>
        useGptConversation({authProvider: provider, baseUrl: BASE_URL, historyId: "h1"})
      );
      await act(async () => {
        result.current.reset("h1", {messages: [{text: "earlier", type: "user"}]});
      });
      await act(async () => {
        isFailing = true;
        for (const listener of listeners) {
          listener();
        }
      });
      await act(async () => {
        isFailing = false;
      });
      // The failed lookup read as no sign-out: the chat stays, and a send still goes out.
      expect(result.current.view?.messages[0]?.text).toBe("earlier");
      await act(async () => {
        await result.current.send({prompt: "still me"});
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]?.headers.authorization).toBe("Bearer tok-1");
      expect(result.current.error).toBeUndefined();
    });
  });

  describe("a send's account when lookups fail or answer out of order", () => {
    it("lets a send go out when the provider's first lookup failed and a later one names the account", async () => {
      let lookups = 0;
      const provider: AuthProvider = {
        getToken: async () => "tok-u1",
        getUserId: async () => {
          lookups += 1;
          if (lookups === 1) {
            throw new Error("offline");
          }
          return "u1";
        },
        onAuthChange: () => () => {},
      };
      responses.push(
        fixedStream([
          frame({historyId: "h1", requestId: REQUEST_ID, started: true, streamId: "s1"}),
          frame({done: true}),
        ])
      );
      const {result} = renderHook(() =>
        useGptConversation({authProvider: provider, baseUrl: BASE_URL, historyId: "h1"})
      );
      await act(async () => {
        await Promise.resolve();
      });
      let rejection: unknown;
      await act(async () => {
        await result.current.send({prompt: "back online"}).catch((caught: unknown) => {
          rejection = caught;
        });
      });
      expect(rejection).toBeUndefined();
      expect(calls.filter((call) => call.method === "POST")).toHaveLength(1);
      expect(calls[0]?.headers.authorization).toBe("Bearer tok-u1");
    });

    it("lets a send made before the first account go out when a later lookup answered first with the same account", async () => {
      const held: Array<() => void> = [];
      let lookups = 0;
      const listeners = new Set<() => void>();
      const provider: AuthProvider = {
        getToken: async () => "tok-u1",
        getUserId: () => {
          lookups += 1;
          if (lookups === 1) {
            return new Promise<string>((resolve) => {
              held.push(() => resolve("u1"));
            });
          }
          return Promise.resolve("u1");
        },
        onAuthChange: (callback) => {
          listeners.add(callback);
          return () => listeners.delete(callback);
        },
      };
      responses.push(
        fixedStream([
          frame({historyId: "h1", requestId: REQUEST_ID, started: true, streamId: "s1"}),
          frame({done: true}),
        ])
      );
      const {result} = renderHook(() =>
        useGptConversation({authProvider: provider, baseUrl: BASE_URL, historyId: "h1"})
      );
      let rejection: unknown;
      let sending: Promise<void> | undefined;
      await act(async () => {
        sending = result.current.send({prompt: "hi"}).catch((caught: unknown) => {
          rejection = caught;
        });
        // A token rotation reported at mount: its lookup answers before the first one.
        for (const listener of listeners) {
          listener();
        }
      });
      await act(async () => {
        for (const release of held) {
          release();
        }
        await sending;
      });
      expect(rejection).toBeUndefined();
      expect(calls.filter((call) => call.method === "POST")).toHaveLength(1);
    });
  });

  describe("a send whose own account lookup is slow", () => {
    afterEach(() => {
      gptConversationTestHooks.backoffScale = 1;
    });

    it("retries instead of reporting a changed account when its own lookup times out", async () => {
      gptConversationTestHooks.backoffScale = 0.01;
      let releaseOwnLookup: (() => void) | undefined;
      let lookups = 0;
      const listeners = new Set<() => void>();
      const provider: AuthProvider = {
        getToken: async () => "tok-u1",
        getUserId: () => {
          lookups += 1;
          if (lookups === 1) {
            // The mount's lookup never answers.
            return new Promise<string>(() => {});
          }
          if (lookups === 2) {
            // The send's own lookup answers only after the send's first try timed out.
            return new Promise<string>((resolve) => {
              releaseOwnLookup = () => resolve("u1");
            });
          }
          return Promise.resolve("u1");
        },
        onAuthChange: (callback) => {
          listeners.add(callback);
          return () => listeners.delete(callback);
        },
      };
      responses.push(
        fixedStream([
          frame({historyId: "h1", requestId: REQUEST_ID, started: true, streamId: "s1"}),
          frame({done: true}),
        ])
      );
      const {result} = renderHook(() =>
        useGptConversation({
          authProvider: provider,
          baseUrl: BASE_URL,
          historyId: "h1",
          sendTimeoutMs: 100,
        })
      );
      let rejection: unknown;
      await act(async () => {
        const sending = result.current.send({prompt: "hi"}).catch((caught: unknown) => {
          rejection = caught;
        });
        // An auth change between the send and the first adoption: the send's own lookup decides.
        for (const listener of listeners) {
          listener();
        }
        setTimeout(() => releaseOwnLookup?.(), 150);
        await sending;
      });
      expect(rejection).toBeUndefined();
      expect(calls.filter((call) => call.method === "POST")).toHaveLength(1);
      expect(calls[0]?.headers.authorization).toBe("Bearer tok-u1");
    });
  });

  describe("a send the server refuses before accepting it", () => {
    it("rejects the send when the server answers its own request with an unnumbered error", async () => {
      responses.push(fixedStream([frame({error: "The prompt could not be accepted"})]));
      const {result} = renderConversation();
      let rejection: unknown;
      await act(async () => {
        await result.current.send({prompt: "hi"}).catch((caught: unknown) => {
          rejection = caught;
        });
      });
      expect((rejection as Error)?.message).toBe("The prompt could not be accepted");
      expect(isShownInChat(rejection)).toBe(true);
      expect(result.current.error?.message).toBe("The prompt could not be accepted");
      // Nothing was accepted, so nothing is resumed or sent again.
      expect(calls).toHaveLength(1);
      expect(result.current.isStreaming).toBe(false);
    });

    it("rejects an answer the server refuses before accepting it", async () => {
      responses.push(fixedStream([frame({error: "The answer could not be accepted"})]));
      const {result} = renderConversation();
      await openPendingAsk(result, "ask-1");
      let rejection: unknown;
      await act(async () => {
        await result.current
          .answerAsk({action: "accept", toolCallId: "ask-1"} as never)
          .catch((caught: unknown) => {
            rejection = caught;
          });
      });
      expect((rejection as Error)?.message).toBe("The answer could not be accepted");
      expect(calls).toHaveLength(1);
    });

    it("resolves a send whose turn failed after the server accepted it", async () => {
      responses.push(
        fixedStream([
          frame({historyId: "h1", requestId: REQUEST_ID, started: true, streamId: "s1"}, 1),
          frame({error: "The model is unavailable"}, 2),
          frame({done: true}, 3),
        ])
      );
      const {result} = renderConversation();
      let rejection: unknown;
      await act(async () => {
        await result.current.send({prompt: "hi"}).catch((caught: unknown) => {
          rejection = caught;
        });
      });
      expect(rejection).toBeUndefined();
      expect(result.current.error?.message).toBe("The model is unavailable");
    });

    it("logs no chat text when the saved chat after a legacy turn cannot be read", async () => {
      // A saved chat cut mid-body: the parser's message quotes the text it stopped at.
      const secret = "secretdiagnosis";
      responses.push(
        fixedStream([
          frame({historyId: "h1", requestId: REQUEST_ID, streamId: "s1"}),
          frame({text: "hi there"}),
          frame({done: true}),
        ])
      );
      histories.push({
        response: new Response(`{"prompts": [${secret}`, {
          headers: {"content-type": "application/json"},
          status: 200,
        }),
      });
      const logged: unknown[][] = [];
      const originalDebug = console.debug;
      console.debug = (...args: unknown[]): void => {
        logged.push(args);
      };
      try {
        const {result} = renderConversation();
        await act(async () => {
          await result.current.send({prompt: "hi"});
        });
      } finally {
        console.debug = originalDebug;
      }
      const printed = logged.map((args) => args.map((arg) => Bun.inspect(arg)).join(" "));
      expect(printed.some((line) => line.includes("Could not load the saved chat"))).toBe(true);
      expect(printed.join("\n")).not.toContain(secret);
    });

    it("resolves a legacy send whose turn failed before any part and still ended with done", async () => {
      responses.push(
        fixedStream([frame({error: "The model is unavailable"}), frame({done: true})])
      );
      const {result} = renderConversation();
      let rejection: unknown;
      await act(async () => {
        await result.current.send({prompt: "hi"}).catch((caught: unknown) => {
          rejection = caught;
        });
      });
      expect(rejection).toBeUndefined();
      expect(result.current.error?.message).toBe("The model is unavailable");
    });

    it("rejects a send refused after the user left its chat, without showing it in the other chat", async () => {
      const stream = openStream();
      responses.push(stream);
      const {result} = renderConversation();
      let rejection: unknown;
      let sending: Promise<void> | undefined;
      await act(async () => {
        sending = result.current.send({prompt: "hi"}).catch((caught: unknown) => {
          rejection = caught;
        });
      });
      await waitFor(() => expect(calls).toHaveLength(1));
      await act(async () => {
        result.current.reset("h2");
      });
      await act(async () => {
        stream.handle?.push(frame({error: "The prompt could not be accepted"}));
        stream.handle?.close();
        await sending;
      });
      expect((rejection as Error)?.message).toBe("The prompt could not be accepted");
      expect(isShownInChat(rejection)).toBe(false);
      expect(result.current.error).toBeUndefined();
      expect(calls.filter((call) => call.method === "POST")).toHaveLength(1);
    });
  });

  describe("a send's error frame that says whether the durable engine accepted it", () => {
    it("rejects a send whose error frame is marked refused", async () => {
      const {result} = renderConversation();
      responses.push(
        fixedStream([frame({error: "prompt-failed", errorRef: "ref-1", refused: true})])
      );
      let rejection: unknown;
      await act(async () => {
        await result.current.send({prompt: "first"}).catch((caught: unknown) => {
          rejection = caught;
        });
      });
      expect((rejection as Error)?.message).toBe("prompt-failed");
      expect(isShownInChat(rejection)).toBe(true);
      expect(result.current.error?.message).toBe("prompt-failed");
      // Refused: nothing resumes the chat or sends the prompt again.
      expect(calls.map((call) => call.method)).toEqual(["POST"]);
      expect(result.current.isStreaming).toBe(false);
    });

    it("keeps a send refused when a done frame follows its refused error", async () => {
      const {result} = renderConversation();
      responses.push(
        fixedStream([frame({error: "prompt-failed", refused: true}), frame({done: true})])
      );
      let rejection: unknown;
      await act(async () => {
        await result.current.send({prompt: "first"}).catch((caught: unknown) => {
          rejection = caught;
        });
      });
      expect((rejection as Error)?.message).toBe("prompt-failed");
      expect(calls.map((call) => call.method)).toEqual(["POST"]);
    });

    it("resolves the first send on a saved chat whose error before its turn started says refused: false, and resumes the turn", async () => {
      const {result} = renderConversation();
      // The server accepted the prompt, then failed before `{started}`: its catch-all error frame
      // carries no event id, and says the prompt was accepted.
      responses.push(
        fixedStream([frame({error: "prompt-failed", errorRef: "ref-2", refused: false})])
      );
      // The same request again joins the turn it started.
      responses.push(
        fixedStream([
          frame({requestId: REQUEST_ID, started: true, streamId: "s1"}, 2),
          frame({view: {historyId: "h1", messages: [{text: "first", type: "user"}]}}, 3),
          frame({done: true}, 4),
        ])
      );
      let rejection: unknown;
      await act(async () => {
        await result.current.send({prompt: "first"}).catch((caught: unknown) => {
          rejection = caught;
        });
      });
      expect(rejection).toBeUndefined();
      // No frame named the accepted turn: it is followed by its own request id, never by the
      // chat's latest turn, which may be another one.
      expect(calls.map((call) => call.method)).toEqual(["POST", "POST"]);
      expect(calls[1]?.headers["x-request-id"]).toBe(calls[0]?.headers["x-request-id"]);
      expect(result.current.isStreaming).toBe(false);
    });

    it("rejects a send on an existing chat whose refused error is followed by a cut connection, and posts it once", async () => {
      const {result} = renderConversation();
      const stream = openStream();
      responses.push(stream);
      // Taken only if the refused send went out again.
      responses.push(
        fixedStream([
          frame({historyId: "h1", requestId: REQUEST_ID, started: true, streamId: "s2"}),
          frame({text: "Reply to a refused send"}),
          frame({done: true}),
        ])
      );
      let rejection: unknown;
      let sending: Promise<void> | undefined;
      await act(async () => {
        sending = result.current.send({prompt: "first"}).catch((caught: unknown) => {
          rejection = caught;
        });
      });
      await waitFor(() => expect(calls).toHaveLength(1));
      await act(async () => {
        stream.handle?.push(frame({error: "prompt-failed", refused: true}));
      });
      await act(async () => {
        stream.handle?.cut();
        await sending;
      });
      expect((rejection as Error)?.message).toBe("prompt-failed");
      expect(calls.map((call) => call.method)).toEqual(["POST"]);
      expect(result.current.view?.messages.map((row) => row.text)).not.toContain(
        "Reply to a refused send"
      );
    }, 8000);

    it.each([
      ["a queued acknowledgement", {queued: true, requestId: REQUEST_ID}],
      ["an error marked refused: false", {error: "prompt-failed", refused: false}],
    ])(
      "sends a new chat's first send accepted by %s again under its request id when its response is cut, instead of following the chat's latest turn",
      async (_label, acknowledgement) => {
        const {result} = renderConversation(undefined);
        const stream = openStream();
        responses.push(stream);
        let rejection: unknown;
        let sending: Promise<void> | undefined;
        await act(async () => {
          sending = result.current.send({prompt: "first"}).catch((caught: unknown) => {
            rejection = caught;
          });
        });
        await waitFor(() => expect(calls).toHaveLength(1));
        const mintedId = calls[0]?.body?.historyId as string;
        // The chat's latest turn is another tab's: a resume of the chat's stream would follow it.
        // The same request again joins the turn this send started.
        responses.push(
          fixedStream([
            frame({historyId: mintedId, requestId: REQUEST_ID, started: true, streamId: "s1"}, 5),
            frame({text: "Own reply"}, 6),
            frame({done: true}, 7),
          ])
        );
        await act(async () => {
          stream.handle?.push(frame({historyId: mintedId, ...acknowledgement}));
        });
        await act(async () => {
          stream.handle?.cut();
          await sending;
        });
        expect(rejection).toBeUndefined();
        expect(calls.map((call) => call.method)).toEqual(["POST", "POST"]);
        expect(calls[1]?.headers["x-request-id"]).toBe(calls[0]?.headers["x-request-id"]);
        expect(calls[1]?.body).toEqual(calls[0]?.body);
        expect(result.current.view?.messages.at(-1)).toMatchObject({text: "Own reply"});
      },
      8000
    );

    it("resolves a new chat's first send whose error before its turn started says refused: false, and joins its turn under its request id", async () => {
      const {result} = renderConversation(undefined);
      // The route's catch-all error frame carries no history id and no event id.
      responses.push(fixedStream([frame({error: "prompt-failed", refused: false})]));
      responses.push(
        fixedStream([
          frame({requestId: REQUEST_ID, started: true, streamId: "s1"}, 2),
          frame({error: "prompt-failed", refused: false}, 3),
          frame({done: true}, 4),
        ])
      );
      let rejection: unknown;
      await act(async () => {
        await result.current.send({prompt: "first"}).catch((caught: unknown) => {
          rejection = caught;
        });
      });
      expect(rejection).toBeUndefined();
      expect(calls.map((call) => call.method)).toEqual(["POST", "POST"]);
      expect(calls[1]?.headers["x-request-id"]).toBe(calls[0]?.headers["x-request-id"]);
      expect(result.current.error?.message).toBe("prompt-failed");
      expect(result.current.isStreaming).toBe(false);
    });

    it("shows an error marked refused: false in its chat as the turn's failure", async () => {
      const {result} = renderConversation();
      const stream = openStream();
      responses.push(stream);
      const resume = openStream();
      responses.push(resume);
      let rejection: unknown;
      let sending: Promise<void> | undefined;
      await act(async () => {
        sending = result.current.send({prompt: "first"}).catch((caught: unknown) => {
          rejection = caught;
        });
      });
      await waitFor(() => expect(calls).toHaveLength(1));
      await act(async () => {
        stream.handle?.push(frame({error: "prompt-failed", refused: false}));
      });
      await waitFor(() => expect(result.current.error?.message).toBe("prompt-failed"));
      await act(async () => {
        resume.handle?.push(frame({done: true}, 3));
        resume.handle?.close();
        stream.handle?.close();
        await sending;
      });
      expect(rejection).toBeUndefined();
      // The accepted send's response named no turn: it goes out again under its request id.
      expect(calls[1]?.url).toContain("/gpt/prompt");
      expect(calls[1]?.headers["x-request-id"]).toBe(calls[0]?.headers["x-request-id"]);
      expect(result.current.error?.message).toBe("prompt-failed");
    });

    it("still reads an unmarked error before any frame as a refusal, as the legacy engine sends it", async () => {
      responses.push(fixedStream([frame({error: "The prompt could not be accepted"})]));
      const {result} = renderConversation();
      let rejection: unknown;
      await act(async () => {
        await result.current.send({prompt: "hi"}).catch((caught: unknown) => {
          rejection = caught;
        });
      });
      expect((rejection as Error)?.message).toBe("The prompt could not be accepted");
      expect(calls).toHaveLength(1);
    });

    it("resolves a let-go send whose error before its turn started says refused: false", async () => {
      const {result} = renderConversation();
      const stream = openStream();
      responses.push(stream);
      let rejection: unknown;
      let sending: Promise<void> | undefined;
      await act(async () => {
        sending = result.current.send({prompt: "first"}).catch((caught: unknown) => {
          rejection = caught;
        });
      });
      await waitFor(() => expect(calls).toHaveLength(1));
      await act(async () => {
        result.current.reset("h2");
      });
      await act(async () => {
        stream.handle?.push(frame({error: "prompt-failed", refused: false}));
        stream.handle?.close();
        await sending;
      });
      expect(rejection).toBeUndefined();
      expect(result.current.error).toBeUndefined();
      expect(calls.filter((call) => call.method === "POST")).toHaveLength(1);
    });

    it("rejects a let-go send whose error frame is marked refused", async () => {
      const {result} = renderConversation();
      const stream = openStream();
      responses.push(stream);
      let rejection: unknown;
      let sending: Promise<void> | undefined;
      await act(async () => {
        sending = result.current.send({prompt: "first"}).catch((caught: unknown) => {
          rejection = caught;
        });
      });
      await waitFor(() => expect(calls).toHaveLength(1));
      await act(async () => {
        result.current.reset("h2");
      });
      await act(async () => {
        stream.handle?.push(frame({error: "prompt-failed", refused: true}));
        stream.handle?.close();
        await sending;
      });
      expect((rejection as Error)?.message).toBe("prompt-failed");
      expect(isShownInChat(rejection)).toBe(false);
      expect(result.current.error).toBeUndefined();
    });

    it("resolves a let-go legacy send cut between its unmarked error and done, and never posts it again", async () => {
      const {result} = renderConversation();
      const stream = openStream();
      responses.push(stream);
      // A repeat would run again: the legacy engine saved no reply row naming the request id.
      responses.push(fixedStream([frame({text: "ran-again"}), frame({done: true})]));
      let rejection: unknown;
      let sending: Promise<void> | undefined;
      await act(async () => {
        sending = result.current.send({prompt: "first"}).catch((caught: unknown) => {
          rejection = caught;
        });
      });
      await waitFor(() => expect(calls).toHaveLength(1));
      await act(async () => {
        result.current.reset("h2");
      });
      await act(async () => {
        stream.handle?.push(frame({error: "prompt-failed"}));
        await new Promise((resolve) => setTimeout(resolve, 10));
        stream.handle?.cut();
        await sending;
      });
      expect(rejection).toBeUndefined();
      expect(calls.filter((call) => call.method === "POST")).toHaveLength(1);
    });

    it("resolves a detached legacy send cut between its unmarked error and done, and never posts it again", async () => {
      const stream = openStream();
      responses.push(stream);
      responses.push(fixedStream([frame({text: "ran-again"}), frame({done: true})]));
      const {result} = renderConversation();
      let failure: unknown;
      let sending: Promise<void> | undefined;
      await act(async () => {
        sending = result.current
          .sendDetached({historyId: "h9", prompt: "hi"})
          .catch((caught: unknown) => {
            failure = caught;
          });
      });
      await waitFor(() => expect(calls).toHaveLength(1));
      await act(async () => {
        stream.handle?.push(frame({error: "prompt-failed"}));
        await new Promise((resolve) => setTimeout(resolve, 10));
        stream.handle?.cut();
        await sending;
      });
      expect(failure).toBeUndefined();
      expect(calls.filter((call) => call.method === "POST")).toHaveLength(1);
    });

    it("resolves a detached send whose error before its turn started says refused: false", async () => {
      responses.push(fixedStream([frame({error: "prompt-failed", refused: false})]));
      const {result} = renderConversation();
      let failure: unknown;
      await act(async () => {
        await result.current
          .sendDetached({historyId: "h9", prompt: "hi"})
          .catch((caught: unknown) => {
            failure = caught;
          });
      });
      expect(failure).toBeUndefined();
      // Accepted: the server owns the turn, so the send is not posted again.
      expect(calls).toHaveLength(1);
    });

    it("rejects a detached send whose error frame is marked refused", async () => {
      responses.push(fixedStream([frame({error: "prompt-failed", refused: true})]));
      const {result} = renderConversation();
      let failure: unknown;
      await act(async () => {
        await result.current
          .sendDetached({historyId: "h9", prompt: "hi"})
          .catch((caught: unknown) => {
            failure = caught;
          });
      });
      expect((failure as Error)?.message).toBe("prompt-failed");
      expect(calls).toHaveLength(1);
    });
  });

  describe("a change of signed-in user clears the hook", () => {
    /** Pushes a frame the old stream sends late; the hook may already have cancelled it. */
    const pushLate = (stream: FakeResponse, chunk: string): void => {
      try {
        stream.handle?.push(chunk);
      } catch {
        // cancelled by the hook
      }
    };

    it("drops the previous account's transcript after a completed chat", async () => {
      responses.push(
        fixedStream([
          frame({historyId: "h1", requestId: REQUEST_ID, started: true, streamId: "s1"}),
          frame({view: {historyId: "h1", messages: [{text: "secret", type: "user"}]}}),
          frame({done: true}),
        ])
      );
      const auth = switchableAuth();
      const {result} = renderHook(() =>
        useGptConversation({authProvider: auth.provider, baseUrl: BASE_URL, historyId: "h1"})
      );
      await act(async () => {
        await result.current.send({prompt: "secret"});
      });
      expect(result.current.view?.messages).toHaveLength(1);

      await act(async () => {
        auth.switchTo("u2");
      });

      await waitFor(() => expect(result.current.view).toBeUndefined());
      expect(result.current.error).toBeUndefined();
    });

    it("drops the transcript when the auth provider is removed", async () => {
      responses.push(
        fixedStream([
          frame({historyId: "h1", requestId: REQUEST_ID, started: true, streamId: "s1"}),
          frame({view: {historyId: "h1", messages: [{text: "secret", type: "user"}]}}),
          frame({done: true}),
        ])
      );
      const auth = switchableAuth();
      const {rerender, result} = renderHook(
        ({provider}: {provider: AuthProvider | undefined}) =>
          useGptConversation({authProvider: provider, baseUrl: BASE_URL, historyId: "h1"}),
        {initialProps: {provider: auth.provider as AuthProvider | undefined}}
      );
      await act(async () => {
        await result.current.send({prompt: "secret"});
      });
      expect(result.current.view?.messages).toHaveLength(1);

      await act(async () => {
        rerender({provider: undefined});
      });

      await waitFor(() => expect(result.current.view).toBeUndefined());
    });

    it.each([
      ["another account", "u2", true],
      ["the same account", "u1", false],
    ])(
      "a new auth provider for %s clears the open stream only when the account changed",
      async (_label, nextUserId, isCleared) => {
        const stream = openStream();
        responses.push(stream);
        const providerOf = (userId: string): AuthProvider => ({
          getToken: async () => `tok-${userId}`,
          getUserId: async () => userId,
          onAuthChange: () => () => {},
        });
        const {rerender, result} = renderHook(
          ({provider}: {provider: AuthProvider}) =>
            useGptConversation({authProvider: provider, baseUrl: BASE_URL, historyId: "h1"}),
          {initialProps: {provider: providerOf("u1")}}
        );
        await act(async () => {
          void result.current.send({prompt: "secret"}).catch(() => {});
        });
        await act(async () => {
          stream.handle?.push(
            frame({historyId: "h1", requestId: REQUEST_ID, started: true, streamId: "s1"}, 1)
          );
          stream.handle?.push(frame({text: "Hi"}, 2));
        });
        await waitFor(() => expect(result.current.view?.streaming?.text).toBe("Hi"));

        // The screen passes another provider; it never announces a change itself.
        await act(async () => {
          rerender({provider: providerOf(nextUserId)});
        });
        await act(async () => {
          pushLate(stream, frame({text: " late"}, 3));
        });

        if (isCleared) {
          await waitFor(() => expect(result.current.view).toBeUndefined());
          expect(result.current.isStreaming).toBe(false);
        } else {
          await waitFor(() => expect(result.current.view?.streaming?.text).toBe("Hi late"));
        }
      }
    );

    it("stops the previous account's stream, ignores its late frames, and sends as the new user", async () => {
      const stream = openStream();
      responses.push(stream);
      const auth = switchableAuth();
      const {result} = renderHook(() =>
        useGptConversation({authProvider: auth.provider, baseUrl: BASE_URL, historyId: "h1"})
      );
      await act(async () => {
        void result.current.send({prompt: "secret"}).catch(() => {});
      });
      await act(async () => {
        stream.handle?.push(
          frame({historyId: "h1", requestId: REQUEST_ID, started: true, streamId: "s1"}, 1)
        );
        stream.handle?.push(
          frame(
            {
              view: {
                historyId: "h1",
                messages: [{text: "secret", type: "user"}],
                status: "busy",
                streaming: {text: "Hi", toolCalls: []},
              },
            },
            2
          )
        );
      });
      await waitFor(() => expect(result.current.view?.streaming?.text).toBe("Hi"));

      await act(async () => {
        auth.switchTo("u2");
      });
      await waitFor(() => expect(result.current.view).toBeUndefined());
      // A frame the old stream still delivers is never shown.
      await act(async () => {
        pushLate(
          stream,
          frame({view: {historyId: "h1", messages: [{text: "late", type: "user"}]}}, 3)
        );
      });
      await waitFor(() => expect(stream.handle?.isCancelled()).toBe(true));
      expect(result.current.view).toBeUndefined();
      expect(result.current.isStreaming).toBe(false);

      // The new user's send goes out at once, as them, over an empty transcript.
      responses.push(
        fixedStream([frame({requestId: REQUEST_ID, started: true}), frame({done: true})])
      );
      await act(async () => {
        await result.current.send({prompt: "mine"});
      });
      expect(calls).toHaveLength(2);
      expect(calls[1].headers.authorization).toBe("Bearer tok-u2");
      expect(result.current.view?.messages.map((message) => message.text)).toEqual(["mine"]);
    }, 8000);

    it("follows the chat the screen names when it switches chats as the user changes", async () => {
      const auth = switchableAuth();
      const {rerender, result} = renderHook(
        ({historyId}: {historyId?: string}) =>
          useGptConversation({authProvider: auth.provider, baseUrl: BASE_URL, historyId}),
        {initialProps: {historyId: "h1"}}
      );
      await act(async () => {
        auth.switchTo("u2");
        rerender({historyId: "h5"});
      });
      responses.push(
        fixedStream([frame({requestId: REQUEST_ID, started: true}), frame({done: true})])
      );
      await act(async () => {
        await result.current.send({prompt: "mine"});
      });
      expect(calls[0].body?.historyId).toBe("h5");
    });

    it("stops a reconnect of the previous account's chat", async () => {
      const stream = openStream();
      responses.push(stream);
      const auth = switchableAuth();
      const {result} = renderHook(() =>
        useGptConversation({authProvider: auth.provider, baseUrl: BASE_URL, historyId: "h1"})
      );
      await act(async () => {
        void result.current.reconnect();
      });
      await waitFor(() => expect(calls).toHaveLength(1));
      await act(async () => {
        auth.switchTo("u2");
      });
      await act(async () => {
        pushLate(
          stream,
          frame({view: {historyId: "h1", messages: [{text: "secret", type: "user"}]}}, 1)
        );
      });
      await waitFor(() => expect(stream.handle?.isCancelled()).toBe(true));
      expect(result.current.view).toBeUndefined();
      expect(result.current.isStreaming).toBe(false);
    });

    it("never shows the previous account's saved chat that loads after the change", async () => {
      responses.push(
        fixedStream([
          frame({historyId: "h1", requestId: REQUEST_ID, started: true, streamId: "s1"}),
          frame({text: "Hello"}),
          frame({done: true}),
        ])
      );
      let answerSaved: (response: Response) => void = () => {};
      const savedLoad = new Promise<Response>((resolve) => {
        answerSaved = resolve;
      });
      histories.push({
        get response(): Response {
          return savedLoad as unknown as Response;
        },
      });
      const auth = switchableAuth();
      const {result} = renderHook(() =>
        useGptConversation({authProvider: auth.provider, baseUrl: BASE_URL, historyId: "h1"})
      );
      await act(async () => {
        void result.current.send({prompt: "secret"}).catch(() => {});
      });
      // The legacy turn ended; the hook is loading the saved chat.
      await waitFor(() => expect(calls).toHaveLength(2));
      await act(async () => {
        auth.switchTo("u2");
      });
      await waitFor(() => expect(result.current.view).toBeUndefined());
      await act(async () => {
        answerSaved(
          jsonResponse(200, {
            data: {
              prompts: [
                {text: "secret", type: "user"},
                {text: "Hello", type: "assistant"},
              ],
            },
          }).response
        );
      });
      await waitFor(() => expect(result.current.isStreaming).toBe(false));
      expect(result.current.view).toBeUndefined();
    });
  });

  it.each([
    ["is announced", true],
    ["is found at retry time", false],
  ])(
    "sendDetached drops a retry when the signed-in user changes and the change %s",
    async (_label, isAnnounced) => {
      responses.push(
        lostRequest(),
        fixedStream([frame({requestId: REQUEST_ID, started: true}), frame({done: true})])
      );
      const auth = switchableAuth();
      const provider: AuthProvider = isAnnounced
        ? auth.provider
        : {...auth.provider, onAuthChange: () => () => {}};
      const {result} = renderHook(() =>
        useGptConversation({authProvider: provider, baseUrl: BASE_URL, historyId: "h1"})
      );

      let failure: unknown;
      let sending: Promise<void> = Promise.resolve();
      await act(async () => {
        sending = result.current
          .sendDetached({historyId: "h9", prompt: "private"})
          .catch((caught: unknown) => {
            failure = caught;
          });
      });
      await waitFor(() => expect(calls).toHaveLength(1));
      await act(async () => {
        auth.switchTo("u2");
        await sending;
      });

      expect(failure).toBeInstanceOf(GptConversationError);
      // The prompt never goes out under the other account.
      expect(calls).toHaveLength(1);
      expect(calls[0].headers.authorization).toBe("Bearer tok-u1");
    },
    8000
  );

  it.each([
    ["send", false],
    ["sendDetached", true],
  ])(
    "%s never goes out under an account that signed in after the user pressed send",
    async (_label, isDetached) => {
      const auth = switchableAuth();
      const {result} = renderHook(() =>
        useGptConversation({authProvider: auth.provider, baseUrl: BASE_URL, historyId: "h1"})
      );

      // Bound when the user pressed send; the attachments are still being read after that.
      let binding: ReturnType<typeof result.current.bindSend> | undefined;
      await act(async () => {
        binding = result.current.bindSend();
      });
      await act(async () => {
        auth.switchTo("u2");
      });
      let failure: unknown;
      await act(async () => {
        const input = {
          attachments: [{type: "file", url: "data:,x"}],
          binding,
          prompt: "private",
        };
        const sending = isDetached
          ? result.current.sendDetached({...input, historyId: "h9"})
          : result.current.send(input);
        await sending.catch((caught: unknown) => {
          failure = caught;
        });
      });
      // The old account's prompt and attachments never reach the screen, nor does its refusal.
      expect(result.current.view?.messages ?? []).toHaveLength(0);
      expect(result.current.error).toBeUndefined();

      expect(calls).toHaveLength(0);
      expect(failure).toBeInstanceOf(GptConversationError);
    },
    8000
  );

  it("drops a lost send instead of resending it when the signed-in user changes", async () => {
    responses.push(lostRequest(), fixedStream([frame({done: true})]));
    const auth = switchableAuth();
    // One provider that never notifies: the resend's own account check must catch the change.
    const silentProvider = {...auth.provider, onAuthChange: () => () => {}};
    const {result} = renderHook(() =>
      useGptConversation({
        authProvider: silentProvider,
        baseUrl: BASE_URL,
        historyId: "h1",
      })
    );

    let rejection: unknown;
    await act(async () => {
      void result.current
        .send({attachments: [{type: "file", url: "data:,x"}], prompt: "private"})
        .catch((caught: unknown) => {
          rejection = caught;
        });
    });
    await waitFor(() => expect(calls).toHaveLength(1));
    await act(async () => {
      auth.switchTo("u2");
    });

    await waitFor(() => expect(result.current.isStreaming).toBe(false), {timeout: 4000});
    expect(calls).toHaveLength(1);
    // The refusal belongs to the account the send was made under: its caller hears of it, and
    // the chat shows nothing.
    await waitFor(() => expect(rejection).toBeInstanceOf(GptConversationError));
    expect(isShownInChat(rejection)).toBe(false);
    expect(result.current.error).toBeUndefined();
  }, 8000);

  it("retries a resume the server answers with a 5xx, then shows the reply", async () => {
    responses.push(
      fixedStream([
        frame({historyId: "h1", requestId: REQUEST_ID, started: true, streamId: "s1"}),
        frame({text: "Hel"}, 1),
      ]),
      jsonResponse(503, {title: "Service Unavailable"}),
      fixedStream([frame({text: "lo"}, 2), frame({done: true}, 3)])
    );
    const {result} = renderConversation();

    await act(async () => {
      void result.current.send({prompt: "hi"});
    });

    await waitFor(() => expect(result.current.isStreaming).toBe(false), {timeout: 6000});
    expect(calls.map((call) => call.method)).toEqual(["POST", "GET", "GET"]);
    expect(calls[2].url).toContain("/gpt/histories/h1/stream?streamId=s1");
    expect(result.current.error).toBeUndefined();
    expect(result.current.view?.messages.at(-1)).toMatchObject({text: "Hello", type: "assistant"});
  }, 10000);

  it("retries a resend the server answers with a 5xx under the same request id", async () => {
    responses.push(
      lostRequest(),
      jsonResponse(502, {title: "Bad Gateway"}),
      fixedStream([
        frame({historyId: "h1", requestId: REQUEST_ID, started: true, streamId: "s1"}),
        frame({text: "Hi"}),
        frame({done: true}),
      ])
    );
    const {result} = renderConversation();

    await act(async () => {
      void result.current.send({prompt: "hello"});
    });

    await waitFor(() => expect(result.current.isStreaming).toBe(false), {timeout: 6000});
    expect(calls.map((call) => call.method)).toEqual(["POST", "POST", "POST"]);
    expect(new Set(calls.map((call) => call.headers["x-request-id"])).size).toBe(1);
    expect(result.current.error).toBeUndefined();
    expect(result.current.view?.messages.at(-1)).toMatchObject({text: "Hi", type: "assistant"});
  }, 10000);

  it("does not retry a resume the server refuses with a 4xx", async () => {
    responses.push(
      fixedStream([
        frame({historyId: "h1", requestId: REQUEST_ID, started: true, streamId: "s1"}),
        frame({text: "Hel"}, 1),
      ]),
      jsonResponse(403, {title: "Not authorized to access this history"})
    );
    const {result} = renderConversation();

    await act(async () => {
      void result.current.send({prompt: "hi"});
    });

    await waitFor(() => expect(result.current.isStreaming).toBe(false), {timeout: 4000});
    expect(calls).toHaveLength(2);
    expect((result.current.error as GptConversationError).status).toBe(403);
  }, 8000);

  it("sendDetached retries a resend the server answers with a 5xx", async () => {
    responses.push(
      lostRequest(),
      jsonResponse(503),
      fixedStream([frame({requestId: REQUEST_ID, started: true}), frame({done: true})])
    );
    const {result} = renderConversation();

    await act(async () => {
      await result.current.sendDetached({historyId: "h9", prompt: "hi"});
    });

    expect(calls).toHaveLength(3);
    expect(new Set(calls.map((call) => call.headers["x-request-id"])).size).toBe(1);
  }, 10000);

  it("reports a rejected request with its status and body", async () => {
    responses.push(jsonResponse(400, {fields: [{path: "a"}], title: "Invalid askResponse"}));
    const {result} = renderConversation();
    let rejection: unknown;
    await act(async () => {
      await result.current.send({prompt: "hi"}).catch((caught: unknown) => {
        rejection = caught;
      });
    });
    const failure = result.current.error as GptConversationError;
    expect(rejection).toBe(failure);
    expect(failure).toBeInstanceOf(GptConversationError);
    expect(failure.status).toBe(400);
    expect(failure.message).toBe("Invalid askResponse");
    expect(failure.body).toMatchObject({fields: [{path: "a"}]});
  });

  it("sendDetached sends to another chat with one request id across a retry, off screen", async () => {
    const reply = fixedStream([
      frame({requestId: REQUEST_ID, started: true}),
      frame({text: "Elsewhere"}),
      frame({done: true}),
    ]);
    responses.push(lostRequest(), reply);
    const {result} = renderHook(() =>
      useGptConversation({
        authProvider,
        baseUrl: BASE_URL,
        body: {model: "m1"},
        headers: {"x-ai-api-key": "key-1"},
        historyId: "h1",
      })
    );

    await act(async () => {
      await result.current.sendDetached({
        attachments: [{type: "image", url: "data:image/png;base64,AA"}],
        historyId: "h9",
        prompt: "for the other chat",
      });
    });

    expect(calls.map((call) => [call.method, call.url])).toEqual([
      ["POST", `${BASE_URL}/gpt/prompt`],
      ["POST", `${BASE_URL}/gpt/prompt`],
    ]);
    expect(calls[0].headers["x-request-id"]).toBeTruthy();
    expect(calls[1].headers["x-request-id"]).toBe(calls[0].headers["x-request-id"]);
    expect(calls[0].headers["x-ai-api-key"]).toBe("key-1");
    expect(calls[0].headers.authorization).toBe("Bearer tok-1");
    expect(calls[1].body).toEqual({
      attachments: [{type: "image", url: "data:image/png;base64,AA"}],
      historyId: "h9",
      model: "m1",
      prompt: "for the other chat",
    });
    // The reply is the other chat's: this chat's view and stream stay as they were.
    expect(reply.handle?.isCancelled()).toBe(true);
    expect(result.current.view).toBeUndefined();
    expect(result.current.isStreaming).toBe(false);
    expect(result.current.error).toBeUndefined();
  }, 8000);

  it.each([
    ["a detached send", true],
    ["a send to that chat once it is open again", false],
  ])(
    "posts %s only after the detached send before it to the same chat",
    async (_label, isDetached) => {
      let openGate: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        openGate = resolve;
      });
      let tokenCalls = 0;
      // The first send's token arrives late, as a slow session read would.
      const slowFirstToken: AuthProvider = {
        ...authProvider,
        getToken: async () => {
          tokenCalls += 1;
          if (tokenCalls === 1) {
            await gate;
          }
          return "tok-1";
        },
      };
      responses.push(
        fixedStream([frame({requestId: REQUEST_ID, started: true}), frame({done: true})]),
        fixedStream([frame({requestId: REQUEST_ID, started: true}), frame({done: true})])
      );
      const {result} = renderHook(() =>
        useGptConversation({
          authProvider: slowFirstToken,
          baseUrl: BASE_URL,
          historyId: isDetached ? "h1" : "h9",
        })
      );

      let sending: Promise<unknown> = Promise.resolve();
      await act(async () => {
        const first = result.current.sendDetached({historyId: "h9", prompt: "P1"});
        const second = isDetached
          ? result.current.sendDetached({historyId: "h9", prompt: "P2"})
          : result.current.send({prompt: "P2"});
        sending = Promise.all([first, second]);
      });
      await waitFor(() => expect(tokenCalls).toBeGreaterThanOrEqual(1));
      // Give the second send time to overtake the first, as it would without ordering.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      await act(async () => {
        openGate();
        await sending;
      });

      expect(calls.map((call) => call.body?.prompt)).toEqual(["P1", "P2"]);
    },
    8000
  );

  it("sendDetached rejects with the status and body of a refused send", async () => {
    responses.push(jsonResponse(403, {title: "Not authorized to access this history"}));
    const {result} = renderConversation();

    let failure: unknown;
    await act(async () => {
      try {
        await result.current.sendDetached({historyId: "h9", prompt: "hi"});
      } catch (caught) {
        failure = caught;
      }
    });

    expect(failure).toBeInstanceOf(GptConversationError);
    expect((failure as GptConversationError).status).toBe(403);
    expect((failure as GptConversationError).message).toBe("Not authorized to access this history");
    expect(calls).toHaveLength(1);
    expect(result.current.error).toBeUndefined();
  });

  it("ignores a replayed ask of an older turn that reuses the call id of the view's pending ask", async () => {
    responses.push(
      fixedStream([
        frame({
          view: {
            messages: [],
            pendingAsk: {input: {prompt: "New"}, toolCallId: "t1", turnTaskId: "turn-new"},
            status: "busy",
          },
        }),
        frame({
          ask: {input: {prompt: "Old"}, kind: "choice", toolCallId: "t1", turnTaskId: "turn-old"},
          historyId: "h1",
        }),
        frame({done: true, historyId: "h1", pendingAsk: {toolCallId: "t1"}}),
      ])
    );
    const {result} = renderConversation();
    await act(async () => {
      await result.current.send({prompt: "choose"});
    });

    expect(result.current.view?.pendingAsk).toMatchObject({
      input: {prompt: "New"},
      turnTaskId: "turn-new",
    });
  });

  it("keeps no card or input of an older turn's ask when a view names a newer ask with its call id", async () => {
    responses.push(
      fixedStream([
        frame({
          view: {
            messages: [],
            pendingAsk: {toolCallId: "t1", turnTaskId: "turn-old"},
            status: "busy",
          },
        }),
        frame({
          ask: {
            input: {prompt: "Old"},
            kind: "choice",
            simple: {title: "Old"},
            toolCallId: "t1",
            turnTaskId: "turn-old",
          },
          historyId: "h1",
        }),
        // A later turn asks again with the same provider call id; the view names it by id only.
        frame({
          view: {
            messages: [],
            pendingAsk: {toolCallId: "t1", turnTaskId: "turn-new"},
            status: "busy",
          },
        }),
        frame({done: true, historyId: "h1"}),
      ])
    );
    const {result} = renderConversation();
    await act(async () => {
      await result.current.send({prompt: "choose"});
    });

    expect(result.current.view?.pendingAsk).toEqual({toolCallId: "t1", turnTaskId: "turn-new"});
  });

  it("answerAsk names the turn an ask frame carried, with no view to name it", async () => {
    responses.push(
      fixedStream([
        frame({
          ask: {input: {prompt: "Pick"}, kind: "choice", toolCallId: "t1", turnTaskId: "turn-5"},
          historyId: "h1",
        }),
        frame({done: true, historyId: "h1", pendingAsk: {toolCallId: "t1"}}),
      ]),
      fixedStream([frame({done: true})])
    );
    const {result} = renderConversation();
    await act(async () => {
      await result.current.send({prompt: "choose"});
    });
    await act(async () => {
      await result.current.answerAsk({action: "accept", toolCallId: "t1"});
    });

    expect(calls[1].body?.askResponse).toEqual({
      action: "accept",
      toolCallId: "t1",
      turnTaskId: "turn-5",
    });
  });

  it("takes nothing of another ask when {done} names a pending ask with another call id", async () => {
    responses.push(
      fixedStream([
        frame({
          ask: {input: {prompt: "First"}, kind: "choice", toolCallId: "t1", turnTaskId: "turn-1"},
          historyId: "h1",
        }),
        frame({done: true, historyId: "h1", pendingAsk: {toolCallId: "t2"}}),
      ])
    );
    const {result} = renderConversation();
    await act(async () => {
      await result.current.send({prompt: "choose"});
    });

    expect(result.current.view?.pendingAsk).toEqual({toolCallId: "t2"});
  });

  it("builds an ask, then resolves it with the answer this client sent", async () => {
    responses.push(
      fixedStream([
        frame({
          ask: {input: {prompt: "Pick"}, kind: "choice", toolCallId: "t1"},
          historyId: "h1",
        }),
        frame({done: true, historyId: "h1", pendingAsk: {toolCallId: "t1"}}),
      ])
    );
    const {result} = renderConversation();
    await act(async () => {
      await result.current.send({prompt: "choose"});
    });
    expect(result.current.view?.pendingAsk?.toolCallId).toBe("t1");
    expect(result.current.view?.messages.at(-1)).toMatchObject({
      ask: {kind: "choice", status: "pending"},
      toolName: "ask_choice",
      type: "tool-call",
    });

    responses.push(
      fixedStream([frame({askResolved: {action: "accept", toolCallId: "t1"}}), frame({done: true})])
    );
    await act(async () => {
      await result.current.answerAsk({
        action: "accept",
        content: {selected: ["a"]},
        toolCallId: "t1",
      });
    });
    const rows = result.current.view?.messages ?? [];
    const askRow = rows.find((row) => row.toolCallId === "t1" && row.type === "tool-call");
    expect(askRow?.ask).toMatchObject({
      response: {action: "accept", content: {selected: ["a"]}},
      status: "answered",
    });
    expect(rows.some((row) => row.type === "tool-result" && row.toolCallId === "t1")).toBe(true);
    expect(result.current.view?.pendingAsk).toBeUndefined();
  });

  /** Answers ask t1, after which the reply asks t2. */
  const answerFirstAskThenAskAgain = async (result: {
    current: ReturnType<typeof useGptConversation>;
  }): Promise<void> => {
    responses.push(
      fixedStream([
        frame({ask: {input: {prompt: "Pick"}, kind: "choice", toolCallId: "t1"}, historyId: "h1"}),
        frame({done: true, historyId: "h1", pendingAsk: {toolCallId: "t1"}}),
      ]),
      fixedStream([
        frame({askResolved: {action: "accept", toolCallId: "t1"}}),
        frame({ask: {input: {prompt: "Again"}, kind: "choice", toolCallId: "t2"}, historyId: "h1"}),
        frame({done: true, historyId: "h1", pendingAsk: {toolCallId: "t2"}}),
      ])
    );
    await act(async () => {
      await result.current.send({prompt: "choose"});
    });
    await act(async () => {
      await result.current.answerAsk({
        action: "accept",
        content: {selected: ["a"]},
        toolCallId: "t1",
      });
    });
  };

  const askRowOf = (
    result: {current: ReturnType<typeof useGptConversation>},
    toolCallId: string
  ): Record<string, unknown> | undefined =>
    result.current.view?.messages.find(
      (row) => row.toolCallId === toolCallId && row.type === "tool-call"
    )?.ask as Record<string, unknown> | undefined;

  it("does not show an earlier answer on an ask another device cancelled", async () => {
    const {result} = renderConversation();
    await answerFirstAskThenAskAgain(result);

    responses.push(
      fixedStream([frame({askResolved: {action: "cancel", toolCallId: "t2"}}), frame({done: true})])
    );
    await act(async () => {
      await result.current.reconnect();
    });

    expect(askRowOf(result, "t1")).toMatchObject({
      response: {action: "accept", content: {selected: ["a"]}},
      status: "answered",
    });
    expect(askRowOf(result, "t2")).toMatchObject({
      response: {action: "cancel", reason: "user_sent_message"},
      status: "cancelled",
    });
  });

  it("does not show an earlier answer on an ask a new prompt cancels", async () => {
    const {result} = renderConversation();
    await answerFirstAskThenAskAgain(result);

    responses.push(
      fixedStream([
        frame({askResolved: {action: "cancel", toolCallId: "t2"}}),
        frame({text: "Ok"}),
        frame({done: true}),
      ])
    );
    await act(async () => {
      await result.current.send({prompt: "never mind"});
    });

    expect(askRowOf(result, "t2")).toMatchObject({
      response: {action: "cancel", reason: "user_sent_message"},
      status: "cancelled",
    });
  });

  it("keeps streamed images and an error frame ends the reply", async () => {
    responses.push(
      fixedStream([
        frame({text: "Here"}),
        frame({image: {mimeType: "image/png", url: "http://x/i.png"}}),
        frame({error: "boom"}),
        frame({done: true}),
      ])
    );
    const {result} = renderConversation();
    await act(async () => {
      await result.current.send({prompt: "pic"});
    });
    expect(result.current.error?.message).toBe("boom");
    const last = result.current.view?.messages.at(-1);
    expect(last?.content).toEqual([{mimeType: "image/png", type: "image", url: "http://x/i.png"}]);
    expect(calls).toHaveLength(1);
  });

  it("sends to the chat the caller switched to, whatever the previous chat's stream sends after", async () => {
    const first = openStream();
    responses.push(first);
    const {rerender, result} = renderHook(
      ({historyId}: {historyId: string}) =>
        useGptConversation({authProvider, baseUrl: BASE_URL, historyId}),
      {initialProps: {historyId: "h1"}}
    );
    await act(async () => {
      void result.current.send({prompt: "in A"});
    });
    await act(async () => {
      first.handle?.push(frame({requestId: REQUEST_ID, started: true, streamId: "s1"}, 1));
      first.handle?.push(frame({text: "A says"}, 2));
    });
    await waitFor(() => expect(result.current.view?.streaming?.text).toBe("A says"));
    // The caller opens chat B while A still streams; A's stream then names its own chat.
    rerender({historyId: "h2"});
    await act(async () => {
      first.handle?.push(
        frame(
          {
            view: {
              historyId: "h1",
              messages: [{text: "in A", type: "user"}],
              queued: 0,
              status: "busy",
            },
          },
          3
        )
      );
      first.handle?.push(frame({done: true, historyId: "h1"}, 4));
    });
    expect(result.current.view?.historyId).not.toBe("h1");
    responses.push(fixedStream([frame({done: true})]));
    await act(async () => {
      await result.current.send({prompt: "in B"});
    });
    expect(calls.at(-1)?.body).toMatchObject({historyId: "h2", prompt: "in B"});
    expect(result.current.view?.historyId).toBe("h2");
    expect(result.current.view?.messages.map((row) => row.text)).toEqual(["in B"]);
  });

  it("shows a legacy reply's image once when a resume replays its saved images, and keeps its streamed file", async () => {
    const first = openStream();
    const second = openStream();
    responses.push(first, second);
    const {result} = renderConversation();
    await act(async () => {
      void result.current.send({prompt: "draw"});
    });
    const image = {mimeType: "image/png", url: "http://x/cat.png"};
    await act(async () => {
      first.handle?.push(
        frame({historyId: "h1", requestId: REQUEST_ID, started: true, streamId: "s1"})
      );
      first.handle?.push(frame({text: "Here is a cat"}));
      first.handle?.push(frame({image}));
      first.handle?.push(
        frame({file: {filename: "report.csv", mimeType: "text/csv", url: "data:a"}})
      );
      first.handle?.close();
    });
    await waitFor(() => expect(calls).toHaveLength(2), {timeout: 4000});
    await act(async () => {
      second.handle?.push(frame({historyId: "h1", resumed: true, streamId: "s1"}));
      second.handle?.push(frame({text: "Here is a cat"}));
      second.handle?.push(frame({image}));
      second.handle?.push(frame({done: true, historyId: "h1"}));
      second.handle?.close();
    });
    await waitFor(() => expect(result.current.isStreaming).toBe(false));
    const reply = result.current.view?.messages.at(-1);
    expect(reply?.text).toBe("Here is a cat");
    // The tool's file is not replayed, so the one the dropped stream showed stays.
    expect(reply?.content).toEqual([
      {filename: "report.csv", mimeType: "text/csv", type: "file", url: "data:a"},
      {...image, type: "image"},
    ]);
  }, 8000);

  it("shows a kept file once by its id when a replay after its pieces expired marks it expired", async () => {
    const first = openStream();
    const second = openStream();
    responses.push(first, second);
    const {result} = renderConversation();
    await act(async () => {
      void result.current.send({prompt: "export"});
    });
    const kept = {filename: "report.csv", id: "kept-1", mimeType: "text/csv"};
    await act(async () => {
      first.handle?.push(
        frame({historyId: "h1", requestId: REQUEST_ID, started: true, streamId: "s1"})
      );
      first.handle?.push(frame({text: "Your export"}));
      first.handle?.push(frame({file: {...kept, url: "data:text/csv;base64,YQ=="}}));
      first.handle?.close();
    });
    await waitFor(() => expect(calls).toHaveLength(2), {timeout: 4000});
    await act(async () => {
      second.handle?.push(frame({historyId: "h1", resumed: true, streamId: "s1"}));
      second.handle?.push(frame({text: "Your export"}));
      second.handle?.push(frame({file: {...kept, expired: true, url: ""}}));
      second.handle?.push(frame({done: true, historyId: "h1"}));
      second.handle?.close();
    });
    await waitFor(() => expect(result.current.isStreaming).toBe(false));
    const files = (result.current.view?.messages ?? []).flatMap((row) =>
      Array.isArray(row.content)
        ? (row.content as Array<Record<string, unknown>>).filter((part) => part.type === "file")
        : []
    );
    expect(files).toEqual([
      {
        filename: "report.csv",
        id: "kept-1",
        mimeType: "text/csv",
        type: "file",
        url: "data:text/csv;base64,YQ==",
      },
    ]);
  }, 8000);

  it("shows a kept file whose pieces expired before any live frame as an expired download", async () => {
    responses.push(
      fixedStream([
        frame({text: "Your export"}),
        frame({
          file: {
            expired: true,
            filename: "report.csv",
            id: "kept-1",
            mimeType: "text/csv",
            url: "",
          },
        }),
        frame({done: true}),
      ])
    );
    const {result} = renderConversation();
    await act(async () => {
      await result.current.send({prompt: "export"});
    });
    const files = (result.current.view?.messages ?? []).flatMap((row) =>
      Array.isArray(row.content)
        ? (row.content as Array<Record<string, unknown>>).filter((part) => part.type === "file")
        : []
    );
    expect(files).toEqual([
      {
        expired: true,
        filename: "report.csv",
        id: "kept-1",
        mimeType: "text/csv",
        type: "file",
        url: "",
      },
    ]);
  });

  it("reset drops the view and points at another chat", async () => {
    responses.push(fixedStream([frame({text: "a"}), frame({done: true})]));
    const {result} = renderConversation();
    await act(async () => {
      await result.current.send({prompt: "hi"});
    });
    act(() => {
      result.current.reset("h2");
    });
    expect(result.current.view).toBeUndefined();
    responses.push(fixedStream([frame({done: true})]));
    await act(async () => {
      await result.current.send({prompt: "again"});
    });
    expect(calls.at(-1)?.body?.historyId).toBe("h2");
  });
  it("seeds the view from saved rows and keeps them under a new prompt", async () => {
    responses.push(fixedStream([frame({text: "b"}), frame({done: true})]));
    const {result} = renderConversation(undefined);
    act(() => {
      result.current.reset("h9", {messages: [{text: "old", type: "user"}]});
    });
    expect(result.current.view?.messages).toEqual([{text: "old", type: "user"}]);
    await act(async () => {
      await result.current.send({prompt: "new"});
    });
    expect(result.current.view?.messages.map((row) => row.text)).toEqual(["old", "new", "b"]);
  });

  it("send now keeps the reply it stops, marked interrupted", async () => {
    const first = openStream();
    responses.push(first);
    const {result} = renderConversation();
    await act(async () => {
      void result.current.send({prompt: "slow"});
    });
    await act(async () => {
      first.handle?.push(frame({text: "Thinking"}, 1));
    });
    responses.push(fixedStream([frame({done: true})]));
    await act(async () => {
      await result.current.send({interrupt: true, prompt: "now"});
    });
    const rows = result.current.view?.messages ?? [];
    expect(rows.find((row) => row.type === "assistant")).toMatchObject({
      status: "interrupted",
      text: "Thinking",
    });
    expect(calls.at(-1)?.body?.interrupt).toBe(true);
  });

  it("keeps two bound sends in the order they were sent while an auth change's account lookup is slow", async () => {
    // The provider reports an auth change of the same account, and its lookup answers late.
    let isNextLookupSlow = false;
    const listeners = new Set<() => void>();
    const provider: AuthProvider = {
      getToken: async () => "tok-u1",
      getUserId: async () => {
        if (isNextLookupSlow) {
          isNextLookupSlow = false;
          await new Promise((resolve) => setTimeout(resolve, 40));
        }
        return "u1";
      },
      onAuthChange: (callback) => {
        listeners.add(callback);
        return () => listeners.delete(callback);
      },
    };
    const first = openStream();
    responses.push(first);
    responses.push(fixedStream([frame({text: "Only the total"}), frame({done: true})]));
    const {result} = renderHook(() =>
      useGptConversation({authProvider: provider, baseUrl: BASE_URL, historyId: "h1"})
    );
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      isNextLookupSlow = true;
      for (const listener of listeners) {
        listener();
      }
      const slow = result.current.bindSend();
      const fast = result.current.bindSend();
      void result.current.send({binding: slow, prompt: "summarize"});
      void result.current.send({binding: fast, interrupt: true, prompt: "now"});
    });
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0].body).toMatchObject({prompt: "summarize"});
    first.handle?.push(frame({text: "Thinking"}));
    first.handle?.push(
      frame({requestId: calls[0].headers["x-request-id"], started: true, streamId: "s1"})
    );
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1].body).toMatchObject({interrupt: true, prompt: "now"});
    await waitFor(() => expect(result.current.isStreaming).toBe(false));
    const prompts = (result.current.view?.messages ?? [])
      .filter((row) => row.type === "user")
      .map((row) => row.text);
    expect(prompts).toEqual(["summarize", "now"]);
  });

  it("posts a bound send whose request's account check is slow before a detached send made to its chat after the user left it", async () => {
    // The lookup the first send's binding makes answers only when the test lets it.
    let releaseLookup: () => void = () => {};
    let isNextLookupSlow = false;
    const provider: AuthProvider = {
      getToken: async () => "tok-u1",
      getUserId: async () => {
        if (isNextLookupSlow) {
          isNextLookupSlow = false;
          await new Promise<void>((resolve) => {
            releaseLookup = resolve;
          });
        }
        return "u1";
      },
      onAuthChange: () => () => {},
    };
    const first = openStream();
    responses.push(first);
    responses.push(
      fixedStream([frame({requestId: REQUEST_ID, started: true}), frame({done: true})])
    );
    const {result} = renderHook(() =>
      useGptConversation({authProvider: provider, baseUrl: BASE_URL, historyId: "h1"})
    );
    let firstSend: Promise<void> | undefined;
    let secondSend: Promise<void> | undefined;
    await act(async () => {
      isNextLookupSlow = true;
      const binding = result.current.bindSend();
      firstSend = result.current.send({binding, prompt: "P1"});
      // The user opens another chat, and a prompt typed in h1 goes there off screen.
      result.current.reset("h2");
      secondSend = result.current.sendDetached({historyId: "h1", prompt: "P2"});
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    releaseLookup();
    await waitFor(() => expect(calls.length).toBeGreaterThanOrEqual(1));
    expect(calls[0].body).toMatchObject({historyId: "h1", prompt: "P1"});
    first.handle?.push(
      frame({requestId: calls[0].headers["x-request-id"], started: true, streamId: "s1"})
    );
    first.handle?.push(frame({done: true}));
    first.handle?.close();
    await act(async () => {
      await Promise.all([firstSend, secondSend]);
    });
    expect(calls.map((call) => call.body?.prompt)).toEqual(["P1", "P2"]);
  });

  it("names a new chat's minted id at once, and posts there after the user left before the send went out", async () => {
    let releaseLookup: () => void = () => {};
    let isNextLookupSlow = false;
    const provider: AuthProvider = {
      getToken: async () => "tok-u1",
      getUserId: async () => {
        if (isNextLookupSlow) {
          isNextLookupSlow = false;
          await new Promise<void>((resolve) => {
            releaseLookup = resolve;
          });
        }
        return "u1";
      },
      onAuthChange: () => () => {},
    };
    responses.push(
      fixedStream([frame({requestId: REQUEST_ID, started: true}), frame({done: true})])
    );
    const {result} = renderHook(() =>
      useGptConversation({authProvider: provider, baseUrl: BASE_URL, historyId: undefined})
    );
    const named: string[] = [];
    let sending: Promise<void> | undefined;
    await act(async () => {
      isNextLookupSlow = true;
      const binding = result.current.bindSend();
      sending = result.current.send({
        binding,
        onChat: (historyId) => named.push(historyId),
        prompt: "first words",
      });
      // Named at once, while the request's account check still waits.
      expect(named).toHaveLength(1);
      result.current.reset("h2");
    });
    releaseLookup();
    await act(async () => {
      await sending;
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].body).toMatchObject({historyId: named[0], prompt: "first words"});
    expect(result.current.view?.messages ?? []).toEqual([]);
  });

  it("rejects a send bound before an account change without showing it, and lets a send made in the same tick go out", async () => {
    const auth = switchableAuth();
    responses.push(fixedStream([frame({text: "Second answer"}), frame({done: true})]));
    const {result} = renderHook(() =>
      useGptConversation({authProvider: auth.provider, baseUrl: BASE_URL, historyId: "h1"})
    );
    let binding: ReturnType<typeof result.current.bindSend> | undefined;
    await act(async () => {
      binding = result.current.bindSend();
    });
    await act(async () => {
      auth.switchTo("u2");
    });
    let refused: unknown;
    let next: Promise<void> | undefined;
    await act(async () => {
      result.current.reset("h2");
    });
    await act(async () => {
      void result.current.send({binding, prompt: "never sent"}).catch((caught: unknown) => {
        refused = caught;
      });
      next = result.current.send({prompt: "second"});
    });
    await act(async () => {
      await next;
    });
    // The refusal reaches its caller; the next account's chat never shows it.
    expect(refused).toBeInstanceOf(GptConversationError);
    expect(result.current.error).toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0].body).toMatchObject({historyId: "h2", prompt: "second"});
    expect(calls[0].headers.authorization).toBe("Bearer tok-u2");
    const prompts = (result.current.view?.messages ?? [])
      .filter((row) => row.type === "user")
      .map((row) => row.text);
    expect(prompts).toEqual(["second"]);
  });

  it("sends a Send now pressed while the prompt before it is still going out after it", async () => {
    const first = openStream();
    responses.push(first);
    responses.push(fixedStream([frame({text: "Only the total"}), frame({done: true})]));
    const {result} = renderConversation();
    await act(async () => {
      // Both sends start in one tick, before the first request has gone out.
      void result.current.send({prompt: "summarize"});
      void result.current.send({interrupt: true, prompt: "now"});
    });
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0].body).toMatchObject({prompt: "summarize"});
    expect(calls[0].signalAborted).toBe(false);
    // Send now posts only once the server confirmed the prompt before it.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(calls).toHaveLength(1);
    // The stopped turn's stream is read only until it shows the server has the send.
    expect(first.handle?.isCancelled()).toBe(false);
    first.handle?.push(
      frame({requestId: calls[0].headers["x-request-id"], started: true, streamId: "s1"})
    );
    await waitFor(() => expect(first.handle?.isCancelled()).toBe(true));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1].body).toMatchObject({interrupt: true, prompt: "now"});
    await waitFor(() => expect(result.current.isStreaming).toBe(false));
    const texts = (result.current.view?.messages ?? []).map((row) => row.text);
    expect(texts).toContain("Only the total");
  });

  it("still sends a prompt going out when the chat is reset, and keeps its reply off screen", async () => {
    const first = openStream();
    responses.push(first);
    const {result} = renderConversation();
    await act(async () => {
      void result.current.send({prompt: "left chat"});
      result.current.reset("h2");
    });
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0].signalAborted).toBe(false);
    expect(calls[0].body).toMatchObject({historyId: "h1", prompt: "left chat"});
    // The left chat's stream is read only until it shows the server has the send.
    first.handle?.push(
      frame({requestId: calls[0].headers["x-request-id"], started: true, streamId: "s1"})
    );
    first.handle?.push(frame({text: "Not shown"}));
    await waitFor(() => expect(first.handle?.isCancelled()).toBe(true));
    expect(calls).toHaveLength(1);
    expect(result.current.view).toBeUndefined();
    expect(result.current.isStreaming).toBe(false);
  });

  /** A response whose headers arrive, then whose body fails before its first frame. */
  const failedBody = (): FakeResponse => ({
    response: new Response(
      new ReadableStream<Uint8Array>({
        pull: (controller) => controller.error(new TypeError("network error")),
      }),
      {headers: {"content-type": "text/event-stream"}, status: 200}
    ),
  });

  const PRE_ACK_FAILURES: Array<[string, () => FakeResponse]> = [
    ["its body fails before any frame", failedBody],
    ["it closes cleanly before any frame", () => fixedStream([])],
    ["the server answers it with a 5xx", () => jsonResponse(503, {title: "Unavailable"})],
  ];

  const SEND_KINDS: Array<
    [string, (conversation: ReturnType<typeof useGptConversation>) => Promise<void>]
  > = [
    ["a prompt", (conversation) => conversation.send({prompt: "second"})],
    ["a Send now", (conversation) => conversation.send({interrupt: true, prompt: "second"})],
    ["an answer", (conversation) => conversation.answerAsk({action: "accept", toolCallId: "t1"})],
    [
      "a detached send",
      (conversation) => conversation.sendDetached({historyId: "h9", prompt: "elsewhere"}),
    ],
  ];

  const PRE_ACK_CASES = SEND_KINDS.flatMap(([kind, sendWith]) =>
    PRE_ACK_FAILURES.map(([failure, failed]) => [kind, failure, sendWith, failed] as const)
  );

  it.each(PRE_ACK_CASES)(
    "sends %s again under its request id when %s",
    async (_kind, _failure, sendWith, failed) => {
      responses.push(
        failed(),
        fixedStream([
          frame({historyId: "h1", requestId: REQUEST_ID, started: true, streamId: "s2"}),
          frame({text: "New reply"}),
          frame({done: true}),
        ])
      );
      const {result} = renderConversation();
      await openPendingAsk(result, "t1");

      let rejection: unknown;
      await act(async () => {
        await sendWith(result.current).catch((caught: unknown) => {
          rejection = caught;
        });
      });

      await waitFor(() => expect(result.current.isStreaming).toBe(false), {timeout: 4000});
      expect(rejection).toBeUndefined();
      expect(result.current.error).toBeUndefined();
      expect(calls.map((call) => call.method)).toEqual(["POST", "POST"]);
      expect(calls[1].headers["x-request-id"]).toBe(calls[0].headers["x-request-id"]);
      expect(calls[1].body).toEqual(calls[0].body);
    },
    8000
  );

  it.each(PRE_ACK_FAILURES)(
    "sends a new chat's first prompt again under its request id when %s, never following the minted chat's latest turn",
    async (_failure, failed) => {
      responses.push(
        failed(),
        fixedStream([
          frame({requestId: REQUEST_ID, started: true, streamId: "s1"}, 1),
          frame({text: "Hi"}, 2),
          frame({done: true}, 3),
        ])
      );
      const {result} = renderConversation(undefined);

      let rejection: unknown;
      await act(async () => {
        await result.current.send({prompt: "hello"}).catch((caught: unknown) => {
          rejection = caught;
        });
      });

      await waitFor(() => expect(result.current.isStreaming).toBe(false), {timeout: 4000});
      const mintedId = calls[0].body?.historyId;
      expect(String(mintedId)).toMatch(/^[0-9a-f]{24}$/);
      // Another tab may open the minted chat and start a turn there, so its stream proves nothing.
      expect(calls.map((call) => call.method)).toEqual(["POST", "POST"]);
      expect(calls.some((call) => call.url.includes("/stream"))).toBe(false);
      expect(calls[1].headers["x-request-id"]).toBe(calls[0].headers["x-request-id"]);
      expect(calls[1].body).toEqual(calls[0].body);
      expect(rejection).toBeUndefined();
      expect(result.current.error).toBeUndefined();
      expect(result.current.view?.messages.at(-1)?.text).toBe("Hi");
    },
    8000
  );

  it("sendDetached rejects with the read error once every retry's body fails", async () => {
    responses.push(failedBody(), failedBody(), failedBody(), failedBody(), failedBody());
    const {result} = renderConversation();

    let failure: unknown;
    await act(async () => {
      await result.current
        .sendDetached({historyId: "h9", prompt: "hi"})
        .catch((caught: unknown) => {
          failure = caught;
        });
    });

    expect(calls).toHaveLength(5);
    expect(new Set(calls.map((call) => call.headers["x-request-id"])).size).toBe(1);
    expect(failure).toBeInstanceOf(TypeError);
  }, 20000);

  it("sendDetached keeps an error frame before its started frame terminal", async () => {
    responses.push(fixedStream([frame({error: "The prompt is too long"})]));
    const {result} = renderConversation();

    let failure: unknown;
    await act(async () => {
      await result.current
        .sendDetached({historyId: "h9", prompt: "hi"})
        .catch((caught: unknown) => {
          failure = caught;
        });
    });

    expect(calls).toHaveLength(1);
    expect((failure as GptConversationError).message).toBe("The prompt is too long");
  });

  it("saves a tool result that follows the reply text before the reply, as the server stores it", async () => {
    responses.push(
      fixedStream([
        frame({text: "Deleting them now."}),
        frame({
          toolResult: {result: {deleted: 2}, toolCallId: "c1", toolName: "deleteCompletedTodos"},
        }),
        frame({done: true}),
      ])
    );
    const {result} = renderConversation();
    await act(async () => {
      await result.current.send({prompt: "clean up"});
    });
    // The server stores the turn's tool rows before its reply row.
    expect(result.current.view?.messages.map((row) => [row.type, row.text])).toEqual([
      ["user", "clean up"],
      ["tool-result", undefined],
      ["assistant", "Deleting them now."],
    ]);
  });

  it("takes the server's row order from its settled view over the legacy arrival order", async () => {
    const settled = [
      {text: "count", type: "user"},
      {args: {}, toolCallId: "c1", toolName: "todoStats", type: "tool-call"},
      {result: {count: 2}, toolCallId: "c1", toolName: "todoStats", type: "tool-result"},
      {status: "complete", text: "Checking", type: "assistant"},
    ];
    responses.push(
      fixedStream([
        frame({view: {messages: [{text: "count", type: "user"}], status: "busy"}}, 1),
        frame({text: "Checking"}),
        frame({toolCall: {args: {}, toolCallId: "c1", toolName: "todoStats"}}),
        frame({toolResult: {result: {count: 2}, toolCallId: "c1", toolName: "todoStats"}}),
        frame({view: {messages: settled, status: "idle"}}, 2),
        frame({done: true}, 2),
      ])
    );
    const {result} = renderConversation();
    await act(async () => {
      await result.current.send({prompt: "count"});
    });
    expect(result.current.view?.messages.map((row) => row.type)).toEqual([
      "user",
      "tool-call",
      "tool-result",
      "assistant",
    ]);
  });

  it("puts a tool result before the reply text its tool call opened", async () => {
    responses.push(
      fixedStream([
        frame({toolCall: {args: {}, toolCallId: "c1", toolName: "todoStats"}}),
        frame({toolResult: {result: {count: 2}, toolCallId: "c1", toolName: "todoStats"}}),
        frame({text: "You have 2."}),
        frame({done: true}),
      ])
    );
    const {result} = renderConversation();
    await act(async () => {
      await result.current.send({prompt: "count"});
    });
    expect(result.current.view?.messages.map((row) => row.type)).toEqual([
      "user",
      "tool-call",
      "tool-result",
      "assistant",
    ]);
  });

  it("keeps a reply's text and the tool rows around it in arrival order", async () => {
    const stream = openStream();
    responses.push(stream);
    const {result} = renderConversation();
    await act(async () => {
      void result.current.send({prompt: "count"});
    });
    await act(async () => {
      stream.handle?.push(frame({toolCall: {args: {}, toolCallId: "c0", toolName: "first"}}));
      stream.handle?.push(frame({text: "Checking"}));
      stream.handle?.push(frame({toolResult: {result: {}, toolCallId: "c0", toolName: "first"}}));
      stream.handle?.push(frame({toolCall: {args: {}, toolCallId: "c1", toolName: "todoStats"}}));
    });
    const liveRows = (): string[] =>
      (result.current.view ? streamingRows(result.current.view) : []).map(
        (row) => `${row.type}:${String(row.toolCallId ?? "")}`
      );
    await waitFor(() =>
      expect(liveRows()).toEqual(["tool-call:c0", "assistant:", "tool-result:c0", "tool-call:c1"])
    );
    await act(async () => {
      stream.handle?.push(frame({done: true}));
      stream.handle?.close();
    });
    await waitFor(() => expect(result.current.isStreaming).toBe(false));
    expect(
      result.current.view?.messages.map((row) => `${row.type}:${String(row.toolCallId ?? "")}`)
    ).toEqual(["user:", "tool-call:c0", "tool-result:c0", "tool-call:c1", "assistant:"]);
  });

  describe("a send not yet confirmed survives what happens while it waits to go out again", () => {
    /** The answer to a resend: its turn starts under the send's request id and replies. */
    const startedReply = (text: string): FakeResponse =>
      fixedStream([
        frame({historyId: "h1", requestId: REQUEST_ID, started: true, streamId: "s-new"}),
        frame({text}),
        frame({done: true}),
      ]);

    /** Sends "left behind", whose first request is lost, and waits until it backs off. */
    const sendIntoBackoff = async (
      result: {current: ReturnType<typeof useGptConversation>},
      send?: Promise<void>[]
    ): Promise<void> => {
      await act(async () => {
        const sending = result.current.send({prompt: "left behind"});
        send?.push(sending);
        void sending.catch(() => {});
      });
      await waitFor(() => expect(calls).toHaveLength(1));
      // The lost request settles, and the run waits out its first backoff.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    };

    const promptCalls = (): FetchCall[] =>
      calls.filter((call) => call.url === `${BASE_URL}/gpt/prompt`);

    it("sends it again under its request id after a chat switch, without touching the new chat", async () => {
      responses.push(lostRequest(), startedReply("Left reply"));
      const {result} = renderConversation();
      await sendIntoBackoff(result);

      await act(async () => {
        result.current.reset("h2");
      });

      await waitFor(() => expect(calls).toHaveLength(2), {timeout: 4000});
      expect(calls[1].method).toBe("POST");
      expect(calls[1].headers["x-request-id"]).toBe(calls[0].headers["x-request-id"]);
      expect(calls[1].body).toEqual(calls[0].body);
      expect(calls[1].body?.historyId).toBe("h1");
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      expect(result.current.view).toBeUndefined();
      expect(result.current.isStreaming).toBe(false);
      expect(result.current.error).toBeUndefined();
    }, 8000);

    it.each([
      ["a Send now", true],
      ["a second send", false],
    ])(
      "sends it again before %s that follows it",
      async (_kind, interrupt) => {
        responses.push(
          lostRequest(),
          startedReply("Left reply"),
          fixedStream([
            frame({historyId: "h1", requestId: REQUEST_ID, started: true, streamId: "s3"}),
            frame({text: "Next reply"}),
            frame({done: true}),
          ])
        );
        const {result} = renderConversation();
        await sendIntoBackoff(result);

        await act(async () => {
          void result.current.send({interrupt, prompt: "next"});
        });

        await waitFor(() => expect(calls).toHaveLength(3), {timeout: 4000});
        expect(calls.map((call) => call.body?.prompt)).toEqual([
          "left behind",
          "left behind",
          "next",
        ]);
        expect(calls[1].headers["x-request-id"]).toBe(calls[0].headers["x-request-id"]);
        expect(calls[2].headers["x-request-id"]).not.toBe(calls[0].headers["x-request-id"]);
        await waitFor(() => expect(result.current.isStreaming).toBe(false));
        expect(result.current.view?.messages.at(-1)).toMatchObject({text: "Next reply"});
      },
      8000
    );

    it("sends it again after stop, which stops the server's turn and not this send", async () => {
      responses.push(lostRequest(), jsonResponse(200), startedReply("Reply"));
      const {result} = renderConversation();
      await sendIntoBackoff(result);

      await act(async () => {
        await result.current.abort();
      });

      await waitFor(() => expect(promptCalls()).toHaveLength(2), {timeout: 4000});
      expect(calls[1].url).toBe(`${BASE_URL}/gpt/histories/h1/abort`);
      expect(promptCalls()[1].headers["x-request-id"]).toBe(calls[0].headers["x-request-id"]);
      await waitFor(() => expect(result.current.isStreaming).toBe(false));
      expect(result.current.view?.messages.at(-1)).toMatchObject({text: "Reply"});
    }, 8000);

    it("sends it again after the screen unmounts", async () => {
      responses.push(lostRequest(), startedReply("Reply"));
      const {result, unmount} = renderConversation();
      await sendIntoBackoff(result);

      unmount();

      await waitFor(() => expect(calls).toHaveLength(2), {timeout: 4000});
      expect(calls[1].headers["x-request-id"]).toBe(calls[0].headers["x-request-id"]);
      expect(calls[1].body).toEqual(calls[0].body);
    }, 8000);

    it("closes its stalled response when the screen unmounts before any frame, and delivers the send again under its request id", async () => {
      const stream = openStream();
      responses.push(stream, startedReply("Reply"));
      const {result, unmount} = renderHook(() =>
        // A deadline far past the test: only the unmount may close the read.
        useGptConversation({
          authProvider,
          baseUrl: BASE_URL,
          historyId: "h1",
          sendTimeoutMs: 60_000,
        })
      );
      let outcome: string | undefined;
      await act(async () => {
        result.current.send({prompt: "left behind"}).then(
          () => {
            outcome = "resolved";
          },
          (caught: unknown) => {
            outcome = `rejected: ${String(caught)}`;
          }
        );
      });
      await waitFor(() => expect(calls).toHaveLength(1));

      unmount();

      await waitFor(() => expect(stream.handle?.isCancelled()).toBe(true), {timeout: 500});
      expect(calls[0].signal?.aborted).toBe(false);
      await waitFor(() => expect(calls).toHaveLength(2), {timeout: 4000});
      expect(calls[1].headers["x-request-id"]).toBe(calls[0].headers["x-request-id"]);
      expect(calls[1].body).toEqual(calls[0].body);
      await waitFor(() => expect(outcome).toBe("resolved"));
    }, 8000);

    it("closes a let-go send's stalled response when the screen unmounts, and delivers the send again under its request id", async () => {
      const stream = openStream();
      responses.push(stream, startedReply("Reply"));
      const {result, unmount} = renderHook(() =>
        useGptConversation({
          authProvider,
          baseUrl: BASE_URL,
          historyId: "h1",
          sendTimeoutMs: 60_000,
        })
      );
      let outcome: string | undefined;
      await act(async () => {
        result.current.send({prompt: "left behind"}).then(
          () => {
            outcome = "resolved";
          },
          (caught: unknown) => {
            outcome = `rejected: ${String(caught)}`;
          }
        );
      });
      await waitFor(() => expect(calls).toHaveLength(1));
      // The user leaves the chat: the send's own response is still read for its answer.
      await act(async () => {
        result.current.reset("h2");
      });
      expect(stream.handle?.isCancelled()).toBe(false);

      unmount();

      await waitFor(() => expect(stream.handle?.isCancelled()).toBe(true), {timeout: 500});
      await waitFor(() => expect(calls).toHaveLength(2), {timeout: 4000});
      expect(calls[1].headers["x-request-id"]).toBe(calls[0].headers["x-request-id"]);
      await waitFor(() => expect(outcome).toBe("resolved"));
    }, 8000);

    it("sends it again when reconnect() follows the chat during its backoff", async () => {
      responses.push(lostRequest(), fixedStream([frame({done: true})]), startedReply("Reply"));
      const {result} = renderConversation();
      await sendIntoBackoff(result);

      await act(async () => {
        void result.current.reconnect();
      });

      await waitFor(() => expect(promptCalls()).toHaveLength(2), {timeout: 4000});
      expect(promptCalls()[1].headers["x-request-id"]).toBe(calls[0].headers["x-request-id"]);
      expect(promptCalls()[1].body).toEqual(calls[0].body);
    }, 8000);

    it("rejects the send when every try after a chat switch is lost", async () => {
      const sends: Promise<void>[] = [];
      const {result} = renderConversation();
      await sendIntoBackoff(result, sends);

      await act(async () => {
        result.current.reset("h2");
      });

      let failure: unknown;
      await act(async () => {
        await (sends[0] as Promise<void>).catch((caught: unknown) => {
          failure = caught;
        });
      });
      expect(failure).toBeInstanceOf(Error);
      expect(new Set(calls.map((call) => call.headers["x-request-id"])).size).toBe(1);
      expect(calls.length).toBeGreaterThan(2);
      expect(result.current.view).toBeUndefined();
    }, 20000);
  });

  describe("every frame goes through one reducer, whichever way it arrives", () => {
    const image = {mimeType: "image/png", url: "http://x/cat.png"};
    const file = {filename: "report.csv", mimeType: "text/csv", url: "http://x/report.csv"};
    const askRow = {
      args: {options: [{id: "pro", label: "Pro"}], prompt: "Which plan?"},
      ask: {kind: "choice", status: "pending"},
      toolCallId: "a1",
      toolName: "ask_choice",
      type: "tool-call",
    };
    const askFrame = {
      ask: {
        input: {options: [{id: "pro", label: "Pro"}], prompt: "Which plan?", select: "one"},
        kind: "choice",
        simple: {buttons: [{id: "pro", label: "Pro"}], title: "Which plan?"},
        toolCallId: "a1",
      },
      historyId: "h1",
    };

    it("shows the images and files of a reply in flight when the chat joins it late", async () => {
      const stream = openStream();
      responses.push(stream);
      const {result} = renderConversation();
      await act(async () => {
        void result.current.reconnect();
      });
      await act(async () => {
        stream.handle?.push(
          frame(
            {
              view: {
                historyId: "h1",
                messages: [{text: "draw", type: "user"}],
                queued: 0,
                status: "busy",
                streaming: {media: [{image}, {file}], text: "Here", toolCalls: []},
              },
            },
            4
          )
        );
      });
      await waitFor(() => expect(result.current.view?.streaming?.text).toBe("Here"));
      expect(result.current.view?.streaming?.parts).toEqual([
        {...image, type: "image"},
        {...file, type: "file"},
      ]);
    });

    it("keeps a finished turn's downloads from its idle view, live and on a late join", async () => {
      const kept = {
        file: {filename: "out.csv", id: "piece-1", mimeType: "text/csv", url: "data:text/csv,a"},
        toolCallId: "c1",
      };
      const finished = [
        {text: "export", type: "user"},
        {args: {}, toolCallId: "c1", toolName: "export", type: "tool-call"},
        {result: {ok: true}, toolCallId: "c1", toolName: "export", type: "tool-result"},
        {status: "complete", text: "Ready.", type: "assistant"},
      ];
      const idleView = {
        downloads: [kept],
        historyId: "h1",
        messages: finished,
        queued: 0,
        status: "idle",
      };
      const live = openStream();
      responses.push(live);
      const {result} = renderConversation();
      await act(async () => {
        void result.current.send({prompt: "export"});
      });
      await act(async () => {
        live.handle?.push(
          frame({historyId: "h1", requestId: REQUEST_ID, started: true, streamId: "s1"}, 1)
        );
        live.handle?.push(
          frame(
            {
              view: {
                historyId: "h1",
                messages: [finished[0]],
                queued: 0,
                status: "busy",
                streaming: {
                  media: [{file: kept.file, toolCallId: "c1"}],
                  text: "",
                  toolCalls: [{args: {}, result: {ok: true}, toolCallId: "c1", toolName: "export"}],
                },
              },
            },
            2
          )
        );
        live.handle?.push(frame({view: idleView}, 3));
        live.handle?.push(frame({done: true, historyId: "h1"}, 4));
        live.handle?.close();
      });
      await waitFor(() => expect(result.current.isStreaming).toBe(false));
      expect(result.current.view?.status).toBe("idle");
      // The view names the turn its stream followed, so a screen finds that turn's rows.
      expect(result.current.view?.downloads).toEqual([{...kept, streamId: "s1"}]);
      expect(result.current.view?.messages).toEqual(finished);

      // Another client opens the finished chat: its join view carries the same downloads.
      responses.push(fixedStream([frame({view: idleView}), frame({done: true, historyId: "h1"})]));
      const late = renderConversation();
      await act(async () => {
        await late.result.current.reconnect();
      });
      expect(late.result.current.view?.downloads).toEqual([kept]);
      expect(late.result.current.view?.messages).toEqual(finished);
    });

    it("keeps naming a finished turn's downloads by that turn while a later turn runs", async () => {
      const kept = {file: {filename: "out.csv", url: "data:text/csv,a"}, toolCallId: "c1"};
      const finished = [
        {text: "export", type: "user"},
        {args: {}, toolCallId: "c1", toolName: "export", type: "tool-call"},
        {result: {ok: true}, toolCallId: "c1", toolName: "export", type: "tool-result"},
        {status: "complete", streamId: "s1", text: "Ready.", type: "assistant"},
      ];
      const other = {file: {filename: "new.csv", url: "data:text/csv,b"}, toolCallId: "c9"};
      responses.push(
        fixedStream([
          frame({historyId: "h1", started: true, streamId: "s1"}, 1),
          frame(
            {view: {downloads: [kept], historyId: "h1", messages: finished, status: "idle"}},
            2
          ),
          frame({historyId: "h1", started: true, streamId: "s2"}, 3),
          frame(
            {
              view: {
                downloads: [kept, other],
                historyId: "h1",
                messages: [...finished, {text: "next", type: "user"}],
                status: "busy",
              },
            },
            4
          ),
          frame({done: true, historyId: "h1"}, 5),
        ])
      );
      const {result} = renderConversation();
      await act(async () => {
        await result.current.reconnect();
      });
      // The download the finished turn's view named keeps its turn; one the later turn's busy
      // view first shows names no turn, since the stream followed a turn that did not send it.
      expect(result.current.view?.downloads).toEqual([{...kept, streamId: "s1"}, other]);
    });

    it("keeps a streamed image once when a reconnect's view and replay both carry it", async () => {
      const first = openStream();
      const second = openStream();
      responses.push(first, second);
      const {result} = renderConversation();
      await act(async () => {
        void result.current.send({prompt: "draw"});
      });
      const busy = {historyId: "h1", messages: [{text: "draw", type: "user"}], queued: 0};
      await act(async () => {
        first.handle?.push(
          frame({historyId: "h1", requestId: REQUEST_ID, started: true, streamId: "s1"}, 1)
        );
        first.handle?.push(frame({view: {...busy, status: "busy"}}, 1));
        first.handle?.push(frame({image}, 2));
        first.handle?.close();
      });
      await waitFor(() => expect(calls).toHaveLength(2), {timeout: 4000});
      expect(calls[1].headers["last-event-id"]).toBe("2");
      await act(async () => {
        second.handle?.push(
          frame(
            {
              view: {
                ...busy,
                status: "busy",
                streaming: {media: [{image}], text: "A cat", toolCalls: []},
              },
            }
            // A reconnect's first view is unnumbered: it folds in the frames up to the cursor.
          )
        );
      });
      await waitFor(() => expect(result.current.view?.streaming?.text).toBe("A cat"));
      expect(result.current.view?.streaming?.parts).toEqual([{...image, type: "image"}]);
      await act(async () => {
        second.handle?.push(frame({image}, 2));
        second.handle?.push(frame({text: "!"}, 3));
      });
      await waitFor(() => expect(result.current.view?.streaming?.text).toBe("A cat!"));
      expect(result.current.view?.streaming?.parts).toEqual([{...image, type: "image"}]);
      second.handle?.close();
    }, 8000);

    it("keeps an ask's input and card when the view already marks its row", async () => {
      const stream = openStream();
      responses.push(stream);
      const {result} = renderConversation();
      await act(async () => {
        void result.current.send({prompt: "plan"});
      });
      await act(async () => {
        stream.handle?.push(
          frame(
            {
              view: {
                historyId: "h1",
                messages: [{text: "plan", type: "user"}, askRow],
                pendingAsk: {toolCallId: "a1"},
                queued: 0,
                status: "busy",
              },
            },
            3
          )
        );
        stream.handle?.push(frame(askFrame, 4));
      });
      await waitFor(() => expect(result.current.view?.pendingAsk?.input).toBeDefined());
      expect(result.current.view?.pendingAsk).toEqual({
        input: askFrame.ask.input,
        simple: askFrame.ask.simple,
        toolCallId: "a1",
      });
    });

    it("keeps an ask's input and card when its frame comes before a view that marks its row", async () => {
      responses.push(
        fixedStream([
          frame(askFrame, 3),
          frame(
            {
              view: {
                historyId: "h1",
                messages: [{text: "plan", type: "user"}, askRow],
                pendingAsk: {toolCallId: "a1"},
                queued: 0,
                status: "idle",
              },
            },
            4
          ),
          frame({done: true, pendingAsk: {toolCallId: "a1"}}, 4),
        ])
      );
      const {result} = renderConversation();
      await act(async () => {
        await result.current.reconnect();
      });
      expect(result.current.view?.pendingAsk).toEqual({
        input: askFrame.ask.input,
        simple: askFrame.ask.simple,
        toolCallId: "a1",
      });
      expect(result.current.view?.messages.filter((row) => row.toolCallId === "a1")).toHaveLength(
        1
      );
    });

    it("keeps the ask it already holds when a reconnect's view names that ask by id", async () => {
      responses.push(
        fixedStream([
          frame(
            {
              view: {
                historyId: "h1",
                messages: [{text: "plan", type: "user"}, askRow],
                pendingAsk: {toolCallId: "a1"},
                queued: 0,
                status: "idle",
              },
            },
            4
          ),
          frame({done: true, pendingAsk: {toolCallId: "a1"}}, 4),
        ])
      );
      const {result} = renderConversation();
      await act(async () => {
        result.current.reset("h1", {
          messages: [{text: "plan", type: "user"}, askRow],
          pendingAsk: {input: askFrame.ask.input, simple: askFrame.ask.simple, toolCallId: "a1"},
        });
      });
      await act(async () => {
        await result.current.reconnect();
      });
      expect(result.current.view?.pendingAsk).toEqual({
        input: askFrame.ask.input,
        simple: askFrame.ask.simple,
        toolCallId: "a1",
      });
    });

    it.each([
      ["an askResolved", {askResolved: {action: "cancel", toolCallId: "a1"}}],
      ["an interrupted", {interrupted: true}],
    ])("leaves the view to the server after a view when %s frame arrives", async (_kind, sent) => {
      const stream = openStream();
      responses.push(stream);
      const {result} = renderConversation();
      await act(async () => {
        void result.current.send({prompt: "plan"});
      });
      const shown = {
        historyId: "h1",
        messages: [{text: "plan", type: "user"}, askRow],
        pendingAsk: {toolCallId: "a1"},
        queued: 0,
        status: "busy",
        streaming: {text: "Thinking", toolCalls: []},
      };
      await act(async () => {
        stream.handle?.push(frame({view: shown}, 1));
        stream.handle?.push(frame(sent, 2));
        stream.handle?.push(frame({text: "!"}, 3));
      });
      await waitFor(() => expect(result.current.view?.streaming?.text).toBe("Thinking!"));
      expect(result.current.view?.messages).toEqual(shown.messages);
      expect(result.current.view?.pendingAsk).toEqual({toolCallId: "a1"});
    });

    it("keeps two calls and their results in the order they arrived", async () => {
      responses.push(
        fixedStream([
          frame({toolCall: {args: {}, toolCallId: "c1", toolName: "first"}}),
          frame({toolCall: {args: {}, toolCallId: "c2", toolName: "second"}}),
          frame({toolResult: {result: 1, toolCallId: "c1", toolName: "first"}}),
          frame({toolResult: {result: 2, toolCallId: "c2", toolName: "second"}}),
          frame({text: "Both done."}),
          frame({done: true}),
        ])
      );
      const {result} = renderConversation();
      await act(async () => {
        await result.current.send({prompt: "go"});
      });
      expect(
        result.current.view?.messages.map((row) => `${row.type}:${String(row.toolCallId ?? "")}`)
      ).toEqual([
        "user:",
        "tool-call:c1",
        "tool-call:c2",
        "tool-result:c1",
        "tool-result:c2",
        "assistant:",
      ]);
    });

    it.each([
      ["legacy frames", false],
      ["frames after a view", true],
    ])(
      "keeps the text before and after a tool as separate replies, live and finished, from %s",
      async (_path, hasView) => {
        const stream = openStream();
        responses.push(stream);
        const {result} = renderConversation();
        await act(async () => {
          void result.current.send({prompt: "count"});
        });
        await act(async () => {
          if (hasView) {
            stream.handle?.push(
              frame(
                {
                  view: {
                    historyId: "h1",
                    messages: [{text: "count", type: "user"}],
                    queued: 0,
                    status: "busy",
                  },
                },
                1
              )
            );
          }
          stream.handle?.push(frame({text: "Checking."}, 2));
          stream.handle?.push(
            frame({toolCall: {args: {}, toolCallId: "c1", toolName: "stats"}}, 3)
          );
          stream.handle?.push(
            frame({toolResult: {result: {count: 2}, toolCallId: "c1", toolName: "stats"}}, 4)
          );
          stream.handle?.push(frame({text: "You have 2."}, 5));
        });
        const shape = (rows: Array<Record<string, unknown>>): string[] =>
          rows.map((row) => `${row.type}:${String(row.toolCallId ?? row.text ?? "")}`);
        await waitFor(() =>
          expect(shape(result.current.view ? streamingRows(result.current.view) : [])).toEqual([
            "assistant:Checking.",
            "tool-call:c1",
            "tool-result:c1",
            "assistant:You have 2.",
          ])
        );
        if (hasView) {
          return;
        }
        await act(async () => {
          stream.handle?.push(frame({done: true}, 6));
          stream.handle?.close();
        });
        await waitFor(() => expect(result.current.isStreaming).toBe(false));
        // Finished, the rows match what the legacy engine stores: the turn's tool rows in the
        // order they ran, then one reply row holding all of its text.
        expect(shape(result.current.view?.messages ?? [])).toEqual([
          "user:count",
          "tool-call:c1",
          "tool-result:c1",
          "assistant:Checking.You have 2.",
        ]);
      }
    );

    it("rates the second reply row of a legacy text, tool, text turn at the index the server stores", async () => {
      // What `chatTurn` saves for this turn: tool rows as they ran, then one assistant row whose
      // text joins every step's text.
      const stored = [
        {status: "complete", text: "Earlier reply", type: "assistant"},
        {text: "count", type: "user"},
        {args: {}, toolCallId: "c1", toolName: "stats", type: "tool-call"},
        {result: {count: 2}, toolCallId: "c1", toolName: "stats", type: "tool-result"},
        {status: "complete", text: "Checking.You have 2.", type: "assistant"},
      ];
      responses.push(
        fixedStream([
          frame({historyId: "h1", requestId: REQUEST_ID, started: true, streamId: "s1"}),
          frame({text: "Checking."}),
          frame({toolCall: {args: {}, toolCallId: "c1", toolName: "stats"}}),
          frame({toolResult: {result: {count: 2}, toolCallId: "c1", toolName: "stats"}}),
          frame({text: "You have 2."}),
          frame({done: true, historyId: "h1"}),
        ])
      );
      const {result} = renderConversation();
      await act(async () => {
        result.current.reset("h1", {messages: [stored[0] as GptConversationMessage]});
      });
      await act(async () => {
        await result.current.send({prompt: "count"});
      });
      const messages = result.current.view?.messages ?? [];
      // The reply row the second text segment ends in is the one a rating names.
      const ratedIndex = messages.findIndex(
        (row) => row.type === "assistant" && String(row.text).includes("You have 2.")
      );
      expect(ratedIndex).toBe(4);
      expect(stored[ratedIndex]?.text).toBe("Checking.You have 2.");
      expect(messages.map((row) => [row.type, row.toolCallId, row.text])).toEqual(
        stored.map((row) => [row.type, row.toolCallId, row.text])
      );
    });
  });

  describe("a legacy reply finishes into the rows the server stores, for every end", () => {
    const CALL = frame({toolCall: {args: {}, toolCallId: "c1", toolName: "stats"}});
    const RESULT = frame({toolResult: {result: {count: 2}, toolCallId: "c1", toolName: "stats"}});
    const rowsOf = (messages: GptConversationMessage[] | undefined): unknown[] =>
      (messages ?? []).map((row) => [
        row.type,
        String(row.toolCallId ?? row.text ?? ""),
        row.status,
      ]);

    /** Sends "count" into a legacy stream of `frames`, then returns the finished rows. */
    const finishedRows = async (frames: string[]): Promise<unknown[]> => {
      responses.push(fixedStream(frames));
      const {result} = renderConversation();
      await act(async () => {
        await result.current.send({prompt: "count"});
      });
      await waitFor(() => expect(result.current.isStreaming).toBe(false));
      return rowsOf(result.current.view?.messages);
    };

    it("complete: the tool rows as they ran, then the reply", async () => {
      expect(
        await finishedRows([CALL, RESULT, frame({text: "You have 2."}), frame({done: true})])
      ).toEqual([
        ["user", "count", undefined],
        ["tool-call", "c1", undefined],
        ["tool-result", "c1", undefined],
        ["assistant", "You have 2.", "complete"],
      ]);
    });

    it.each([
      ["a file and no text", "", ["tool-result"]],
      ["a file and text", "Here it is.", ["assistant"]],
    ])(
      "complete: a reply with %s keeps the tool's download after done and the saved read",
      async (_label, text, holder) => {
        const FILE = {filename: "report.csv", mimeType: "text/csv", url: "https://f/r.csv"};
        responses.push(
          fixedStream([
            CALL,
            frame({file: FILE}),
            RESULT,
            ...(text ? [frame({text})] : []),
            frame({done: true}),
          ])
        );
        // The server stores the tool rows and the reply's text; never the tool's file.
        const stored: GptConversationMessage[] = [
          {text: "count", type: "user"},
          {args: {}, toolCallId: "c1", toolName: "stats", type: "tool-call"},
          {result: {count: 2}, toolCallId: "c1", toolName: "stats", type: "tool-result"},
          ...(text ? [{status: "complete", text, type: "assistant"}] : []),
        ];
        histories.push(jsonResponse(200, {data: {prompts: stored}}));
        const {result} = renderConversation();
        await act(async () => {
          await result.current.send({prompt: "count"});
        });
        await waitFor(() => expect(histories).toHaveLength(0));
        await waitFor(() => expect(result.current.isStreaming).toBe(false));
        const messages = result.current.view?.messages ?? [];
        // No reply row the server does not store: rows match the stored rows by index.
        expect(messages.map((row) => [row.type, row.toolCallId, row.text ?? ""])).toEqual(
          stored.map((row) => [row.type, row.toolCallId, row.text ?? ""])
        );
        const holders = messages.filter((row) =>
          (row.content as Array<{url?: string}> | undefined)?.some((part) => part.url === FILE.url)
        );
        expect(holders.map((row) => row.type)).toEqual(holder);
      }
    );

    it("complete: a different reply the server saved at the reply's index never takes the tool's download", async () => {
      const FILE = {filename: "report.csv", mimeType: "text/csv", url: "https://f/r.csv"};
      responses.push(
        fixedStream([
          CALL,
          frame({file: FILE}),
          RESULT,
          frame({text: "Here it is."}),
          frame({done: true}),
        ])
      );
      // The server saved another reply at that index (a turn that finished it anyway).
      histories.push(
        jsonResponse(200, {
          data: {
            prompts: [
              {text: "count", type: "user"},
              {args: {}, toolCallId: "c1", toolName: "stats", type: "tool-call"},
              {result: {count: 2}, toolCallId: "c1", toolName: "stats", type: "tool-result"},
              {status: "complete", text: "Another reply.", type: "assistant"},
            ],
          },
        })
      );
      const {result} = renderConversation();
      await act(async () => {
        await result.current.send({prompt: "count"});
      });
      await waitFor(() => expect(histories).toHaveLength(0));
      await waitFor(() => expect(result.current.isStreaming).toBe(false));
      const messages = result.current.view?.messages ?? [];
      expect(messages.at(-1)?.text).toBe("Another reply.");
      const holders = messages.filter((row) =>
        (row.content as Array<{url?: string}> | undefined)?.some((part) => part.url === FILE.url)
      );
      expect(holders).toEqual([]);
    });

    it("error after tools: the reply keeps its place as an error, before the tool rows", async () => {
      expect(
        await finishedRows([
          frame({text: "Checking."}),
          CALL,
          RESULT,
          frame({error: "The model is unavailable"}),
          frame({done: true}),
        ])
      ).toEqual([
        ["user", "count", undefined],
        ["assistant", "Checking.", "error"],
        ["tool-call", "c1", undefined],
        ["tool-result", "c1", undefined],
      ]);
    });

    it("error after tools with no text: only the tool rows", async () => {
      expect(
        await finishedRows([
          CALL,
          RESULT,
          frame({error: "The model is unavailable"}),
          frame({done: true}),
        ])
      ).toEqual([
        ["user", "count", undefined],
        ["tool-call", "c1", undefined],
        ["tool-result", "c1", undefined],
      ]);
    });

    it("a model error the turn finishes anyway: text after the error is a complete reply after the tools", async () => {
      expect(
        await finishedRows([
          CALL,
          RESULT,
          frame({error: "The model stopped"}),
          frame({text: "Partial."}),
          frame({done: true}),
        ])
      ).toEqual([
        ["user", "count", undefined],
        ["tool-call", "c1", undefined],
        ["tool-result", "c1", undefined],
        ["assistant", "Partial.", "complete"],
      ]);
    });

    it("interrupted after tools: a cancelled result for each unanswered call, then the reply", async () => {
      responses.push(
        fixedStream([
          CALL,
          RESULT,
          frame({toolCall: {args: {}, toolCallId: "c2", toolName: "slow"}}),
          frame({interrupted: true}),
          frame({done: true}),
        ])
      );
      const {result} = renderConversation();
      await act(async () => {
        await result.current.send({prompt: "count"});
      });
      await waitFor(() => expect(result.current.isStreaming).toBe(false));
      expect(rowsOf(result.current.view?.messages)).toEqual([
        ["user", "count", undefined],
        ["tool-call", "c1", undefined],
        ["tool-result", "c1", undefined],
        ["tool-call", "c2", undefined],
        ["tool-result", "c2", undefined],
        ["assistant", "", "interrupted"],
      ]);
      expect(result.current.view?.messages[4]?.result).toEqual({
        cancelled: true,
        reason: "interrupted",
      });
    });

    it("ask after tools: the tool rows, the reply, then the pending ask", async () => {
      expect(
        await finishedRows([
          CALL,
          RESULT,
          frame({text: "Pick one."}),
          frame({ask: {input: {prompt: "Which?"}, kind: "choice", toolCallId: "a1"}}),
          frame({done: true, pendingAsk: {toolCallId: "a1"}}),
        ])
      ).toEqual([
        ["user", "count", undefined],
        ["tool-call", "c1", undefined],
        ["tool-result", "c1", undefined],
        ["assistant", "Pick one.", "complete"],
        ["tool-call", "a1", undefined],
      ]);
    });

    it("error before any output on a prompt: no reply row", async () => {
      expect(
        await finishedRows([frame({error: "The model is unavailable"}), frame({done: true})])
      ).toEqual([["user", "count", undefined]]);
    });

    it("error before any output on an answer: the ask is pending again, with no result row", async () => {
      responses.push(
        fixedStream([
          frame({askResolved: {action: "accept", toolCallId: "a1"}}),
          frame({error: "The model is unavailable"}),
          frame({done: true, historyId: "h1", pendingAsk: {toolCallId: "a1"}}),
        ])
      );
      const {result} = renderConversation();
      await act(async () => {
        result.current.reset("h1", {
          messages: [
            {text: "count", type: "user"},
            {
              args: {},
              ask: {kind: "confirm", status: "pending"},
              toolCallId: "a1",
              toolName: "ask_confirm",
              type: "tool-call",
            },
          ],
          pendingAsk: {toolCallId: "a1"},
        });
      });
      await act(async () => {
        await result.current.answerAsk({action: "accept", toolCallId: "a1"});
      });
      await waitFor(() => expect(result.current.isStreaming).toBe(false));
      expect(rowsOf(result.current.view?.messages)).toEqual([
        ["user", "count", undefined],
        ["tool-call", "a1", undefined],
      ]);
      expect(result.current.view?.messages[1]?.ask).toEqual({kind: "confirm", status: "pending"});
      expect(result.current.view?.pendingAsk?.toolCallId).toBe("a1");
    });
  });

  describe("a legacy turn that ends takes the saved chat as its final rows", () => {
    const CALL = frame({toolCall: {args: {}, toolCallId: "c1", toolName: "stats"}});
    const RESULT = frame({toolResult: {result: {count: 2}, toolCallId: "c1", toolName: "stats"}});
    const savedChat = (prompts: object[], pendingAsk?: object): FakeResponse =>
      jsonResponse(200, {data: {...(pendingAsk ? {pendingAsk} : {}), prompts}});
    const shape = (rows: GptConversationMessage[] | undefined): unknown[] =>
      (rows ?? []).map((row) => [row.type, String(row.toolCallId ?? row.text ?? ""), row.status]);

    it("keeps its own rows when the saved chat's latest prompt is another tab's", async () => {
      responses.push(
        fixedStream([
          frame({historyId: "h1", requestId: REQUEST_ID, started: true, streamId: "s1"}),
          frame({text: "Mine"}),
          frame({done: true, historyId: "h1"}),
        ])
      );
      // Another tab sent a prompt after this one; its turn is the chat's latest.
      histories.push(
        savedChat([
          {text: "count", type: "user"},
          {status: "complete", streamId: "s1", text: "Mine", type: "assistant"},
          {text: "other", type: "user"},
          {status: "streaming", streamId: "s2", text: "<other>", type: "assistant"},
        ])
      );
      const {result} = renderConversation();
      await act(async () => {
        await result.current.send({prompt: "count"});
      });
      await waitFor(() => expect(histories).toHaveLength(0));
      expect(shape(result.current.view?.messages)).toEqual([
        ["user", "count", undefined],
        ["assistant", "Mine", "complete"],
      ]);
    });

    it("shows the reply text the server kept from a step that failed midway", async () => {
      // The server keeps the failed step's text, which it never streamed.
      const stored = [
        {text: "count", type: "user"},
        {status: "error", streamId: "s1", text: "Counting the", type: "assistant"},
        {args: {}, toolCallId: "c1", toolName: "stats", type: "tool-call"},
        {result: {count: 2}, toolCallId: "c1", toolName: "stats", type: "tool-result"},
      ];
      responses.push(
        fixedStream([
          frame({historyId: "h1", requestId: REQUEST_ID, started: true, streamId: "s1"}),
          CALL,
          RESULT,
          frame({error: "The model is unavailable"}),
          frame({done: true, historyId: "h1"}),
        ])
      );
      histories.push(savedChat(stored));
      const {result} = renderConversation();
      await act(async () => {
        await result.current.send({prompt: "count"});
      });
      expect(calls.at(-1)?.url).toBe(`${BASE_URL}/gpt/histories/h1`);
      expect(shape(result.current.view?.messages)).toEqual(shape(stored as never));
      expect(result.current.view?.messages[1]?.streamId).toBe("s1");
      expect(result.current.error?.message).toBe("The model is unavailable");
    });

    it("shows an extra ask the server stored as cancelled, and keeps the pending ask's card", async () => {
      const ask = {
        input: {prompt: "Which plan?"},
        kind: "choice",
        simple: {title: "Which plan?"},
        toolCallId: "a1",
      };
      const stored = [
        {text: "plan", type: "user"},
        {
          args: {},
          ask: {kind: "choice", status: "pending"},
          toolCallId: "a1",
          toolName: "ask_choice",
          type: "tool-call",
        },
        {
          args: {},
          ask: {kind: "confirm", status: "cancelled"},
          toolCallId: "a2",
          toolName: "ask_confirm",
          type: "tool-call",
        },
        {
          result: {action: "cancel"},
          toolCallId: "a2",
          toolName: "ask_confirm",
          type: "tool-result",
        },
      ];
      responses.push(
        fixedStream([
          frame({ask, historyId: "h1"}),
          frame({done: true, historyId: "h1", pendingAsk: {toolCallId: "a1"}}),
        ])
      );
      histories.push(savedChat(stored, {kind: "choice", toolCallId: "a1"}));
      const {result} = renderConversation();
      await act(async () => {
        await result.current.send({prompt: "plan"});
      });
      expect(shape(result.current.view?.messages)).toEqual(shape(stored as never));
      expect(result.current.view?.pendingAsk).toMatchObject({
        input: {prompt: "Which plan?"},
        kind: "choice",
        simple: {title: "Which plan?"},
        toolCallId: "a1",
      });
    });

    it("keeps the rows it built from the frames when the saved chat cannot be read", async () => {
      responses.push(
        fixedStream([
          frame({text: "Checking."}),
          CALL,
          RESULT,
          frame({error: "The model is unavailable"}),
          frame({done: true, historyId: "h1"}),
        ])
      );
      histories.push(jsonResponse(500, {title: "Unavailable"}));
      const {result} = renderConversation();
      await act(async () => {
        await result.current.send({prompt: "count"});
      });
      expect(calls.at(-1)?.url).toBe(`${BASE_URL}/gpt/histories/h1`);
      expect(shape(result.current.view?.messages)).toEqual([
        ["user", "count", undefined],
        ["assistant", "Checking.", "error"],
        ["tool-call", "c1", undefined],
        ["tool-result", "c1", undefined],
      ]);
    });
  });

  describe("a provider that uses a tool call id again in a later turn", () => {
    const EARLIER: GptConversationMessage[] = [
      {text: "first", type: "user"},
      {args: {}, toolCallId: "call_0", toolName: "stats", type: "tool-call"},
      {result: {count: 1}, toolCallId: "call_0", toolName: "stats", type: "tool-result"},
      {status: "complete", text: "One.", type: "assistant"},
    ];
    const shape = (rows: GptConversationMessage[]): string[] =>
      rows.map((row) => `${row.type}:${String(row.toolCallId ?? row.text ?? "")}`);

    it("keeps the new turn's call and result from legacy frames, live and finished", async () => {
      const stream = openStream();
      responses.push(stream);
      const {result} = renderConversation();
      await act(async () => {
        result.current.reset("h1", {messages: EARLIER});
      });
      await act(async () => {
        void result.current.send({prompt: "again"});
      });
      await act(async () => {
        stream.handle?.push(
          frame({toolCall: {args: {}, toolCallId: "call_0", toolName: "stats"}}, 1)
        );
        stream.handle?.push(
          frame({toolResult: {result: {count: 2}, toolCallId: "call_0", toolName: "stats"}}, 2)
        );
        // A replay of a frame this turn already applied (its event id) still shows once.
        stream.handle?.push(
          frame({toolCall: {args: {}, toolCallId: "call_0", toolName: "stats"}}, 1)
        );
      });
      await waitFor(() =>
        expect(shape(result.current.view ? streamingRows(result.current.view) : [])).toEqual([
          "tool-call:call_0",
          "tool-result:call_0",
        ])
      );
      await act(async () => {
        stream.handle?.push(frame({text: "Two."}));
        stream.handle?.push(frame({done: true}));
        stream.handle?.close();
      });
      await waitFor(() => expect(result.current.isStreaming).toBe(false));
      expect(shape(result.current.view?.messages ?? [])).toEqual([
        ...shape(EARLIER),
        "user:again",
        "tool-call:call_0",
        "tool-result:call_0",
        "assistant:Two.",
      ]);
    });

    const CALL_0 = {toolCall: {args: {}, toolCallId: "call_0", toolName: "stats"}};
    const resultOf = (count: number): object => ({
      toolResult: {result: {count}, toolCallId: "call_0", toolName: "stats"},
    });

    it("keeps a later step's call and result that reuse an id in the same turn", async () => {
      const stream = openStream();
      responses.push(stream);
      const {result} = renderConversation();
      await act(async () => {
        void result.current.send({prompt: "twice"});
      });
      await act(async () => {
        stream.handle?.push(frame(CALL_0));
        stream.handle?.push(frame(resultOf(1)));
        stream.handle?.push(frame(CALL_0));
        stream.handle?.push(frame(resultOf(2)));
      });
      await waitFor(() =>
        expect(shape(result.current.view ? streamingRows(result.current.view) : [])).toEqual([
          "tool-call:call_0",
          "tool-result:call_0",
          "tool-call:call_0",
          "tool-result:call_0",
        ])
      );
      await act(async () => {
        stream.handle?.push(frame({text: "Done."}));
        stream.handle?.push(frame({done: true}));
        stream.handle?.close();
      });
      await waitFor(() => expect(result.current.isStreaming).toBe(false));
      expect(result.current.view?.messages.map((row) => row.result)).toEqual([
        undefined,
        undefined,
        {count: 1},
        undefined,
        {count: 2},
        undefined,
      ]);
    });

    it("shows a call still waiting on its result once when its frame comes again", async () => {
      const stream = openStream();
      responses.push(stream);
      const {result} = renderConversation();
      await act(async () => {
        void result.current.send({prompt: "once"});
      });
      await act(async () => {
        stream.handle?.push(frame(CALL_0));
        stream.handle?.push(frame(CALL_0));
        stream.handle?.push(frame(resultOf(1)));
        stream.handle?.push(frame(resultOf(1)));
      });
      await waitFor(() =>
        expect(shape(result.current.view ? streamingRows(result.current.view) : [])).toEqual([
          "tool-call:call_0",
          "tool-result:call_0",
        ])
      );
      await act(async () => {
        stream.handle?.push(frame({done: true}));
        stream.handle?.close();
      });
      await waitFor(() => expect(result.current.isStreaming).toBe(false));
    });

    it("cancels a later step's call that reuses an id when the reply stops before its result", async () => {
      const stream = openStream();
      responses.push(stream);
      const {result} = renderConversation();
      await act(async () => {
        void result.current.send({prompt: "stop"});
      });
      await act(async () => {
        stream.handle?.push(frame(CALL_0));
        stream.handle?.push(frame(resultOf(1)));
        stream.handle?.push(frame(CALL_0));
        stream.handle?.push(frame({interrupted: true}));
        stream.handle?.push(frame({done: true}));
        stream.handle?.close();
      });
      await waitFor(() => expect(result.current.isStreaming).toBe(false));
      expect(
        result.current.view?.messages.map((row) => [row.type, row.toolCallId, row.result])
      ).toEqual([
        ["user", undefined, undefined],
        ["tool-call", "call_0", undefined],
        ["tool-result", "call_0", {count: 1}],
        ["tool-call", "call_0", undefined],
        ["tool-result", "call_0", {cancelled: true, reason: "interrupted"}],
        ["assistant", undefined, undefined],
      ]);
    });

    it("cancels a later step's reused call when Send now stops the reply", async () => {
      const first = openStream();
      const second = openStream();
      responses.push(first, second);
      const {result} = renderConversation();
      await act(async () => {
        void result.current.send({prompt: "stop"});
      });
      await act(async () => {
        first.handle?.push(frame(CALL_0));
        first.handle?.push(frame(resultOf(1)));
        first.handle?.push(frame(CALL_0));
      });
      await waitFor(() =>
        expect(result.current.view ? streamingRows(result.current.view) : []).toHaveLength(3)
      );
      await act(async () => {
        void result.current.send({interrupt: true, prompt: "now"});
      });
      expect(
        result.current.view?.messages.map((row) => [row.type, row.toolCallId, row.result])
      ).toEqual([
        ["user", undefined, undefined],
        ["tool-call", "call_0", undefined],
        ["tool-result", "call_0", {count: 1}],
        ["tool-call", "call_0", undefined],
        ["tool-result", "call_0", {cancelled: true, reason: "interrupted"}],
        ["assistant", undefined, undefined],
        ["user", undefined, undefined],
      ]);
      await act(async () => {
        second.handle?.push(frame({done: true}));
        second.handle?.close();
      });
      await waitFor(() => expect(result.current.isStreaming).toBe(false));
    });

    it("keeps a later step's reused call a view's saved rows already pair", async () => {
      const stream = openStream();
      responses.push(stream);
      const {result} = renderConversation();
      await act(async () => {
        void result.current.send({prompt: "again"});
      });
      await act(async () => {
        stream.handle?.push(
          frame(
            {
              view: {
                historyId: "h1",
                messages: [
                  {text: "again", type: "user"},
                  {args: {}, toolCallId: "call_0", toolName: "stats", type: "tool-call"},
                  {
                    result: {count: 1},
                    toolCallId: "call_0",
                    toolName: "stats",
                    type: "tool-result",
                  },
                ],
                queued: 0,
                status: "busy",
                streaming: {
                  text: "",
                  toolCalls: [
                    {args: {}, result: {count: 1}, toolCallId: "call_0", toolName: "stats"},
                    {args: {}, toolCallId: "call_0", toolName: "stats"},
                  ],
                },
              },
            },
            5
          )
        );
        // A replay of the view's own event, then the reused call's result.
        stream.handle?.push(frame(CALL_0, 5));
        stream.handle?.push(frame(resultOf(2), 6));
      });
      await waitFor(() =>
        expect(shape(result.current.view ? streamingRows(result.current.view) : [])).toEqual([
          "tool-call:call_0",
          "tool-result:call_0",
        ])
      );
      expect(
        (result.current.view ? streamingRows(result.current.view) : []).map((row) => row.result)
      ).toEqual([undefined, {count: 2}]);
      await act(async () => {
        stream.handle?.push(frame({done: true}, 7));
        stream.handle?.close();
      });
      await waitFor(() => expect(result.current.isStreaming).toBe(false));
    });

    it("keeps the new turn's call and result from frames after a server view", async () => {
      const stream = openStream();
      responses.push(stream);
      const {result} = renderConversation();
      await act(async () => {
        void result.current.send({prompt: "again"});
      });
      await act(async () => {
        stream.handle?.push(
          frame(
            {
              view: {
                historyId: "h1",
                messages: [...EARLIER, {text: "again", type: "user"}],
                queued: 0,
                status: "busy",
              },
            },
            1
          )
        );
        stream.handle?.push(
          frame({toolCall: {args: {}, toolCallId: "call_0", toolName: "stats"}}, 2)
        );
        stream.handle?.push(
          frame({toolResult: {result: {count: 2}, toolCallId: "call_0", toolName: "stats"}}, 3)
        );
      });
      await waitFor(() =>
        expect(shape(result.current.view ? streamingRows(result.current.view) : [])).toEqual([
          "tool-call:call_0",
          "tool-result:call_0",
        ])
      );
      // Finished, so no send of this test goes out again after it.
      await act(async () => {
        stream.handle?.push(frame({done: true}, 4));
        stream.handle?.close();
      });
      await waitFor(() => expect(result.current.isStreaming).toBe(false));
    });

    it("keeps a call that reuses an id from before an answered ask, in the answer's turn", async () => {
      const stream = openStream();
      responses.push(stream);
      const {result} = renderConversation();
      await act(async () => {
        result.current.reset("h1", {
          messages: [
            {text: "first", type: "user"},
            {args: {}, toolCallId: "call_0", toolName: "stats", type: "tool-call"},
            {result: {count: 1}, toolCallId: "call_0", toolName: "stats", type: "tool-result"},
            {
              args: {},
              ask: {kind: "confirm", status: "pending"},
              toolCallId: "a1",
              toolName: "ask_confirm",
              type: "tool-call",
            },
          ],
          pendingAsk: {toolCallId: "a1"},
        });
      });
      await act(async () => {
        void result.current.answerAsk({action: "accept", toolCallId: "a1"});
      });
      await act(async () => {
        stream.handle?.push(frame({askResolved: {action: "accept", toolCallId: "a1"}}));
        stream.handle?.push(frame({toolCall: {args: {}, toolCallId: "call_0", toolName: "stats"}}));
      });
      await waitFor(() =>
        expect(shape(result.current.view ? streamingRows(result.current.view) : [])).toEqual([
          "tool-call:call_0",
        ])
      );
      await act(async () => {
        stream.handle?.push(frame({done: true}));
        stream.handle?.close();
      });
      await waitFor(() => expect(result.current.isStreaming).toBe(false));
    });
  });

  describe("a send let go before the server confirmed it", () => {
    const failedBody = (): FakeResponse => ({
      response: new Response(
        new ReadableStream<Uint8Array>({
          pull: (controller) => controller.error(new TypeError("network error")),
        }),
        {headers: {"content-type": "text/event-stream"}, status: 200}
      ),
    });
    const started = (): FakeResponse =>
      fixedStream([
        frame({historyId: "h1", requestId: REQUEST_ID, started: true, streamId: "s"}),
        frame({done: true}),
      ]);
    const lostRequest = (): FakeResponse => ({
      get response(): Response {
        return Promise.reject(new TypeError("Network request failed")) as unknown as Response;
      },
    });

    /**
     * Answers only this test's prompts, each from its own queue, so a request that a run of an
     * earlier test still retrying makes cannot take this test's responses.
     */
    const answerByPrompt = (
      queues: Record<string, Array<FakeResponse | ((init?: RequestInit) => FakeResponse)>>
    ): void => {
      const fake = globalThis.fetch;
      globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        const next = queues[String(body?.prompt)]?.shift();
        if (!next) {
          throw new TypeError("Not a request of this test");
        }
        responses.unshift(typeof next === "function" ? next(init) : next);
        return fake(input as RequestInfo, init);
      }) as typeof fetch;
    };
    /** A request that never gets a response; like fetch, it rejects once its signal aborts. */
    const stalled = (init?: RequestInit): FakeResponse => ({
      get response(): Response {
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("The operation was aborted", "AbortError")),
            {once: true}
          );
        }) as unknown as Response;
      },
    });
    /** A response the test hands over when it chooses. */
    const heldResponse = (): {answer: (fake: FakeResponse) => void; fake: FakeResponse} => {
      let answer: (fake: FakeResponse) => void = () => {};
      const response = new Promise<Response>((resolve) => {
        answer = (fake): void => resolve(fake.response);
      });
      return {
        answer: (fake): void => answer(fake),
        fake: {
          get response(): Response {
            return response as unknown as Response;
          },
        },
      };
    };
    /** The prompts this test posted, in the order the server received them. */
    const posted = (...prompts: string[]): unknown[] =>
      calls
        .filter((call) => call.method === "POST" && prompts.includes(String(call.body?.prompt)))
        .map((call) => call.body?.prompt);
    const pause = async (): Promise<void> => {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    };

    it("holds a later send behind a let-go send whose response closes before its first frame", async () => {
      const firstBody = openStream();
      answerByPrompt({"let go a": [firstBody, started()], "let go b": [started()]});
      const {result} = renderConversation();
      await act(async () => {
        void result.current.send({prompt: "let go a"}).catch(() => {});
      });
      await waitFor(() => expect(posted("let go a")).toHaveLength(1));
      // The OK response is in, with no frame yet; the user leaves the chat.
      await act(async () => {
        result.current.reset("h2");
      });
      let second: Promise<void> | undefined;
      await act(async () => {
        second = result.current.sendDetached({historyId: "h1", prompt: "let go b"});
        void second.catch(() => {});
      });
      await pause();
      expect(posted("let go a", "let go b")).toEqual(["let go a"]);
      // Its body closes before any frame, so it goes out again; only then does the next send.
      await act(async () => {
        firstBody.handle?.close();
      });
      await act(async () => {
        await second;
      });
      expect(posted("let go a", "let go b")).toEqual(["let go a", "let go a", "let go b"]);
    }, 10000);

    it("holds a later send behind a handed-off send whose response arrives after the switch", async () => {
      const first = heldResponse();
      answerByPrompt({"hand off a": [first.fake, started()], "hand off b": [started()]});
      const {result} = renderConversation();
      await act(async () => {
        void result.current.send({prompt: "hand off a"}).catch(() => {});
      });
      await waitFor(() => expect(posted("hand off a")).toHaveLength(1));
      await act(async () => {
        result.current.reset("h2");
      });
      let second: Promise<void> | undefined;
      await act(async () => {
        second = result.current.sendDetached({historyId: "h1", prompt: "hand off b"});
        void second.catch(() => {});
      });
      await pause();
      expect(posted("hand off a", "hand off b")).toEqual(["hand off a"]);
      // The OK arrives once the run was let go, so the delivery reads it; its body fails.
      await act(async () => {
        first.answer(failedBody());
      });
      await act(async () => {
        await second;
      });
      expect(posted("hand off a", "hand off b")).toEqual([
        "hand off a",
        "hand off a",
        "hand off b",
      ]);
    }, 10000);

    it("holds a detached send behind the open chat's send whose body fails after an OK", async () => {
      answerByPrompt({"on screen a": [failedBody(), started()], "on screen b": [started()]});
      const {result} = renderConversation();
      await act(async () => {
        void result.current.send({prompt: "on screen a"}).catch(() => {});
      });
      await waitFor(() => expect(posted("on screen a")).toHaveLength(1));
      // The run stays on screen and backs off to send again; a send to the same chat waits.
      let second: Promise<void> | undefined;
      await act(async () => {
        second = result.current.sendDetached({historyId: "h1", prompt: "on screen b"});
        void second.catch(() => {});
      });
      await pause();
      expect(posted("on screen a", "on screen b")).toEqual(["on screen a"]);
      await act(async () => {
        await second;
      });
      expect(posted("on screen a", "on screen b")).toEqual([
        "on screen a",
        "on screen a",
        "on screen b",
      ]);
    }, 10000);

    it("gives up a stalled retry after the send timeout and sends it again", async () => {
      answerByPrompt({
        "stalled a": [lostRequest(), stalled, started()],
        "stalled b": [started()],
      });
      const {result} = renderHook(() =>
        useGptConversation({authProvider, baseUrl: BASE_URL, historyId: "h1", sendTimeoutMs: 200})
      );
      let first: Promise<void> | undefined;
      let second: Promise<void> | undefined;
      await act(async () => {
        first = result.current.sendDetached({historyId: "h1", prompt: "stalled a"});
        second = result.current.sendDetached({historyId: "h1", prompt: "stalled b"});
      });
      await act(async () => {
        await first;
        await second;
      });
      expect(posted("stalled a", "stalled b")).toEqual([
        "stalled a",
        "stalled a",
        "stalled a",
        "stalled b",
      ]);
    }, 10000);

    it("posts Send now as soon as the server acknowledges the prompt it queued", async () => {
      // The prompt waits behind a running turn: its response carries only `{queued}` until that
      // turn ends, which never happens in this test.
      const queuedBody = openStream();
      answerByPrompt({"queued a": [queuedBody], "send now b": [started()]});
      const {result} = renderConversation();
      await act(async () => {
        void result.current.send({prompt: "queued a"}).catch(() => {});
      });
      await waitFor(() => expect(posted("queued a")).toHaveLength(1));
      await act(async () => {
        queuedBody.handle?.push(frame({historyId: "h1", queued: true, requestId: REQUEST_ID}));
      });
      await act(async () => {
        void result.current.send({interrupt: true, prompt: "send now b"}).catch(() => {});
      });
      await waitFor(() =>
        expect(posted("queued a", "send now b")).toEqual(["queued a", "send now b"])
      );
      expect(calls.find((call) => call.body?.prompt === "send now b")?.body?.interrupt).toBe(true);
    }, 10000);

    it("lets the chat's next send go once a detached prompt is acknowledged as queued", async () => {
      const queuedBody = openStream();
      answerByPrompt({"detached queued a": [queuedBody], "detached queued b": [started()]});
      const {result} = renderConversation();
      let first: Promise<void> | undefined;
      let second: Promise<void> | undefined;
      await act(async () => {
        first = result.current.sendDetached({historyId: "h1", prompt: "detached queued a"});
        second = result.current.sendDetached({historyId: "h1", prompt: "detached queued b"});
      });
      await waitFor(() => expect(posted("detached queued a")).toHaveLength(1));
      await pause();
      expect(posted("detached queued a", "detached queued b")).toEqual(["detached queued a"]);
      await act(async () => {
        queuedBody.handle?.push(frame({historyId: "h1", queued: true, requestId: REQUEST_ID}));
      });
      await act(async () => {
        await first;
        await second;
      });
      expect(posted("detached queued a", "detached queued b")).toEqual([
        "detached queued a",
        "detached queued b",
      ]);
    }, 10000);

    it("keeps holding the chat when a `{queued}` frame names another request", async () => {
      const queuedBody = openStream();
      answerByPrompt({
        "foreign queued a": [queuedBody, started()],
        "foreign queued b": [started()],
      });
      const {result} = renderConversation();
      await act(async () => {
        void result.current.send({prompt: "foreign queued a"}).catch(() => {});
      });
      await waitFor(() => expect(posted("foreign queued a")).toHaveLength(1));
      let second: Promise<void> | undefined;
      await act(async () => {
        queuedBody.handle?.push(frame({historyId: "h1", queued: true, requestId: "someone-else"}));
        second = result.current.sendDetached({historyId: "h1", prompt: "foreign queued b"});
      });
      await pause();
      expect(posted("foreign queued a", "foreign queued b")).toEqual(["foreign queued a"]);
      // Not this send's acknowledgement: it goes out again, and only then does the next send.
      await act(async () => {
        await second;
      });
      expect(posted("foreign queued a", "foreign queued b")).toEqual([
        "foreign queued a",
        "foreign queued a",
        "foreign queued b",
      ]);
    }, 10000);

    it("gives up a send whose OK response stalls before its first frame, then sends it again", async () => {
      // The headers arrive, then nothing: no `{started}`, `{queued}` or `{resumed}` frame.
      const stalledBody = openStream();
      answerByPrompt({
        "stalled body a": [stalledBody, started()],
        "stalled body b": [started()],
      });
      const {result} = renderHook(() =>
        useGptConversation({authProvider, baseUrl: BASE_URL, historyId: "h1", sendTimeoutMs: 200})
      );
      await act(async () => {
        void result.current.send({prompt: "stalled body a"}).catch(() => {});
      });
      await waitFor(() => expect(posted("stalled body a")).toHaveLength(1));
      let second: Promise<void> | undefined;
      await act(async () => {
        second = result.current.sendDetached({historyId: "h1", prompt: "stalled body b"});
      });
      await act(async () => {
        await second;
      });
      expect(posted("stalled body a", "stalled body b")).toEqual([
        "stalled body a",
        "stalled body a",
        "stalled body b",
      ]);
      // The same request id, so the server runs the prompt once.
      const ids = calls
        .filter((call) => call.body?.prompt === "stalled body a")
        .map((call) => call.headers["x-request-id"]);
      expect(new Set(ids).size).toBe(1);
      expect(stalledBody.handle?.isCancelled()).toBe(true);
      await waitFor(() => expect(result.current.isStreaming).toBe(false));
      expect(result.current.error).toBeUndefined();
    }, 10000);

    it("gives up a detached send whose OK response stalls before its first frame", async () => {
      const stalledBody = openStream();
      answerByPrompt({
        "stalled detached a": [stalledBody, started()],
        "stalled detached b": [started()],
      });
      const {result} = renderHook(() =>
        useGptConversation({authProvider, baseUrl: BASE_URL, historyId: "h1", sendTimeoutMs: 200})
      );
      let first: Promise<void> | undefined;
      let second: Promise<void> | undefined;
      await act(async () => {
        first = result.current.sendDetached({historyId: "h1", prompt: "stalled detached a"});
        second = result.current.sendDetached({historyId: "h1", prompt: "stalled detached b"});
      });
      await act(async () => {
        await first;
        await second;
      });
      expect(posted("stalled detached a", "stalled detached b")).toEqual([
        "stalled detached a",
        "stalled detached a",
        "stalled detached b",
      ]);
      expect(stalledBody.handle?.isCancelled()).toBe(true);
    }, 10000);

    it("fails a send visibly and releases its chat after its last stalled try", async () => {
      const bodies = Array.from({length: 6}, () => openStream());
      answerByPrompt({"always stalled a": [...bodies], "always stalled b": [started()]});
      const {result} = renderHook(() =>
        useGptConversation({authProvider, baseUrl: BASE_URL, historyId: "h1", sendTimeoutMs: 100})
      );
      await act(async () => {
        void result.current.send({prompt: "always stalled a"}).catch(() => {});
      });
      let second: Promise<void> | undefined;
      await act(async () => {
        second = result.current.sendDetached({historyId: "h1", prompt: "always stalled b"});
      });
      await act(async () => {
        await second;
      });
      expect(posted("always stalled a")).toHaveLength(6);
      expect(posted("always stalled a", "always stalled b").at(-1)).toBe("always stalled b");
      await waitFor(() => expect(result.current.isStreaming).toBe(false));
      expect(result.current.error).toBeInstanceOf(GptConversationError);
      expect(result.current.error?.message).toBe("The server did not start the message in time");
    }, 25000);

    it("gives a send with inline attachments time to upload before its try times out", async () => {
      // The server answers after 600 ms, three times the bare timeout: the upload of a 32 kB body
      // is still within its allowance, so the send goes out once.
      const slowAnswer = (init?: RequestInit): FakeResponse => {
        const requestId = new Headers(init?.headers).get("x-request-id") ?? "";
        return {
          get response(): Response {
            return new Promise<Response>((resolve) => {
              setTimeout(() => resolve(withRequestId(started().response, requestId)), 600);
            }) as unknown as Response;
          },
        };
      };
      answerByPrompt({"upload a": [slowAnswer, started()]});
      const {result} = renderHook(() =>
        useGptConversation({authProvider, baseUrl: BASE_URL, historyId: "h1", sendTimeoutMs: 200})
      );
      await act(async () => {
        await result.current.sendDetached({
          attachments: [{data: `data:image/png;base64,${"A".repeat(32_000)}`, type: "image"}],
          historyId: "h1",
          prompt: "upload a",
        });
      });
      expect(posted("upload a")).toEqual(["upload a"]);
    }, 10000);

    it("tries a new chat's stalled resend again, and then sends the chat's next prompt", async () => {
      let mintedId: string | undefined;
      const fake = globalThis.fetch;
      globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        if (body?.prompt === "new chat a") {
          mintedId = body.historyId;
        }
        return fake(input as RequestInfo, init);
      }) as typeof fetch;
      answerByPrompt({
        "new chat a": [lostRequest(), stalled, started()],
        "new chat b": [started()],
      });
      const {result} = renderHook(() =>
        useGptConversation({
          authProvider,
          baseUrl: BASE_URL,
          historyId: undefined,
          sendTimeoutMs: 200,
        })
      );
      await act(async () => {
        void result.current.send({prompt: "new chat a"}).catch(() => {});
      });
      await waitFor(() => expect(mintedId).toBeDefined());
      let second: Promise<void> | undefined;
      await act(async () => {
        second = result.current.sendDetached({historyId: mintedId, prompt: "new chat b"});
      });
      await act(async () => {
        await second;
      });
      expect(calls.some((call) => call.url.includes("/stream"))).toBe(false);
      expect(posted("new chat a", "new chat b")).toEqual([
        "new chat a",
        "new chat a",
        "new chat a",
        "new chat b",
      ]);
      await waitFor(() => expect(result.current.isStreaming).toBe(false));
      expect(result.current.error).toBeUndefined();
    }, 10000);

    it("holds a later send to its chat until its first frame, past a body that fails after an OK", async () => {
      answerByPrompt({
        "held first": [failedBody(), failedBody(), started()],
        "held second": [started()],
      });
      const {result} = renderConversation();
      await act(async () => {
        void result.current.send({prompt: "held first"}).catch(() => {});
      });
      await waitFor(() => expect(calls).toHaveLength(1));
      // The first body fails before any frame; the run backs off, then the user leaves the chat.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      await act(async () => {
        result.current.reset("h2");
      });
      // Off screen, the send goes out again: the server answers OK, then the body fails too.
      await waitFor(() => expect(calls).toHaveLength(2));
      let second: Promise<void> | undefined;
      await act(async () => {
        second = result.current.sendDetached({historyId: "h1", prompt: "held second"});
      });
      await act(async () => {
        await second;
      });
      expect(calls.map((call) => call.body?.prompt)).toEqual([
        "held first",
        "held first",
        "held first",
        "held second",
      ]);
    }, 10000);

    it("shows a failure once, in the chat, when the user came back to it", async () => {
      answerByPrompt({
        "held first": [lostRequest(), lostRequest(), jsonResponse(400, {title: "Too long"})],
      });
      const {result} = renderConversation();
      let sending: Promise<void> | undefined;
      await act(async () => {
        sending = result.current.send({prompt: "held first"});
        void sending.catch(() => {});
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      await act(async () => {
        result.current.reset("h2");
      });
      await act(async () => {
        result.current.reset("h1");
      });
      let failure: unknown;
      await act(async () => {
        await sending?.catch((caught: unknown) => {
          failure = caught;
        });
      });
      expect(result.current.error).toBe(failure as Error);
      expect(isShownInChat(failure)).toBe(true);
    }, 10000);

    it("leaves a failure to the caller when the user is on another chat", async () => {
      answerByPrompt({
        "held first": [lostRequest(), lostRequest(), jsonResponse(400, {title: "Too long"})],
      });
      const {result} = renderConversation();
      let sending: Promise<void> | undefined;
      await act(async () => {
        sending = result.current.send({prompt: "held first"});
        void sending.catch(() => {});
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      await act(async () => {
        result.current.reset("h2");
      });
      let failure: unknown;
      await act(async () => {
        await sending?.catch((caught: unknown) => {
          failure = caught;
        });
      });
      expect(failure).toBeInstanceOf(GptConversationError);
      expect(result.current.error).toBeUndefined();
      expect(isShownInChat(failure)).toBe(false);
    }, 10000);
  });
  describe("review round 16", () => {
    beforeEach(() => {
      gptConversationTestHooks.backoffScale = 0.01;
    });
    afterEach(() => {
      gptConversationTestHooks.backoffScale = 1;
    });

    const renderFast = (historyId = "h1") =>
      renderHook(
        ({id}: {id: string}) =>
          useGptConversation({authProvider, baseUrl: BASE_URL, historyId: id, sendTimeoutMs: 250}),
        {initialProps: {id: historyId}}
      );

    it("retries a reconnect whose stream opens and sends no frame, then lets it go", async () => {
      for (let index = 0; index < 6; index += 1) {
        responses.push(openStream());
      }
      const {result} = renderFast();

      await act(async () => {
        void result.current.reconnect();
      });

      await waitFor(() => expect(result.current.isStreaming).toBe(false), {timeout: 6000});
      expect(calls).toHaveLength(6);
      expect(result.current.error?.message).toBe("Lost connection to the chat stream");
    });

    it("drops numbered frames at or before its cursor, so replays neither repeat text nor rewind", async () => {
      const second = openStream();
      responses.push(
        fixedStream([frame({text: "Hel"}, 2), frame({text: "lo"}, 3)]),
        second,
        fixedStream([frame({text: "!"}, 4), frame({done: true}, 5)])
      );
      const {result} = renderFast();

      await act(async () => {
        void result.current.reconnect();
      });
      await waitFor(() => expect(calls).toHaveLength(2), {timeout: 2000});
      expect(calls[1].headers["last-event-id"]).toBe("3");
      await act(async () => {
        second.handle?.push(frame({text: "lo"}, 3));
        second.handle?.push(frame({text: "Hel"}, 2));
        second.handle?.close();
      });
      await waitFor(() => expect(calls).toHaveLength(3), {timeout: 2000});
      // The replay made no progress and moved no cursor.
      expect(calls[2].headers["last-event-id"]).toBe("3");
      await waitFor(() => expect(result.current.isStreaming).toBe(false), {timeout: 2000});
      const text = result.current.view?.messages
        .filter((row) => row.type === "assistant")
        .map((row) => row.text)
        .join("");
      expect(text).toBe("Hello!");
    });

    it("ends a stream on a {done} the server resends under the client's own cursor", async () => {
      responses.push(
        fixedStream([frame({text: "Hi"}, 4)]),
        fixedStream([frame({done: true, historyId: "h1"}, 4)])
      );
      const {result} = renderFast();

      await act(async () => {
        void result.current.reconnect();
      });

      await waitFor(() => expect(result.current.isStreaming).toBe(false), {timeout: 2000});
      expect(calls).toHaveLength(2);
      expect(result.current.error).toBeUndefined();
    });

    it("posts another chat's send at once while this chat's sends wait on an acknowledgement", async () => {
      const fake = globalThis.fetch;
      // Chat h1's sends hang (each try times out and goes out again); chat h2's answers at once.
      globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        if (body?.historyId === "h1") {
          calls.push({
            body,
            headers: {},
            method: "POST",
            signalAborted: false,
            url: String(input),
          });
          return new Promise<Response>(() => {});
        }
        responses.push(
          fixedStream([
            frame({historyId: "h2", requestId: REQUEST_ID, started: true}, 1),
            frame({done: true}, 2),
          ])
        );
        return fake(input as RequestInfo, init);
      }) as typeof fetch;
      const {rerender, result} = renderFast();
      await act(async () => {
        void result.current.send({prompt: "a first"}).catch(() => {});
      });
      await act(async () => {
        void result.current.send({prompt: "a second"}).catch(() => {});
      });

      rerender({id: "h2"});
      const sentAt = performance.now();
      await act(async () => {
        void result.current.send({prompt: "b only"}).catch(() => {});
      });

      await waitFor(() => expect(calls.some((call) => call.body?.prompt === "b only")).toBe(true), {
        timeout: 1000,
      });
      const posted = calls.find((call) => call.body?.prompt === "b only");
      expect(performance.now() - sentAt).toBeLessThan(500);
      expect(posted?.body?.historyId).toBe("h2");
    });

    it("drops a stop's late failure once its chat is no longer open", async () => {
      let failAbort: () => void = () => {};
      responses.push({
        response: new Promise<Response>((_resolve, reject) => {
          failAbort = () => reject(new TypeError("network error"));
        }) as unknown as Response,
      });
      const {rerender, result} = renderFast();
      await act(async () => {
        void result.current.abort();
      });
      expect(calls[0].url).toBe(`${BASE_URL}/gpt/histories/h1/abort`);

      rerender({id: "h2"});
      await act(async () => {
        failAbort();
        await new Promise((resolve) => setTimeout(resolve, 20));
      });

      expect(result.current.error).toBeUndefined();
    });

    it("still shows a stop's failure while its chat is open", async () => {
      responses.push(jsonResponse(500));
      const {result} = renderFast();

      await act(async () => {
        await result.current.abort();
      });

      expect(result.current.error?.message).toBe("Abort failed (500)");
    });

    it("keeps a reply whose resumes ran out in flight, never among the saved rows", async () => {
      responses.push(fixedStream([frame({text: "Part"}, 1)]));
      // Spares for tries a loaded machine times out before their headers.
      for (let index = 0; index < 10; index += 1) {
        responses.push(fixedStream([]));
      }
      const {result} = renderFast();
      await act(async () => {
        result.current.reset("h1", {messages: [{text: "hi", type: "user"}]});
      });

      await act(async () => {
        void result.current.reconnect();
      });

      await waitFor(() => expect(result.current.isStreaming).toBe(false), {timeout: 4000});
      expect(result.current.error).toBeDefined();
      const view = result.current.view;
      expect(view?.messages).toEqual([{text: "hi", type: "user"}]);
      expect(view ? streamingRows(view).map((row) => row.text) : []).toEqual(["Part"]);
    });

    it("keeps a reply an {error} finished past the saved rows until a view confirms it", async () => {
      responses.push(
        fixedStream([
          frame(
            {view: {historyId: "h1", messages: [{text: "hi", type: "user"}], status: "busy"}},
            1
          ),
          frame({text: "Half"}, 2),
          frame({error: "The model is unavailable"}, 3),
        ])
      );
      for (let index = 0; index < 10; index += 1) {
        responses.push(fixedStream([]));
      }
      const {result} = renderFast();

      await act(async () => {
        void result.current.reconnect();
      });

      await waitFor(() => expect(result.current.isStreaming).toBe(false), {timeout: 4000});
      expect(result.current.view?.messages.map((row) => row.text)).toEqual(["hi", "Half"]);
      expect(result.current.view?.savedCount).toBe(1);
    });

    it("keeps a reply Send now stopped past the saved rows", async () => {
      responses.push({response: new Promise<Response>(() => {}) as unknown as Response});
      const {result} = renderFast();
      await act(async () => {
        result.current.reset("h1", {messages: [{text: "hi", type: "user"}]});
      });
      await act(async () => {
        void result.current.send({prompt: "first"}).catch(() => {});
      });

      await act(async () => {
        void result.current.send({interrupt: true, prompt: "now"}).catch(() => {});
      });

      expect(result.current.view?.savedCount).toBe(1);
      expect(result.current.view?.messages.length).toBeGreaterThan(1);
    });

    it("counts a legacy turn's rows saved once its {done} arrives", async () => {
      responses.push(fixedStream([frame({text: "Hi there"}), frame({done: true})]));
      const {result} = renderFast();
      await act(async () => {
        result.current.reset("h1", {messages: [{text: "hi", type: "user"}]});
      });

      await act(async () => {
        await result.current.reconnect();
      });

      expect(result.current.view?.messages.map((row) => row.text)).toEqual(["hi", "Hi there"]);
      expect(result.current.view?.savedCount).toBe(2);
    });

    it("refuses an answer when no ask is pending, before sending anything", async () => {
      const {result} = renderFast();
      await act(async () => {
        result.current.reset("h1", {messages: [{text: "hi", type: "user"}]});
      });

      let failure: unknown;
      await act(async () => {
        await result.current
          .answerAsk({action: "accept", historyId: "h1", toolCallId: "a1"})
          .catch((caught: unknown) => {
            failure = caught;
          });
      });

      expect(failure).toBeInstanceOf(GptConversationError);
      expect(calls).toHaveLength(0);
      expect(result.current.isPendingAsk({historyId: "h1", toolCallId: "a1"})).toBe(false);
    });

    it("refuses an answer to an earlier occurrence of the pending ask's call id in its turn", async () => {
      const {result} = renderFast();
      const ask = (status: string): GptConversationMessage => ({
        args: {},
        ask: {kind: "confirm", status},
        toolCallId: "a1",
        toolName: "ask_confirm",
        type: "tool-call",
      });
      await act(async () => {
        result.current.reset("h1", {
          messages: [
            {text: "hi", type: "user"},
            {args: {}, toolCallId: "a1", toolName: "lookup", type: "tool-call"},
            {result: {}, toolCallId: "a1", toolName: "lookup", type: "tool-result"},
            ask("pending"),
          ],
          pendingAsk: {toolCallId: "a1", turnTaskId: "t1"},
        });
      });

      expect(
        result.current.isPendingAsk({
          historyId: "h1",
          occurrence: 1,
          toolCallId: "a1",
          turnTaskId: "t1",
        })
      ).toBe(false);
      expect(
        result.current.isPendingAsk({
          historyId: "h1",
          occurrence: 2,
          toolCallId: "a1",
          turnTaskId: "t1",
        })
      ).toBe(true);
      let failure: unknown;
      await act(async () => {
        await result.current
          .answerAsk({
            action: "accept",
            historyId: "h1",
            occurrence: 1,
            toolCallId: "a1",
            turnTaskId: "t1",
          })
          .catch((caught: unknown) => {
            failure = caught;
          });
      });
      expect(failure).toBeInstanceOf(GptConversationError);
      expect(calls).toHaveLength(0);
    });

    it("sends the pending ask's answer without its occurrence in the body", async () => {
      responses.push(fixedStream([frame({done: true})]));
      const {result} = renderFast();
      await openPendingAsk(result, "a1");

      await act(async () => {
        await result.current.answerAsk({
          action: "accept",
          historyId: "h1",
          occurrence: 1,
          toolCallId: "a1",
        });
      });

      expect(calls[0].body?.askResponse).toEqual({action: "accept", toolCallId: "a1"});
    });

    it("leaves the transcript alone when a resolution names no pending ask", async () => {
      responses.push(
        fixedStream([
          frame({askResolved: {action: "accept", toolCallId: "a1"}}),
          frame({done: true}),
        ])
      );
      const {result} = renderFast();
      const messages: GptConversationMessage[] = [
        {text: "hi", type: "user"},
        {args: {}, toolCallId: "a1", toolName: "lookup", type: "tool-call"},
        {result: {}, toolCallId: "a1", toolName: "lookup", type: "tool-result"},
      ];
      await act(async () => {
        result.current.reset("h1", {messages});
      });

      await act(async () => {
        await result.current.reconnect();
      });

      expect(result.current.view?.messages).toEqual(messages);
    });

    it("leaves the pending ask alone when a resolution names another turn's ask", async () => {
      responses.push(
        fixedStream([
          frame({askResolved: {action: "accept", toolCallId: "a1", turnTaskId: "t0"}}),
          frame({done: true}),
        ])
      );
      const {result} = renderFast();
      await openPendingAsk(result, "a1");
      await act(async () => {
        result.current.reset("h1", {
          messages: result.current.view?.messages ?? [],
          pendingAsk: {toolCallId: "a1", turnTaskId: "t1"},
        });
      });

      await act(async () => {
        await result.current.reconnect();
      });

      expect(result.current.view?.messages.at(-1)?.ask).toEqual({
        kind: "confirm",
        status: "pending",
      });
      expect(result.current.view?.messages).toHaveLength(2);
    });
  });
});
