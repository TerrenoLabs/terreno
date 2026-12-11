import type {Page, Route} from "@playwright/test";
import {DateTime} from "luxon";

import type {E2EUser} from "../fixtures/testUsers";
import {type SeededHistory, seedGptHistory} from "./seedGptHistory";

const API_URL = process.env.BACKEND_URL ?? "http://localhost:4000";

type SseEvent = Record<string, unknown>;
type HistoryRow = Record<string, unknown>;
type AskStatus = "pending" | "answered" | "cancelled";

const fulfillSse = (route: Route, events: SseEvent[]): Promise<void> =>
  route.fulfill({
    body: events
      .map((event, index) => `id: ${index + 1}\ndata: ${JSON.stringify(event)}\n\n`)
      .join(""),
    headers: {
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "Content-Type": "text/event-stream",
    },
    status: 200,
  });

/** The 409 the server returns when a request finds the conversation's ask already resolved. */
const fulfillAskConflict = (route: Route, detail: string): Promise<void> =>
  route.fulfill({
    body: JSON.stringify({detail, status: 409, title: "This ask is no longer pending"}),
    contentType: "application/json",
    status: 409,
  });

/** Word-level text events, for realistic streaming. */
const textEvents = (text: string): SseEvent[] =>
  text.split(" ").map((word) => ({text: `${word} `}));

export const mockGptStream = async (
  page: Page,
  responseText: string,
  options?: {historyId?: string; title?: string}
): Promise<void> => {
  const historyId = options?.historyId ?? `mock-history-${Date.now()}`;
  const title = options?.title ?? "Mock Chat";

  await page.route(`${API_URL}/gpt/prompt`, (route) =>
    fulfillSse(route, [...textEvents(responseText), {done: true, historyId, title}])
  );
};

/**
 * Mocks `/gpt/prompt` like a server that saves each turn: the prompt and reply are stored as a
 * real history through `POST /gpt/histories` before the reply streams with its id, so the chat
 * reaches the sidebar over sync the way a real turn does. `remove` deletes every saved history.
 */
export const mockGptStreamSavingHistory = async (
  page: Page,
  {responseText, title, user}: {responseText: string; title: string; user: E2EUser}
): Promise<{remove: () => Promise<void>; saved: SeededHistory[]}> => {
  const saved: SeededHistory[] = [];
  await page.route(`${API_URL}/gpt/prompt`, async (route) => {
    const body = (route.request().postDataJSON() ?? {}) as {prompt?: string};
    const history = await seedGptHistory({
      prompt: body.prompt ?? "",
      reply: responseText,
      title,
      user,
    });
    saved.push(history);
    return fulfillSse(route, [
      ...textEvents(responseText),
      {done: true, historyId: history.historyId, title},
    ]);
  });
  return {
    remove: async (): Promise<void> => {
      await Promise.all(saved.map((history) => history.remove()));
    },
    saved,
  };
};

/**
 * Streams `turns[i]` for the i-th `/gpt/prompt` request and aborts any request past the last turn.
 * Returns every request body, in order.
 */
export const mockGptTurns = async (
  page: Page,
  turns: SseEvent[][]
): Promise<Array<Record<string, unknown>>> => {
  const requests: Array<Record<string, unknown>> = [];
  await page.route(`${API_URL}/gpt/prompt`, (route) => {
    requests.push((route.request().postDataJSON() ?? {}) as Record<string, unknown>);
    const events = turns[requests.length - 1];
    if (!events) {
      return route.abort();
    }
    return fulfillSse(route, events);
  });
  return requests;
};

export interface HeldGptStream {
  /**
   * Ends the newest `/gpt/prompt` reply with `events`. Until then the app stays in its streaming
   * state. A request the app aborted (Send now) is never released.
   */
  release: (events: SseEvent[]) => Promise<void>;
  /** Every `/gpt/prompt` request body, in order, recorded as each request arrives. */
  requests: Array<Record<string, unknown>>;
}

/** The page's own `fetch`, kept while `holdGptStream` serves `/gpt/prompt` in the page. */
interface HeldGptWindow {
  __e2eHeldGpt?: {
    originalFetch: typeof fetch;
    streams: Array<{close: (body: string) => void}>;
  };
  __e2eRecordGptPrompt?: (body: string) => Promise<void>;
}

/**
 * Mocks `/gpt/prompt` with replies the test releases: each request is recorded and its reply stays
 * open until `release` ends it with SSE events. Like the server, each reply opens with a
 * `{started}` frame naming the send's `x-request-id`, which tells the app the server has the send
 * (a send behind it to the same chat waits for that frame). Playwright's `route.fulfill` can only
 * send a whole body, so the reply is served by a `fetch` shim in the page; `unmockGptStream`
 * removes it.
 */
export const holdGptStream = async (page: Page): Promise<HeldGptStream> => {
  const requests: Array<Record<string, unknown>> = [];
  await page.exposeFunction("__e2eRecordGptPrompt", (body: string): void => {
    requests.push((body ? JSON.parse(body) : {}) as Record<string, unknown>);
  });
  await page.evaluate((apiUrl) => {
    const held = window as unknown as HeldGptWindow;
    const originalFetch = window.fetch.bind(window);
    const streams: Array<{close: (body: string) => void}> = [];
    held.__e2eHeldGpt = {originalFetch, streams};
    const heldFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url !== `${apiUrl}/gpt/prompt` || init?.method !== "POST") {
        return originalFetch(input, init);
      }
      const body = typeof init.body === "string" ? init.body : "";
      await held.__e2eRecordGptPrompt?.(body);
      const requestId = new Headers(init.headers).get("x-request-id") ?? undefined;
      const encoder = new TextEncoder();
      const signal = init.signal ?? undefined;
      let isOpen = true;
      const stream = new ReadableStream<Uint8Array>({
        // The app stopped reading this reply (it left the chat): nothing more goes to it.
        cancel: (): void => {
          isOpen = false;
        },
        start: (controller): void => {
          controller.enqueue(
            encoder.encode(`data: ${JSON.stringify({requestId, started: true})}\n\n`)
          );
          streams.push({
            close: (rest: string): void => {
              if (!isOpen) {
                return;
              }
              isOpen = false;
              controller.enqueue(encoder.encode(rest));
              controller.close();
            },
          });
          signal?.addEventListener("abort", () => {
            if (isOpen) {
              isOpen = false;
              controller.error(new DOMException("The request was aborted", "AbortError"));
            }
          });
        },
      });
      return new Response(stream, {
        headers: {"Cache-Control": "no-cache", "Content-Type": "text/event-stream"},
        status: 200,
      });
    };
    window.fetch = heldFetch as typeof fetch;
  }, API_URL);
  let released = 0;
  return {
    release: async (events): Promise<void> => {
      const newest = requests.length - 1;
      if (newest < released) {
        throw new Error("No held /gpt/prompt request to release");
      }
      released = newest + 1;
      const rest = events
        .map((event, index) => `id: ${index + 1}\ndata: ${JSON.stringify(event)}\n\n`)
        .join("");
      await page.evaluate(
        ({index, text}) => {
          (window as unknown as HeldGptWindow).__e2eHeldGpt?.streams[index]?.close(text);
        },
        {index: newest, text: rest}
      );
    },
    requests,
  };
};

/** The `{ask}` event payload, as the server streams it. */
export interface MockAsk {
  input: Record<string, unknown>;
  kind: "choice" | "files";
  simple?: Record<string, unknown>;
  toolCallId: string;
}

/** A 400 the mock returns for the next answer, as the server does for an invalid `askResponse`. */
export interface MockAnswerRejection {
  fields: Array<{code: string; fix: string; message: string; path: string}>;
}

/** An answer another tab or device already sent, and the assistant's reply to it. */
export interface MockAnswerElsewhere {
  content: Record<string, unknown>;
  continuation: string;
}

export interface MockGptAsk {
  /**
   * Makes the next answer fail with a 409, as when another tab already answered the ask, and
   * serves the conversation as that tab left it from `GET /gpt/histories/:id` and the history list.
   */
  answerElsewhere: (answer: MockAnswerElsewhere) => Promise<void>;
  /**
   * Makes the next prompt arrive just after another tab answered the ask: the prompt streams a
   * normal reply without `{askResolved}`, and the saved conversation shows the other tab's answer.
   */
  answerRacesNextPrompt: (
    answer: MockAnswerElsewhere & {prompt: string; reply: string}
  ) => Promise<void>;
  /** Makes the next prompt stream its `{ask}` but end before `{done}`, as a slow turn does. */
  holdNextDone: () => void;
  /** Every `/gpt/prompt` request body, in order. */
  requests: Array<Record<string, unknown>>;
  /** Makes the next answer fail with a 400 and these `fields`. */
  rejectNextAnswer: (rejection: MockAnswerRejection) => void;
}

export const userRow = (text: string): HistoryRow => ({content: [], text, type: "user"});

export const assistantRow = (text: string): HistoryRow => ({content: [], text, type: "assistant"});

/** A 1×1 PNG, as the `data:` URL the server sends when file storage is not configured. */
export const PIXEL_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

/** The `{toolCall}` and `{toolResult}` SSE events for one tool call, as the server streams them. */
export const toolCallEvents = ({
  args,
  result,
  toolCallId,
  toolName,
}: {
  args: Record<string, unknown>;
  result?: unknown;
  toolCallId: string;
  toolName: string;
}): SseEvent[] => [
  {toolCall: {args, toolCallId, toolName}},
  ...(result === undefined ? [] : [{toolResult: {result, toolCallId, toolName}}]),
];

/** The tool-call row for a plain tool, as the server saves it. */
export const toolCallRow = ({
  args,
  toolCallId,
  toolName,
}: {
  args: Record<string, unknown>;
  toolCallId: string;
  toolName: string;
}): HistoryRow => ({
  args,
  content: [],
  text: `Tool call: ${toolName}`,
  toolCallId,
  toolName,
  type: "tool-call",
});

/** The tool-result row for a plain tool, as the server saves it. */
export const toolResultRow = ({
  result,
  toolCallId,
  toolName,
}: {
  result: unknown;
  toolCallId: string;
  toolName: string;
}): HistoryRow => ({
  result,
  text: `Tool result: ${toolName}`,
  toolCallId,
  toolName,
  type: "tool-result",
});

/** An assistant row holding one generated image, as the server saves it. */
export const assistantImageRow = (text: string, url: string): HistoryRow => ({
  content: [{mimeType: "image/png", type: "image", url}],
  text,
  type: "assistant",
});

/** The tool-call row that holds an ask, as the server saves it. */
export const askCallRow = (ask: MockAsk, status: AskStatus): HistoryRow => ({
  args: ask.input,
  ask: {kind: ask.kind, status},
  content: [],
  text: `Tool call: ask_${ask.kind}`,
  toolCallId: ask.toolCallId,
  toolName: `ask_${ask.kind}`,
  type: "tool-call",
});

/** The tool-result row that holds an ask's answer envelope, as the server saves it. */
export const askResultRow = (ask: MockAsk, result: Record<string, unknown>): HistoryRow => ({
  result,
  text: `Tool result: ask_${ask.kind}`,
  toolCallId: ask.toolCallId,
  toolName: `ask_${ask.kind}`,
  type: "tool-result",
});

/** A saved conversation as `GET /gpt/histories/:id` returns it; `pendingAsk` is still waiting. */
export const savedHistory = ({
  historyId,
  pendingAsk,
  prompts,
  title,
}: {
  historyId: string;
  pendingAsk?: MockAsk;
  prompts: HistoryRow[];
  title: string;
}): Record<string, unknown> => {
  const now = DateTime.now().toISO();
  return {
    _id: historyId,
    created: now,
    id: historyId,
    // Only the fields the client reads; the server also sends the paused turn's replay state.
    ...(pendingAsk
      ? {
          pendingAsk: {
            input: pendingAsk.input,
            kind: pendingAsk.kind,
            toolCallId: pendingAsk.toolCallId,
            ...(pendingAsk.simple ? {simple: pendingAsk.simple} : {}),
          },
        }
      : {}),
    prompts,
    title,
    updated: now,
    userId: "mock-user",
  };
};

/** A history id the mocks mint (`mock-history-…`); the backend has no such chat. */
const MOCK_HISTORY_URL = /\/gpt\/histories\/mock-history-[^/?]+$/;

/**
 * Answers `GET /gpt/histories/mock-history-…` as a chat with no saved rows yet. The chat hook
 * reads the saved chat when a legacy turn ends and keeps the rows the frames built when it has
 * none, as it does when the read fails; a mocked chat exists only in the mocked stream, so the
 * backend would answer 404. Register it before `mockSavedHistory`, which then serves its own id.
 */
export const mockUnsavedHistories = async (page: Page): Promise<void> => {
  await page.route(MOCK_HISTORY_URL, (route) =>
    route.fulfill({
      body: JSON.stringify({data: {prompts: []}}),
      contentType: "application/json",
      status: 200,
    })
  );
};

/**
 * Resolves once the app reads a mocked chat's saved rows, which it does when each legacy turn
 * ends. A test that changes what the mock serves (another tab answered) waits for this first, so
 * the read that ends the turn sees the chat as that turn left it.
 */
export const mockedChatRead = (page: Page): Promise<unknown> =>
  page.waitForResponse(
    (response) => MOCK_HISTORY_URL.test(response.url()) && response.request().method() === "GET"
  );

/**
 * Serves `history` from `GET /gpt/histories/:id`, which the app reads when a turn's stream left
 * rows out, and from the REST list. The sidebar reads synced rows, so a mocked history never
 * appears there.
 */
export const mockSavedHistory = async (
  page: Page,
  history: Record<string, unknown>
): Promise<void> => {
  await page.route(`${API_URL}/gpt/histories/${history.id}`, (route) =>
    route.fulfill({
      body: JSON.stringify({data: history}),
      contentType: "application/json",
      status: 200,
    })
  );
  await page.route(
    (url) => url.href.startsWith(API_URL) && url.pathname === "/gpt/histories",
    (route) =>
      route.fulfill({
        body: JSON.stringify({data: [history], limit: 100, more: false, page: 1, total: 1}),
        contentType: "application/json",
        status: 200,
      })
  );
};

/**
 * Mocks an ask round trip on `/gpt/prompt`: a prompt streams `ask` and pauses; an answer
 * (`askResponse`) streams `{askResolved}`, the continuation text, and `{done}`.
 */
export const mockGptAskStream = async (
  page: Page,
  {ask, continuation, title}: {ask: MockAsk; continuation: string; title?: string}
): Promise<MockGptAsk> => {
  const historyId = `mock-history-${Date.now()}`;
  const requests: Array<Record<string, unknown>> = [];
  let rejection: MockAnswerRejection | undefined;
  let isAnsweredElsewhere = false;
  let racingAnswer: (MockAnswerElsewhere & {prompt: string; reply: string}) | undefined;
  let isDoneHeld = false;

  await page.route(`${API_URL}/gpt/prompt`, (route) => {
    const body = (route.request().postDataJSON() ?? {}) as Record<string, unknown>;
    requests.push(body);
    const answer = body.askResponse as {action?: string; toolCallId?: string} | undefined;
    if (!answer && racingAnswer) {
      const {reply} = racingAnswer;
      racingAnswer = undefined;
      return fulfillSse(route, [
        ...textEvents(reply),
        {done: true, historyId, ...(title ? {title} : {})},
      ]);
    }
    if (!answer) {
      const doneEvents = isDoneHeld
        ? []
        : [{done: true, historyId, pendingAsk: {toolCallId: ask.toolCallId}}];
      isDoneHeld = false;
      return fulfillSse(route, [{ask, historyId}, ...doneEvents]);
    }
    if (isAnsweredElsewhere) {
      return fulfillAskConflict(
        route,
        `Tool call ${ask.toolCallId} is not the ask this conversation is waiting on.`
      );
    }
    if (rejection) {
      const {fields} = rejection;
      rejection = undefined;
      return route.fulfill({
        body: JSON.stringify({
          detail: "The answer does not match the ask. See fields.",
          fields,
          status: 400,
          title: "Invalid askResponse",
        }),
        contentType: "application/json",
        status: 400,
      });
    }
    return fulfillSse(route, [
      {askResolved: {action: answer.action, toolCallId: answer.toolCallId}},
      ...textEvents(continuation),
      {done: true, historyId, ...(title ? {title} : {})},
    ]);
  });

  return {
    answerElsewhere: async ({content, continuation: elsewhereContinuation}) => {
      isAnsweredElsewhere = true;
      const prompt = requests.find((body) => typeof body.prompt === "string")?.prompt as string;
      await mockSavedHistory(
        page,
        savedHistory({
          historyId,
          prompts: [
            userRow(prompt),
            askCallRow(ask, "answered"),
            askResultRow(ask, {action: "accept", content}),
            assistantRow(elsewhereContinuation),
          ],
          title: title ?? "Mock Chat",
        })
      );
    },
    answerRacesNextPrompt: async (next) => {
      racingAnswer = next;
      const prompts = requests.filter((body) => typeof body.prompt === "string");
      await mockSavedHistory(
        page,
        savedHistory({
          historyId,
          prompts: [
            userRow(prompts[0]?.prompt as string),
            askCallRow(ask, "answered"),
            askResultRow(ask, {action: "accept", content: next.content}),
            assistantRow(next.continuation),
            userRow(next.prompt),
            assistantRow(next.reply),
          ],
          title: title ?? "Mock Chat",
        })
      );
    },
    holdNextDone: () => {
      isDoneHeld = true;
    },
    rejectNextAnswer: (next) => {
      rejection = next;
    },
    requests,
  };
};

/**
 * Mocks POST /files/upload. Without `uploads` it answers 404, as a server without file storage
 * does; with it, each upload returns the next id. Returns the uploaded filenames, in order.
 */
export const mockFileUploads = async (
  page: Page,
  {uploads}: {uploads?: Array<{id: string; size: number}>} = {}
): Promise<string[]> => {
  const filenames: string[] = [];
  await page.route(`${API_URL}/files/upload`, (route) => {
    const filename = /filename="([^"]+)"/.exec(route.request().postData() ?? "")?.[1] ?? "";
    const upload = uploads?.[filenames.length];
    filenames.push(filename);
    if (!upload) {
      return route.fulfill({body: "Not Found", status: 404});
    }
    const {id, size} = upload;
    return route.fulfill({
      body: JSON.stringify({data: {filename, gcsKey: `uploads/${id}`, id, size}}),
      contentType: "application/json",
      status: 200,
    });
  });
  return filenames;
};

const SIGNUPS_DOCUMENT = `v: 1
datasets:
  mix:
    columns:
      - name: source
        type: string
      - name: count
        type: number
    rows:
      - [Web, 40]
      - [Mobile, 60]
  signups:
    source: ref
    id: ds_signups
blocks:
  - type: chart
    id: mix_chart
    kind: donut
    data: mix
    x: source
    y: count
  - type: chart
    id: signups_chart
    kind: bar
    data: signups
    x: month
    y: count
    title: Signups
  - type: actions
    id: followups
    elements:
      - type: button
        id: export_btn
        text: Export
        action:
          kind: callback
          name: export_csv
      - type: button
        id: weekly
        text: Show weekly
        action:
          kind: reply
          text: Show weekly signups
`;

const chunkText = (text: string, size: number): SseEvent[] => {
  const events: SseEvent[] = [];
  for (let index = 0; index < text.length; index += size) {
    events.push({text: text.slice(index, index + size)});
  }
  return events;
};

/** Whole-reply document in chunks, plus the dataset and action routes the chart needs. */
export const mockGptBlocks = async (page: Page): Promise<void> => {
  const historyId = "mock-history-blocks";
  let prompts = 0;
  await page.route(`${API_URL}/gpt/prompt`, (route) => {
    prompts += 1;
    if (prompts === 1) {
      return fulfillSse(route, [
        ...chunkText(SIGNUPS_DOCUMENT, 48),
        {blocks: {errors: [], ok: true, warnings: []}},
        {done: true, historyId, title: "Signups"},
      ]);
    }
    return fulfillSse(route, [
      ...textEvents("Here is the weekly view."),
      {done: true, historyId, title: "Signups"},
    ]);
  });
  await page.route(/\/gpt\/datasets\/ds_signups/, (route) =>
    route.fulfill({
      body: JSON.stringify({
        data: {
          columns: [
            {name: "month", type: "string"},
            {name: "count", type: "number"},
          ],
          more: false,
          page: 1,
          rowCount: 2,
          rows: [
            ["Jan", 120],
            ["Feb", 180],
          ],
        },
      }),
      contentType: "application/json",
      status: 200,
    })
  );
  await page.route(/\/gpt\/actions$/, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 400));
    const replacement = {
      blocks: [
        {
          elements: [
            {
              action: {kind: "reply", text: "Show weekly signups"},
              id: "weekly",
              text: "Show weekly",
              type: "button",
            },
          ],
          id: "followups",
          type: "actions",
        },
      ],
      v: 1,
    };
    return route.fulfill({
      body: JSON.stringify({data: {blocks: replacement, replace: "block"}}),
      contentType: "application/json",
      status: 200,
    });
  });
};

/**
 * Streams `document` in chunks as the model's reply, ending with `{done}` for `historyId`. Pass
 * the id of a conversation stored with the same reply (see `seedGptHistory`), so the real
 * `POST /gpt/actions` finds the blocks the chat shows. Nothing else is mocked.
 */
export const mockGptDocument = async (
  page: Page,
  {document, historyId, title}: {document: string; historyId: string; title: string}
): Promise<void> => {
  await page.route(`${API_URL}/gpt/prompt`, (route) =>
    fulfillSse(route, [
      ...chunkText(document, 400),
      {blocks: {errors: [], ok: true, warnings: []}},
      {done: true, historyId, title},
    ])
  );
};

export const unmockGptStream = async (page: Page): Promise<void> => {
  await page.unroute(`${API_URL}/gpt/prompt`);
  await page.evaluate(() => {
    const held = window as unknown as HeldGptWindow;
    if (held.__e2eHeldGpt) {
      window.fetch = held.__e2eHeldGpt.originalFetch;
      held.__e2eHeldGpt = undefined;
    }
  });
  await page.unroute(MOCK_HISTORY_URL);
  await page.unroute(/\/gpt\/datasets\/ds_signups/);
  await page.unroute(/\/gpt\/actions$/);
};
