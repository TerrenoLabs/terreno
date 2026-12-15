/**
 * Randomized frame-sequence checks of `useGptConversation` against the invariants its transport
 * and ask handling promise. Each family runs a fixed list of seeds through a seeded PRNG, so a
 * failure names a seed that reproduces it: `GPT_PROPERTY_SEED=<n> bun test <this file>` runs that
 * seed alone. The fake server answers by request order from the seed's script, never by time.
 */
import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, it} from "bun:test";
import {act, renderHook} from "@testing-library/react-native";

import {betterAuthAdapter} from "../auth/betterAuthAdapter";
import type {AuthProvider} from "../types";
import {gptConversationTestHooks} from "./gptConversationTestHooks";
import {
  type GptConversationMessage,
  type GptConversationView,
  streamingRows,
  useGptConversation,
} from "./useGptConversation";

const BASE_URL = "http://api.test";
const SEND_TIMEOUT_MS = 150;
const MAX_RECONNECTS = 5;
const encoder = new TextEncoder();
// Timers the scenarios use for their own deadlines: a wedged hook fails a check, not the runner.
const realSetTimeout = globalThis.setTimeout;
const realSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    realSetTimeout(resolve, ms);
  });

/** mulberry32: a small seeded PRNG, so a failing seed replays the same script. */
const prng = (seed: number): (() => number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

interface Rng {
  chance: (p: number) => boolean;
  int: (min: number, max: number) => number;
  pick: <T>(items: readonly T[]) => T;
}

const rngOf = (seed: number): Rng => {
  const next = prng(seed);
  return {
    chance: (p) => next() < p,
    int: (min, max) => min + Math.floor(next() * (max - min + 1)),
    pick: (items) => items[Math.floor(next() * items.length)] as (typeof items)[number],
  };
};

const seedsFor = (base: number, count: number): number[] => {
  const only = process.env.GPT_PROPERTY_SEED;
  if (only !== undefined) {
    return [Number(only)];
  }
  return Array.from({length: count}, (_unused, index) => base + index);
};

const sse = (data: object, id?: string): string =>
  `${id === undefined ? "" : `id: ${id}\n`}data: ${JSON.stringify(data)}\n\n`;

interface OpenBody {
  close: () => void;
  /** Fails the body mid-read, as a dropped connection does. */
  fail: () => void;
  push: (chunk: string) => void;
  response: Response;
}

const openBody = (): OpenBody => {
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const body = new ReadableStream<Uint8Array>({
    start: (c) => {
      controller = c;
    },
  });
  return {
    close: () => {
      try {
        controller?.close();
      } catch {
        // already closed or cancelled
      }
    },
    fail: () => {
      try {
        controller?.error(new TypeError("network error"));
      } catch {
        // already closed or cancelled
      }
    },
    push: (chunk) => {
      try {
        controller?.enqueue(encoder.encode(chunk));
      } catch {
        // cancelled by the reader
      }
    },
    response: new Response(body, {headers: {"content-type": "text/event-stream"}, status: 200}),
  };
};

const finishedBody = (chunks: string[]): Response => {
  const body = openBody();
  for (const chunk of chunks) {
    body.push(chunk);
  }
  body.close();
  return body.response;
};

interface Request {
  at: number;
  body?: Record<string, unknown>;
  headers: Record<string, string>;
  method: string;
  url: string;
}

type Route = (request: Request, signal?: AbortSignal) => Promise<Response> | Response;

const originalFetch = globalThis.fetch;
let requests: Request[] = [];

const installRoute = (route: Route): void => {
  requests = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    const request: Request = {
      at: performance.now(),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      headers,
      method: init?.method ?? "GET",
      url: String(input),
    };
    requests.push(request);
    return route(request, init?.signal ?? undefined);
  }) as typeof fetch;
};

/** A fetch that never answers until its signal aborts, like a connection that hangs. */
const hang = (signal?: AbortSignal): Promise<Response> =>
  new Promise((_resolve, reject) => {
    signal?.addEventListener("abort", () => reject(new Error("aborted")), {once: true});
  });

const authProvider: AuthProvider = {
  getToken: async () => "tok-1",
  getUserId: async () => "u1",
  onAuthChange: () => () => {},
};

/** Lets the hook run for `ms` of real time, flushing its state updates. */
const settle = async (ms: number): Promise<void> => {
  await act(async () => {
    await realSleep(ms);
  });
};

/** Waits until `isDone` holds or `ms` pass; returns whether it held. */
const waitUntil = async (isDone: () => boolean, ms: number): Promise<boolean> => {
  const deadline = performance.now() + ms;
  while (performance.now() < deadline) {
    if (isDone()) {
      return true;
    }
    await settle(10);
  }
  return isDone();
};

/** Every row a screen would show, saved rows first, then the reply in flight. */
const shownRows = (view: GptConversationView | undefined): GptConversationMessage[] =>
  view ? [...view.messages, ...streamingRows(view)] : [];

/** Seeds that broke an invariant in the running test, with what broke and the script. */
let broken: string[] = [];

const report = (family: string, seed: number, script: unknown, failures: string[]): void => {
  if (failures.length > 0) {
    broken.push(
      `${family} seed ${seed}: ${failures.join("; ")}\n  script: ${JSON.stringify(script)}`
    );
  }
};

/** Fails with every broken seed of the test, so one run lists them all. */
const expectNoBrokenSeeds = (): void => {
  const found = broken;
  broken = [];
  expect(found.join("\n")).toBe("");
};

beforeAll(() => {
  gptConversationTestHooks.backoffScale = 0.01;
});

/** When a request last reached the stub fetch a scenario leaves behind. */
let lastStrayAt = 0;

afterAll(async () => {
  // Sends a scenario let go keep retrying off screen after it ends, on the short test backoff:
  // they hit the stub below until they gave up, and only then does the real fetch come back, so
  // none reaches the network or outlives this file.
  const deadline = performance.now() + 10_000;
  while (performance.now() < deadline && performance.now() - lastStrayAt < 500) {
    await realSleep(100);
  }
  await realSleep(500);
  globalThis.fetch = originalFetch;
  gptConversationTestHooks.backoffScale = 1;
});

beforeEach(() => {
  requests = [];
});

afterEach(() => {
  // A request made after its scenario ended never reaches the network.
  globalThis.fetch = (async () => {
    lastStrayAt = performance.now();
    throw new TypeError("The scenario has ended");
  }) as unknown as typeof fetch;
});

// ---------------------------------------------------------------------------------------------
// Family A: one turn's numbered frames over a flaky resume stream.
// ---------------------------------------------------------------------------------------------

interface TurnFrame {
  data: Record<string, unknown>;
  id: string;
  /** The frame's text token, for text frames: each token must show at most once, in order. */
  token?: string;
}

/**
 * One turn as the server numbers it: each event's frames are `seq`, `seq.1`, ... Calls reuse the
 * ids `c1` and `c2` across steps; an id is only called again once its last call has a result,
 * as a provider does.
 */
const makeTurn = (rng: Rng): TurnFrame[] => {
  const frames: TurnFrame[] = [];
  const open = new Set<string>();
  const events = rng.int(4, 10);
  let seq = rng.int(2, 6);
  for (let event = 0; event < events; event += 1) {
    seq += rng.int(1, 3);
    const count = rng.int(1, 2);
    for (let k = 0; k < count; k += 1) {
      const id = k === 0 ? String(seq) : `${seq}.${k}`;
      const free = ["c1", "c2"].filter((callId) => !open.has(callId));
      const roll = rng.int(0, 9);
      if (roll < 2 && free.length > 0) {
        const toolCallId = rng.pick(free);
        open.add(toolCallId);
        frames.push({data: {toolCall: {args: {}, toolCallId, toolName: "lookup"}}, id});
      } else if (roll < 4 && open.size > 0) {
        const toolCallId = rng.pick([...open]);
        open.delete(toolCallId);
        frames.push({
          data: {toolResult: {result: {ok: id}, toolCallId, toolName: "lookup"}},
          id,
        });
      } else {
        const token = `<${id}>`;
        frames.push({data: {text: token}, id, token});
      }
    }
  }
  for (const toolCallId of open) {
    seq += 1;
    frames.push({
      data: {toolResult: {result: {ok: "end"}, toolCallId, toolName: "lookup"}},
      id: String(seq),
    });
  }
  seq += 1;
  frames.push({data: {done: true, historyId: "h1"}, id: String(seq)});
  return frames;
};

type ResponsePlan =
  | {kind: "deliver"; count: number; replay: number}
  | {kind: "rewind"; count: number}
  | {kind: "stall"}
  | {kind: "serverError"}
  | {kind: "finish"; replay: number};

const makeResponsePlans = (rng: Rng): ResponsePlan[] => {
  const plans: ResponsePlan[] = [];
  const length = rng.int(2, 9);
  for (let index = 0; index < length; index += 1) {
    const roll = rng.int(0, 9);
    if (roll < 4) {
      plans.push({count: rng.int(1, 3), kind: "deliver", replay: rng.int(0, 3)});
    } else if (roll < 6) {
      plans.push({count: rng.int(1, 3), kind: "rewind"});
    } else if (roll < 8) {
      plans.push({kind: "stall"});
    } else {
      plans.push({kind: "serverError"});
    }
  }
  if (rng.chance(0.6)) {
    plans.push({kind: "finish", replay: rng.int(0, 3)});
  }
  return plans;
};

/** A frame id as a comparable position, as the server numbers frames. */
const positionOf = (id: string): [number, number] => {
  const [seq, index] = id.split(".");
  return [Number(seq), index === undefined ? 0 : Number(index)];
};

const isAfter = (a: string, b: string): boolean => {
  const [x, y] = [positionOf(a), positionOf(b)];
  return x[0] === y[0] ? x[1] > y[1] : x[0] > y[0];
};

const runReplayScenario = async (seed: number): Promise<void> => {
  const rng = rngOf(seed);
  const turn = makeTurn(rng);
  const plans = makeResponsePlans(rng);
  const failures: string[] = [];
  /** The highest frame index the server delivered so far. */
  let delivered = -1;
  /** Per stream response: whether it delivered a frame past `delivered`. */
  const progress: boolean[] = [];
  const bodies: OpenBody[] = [];
  let planIndex = 0;

  installRoute((request, signal) => {
    // A send another scenario let go may still be retrying: it never reaches this turn's stream.
    if (!request.url.endsWith("/gpt/histories/h1/stream")) {
      return hang(signal);
    }
    const header = request.headers["last-event-id"];
    const cursor = header === undefined ? -1 : turn.findIndex((item) => item.id === header);
    // A script that ran out answers with replays only: the hook must give up within its budget.
    const plan: ResponsePlan = plans[planIndex] ?? {count: 2, kind: "rewind"};
    planIndex += 1;
    if (plan.kind === "serverError") {
      progress.push(false);
      return new Response("{}", {status: 503});
    }
    const body = openBody();
    bodies.push(body);
    if (plan.kind === "stall") {
      progress.push(false);
      return body.response;
    }
    let from = cursor + 1;
    let to = from;
    if (plan.kind === "rewind") {
      // Frames strictly older than the client's cursor, with their own ids.
      from = Math.max(0, cursor - plan.count);
      to = Math.max(0, cursor);
    } else if (plan.kind === "deliver") {
      from = Math.max(0, cursor + 1 - plan.replay);
      to = Math.min(turn.length - 1, cursor + 1 + plan.count);
    } else {
      from = Math.max(0, cursor + 1 - plan.replay);
      to = turn.length;
    }
    const sent = turn.slice(from, to);
    const isProgress = sent.some((_item, offset) => from + offset > delivered);
    delivered = Math.max(delivered, from + sent.length - 1);
    progress.push(isProgress);
    for (const item of sent) {
      body.push(sse(item.data, item.id));
    }
    body.close();
    return body.response;
  });

  const {result, unmount} = renderHook(() =>
    useGptConversation({authProvider, baseUrl: BASE_URL, historyId: "h1", sendTimeoutMs: 150})
  );
  try {
    await act(async () => {
      void result.current.reconnect();
    });
    const released = await waitUntil(
      () => !result.current.isStreaming && requests.length > 0,
      6000
    );
    if (!released) {
      failures.push(`run still streaming after 6 s (${requests.length} requests)`);
    }
    await settle(20);

    // Last-Event-ID never rewinds.
    let lastHeader: string | undefined;
    for (const request of requests.filter((item) => item.url.endsWith("/h1/stream"))) {
      const header = request.headers["last-event-id"];
      if (header === undefined) {
        continue;
      }
      if (lastHeader !== undefined && isAfter(lastHeader, header)) {
        failures.push(`Last-Event-ID rewound from ${lastHeader} to ${header}`);
      }
      lastHeader = header;
    }

    // The retry budget resets only on a response that delivered a new frame.
    let streak = 0;
    for (const [index, isProgress] of progress.entries()) {
      streak = isProgress ? 0 : streak + 1;
      const limit = progress.slice(0, index).some(Boolean) ? MAX_RECONNECTS : MAX_RECONNECTS + 1;
      if (streak > limit) {
        failures.push(`${streak} responses in a row without progress were tried (limit ${limit})`);
        break;
      }
    }

    // No text token shows twice, and tokens show in the order the turn sent them.
    const rows = shownRows(result.current.view);
    const text = [
      ...rows.filter((row) => row.type === "assistant").map((row) => String(row.text ?? "")),
    ].join("");
    const tokens = text.match(/<[\d.]+>/g) ?? [];
    const expected = turn.flatMap((item) => (item.token ? [item.token] : []));
    const seen = new Set<string>();
    for (const token of tokens) {
      if (seen.has(token)) {
        failures.push(`text ${token} shows twice`);
      }
      seen.add(token);
    }
    const order = tokens.map((token) => expected.indexOf(token));
    if (order.some((at, index) => index > 0 && at < (order[index - 1] ?? -1))) {
      failures.push(`text out of order: ${tokens.join("")}`);
    }

    // Each tool call and result shows once.
    const deliveredFrames = turn.slice(0, delivered + 1);
    const callCount = deliveredFrames.filter((item) => item.data.toolCall).length;
    const resultCount = deliveredFrames.filter((item) => item.data.toolResult).length;
    const shownCalls = rows.filter((row) => row.type === "tool-call").length;
    const shownResults = rows.filter((row) => row.type === "tool-result").length;
    if (shownCalls > callCount) {
      failures.push(`${shownCalls} tool calls shown for ${callCount} sent`);
    }
    if (shownResults > resultCount + callCount) {
      failures.push(`${shownResults} tool results shown for ${resultCount} sent`);
    }
  } finally {
    unmount();
    for (const body of bodies) {
      body.close();
    }
  }
  report("replay", seed, {plans, turn: turn.map((item) => item.id)}, failures);
};

// ---------------------------------------------------------------------------------------------
// Family B: sends in two chats while chat A's sends and abort stall.
// ---------------------------------------------------------------------------------------------

/** How chat A's sends stall: a request that never answers, or headers with no frame. */
type StallKind = "hang" | "headersOnly";

/**
 * Chat A's tries each wait this long, so a send in chat B that waits on chat A's queue waits at
 * least this long: B must post within half of it, a margin a loaded machine keeps.
 */
const TWO_CHAT_TIMEOUT_MS = 1000;

interface TwoChatScript {
  aAbort: "none" | "lateError" | "lateFailure";
  aSends: number;
  aStall: StallKind;
  switchBeforeAbortSettles: boolean;
}

const makeTwoChatScript = (rng: Rng): TwoChatScript => ({
  aAbort: rng.pick(["none", "lateError", "lateFailure"] as const),
  aSends: rng.int(2, 3),
  aStall: rng.pick(["hang", "headersOnly"] as const),
  switchBeforeAbortSettles: rng.chance(0.8),
});

const runTwoChatScenario = async (seed: number): Promise<void> => {
  const rng = rngOf(seed);
  const script = makeTwoChatScript(rng);
  const failures: string[] = [];
  const bodies: OpenBody[] = [];
  let settleAbort: () => void = () => {};
  const abortSettled = new Promise<void>((resolve) => {
    settleAbort = resolve;
  });

  installRoute(async (request, signal) => {
    if (request.url.endsWith("/gpt/histories/hA/abort")) {
      await abortSettled;
      if (script.aAbort === "lateFailure") {
        throw new Error("network down");
      }
      return new Response("{}", {status: 500});
    }
    if (request.url.endsWith("/gpt/prompt") && request.body?.historyId === "hA") {
      if (script.aStall === "hang") {
        return hang(signal);
      }
      const body = openBody();
      bodies.push(body);
      return body.response;
    }
    if (request.url.endsWith("/gpt/prompt") && request.body?.historyId === "hB") {
      const requestId = request.headers["x-request-id"];
      return finishedBody([
        sse({historyId: "hB", requestId, started: true, streamId: "tb"}, "1"),
        sse(
          {
            view: {
              historyId: "hB",
              messages: [
                {text: "to b", type: "user"},
                {text: "b reply", type: "assistant"},
              ],
              queued: 0,
              status: "idle",
            },
          },
          "1.1"
        ),
        sse({done: true, historyId: "hB"}, "2"),
      ]);
    }
    if (request.url.includes("/gpt/histories/hA")) {
      return new Response("{}", {status: 404});
    }
    return hang(signal);
  });

  const {result, rerender, unmount} = renderHook(
    ({historyId}: {historyId: string}) =>
      useGptConversation({
        authProvider,
        baseUrl: BASE_URL,
        historyId,
        sendTimeoutMs: TWO_CHAT_TIMEOUT_MS,
      }),
    {initialProps: {historyId: "hA"}}
  );
  try {
    for (let index = 0; index < script.aSends; index += 1) {
      await act(async () => {
        void result.current.send({prompt: `to a ${index}`}).catch(() => {});
      });
      await settle(5);
    }
    if (script.aAbort !== "none") {
      await act(async () => {
        void result.current.abort();
      });
    }
    if (!script.switchBeforeAbortSettles) {
      settleAbort();
      await settle(20);
    }
    rerender({historyId: "hB"});
    await settle(5);
    const sentAt = performance.now();
    await act(async () => {
      void result.current.send({prompt: "to b"}).catch(() => {});
    });
    settleAbort();
    const isIssued = await waitUntil(
      () => requests.some((request) => request.body?.historyId === "hB"),
      TWO_CHAT_TIMEOUT_MS
    );
    const issue = requests.find((request) => request.body?.historyId === "hB");
    if (!isIssued || !issue) {
      failures.push("chat B's send never went out while chat A's sends stalled");
    } else if (issue.at - sentAt > TWO_CHAT_TIMEOUT_MS / 2) {
      failures.push(`chat B's send waited ${Math.round(issue.at - sentAt)} ms on chat A`);
    }
    await waitUntil(() => !result.current.isStreaming, 2000);
    await settle(SEND_TIMEOUT_MS * 2);
    if (result.current.error) {
      failures.push(`chat B shows an error from chat A: ${result.current.error.message}`);
    }
    if (result.current.view && result.current.view.historyId !== "hB") {
      failures.push(`the open view names ${result.current.view.historyId}, not hB`);
    }
    const leaked = shownRows(result.current.view).filter((row) =>
      String(row.text ?? "").startsWith("to a")
    );
    if (leaked.length > 0) {
      failures.push("chat A's prompt shows in chat B");
    }
  } finally {
    unmount();
    for (const body of bodies) {
      body.close();
    }
  }
  report("twoChats", seed, script, failures);
};

// ---------------------------------------------------------------------------------------------
// Family C: answers and resolutions of asks whose call ids repeat across turns and steps.
// ---------------------------------------------------------------------------------------------

interface AskRow extends GptConversationMessage {
  ask?: {kind: string; status: string};
  toolCallId?: string;
}

interface AskScript {
  messages: AskRow[];
  pending?: {occurrence: number; toolCallId: string; turnTaskId: string};
  resolution: {toolCallId: string; turnTaskId?: string};
  submission: {
    historyId: string;
    occurrence: number;
    toolCallId: string;
    turnTaskId: string;
  };
}

/**
 * A transcript of turns whose calls reuse the ids `c1` and `c2`. A user prompt starts a turn, and
 * so does an answered ask (the answer runs as its own turn), so each ask's identity is its call
 * id, its turn and which call with that id in its turn it is.
 */
const makeAskScript = (rng: Rng): AskScript => {
  const messages: AskRow[] = [];
  const prompts = rng.int(1, 3);
  let pending: AskScript["pending"];
  const occurrences: Array<{occurrence: number; toolCallId: string; turnTaskId: string}> = [];
  let turn = -1;
  let turnStart = 0;
  const startTurn = (): void => {
    turn += 1;
    turnStart = messages.length;
  };
  for (let prompt = 0; prompt < prompts; prompt += 1) {
    messages.push({text: `prompt ${prompt}`, type: "user"});
    startTurn();
    const steps = rng.int(1, 3);
    for (let step = 0; step < steps; step += 1) {
      const toolCallId = rng.pick(["c1", "c2"]);
      const isLast = prompt === prompts - 1 && step === steps - 1;
      const isAsk = rng.chance(0.6) || isLast;
      const isPending = isLast && rng.chance(0.75);
      messages.push({
        args: {},
        ...(isAsk ? {ask: {kind: "confirm", status: isPending ? "pending" : "answered"}} : {}),
        toolCallId,
        toolName: isAsk ? "ask_confirm" : "lookup",
        type: "tool-call",
      });
      const occurrence = messages
        .slice(turnStart)
        .filter((row) => row.type === "tool-call" && row.toolCallId === toolCallId).length;
      const turnTaskId = `t${turn}`;
      occurrences.push({occurrence, toolCallId, turnTaskId});
      if (isPending) {
        pending = {occurrence, toolCallId, turnTaskId};
        continue;
      }
      messages.push({
        result: isAsk ? {action: "submit"} : {ok: true},
        toolCallId,
        toolName: isAsk ? "ask_confirm" : "lookup",
        type: "tool-result",
      });
      if (isAsk) {
        startTurn();
      }
    }
  }
  const stale = rng.pick(occurrences);
  const submission = rng.pick([
    {...(pending ?? stale), historyId: "h1"},
    {...(pending ?? stale), historyId: "h2"},
    {...stale, historyId: "h1"},
    {...(pending ?? stale), historyId: "h1", turnTaskId: "t9"},
    {...(pending ?? stale), historyId: "h1", occurrence: (pending ?? stale).occurrence + 1},
  ]);
  const resolution = rng.pick([
    {toolCallId: pending?.toolCallId ?? "c1", turnTaskId: pending?.turnTaskId},
    {toolCallId: "c1"},
    {toolCallId: "c2", turnTaskId: "t9"},
  ]);
  return {messages, pending, resolution, submission};
};

const isPendingIdentity = (script: AskScript): boolean =>
  script.pending !== undefined &&
  script.submission.historyId === "h1" &&
  script.submission.toolCallId === script.pending.toolCallId &&
  script.submission.turnTaskId === script.pending.turnTaskId &&
  script.submission.occurrence === script.pending.occurrence;

const runAskScenario = async (seed: number): Promise<void> => {
  const rng = rngOf(seed);
  const script = makeAskScript(rng);
  const failures: string[] = [];
  const doneStream = (): Response => finishedBody([sse({done: true, historyId: "h1"}, "50")]);
  installRoute((request) => {
    if (request.url.endsWith("/gpt/prompt")) {
      return finishedBody([
        sse({historyId: "h1", requestId: request.headers["x-request-id"], started: true}, "40"),
        sse({done: true, historyId: "h1"}, "41"),
      ]);
    }
    if (request.url.endsWith("/gpt/histories/h1/stream")) {
      return finishedBody([
        sse({askResolved: {action: "submit", ...script.resolution}}),
        sse({done: true, historyId: "h1"}),
      ]);
    }
    if (request.url.includes("/gpt/histories/h1")) {
      return new Response("{}", {status: 404});
    }
    return doneStream();
  });

  const {result, unmount} = renderHook(() =>
    useGptConversation({authProvider, baseUrl: BASE_URL, historyId: "h1", sendTimeoutMs: 150})
  );
  try {
    await act(async () => {
      result.current.reset("h1", {
        messages: script.messages,
        ...(script.pending
          ? {
              pendingAsk: {
                toolCallId: script.pending.toolCallId,
                turnTaskId: script.pending.turnTaskId,
              },
            }
          : {}),
      });
    });
    const {occurrence, ...identity} = script.submission;
    await act(async () => {
      await result.current
        .answerAsk({action: "submit", ...identity, ...{occurrence}})
        .catch(() => {});
    });
    await settle(20);
    const posted = requests.some(
      (request) => request.url.endsWith("/gpt/prompt") && request.body?.historyId === "h1"
    );
    if (posted !== isPendingIdentity(script)) {
      failures.push(
        posted
          ? "an answer posted for an ask that is not the pending one"
          : "the pending ask's own answer did not post"
      );
    }

    // A resolution changes only the pending ask's own row.
    await act(async () => {
      result.current.reset("h1", {
        messages: script.messages,
        ...(script.pending
          ? {
              pendingAsk: {
                toolCallId: script.pending.toolCallId,
                turnTaskId: script.pending.turnTaskId,
              },
            }
          : {}),
      });
    });
    requests = [];
    await act(async () => {
      await result.current.reconnect();
    });
    await settle(20);
    const after = (result.current.view?.messages ?? []) as AskRow[];
    const pendingIndex = script.messages.reduce(
      (found, row, index) => (row.ask?.status === "pending" ? index : found),
      -1
    );
    const isPendingResolution =
      script.pending !== undefined &&
      script.resolution.toolCallId === script.pending.toolCallId &&
      (script.resolution.turnTaskId === undefined ||
        script.resolution.turnTaskId === script.pending.turnTaskId);
    let afterIndex = 0;
    for (const [index, row] of script.messages.entries()) {
      const shown = after[afterIndex];
      afterIndex += 1;
      if (!shown) {
        failures.push(`row ${index} disappeared`);
        break;
      }
      if (row.ask === undefined && shown.ask !== undefined) {
        failures.push(`row ${index} (${row.toolName}) was relabelled as an ask`);
      }
      if (index !== pendingIndex && row.ask && shown.ask?.status !== row.ask.status) {
        failures.push(`ask row ${index} changed from ${row.ask.status} to ${shown.ask?.status}`);
      }
      if (index === pendingIndex && isPendingResolution) {
        // Its result row follows it.
        afterIndex += 1;
      }
    }
    if (!isPendingResolution && after.length !== script.messages.length) {
      failures.push(
        `a resolution of no pending ask added ${after.length - script.messages.length} rows`
      );
    }
  } finally {
    unmount();
  }
  report("asks", seed, script, failures);
};

// ---------------------------------------------------------------------------------------------
// Family D: a synced save after the hook finished a reply itself.
// ---------------------------------------------------------------------------------------------

interface SavedFollowScript {
  /** How the re-read answers: a legacy `{done}` then the saved chat, or a server view. */
  reread: "legacy" | "view";
  /** What the server saved by the time the synced row changes. */
  saved: "reply" | "nothing";
  /** The reply's frames before its stream drops for good. */
  steps: Array<"call" | "text">;
}

const makeSavedFollowScript = (rng: Rng): SavedFollowScript => ({
  reread: rng.pick(["legacy", "view"] as const),
  saved: rng.chance(0.75) ? "reply" : "nothing",
  steps: Array.from({length: rng.int(1, 4)}, () => rng.pick(["call", "text"] as const)),
});

const SEED_ROWS: GptConversationMessage[] = [
  {text: "p0", type: "user"},
  {status: "complete", text: "r0", type: "assistant"},
];

const runSavedFollowScenario = async (seed: number): Promise<void> => {
  const rng = rngOf(seed);
  const script = makeSavedFollowScript(rng);
  const failures: string[] = [];
  let savedRows: GptConversationMessage[] = SEED_ROWS;
  const replyFrames: string[] = [];
  script.steps.forEach((step, index) => {
    if (step === "text") {
      replyFrames.push(sse({text: `<${index}>`}, `${index + 2}`));
      return;
    }
    replyFrames.push(
      sse({toolCall: {args: {}, toolCallId: `c${index}`, toolName: "lookup"}}, `${index + 2}`),
      sse(
        {toolResult: {result: {ok: true}, toolCallId: `c${index}`, toolName: "lookup"}},
        `${index + 2}.1`
      )
    );
  });

  installRoute((request) => {
    if (request.url.endsWith("/gpt/prompt")) {
      const requestId = request.headers["x-request-id"];
      // The response drops after the reply's frames, before `done`.
      return finishedBody([
        sse({historyId: "h1", requestId, started: true, streamId: "s1"}, "1"),
        ...replyFrames,
      ]);
    }
    if (request.url.endsWith("/gpt/histories/h1/stream")) {
      if (savedRows === SEED_ROWS) {
        return new Response("{}", {status: 503});
      }
      if (script.reread === "view") {
        return finishedBody([
          sse({view: {historyId: "h1", messages: savedRows, queued: 0, status: "idle"}}),
          sse({done: true, historyId: "h1"}),
        ]);
      }
      return finishedBody([sse({done: true, historyId: "h1"})]);
    }
    if (request.url.endsWith("/gpt/histories/h1")) {
      return new Response(JSON.stringify({data: {prompts: savedRows}}), {status: 200});
    }
    return new Response("{}", {status: 404});
  });

  const {result, rerender, unmount} = renderHook(
    ({count, version}: {count: number; version: string}) =>
      useGptConversation({
        authProvider,
        baseUrl: BASE_URL,
        followSaved: {messageCount: count},
        followVersion: version,
        historyId: "h1",
        sendTimeoutMs: SEND_TIMEOUT_MS,
      }),
    {initialProps: {count: SEED_ROWS.length, version: "v1"}}
  );
  try {
    await act(async () => {
      result.current.reset("h1", {messages: SEED_ROWS});
    });
    await act(async () => {
      await result.current.send({prompt: "p1"}).catch(() => {});
    });
    await waitUntil(() => !result.current.isStreaming, 4000);
    const local = result.current.view?.messages ?? [];
    // The server saved the turn as the hook laid it out (equal length), or saved nothing more.
    savedRows =
      script.saved === "reply"
        ? local.map((row) => (row.type === "assistant" ? {...row, status: "complete"} : row))
        : [...SEED_ROWS, {text: "p1", type: "user"}];
    const before = requests.length;
    await act(async () => {
      rerender({count: savedRows.length, version: "v2"});
    });
    await waitUntil(() => requests.length > before && !result.current.isStreaming, 1500);
    await settle(30);
    const view = result.current.view;
    const savedCount = view?.savedCount ?? 0;
    const reread = requests.slice(before).some((request) => request.url.endsWith("/stream"));
    if (script.saved === "reply") {
      if (!reread) {
        failures.push("the synced save of the finished reply did not re-read the chat");
      }
      if ((view?.messages.length ?? 0) > savedCount) {
        failures.push(
          `rows ${savedCount}..${(view?.messages.length ?? 0) - 1} stay unconfirmed after the save`
        );
      }
    }
    // Once confirmed, a later save of the same rows (sync deltas that coalesce or not) reads
    // nothing again.
    const confirmed = requests.length;
    await act(async () => {
      rerender({count: savedRows.length, version: "v3"});
    });
    await settle(60);
    if (requests.length > confirmed) {
      failures.push("a save of rows the view already confirmed re-read the chat");
    }
  } finally {
    unmount();
  }
  report("savedFollow", seed, script, failures);
};

// ---------------------------------------------------------------------------------------------
// Family E: the screen swaps the auth provider while a reply streams.
// ---------------------------------------------------------------------------------------------

interface ProviderSwapScript {
  /**
   * What the next provider's account is: another one, signed out, the same one, or no provider
   * at all (the screen stops passing one).
   */
  next: "other" | "signedOut" | "same" | "removed";
  /** When the swap lands: before the reply's first frame, mid-reply, or after `done`. */
  when: "beforeFrames" | "midReply" | "afterDone";
}

const makeProviderSwapScript = (rng: Rng): ProviderSwapScript => ({
  next: rng.pick(["other", "signedOut", "same", "removed"] as const),
  when: rng.pick(["beforeFrames", "midReply", "afterDone"] as const),
});

const providerFor = (userId: string | null, token: string): AuthProvider => ({
  getToken: async () => token,
  getUserId: async () => userId,
  onAuthChange: () => () => {},
});

const runProviderSwapScenario = async (seed: number): Promise<void> => {
  const rng = rngOf(seed);
  const script = makeProviderSwapScript(rng);
  const failures: string[] = [];
  const body = openBody();
  installRoute((request, signal) => {
    if (request.url.endsWith("/gpt/prompt")) {
      return body.response;
    }
    // Resumes of the first account's stream go unanswered until they are let go.
    return hang(signal);
  });
  const first = providerFor("u1", "tok-1");
  const nextProviders: Record<ProviderSwapScript["next"], AuthProvider | undefined> = {
    other: providerFor("u2", "tok-2"),
    removed: undefined,
    same: providerFor("u1", "tok-1b"),
    signedOut: providerFor(null, "tok-2"),
  };
  const next = nextProviders[script.next];
  const {result, rerender, unmount} = renderHook(
    ({provider}: {provider: AuthProvider | undefined}) =>
      useGptConversation({
        authProvider: provider,
        baseUrl: BASE_URL,
        historyId: "h1",
        sendTimeoutMs: 1000,
      }),
    {initialProps: {provider: first as AuthProvider | undefined}}
  );
  const swap = async (): Promise<void> => {
    await act(async () => {
      rerender({provider: next});
    });
    await settle(30);
  };
  try {
    await act(async () => {
      void result.current.send({prompt: "secret-a"}).catch(() => {});
    });
    await settle(20);
    const requestId = requests[0]?.headers["x-request-id"];
    if (script.when === "beforeFrames") {
      await swap();
    }
    body.push(sse({historyId: "h1", requestId, started: true, streamId: "s1"}, "1"));
    body.push(sse({text: "<a1>"}, "2"));
    await settle(20);
    if (script.when === "midReply") {
      await swap();
    }
    body.push(sse({text: "<a2>"}, "3"));
    await settle(20);
    if (script.when === "afterDone") {
      body.push(sse({done: true, historyId: "h1"}, "4"));
      await settle(30);
      await swap();
    }
    const swappedAt = requests.length;
    body.push(sse({text: "<late>"}, "5"));
    await settle(60);
    const shown = shownRows(result.current.view)
      .map((row) => String(row.text ?? ""))
      .join("|");
    if (script.next === "same") {
      if (!shown.includes("secret-a")) {
        failures.push("the same account's transcript was cleared by a provider swap");
      }
    } else {
      if (shown.includes("secret-a") || shown.includes("<a")) {
        failures.push(`the previous account's rows still show: ${shown}`);
      }
      if (shown.includes("<late>")) {
        failures.push("a frame of the previous account's stream showed after the swap");
      }
      const leaked = requests
        .slice(swappedAt)
        .filter((request) => request.headers.authorization === "Bearer tok-1");
      if (leaked.length > 0) {
        failures.push(`${leaked.length} requests after the swap carried the previous token`);
      }
    }
  } finally {
    unmount();
    body.close();
  }
  report("providerSwap", seed, script, failures);
};

// ---------------------------------------------------------------------------------------------
// Family F: files a legacy tool streams stay downloadable after `done` and the saved refresh.
// ---------------------------------------------------------------------------------------------

interface DownloadStep {
  file: boolean;
  textAfter: boolean;
}

interface DownloadScript {
  steps: DownloadStep[];
  textBefore: boolean;
}

const makeDownloadScript = (rng: Rng): DownloadScript => ({
  steps: Array.from({length: rng.int(1, 3)}, () => ({
    file: rng.chance(0.7),
    textAfter: rng.chance(0.3),
  })),
  textBefore: rng.chance(0.3),
});

const runDownloadScenario = async (seed: number): Promise<void> => {
  const rng = rngOf(seed);
  const script = makeDownloadScript(rng);
  const failures: string[] = [];
  const frames: string[] = [];
  // The rows the legacy engine stores for the turn: tool rows as they ran, then the reply when it
  // has text. Tool files are never stored.
  const toolRows: GptConversationMessage[] = [];
  let text = "";
  if (script.textBefore) {
    frames.push(sse({text: "Looking."}));
    text += "Looking.";
  }
  const urls: string[] = [];
  script.steps.forEach((step, index) => {
    const toolCallId = `c${index}`;
    frames.push(sse({toolCall: {args: {}, toolCallId, toolName: "export"}}));
    toolRows.push({args: {}, toolCallId, toolName: "export", type: "tool-call"});
    if (step.file) {
      const url = `https://files.test/${seed}/${index}.csv`;
      urls.push(url);
      frames.push(sse({file: {filename: `${index}.csv`, mimeType: "text/csv", url}}));
    }
    frames.push(sse({toolResult: {result: {ok: index}, toolCallId, toolName: "export"}}));
    toolRows.push({
      result: {ok: index},
      text: "Tool result: export",
      toolCallId,
      toolName: "export",
      type: "tool-result",
    });
    if (step.textAfter) {
      frames.push(sse({text: ` Step ${index}.`}));
      text += ` Step ${index}.`;
    }
  });
  frames.push(sse({done: true, historyId: "h1"}));
  const stored: GptConversationMessage[] = [
    {text: "export", type: "user"},
    ...toolRows,
    ...(text ? [{status: "complete", text, type: "assistant"}] : []),
  ];
  let isSavedRead = false;
  installRoute((request) => {
    if (request.url.endsWith("/gpt/prompt")) {
      return finishedBody(frames);
    }
    if (request.url.endsWith("/gpt/histories/h1")) {
      isSavedRead = true;
      return new Response(JSON.stringify({data: {prompts: stored}}), {status: 200});
    }
    return new Response("{}", {status: 404});
  });
  const {result, unmount} = renderHook(() =>
    useGptConversation({authProvider, baseUrl: BASE_URL, historyId: "h1", sendTimeoutMs: 500})
  );
  const missingUrls = (): string[] => {
    const shownUrls = new Set(
      shownRows(result.current.view).flatMap((row) =>
        Array.isArray(row.content)
          ? (row.content as Array<{url?: string}>).map((part) => String(part.url))
          : []
      )
    );
    return urls.filter((url) => !shownUrls.has(url));
  };
  try {
    await act(async () => {
      await result.current.send({prompt: "export"}).catch(() => {});
    });
    await waitUntil(() => !result.current.isStreaming && isSavedRead, 2000);
    await settle(30);
    if (!isSavedRead) {
      failures.push("the saved chat was never read after done");
    }
    const missing = missingUrls();
    if (missing.length > 0) {
      failures.push(`downloads gone after done and the saved read: ${missing.join(", ")}`);
    }
    const rows = result.current.view?.messages ?? [];
    const layout = (list: GptConversationMessage[]): string =>
      list.map((row) => `${row.type}:${row.toolCallId ?? row.text ?? ""}`).join(",");
    if (layout(rows) !== layout(stored)) {
      failures.push(`rows ${layout(rows)} do not match the stored rows ${layout(stored)}`);
    }
  } finally {
    unmount();
  }
  report("downloads", seed, script, failures);
};

// ---------------------------------------------------------------------------------------------
// Family G: a send bound under one account is sent after the account changed.
// ---------------------------------------------------------------------------------------------

interface BoundSendScript {
  /** Whether the send carries an attachment, which must never show either. */
  hasAttachment: boolean;
  /** What the account becomes: another one, signed out, or no provider at all. */
  next: "other" | "signedOut" | "removed";
  /** What the server answers the bound send with if it goes out: a turn, a 403, or `{error}`. */
  outcome: "accepted" | "refused" | "errorFrame";
  /**
   * When the send is made: after the change, before or after the hook has seen it, or before the
   * change with the server's answer held until after it.
   */
  sendAt: "beforeSeen" | "afterSeen" | "inFlight";
  /** How the change reaches the hook: a new provider, or an auth change of the same one. */
  via: "newProvider" | "authChange";
}

const makeBoundSendScript = (rng: Rng): BoundSendScript => {
  const next = rng.pick(["other", "signedOut", "removed"] as const);
  return {
    hasAttachment: rng.chance(0.5),
    next,
    outcome: rng.pick(["accepted", "refused", "errorFrame"] as const),
    sendAt: rng.pick(["beforeSeen", "afterSeen", "inFlight"] as const),
    // Removing the provider is always a new (absent) provider.
    via: next === "removed" ? "newProvider" : rng.pick(["newProvider", "authChange"] as const),
  };
};

const runBoundSendScenario = async (seed: number): Promise<void> => {
  const rng = rngOf(seed);
  const script = makeBoundSendScript(rng);
  const failures: string[] = [];
  const attachmentUrl = `https://files.test/${seed}/secret.pdf`;
  // The server's answer to the send, held until after the change when it is in flight.
  let answer: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    answer = resolve;
  });
  const answerFor = (request: Request): Response => {
    if (script.outcome === "refused") {
      return new Response(JSON.stringify({title: "Not yours"}), {status: 403});
    }
    if (script.outcome === "errorFrame") {
      return finishedBody([sse({error: "Not yours"})]);
    }
    const requestId = request.headers["x-request-id"];
    return finishedBody([
      sse({historyId: "h1", requestId, started: true, streamId: "s2"}, "1"),
      sse(
        {
          view: {
            historyId: "h1",
            messages: [{text: String(request.body?.prompt), type: "user"}],
            status: "busy",
          },
        },
        "2"
      ),
      sse({text: "<b1>"}, "3"),
      sse({done: true, historyId: "h1"}, "4"),
    ]);
  };
  installRoute(async (request, signal) => {
    if (!request.url.endsWith("/gpt/prompt")) {
      return script.sendAt === "inFlight" ? hang(signal) : new Response("{}", {status: 404});
    }
    if (script.sendAt === "inFlight") {
      await held;
    }
    return answerFor(request);
  });
  // The first account, through a provider whose account the scenario can change in place.
  let userId: string | null = "u1";
  const listeners = new Set<() => void>();
  const first: AuthProvider = {
    getToken: async () => `tok-${userId}`,
    getUserId: async () => userId,
    onAuthChange: (callback) => {
      listeners.add(callback);
      return () => listeners.delete(callback);
    },
  };
  const nextUserId = script.next === "other" ? "u2" : null;
  const nextProvider =
    script.next === "removed" ? undefined : providerFor(nextUserId, `tok-${nextUserId}`);
  // Every render's rows once the account changed: none may hold the bound send's content.
  let isSwitched = false;
  const rendersAfterSwitch: string[] = [];
  const {result, rerender, unmount} = renderHook(
    ({provider}: {provider: AuthProvider | undefined}) => {
      const conversation = useGptConversation({
        authProvider: provider,
        baseUrl: BASE_URL,
        historyId: "h1",
        sendTimeoutMs: 500,
      });
      if (isSwitched) {
        rendersAfterSwitch.push(
          shownRows(conversation.view)
            .map((row) => `${String(row.text ?? "")}${JSON.stringify(row.content ?? "")}`)
            .join("|")
        );
      }
      return conversation;
    },
    {initialProps: {provider: first as AuthProvider | undefined}}
  );
  try {
    await settle(20);
    await act(async () => {
      result.current.reset("h1", {messages: [{text: "hello-a", type: "user"}]});
    });
    // The user pressed send under the first account; the attachment is still being read.
    const binding = result.current.bindSend();
    await settle(10);
    const sendBound = (): void => {
      void result.current
        .send({
          ...(script.hasAttachment
            ? {attachments: [{filename: "secret.pdf", type: "file", url: attachmentUrl}]}
            : {}),
          binding,
          prompt: "secret-b",
        })
        .catch(() => {});
    };
    if (script.sendAt === "inFlight") {
      // Sent before the change; the server has not answered when the account changes.
      await act(async () => {
        sendBound();
      });
      await settle(20);
    }
    const switchedAt = requests.length;
    await act(async () => {
      isSwitched = true;
      if (script.via === "newProvider") {
        rerender({provider: nextProvider});
      } else {
        userId = nextUserId;
        for (const listener of listeners) {
          listener();
        }
      }
      if (script.sendAt === "beforeSeen") {
        sendBound();
      }
    });
    if (script.sendAt === "afterSeen") {
      await settle(30);
      await act(async () => {
        sendBound();
      });
    }
    if (script.sendAt === "inFlight") {
      await settle(30);
      answer();
    }
    await settle(80);
    const leakedRender = rendersAfterSwitch.find(
      (shown) => shown.includes("secret-b") || shown.includes(attachmentUrl) || shown.includes("<b")
    );
    if (leakedRender !== undefined) {
      failures.push(`a render after the change showed the bound send: ${leakedRender}`);
    }
    const final = shownRows(result.current.view)
      .map((row) => String(row.text ?? ""))
      .join("|");
    if (final.includes("hello-a")) {
      failures.push(`the previous account's rows still show: ${final}`);
    }
    const posted = requests
      .slice(switchedAt)
      .filter((request) => request.headers["x-request-id"] === binding.requestId);
    if (posted.length > 0) {
      failures.push(`the bound send went out ${posted.length} times after the change`);
    }
    const oldToken = requests
      .slice(switchedAt)
      .filter((request) => request.headers.authorization === "Bearer tok-u1");
    if (oldToken.length > 0) {
      failures.push(`${oldToken.length} requests after the change carried the previous token`);
    }
    if (result.current.error?.message.includes("Not yours")) {
      failures.push("the bound send's refusal showed after the change");
    }
  } finally {
    unmount();
  }
  report("boundSend", seed, script, failures);
};

// ---------------------------------------------------------------------------------------------
// Family H: bound sends, chat switches and detached sends interleave on a few chats.
// ---------------------------------------------------------------------------------------------

type SendOrderOp =
  | {kind: "bound"; lookupMs: number}
  | {kind: "plain"}
  | {kind: "switch"; to: string}
  | {kind: "detached"; to: string};

interface SendOrderScript {
  ops: SendOrderOp[];
  /** Whether the ops are made in one tick, or with a short pause after each. */
  isOneTick: boolean;
}

const SEND_ORDER_CHATS = ["h1", "h2", "h3"];

const makeSendOrderScript = (rng: Rng): SendOrderScript => ({
  isOneTick: rng.chance(0.5),
  ops: Array.from({length: rng.int(3, 7)}, (): SendOrderOp => {
    const roll = rng.int(0, 9);
    if (roll < 4) {
      return {kind: "bound", lookupMs: rng.pick([0, 0, 15, 40])};
    }
    if (roll < 5) {
      return {kind: "plain"};
    }
    if (roll < 7) {
      return {kind: "switch", to: rng.pick(SEND_ORDER_CHATS)};
    }
    return {kind: "detached", to: rng.pick(SEND_ORDER_CHATS)};
  }),
});

const runSendOrderScenario = async (seed: number): Promise<void> => {
  const rng = rngOf(seed);
  const script = makeSendOrderScript(rng);
  const failures: string[] = [];
  installRoute((request) => {
    if (!request.url.endsWith("/gpt/prompt")) {
      return new Response("{}", {status: 404});
    }
    const historyId = String(request.body?.historyId);
    const requestId = request.headers["x-request-id"];
    return finishedBody([
      sse({historyId, requestId, started: true, streamId: `s-${requestId}`}, "1"),
      sse({done: true, historyId}, "2"),
    ]);
  });
  // The next account lookup waits this long; a bound op sets it for its own binding's lookup.
  let nextLookupMs = 0;
  const provider: AuthProvider = {
    getToken: async () => "tok-1",
    getUserId: async () => {
      const wait = nextLookupMs;
      nextLookupMs = 0;
      if (wait > 0) {
        await realSleep(wait);
      }
      return "u1";
    },
    onAuthChange: () => () => {},
  };
  const {result, unmount} = renderHook(() =>
    useGptConversation({authProvider: provider, baseUrl: BASE_URL, historyId: "h1"})
  );
  // Per chat, the prompts in the order the user sent them there.
  const expected = new Map<string, string[]>();
  const expectAt = (chat: string, prompt: string): void => {
    expected.set(chat, [...(expected.get(chat) ?? []), prompt]);
  };
  const sends: Promise<void>[] = [];
  try {
    await settle(10);
    let open = "h1";
    const runOp = (op: SendOrderOp, index: number): void => {
      const prompt = `p${index}`;
      if (op.kind === "switch") {
        open = op.to;
        result.current.reset(op.to);
        return;
      }
      if (op.kind === "detached") {
        expectAt(op.to, prompt);
        sends.push(result.current.sendDetached({historyId: op.to, prompt}).catch(() => {}));
        return;
      }
      expectAt(open, prompt);
      if (op.kind === "plain") {
        sends.push(result.current.send({prompt}).catch(() => {}));
        return;
      }
      nextLookupMs = op.lookupMs;
      const binding = result.current.bindSend();
      nextLookupMs = 0;
      sends.push(result.current.send({binding, prompt}).catch(() => {}));
    };
    if (script.isOneTick) {
      await act(async () => {
        script.ops.forEach(runOp);
      });
    } else {
      for (const [index, op] of script.ops.entries()) {
        await act(async () => {
          runOp(op, index);
        });
        await settle(5);
      }
    }
    let isSettled = false;
    void Promise.all(sends).then(() => {
      isSettled = true;
    });
    if (!(await waitUntil(() => isSettled, 3000))) {
      failures.push("not every send settled");
    }
    // Per chat, each send's first request, in the order the server received them.
    const seen = new Set<string>();
    const received = new Map<string, string[]>();
    for (const request of requests) {
      const requestId = request.headers["x-request-id"];
      if (!request.url.endsWith("/gpt/prompt") || !requestId || seen.has(requestId)) {
        continue;
      }
      seen.add(requestId);
      const chat = String(request.body?.historyId);
      received.set(chat, [...(received.get(chat) ?? []), String(request.body?.prompt)]);
    }
    for (const chat of SEND_ORDER_CHATS) {
      const want = (expected.get(chat) ?? []).join(",");
      const got = (received.get(chat) ?? []).join(",");
      if (want !== got) {
        failures.push(`${chat} received ${got || "nothing"}, sent ${want || "nothing"}`);
      }
    }
  } finally {
    unmount();
  }
  report("sendOrder", seed, script, failures);
};

// ---------------------------------------------------------------------------------------------
// Family I: sends across chats while one chat's account lookup or server answer stalls.
// ---------------------------------------------------------------------------------------------

type CrossChatOp =
  | {kind: "bound"; isStalled: boolean}
  | {kind: "plain"}
  | {kind: "switch"; to: string}
  | {kind: "detached"; to: string};

interface CrossChatScript {
  /** Whether the server holds every answer to `h1` until the cross-chat check is done. */
  isH1Held: boolean;
  /** Whether the ops are made in one tick, or with a short pause after each. */
  isOneTick: boolean;
  ops: CrossChatOp[];
}

const CROSS_CHAT_TIMEOUT_MS = 400;
/** How soon a send to a chat nothing holds must have gone out. */
const CROSS_CHAT_BOUND_MS = 200;
const REFUSAL_PATTERN = /account/i;

const makeCrossChatScript = (rng: Rng): CrossChatScript => ({
  isH1Held: rng.chance(0.5),
  isOneTick: rng.chance(0.5),
  ops: [
    // Every script opens with a send in h1 whose account lookup may hang.
    {isStalled: rng.chance(0.7), kind: "bound"},
    ...Array.from({length: rng.int(2, 6)}, (): CrossChatOp => {
      const roll = rng.int(0, 9);
      if (roll < 3) {
        return {isStalled: rng.chance(0.5), kind: "bound"};
      }
      if (roll < 5) {
        return {kind: "plain"};
      }
      if (roll < 8) {
        return {kind: "switch", to: rng.pick(["h2", "h3", "h1"])};
      }
      return {kind: "detached", to: rng.pick(["h2", "h3"])};
    }),
  ],
});

interface CrossChatSend {
  chat: string;
  madeAt: number;
  /** The chat open when it was made (its own chat for an on-screen send). */
  madeIn: string;
  outcome?: "rejected" | "resolved";
  prompt: string;
}

const runCrossChatScenario = async (seed: number): Promise<void> => {
  const rng = rngOf(seed);
  const script = makeCrossChatScript(rng);
  const failures: string[] = [];
  let releaseH1: () => void = () => {};
  const h1Released = new Promise<void>((resolve) => {
    releaseH1 = resolve;
  });
  installRoute(async (request) => {
    if (!request.url.endsWith("/gpt/prompt")) {
      return new Response("{}", {status: 404});
    }
    const historyId = String(request.body?.historyId);
    if (script.isH1Held && historyId === "h1") {
      await h1Released;
    }
    const requestId = request.headers["x-request-id"];
    return finishedBody([
      sse({historyId, requestId, started: true, streamId: `s-${requestId}`}, "1"),
      sse({done: true, historyId}, "2"),
    ]);
  });
  // A lookup made while `isStalling` holds never answers: an account check of that send hangs.
  let isStalling = false;
  const provider: AuthProvider = {
    getToken: async () => "tok-1",
    getUserId: () => (isStalling ? new Promise<string>(() => {}) : Promise.resolve("u1")),
    onAuthChange: () => () => {},
  };
  // Every render's open chat and error, to find a refusal shown in a chat it was not made in.
  let open = "h1";
  const errorsShown: Array<{chat: string; message: string}> = [];
  const {result, unmount} = renderHook(() => {
    const conversation = useGptConversation({
      authProvider: provider,
      baseUrl: BASE_URL,
      historyId: "h1",
      sendTimeoutMs: CROSS_CHAT_TIMEOUT_MS,
    });
    if (conversation.error) {
      errorsShown.push({chat: open, message: conversation.error.message});
    }
    return conversation;
  });
  const sends: CrossChatSend[] = [];
  const settled: Promise<void>[] = [];
  const track = (entry: CrossChatSend, sending: Promise<void>): void => {
    sends.push(entry);
    settled.push(
      sending.then(
        () => {
          entry.outcome = "resolved";
        },
        () => {
          entry.outcome = "rejected";
        }
      )
    );
  };
  try {
    await settle(10);
    const runOp = (op: CrossChatOp, index: number): void => {
      const prompt = `p${index}`;
      const madeAt = performance.now();
      if (op.kind === "switch") {
        open = op.to;
        result.current.reset(op.to);
        return;
      }
      if (op.kind === "detached") {
        track(
          {chat: op.to, madeAt, madeIn: open, prompt},
          result.current.sendDetached({historyId: op.to, prompt})
        );
        return;
      }
      if (op.kind === "plain") {
        track({chat: open, madeAt, madeIn: open, prompt}, result.current.send({prompt}));
        return;
      }
      // Only a send made in h1 stalls, so h2 and h3 have nothing of their own holding them.
      isStalling = op.isStalled && open === "h1";
      const binding = result.current.bindSend();
      const sending = result.current.send({binding, prompt});
      isStalling = false;
      track({chat: open, madeAt, madeIn: open, prompt}, sending);
    };
    if (script.isOneTick) {
      await act(async () => {
        script.ops.forEach(runOp);
      });
    } else {
      for (const [index, op] of script.ops.entries()) {
        await act(async () => {
          runOp(op, index);
        });
        await settle(5);
      }
    }
    // (b) Nothing of h1 holds another chat: each send to h2 or h3 went out within the bound.
    await settle(CROSS_CHAT_BOUND_MS);
    const firstPostOf = (prompt: string): Request | undefined =>
      requests.find(
        (request) => request.url.endsWith("/gpt/prompt") && request.body?.prompt === prompt
      );
    for (const send of sends) {
      if (send.chat === "h1") {
        continue;
      }
      const posted = firstPostOf(send.prompt);
      if (!posted) {
        failures.push(
          `${send.prompt} to ${send.chat} had not gone out after ${CROSS_CHAT_BOUND_MS} ms`
        );
      }
    }
    releaseH1();
    let isSettled = false;
    void Promise.all(settled).then(() => {
      isSettled = true;
    });
    if (!(await waitUntil(() => isSettled, 4000))) {
      failures.push(
        `sends never settled: ${sends
          .filter((send) => !send.outcome)
          .map((send) => send.prompt)
          .join(",")}`
      );
    }
    await settle(20);
    // (c) A send that never reached the server tells its caller: its promise rejects.
    for (const send of sends) {
      if (!firstPostOf(send.prompt) && send.outcome === "resolved") {
        failures.push(`${send.prompt} never went out, but its send resolved`);
      }
    }
    // (c) A refusal shows only in the chat its send was made in.
    const refusedIn = new Set(
      sends.filter((send) => !firstPostOf(send.prompt)).map((send) => send.madeIn)
    );
    const misplaced = errorsShown.find(
      (shown) => REFUSAL_PATTERN.test(shown.message) && !refusedIn.has(shown.chat)
    );
    if (misplaced) {
      failures.push(`a refusal showed in ${misplaced.chat}: ${misplaced.message}`);
    }
  } finally {
    releaseH1();
    unmount();
  }
  report("crossChat", seed, script, failures);
};

// ---------------------------------------------------------------------------------------------
// Family J: an account lookup that answers after the hook adopted the next account.
// ---------------------------------------------------------------------------------------------

interface LateLookupScript {
  /** What started the previous account's slow lookup: an auth change, or a bound send. */
  source: "authChange" | "boundSend";
  /** How long the previous account's lookups take to answer. */
  slowMs: number;
  /** Whether the new account sends in its chat before the slow lookup answers. */
  isSending: boolean;
}

const makeLateLookupScript = (rng: Rng): LateLookupScript => ({
  isSending: rng.chance(0.6),
  slowMs: rng.pick([40, 80]),
  source: rng.pick(["authChange", "boundSend"] as const),
});

const runLateLookupScenario = async (seed: number): Promise<void> => {
  const rng = rngOf(seed);
  const script = makeLateLookupScript(rng);
  const failures: string[] = [];
  installRoute((request) => {
    if (!request.url.endsWith("/gpt/prompt")) {
      return new Response("{}", {status: 404});
    }
    const historyId = String(request.body?.historyId);
    const requestId = request.headers["x-request-id"];
    return finishedBody([
      sse({historyId, requestId, started: true, streamId: `s-${requestId}`}, "1"),
      sse({done: true, historyId}, "2"),
    ]);
  });
  // u1 signed in. While `isSlow`, a lookup answers who was signed in when it was asked, late.
  let userId = "u1";
  let isSlow = false;
  const listeners = new Set<() => void>();
  const provider: AuthProvider = {
    getToken: async () => `tok-${userId}`,
    getUserId: async () => {
      const asked = userId;
      if (isSlow) {
        await realSleep(script.slowMs);
      }
      return asked;
    },
    onAuthChange: (callback) => {
      listeners.add(callback);
      return () => listeners.delete(callback);
    },
  };
  const notify = (): void => {
    for (const listener of listeners) {
      listener();
    }
  };
  const {result, unmount} = renderHook(() =>
    useGptConversation({authProvider: provider, baseUrl: BASE_URL, historyId: "h1"})
  );
  let sendFailure: unknown;
  try {
    await settle(20);
    await act(async () => {
      result.current.reset("h1", {messages: [{text: "hello-a", type: "user"}]});
    });
    // The previous account's lookup starts, and answers only after the next account signed in.
    await act(async () => {
      isSlow = true;
      if (script.source === "authChange") {
        notify();
      } else {
        void result.current
          .send({binding: result.current.bindSend(), prompt: "a-msg"})
          .catch(() => {});
      }
    });
    await settle(5);
    await act(async () => {
      isSlow = false;
      userId = "u2";
      notify();
    });
    await settle(15);
    await act(async () => {
      result.current.reset("h2", {messages: [{text: "hello-b", type: "user"}]});
    });
    if (script.isSending) {
      await act(async () => {
        void result.current.send({prompt: "b-msg"}).catch((caught: unknown) => {
          sendFailure = caught;
        });
      });
    }
    await settle(script.slowMs + 60);
    const shown = shownRows(result.current.view)
      .map((row) => String(row.text ?? ""))
      .join("|");
    if (!shown.includes("hello-b")) {
      failures.push(`the next account's chat was dropped: ${shown || "nothing"}`);
    }
    if (shown.includes("hello-a") || shown.includes("a-msg")) {
      failures.push(`the previous account's rows show: ${shown}`);
    }
    if (script.isSending) {
      const posted = requests.filter((request) => request.body?.prompt === "b-msg");
      if (
        posted.length === 0 ||
        posted.some((request) => request.headers.authorization !== "Bearer tok-u2")
      ) {
        failures.push(`the next account's send did not go out as it: ${posted.length} posts`);
      }
      if (sendFailure !== undefined || result.current.error) {
        failures.push(
          `the next account's send failed: ${String(sendFailure ?? result.current.error?.message)}`
        );
      }
    }
    const leaked = requests.filter(
      (request) =>
        request.body?.prompt === "a-msg" && request.headers.authorization === "Bearer tok-u2"
    );
    if (leaked.length > 0) {
      failures.push("the previous account's send went out under the next account");
    }
  } finally {
    unmount();
  }
  report("lateLookup", seed, script, failures);
};

// ---------------------------------------------------------------------------------------------
// Family K: a send made while the account the hook holds is not settled yet.
// ---------------------------------------------------------------------------------------------

interface AccountFenceScript {
  /**
   * The case: a send before the first account lookup answers, with no change, with another
   * account signing in before that lookup answers (its lookup answering first), or an auth change
   * whose lookup is still pending when the send is made, for the same user or another one.
   */
  kind: "firstSame" | "firstOther" | "pendingSame" | "pendingOther";
  /** Whether the send is made before or after the provider reports the change. */
  sendAt: "beforeChange" | "afterChange";
  /** How long the held lookup takes to answer. */
  heldMs: number;
}

const makeAccountFenceScript = (rng: Rng): AccountFenceScript => ({
  heldMs: rng.pick([20, 60]),
  kind: rng.pick(["firstSame", "firstOther", "pendingSame", "pendingOther"] as const),
  sendAt: rng.pick(["beforeChange", "afterChange"] as const),
});

const runAccountFenceScenario = async (seed: number): Promise<void> => {
  const rng = rngOf(seed);
  const script = makeAccountFenceScript(rng);
  const failures: string[] = [];
  installRoute((request) => {
    if (!request.url.endsWith("/gpt/prompt")) {
      return new Response("{}", {status: 404});
    }
    const historyId = String(request.body?.historyId);
    const requestId = request.headers["x-request-id"];
    return finishedBody([
      sse({historyId, requestId, started: true, streamId: `s-${requestId}`}, "1"),
      sse({done: true, historyId}, "2"),
    ]);
  });
  const isFirst = script.kind === "firstSame" || script.kind === "firstOther";
  const isOther = script.kind === "firstOther" || script.kind === "pendingOther";
  // u1 is signed in. A lookup asked while `holdNext` is set answers who was signed in when it was
  // asked, but only once `release` runs; the others answer at once.
  let userId = "u1";
  let token = "tok-u1";
  let holdNext = isFirst;
  const held: Array<() => void> = [];
  const listeners = new Set<() => void>();
  const provider: AuthProvider = {
    getToken: async () => token,
    getUserId: () => {
      const asked = userId;
      if (!holdNext) {
        return Promise.resolve(asked);
      }
      holdNext = false;
      return new Promise<string>((resolve) => {
        held.push(() => resolve(asked));
      });
    },
    onAuthChange: (callback) => {
      listeners.add(callback);
      return () => listeners.delete(callback);
    },
  };
  const change = (): void => {
    if (isOther) {
      userId = "u2";
      token = "tok-u2";
    } else {
      // A token rotation: the same user, a new token.
      token = "tok-u1b";
    }
    // The first account's lookup stays held; for a pending change, the change's own lookup does.
    holdNext = !isFirst;
    for (const listener of listeners) {
      listener();
    }
  };
  const {result, unmount} = renderHook(() =>
    useGptConversation({authProvider: provider, baseUrl: BASE_URL, historyId: "h1"})
  );
  let outcome = "pending" as "pending" | "resolved" | "rejected";
  let rejection: unknown;
  const sendNow = (): void => {
    result.current.send({prompt: "secret-a"}).then(
      () => {
        outcome = "resolved";
      },
      (caught: unknown) => {
        outcome = "rejected";
        rejection = caught;
      }
    );
  };
  try {
    if (!isFirst) {
      // The first lookup answered: the hook holds u1.
      await settle(20);
    }
    await act(async () => {
      if (script.kind === "firstSame") {
        sendNow();
      } else if (script.sendAt === "beforeChange") {
        // The send is made under u1; its request is checked after the provider reported the change.
        sendNow();
        change();
      } else {
        change();
        sendNow();
      }
    });
    await settle(script.heldMs);
    await act(async () => {
      for (const release of held) {
        release();
      }
    });
    if (!(await waitUntil(() => outcome !== "pending", 3000))) {
      failures.push("the send never settled");
    }
    await settle(20);
    const posts = requests.filter((request) => request.body?.prompt === "secret-a");
    const tokens = posts.map((request) => request.headers.authorization).join(",");
    // A send made after another account signed in, before the hook knew any account, is that
    // account's own send.
    const isNewAccountsSend = script.kind === "firstOther" && script.sendAt === "afterChange";
    if (isNewAccountsSend) {
      if (posts.length !== 1 || tokens !== "Bearer tok-u2" || outcome !== "resolved") {
        failures.push(`the new account's send did not go out once as it: ${tokens} ${outcome}`);
      }
    } else if (isOther) {
      if (posts.length > 0) {
        failures.push(`the send went out after another account signed in: ${tokens}`);
      }
      if (outcome !== "rejected" || !(rejection instanceof Error)) {
        failures.push(`the refused send did not reject to its caller: ${outcome}`);
      }
    } else if (
      posts.length !== 1 ||
      !tokens.startsWith("Bearer tok-u1") ||
      outcome !== "resolved"
    ) {
      failures.push(
        `a send under an unchanged account did not go out once: ${tokens || "no posts"} ${outcome} ${String(rejection)}`
      );
    }
  } finally {
    unmount();
  }
  report("accountFence", seed, script, failures);
};

// ---------------------------------------------------------------------------------------------
// Family L: the server refuses a send (4xx) as the user leaves its chat.
// ---------------------------------------------------------------------------------------------

interface RefusalSwitchScript {
  /** The refusal's status. */
  status: 400 | 403 | 413 | 429;
  /** When the user leaves the chat: before the refusal's headers arrive, or while its body is read. */
  switchAt: "beforeHeaders" | "duringBody";
  /** Whether the user is back on the chat when the refusal lands. */
  isBack: boolean;
  /**
   * Who refuses the send: the server, or the hook, because another account signed in while the
   * send's token read was pending (the provider has not reported the change).
   */
  refusedBy: "server" | "account";
}

const makeRefusalSwitchScript = (rng: Rng): RefusalSwitchScript => ({
  isBack: rng.chance(0.4),
  refusedBy: rng.pick(["server", "account"] as const),
  status: rng.pick([400, 403, 413, 429] as const),
  switchAt: rng.pick(["beforeHeaders", "duringBody"] as const),
});

const runRefusalSwitchScenario = async (seed: number): Promise<void> => {
  const rng = rngOf(seed);
  const script = makeRefusalSwitchScript(rng);
  const failures: string[] = [];
  let answerHeaders: () => void = () => {};
  const headersHeld = new Promise<void>((resolve) => {
    answerHeaders = resolve;
  });
  let finishBody: () => void = () => {};
  installRoute(async (request) => {
    if (!request.url.endsWith("/gpt/prompt")) {
      return new Response("{}", {status: 404});
    }
    if (request.body?.historyId !== "h1") {
      const requestId = request.headers["x-request-id"];
      return finishedBody([
        sse({historyId: "h2", requestId, started: true, streamId: `s-${requestId}`}, "1"),
        sse({done: true, historyId: "h2"}, "2"),
      ]);
    }
    await headersHeld;
    const body = openBody();
    finishBody = (): void => {
      body.push(JSON.stringify({title: `Refused ${script.status}`}));
      body.close();
    };
    return new Response(body.response.body, {
      headers: {"content-type": "application/json"},
      status: script.status,
    });
  });
  // u1 signed in. While `isTokenHeld`, a token read answers only once `releaseTokens` runs.
  let userId = "u1";
  let isTokenHeld = false;
  const heldTokens: Array<() => void> = [];
  const provider: AuthProvider = {
    getToken: () =>
      isTokenHeld
        ? new Promise<string>((resolve) => {
            heldTokens.push(() => resolve(`tok-${userId}`));
          })
        : Promise.resolve(`tok-${userId}`),
    getUserId: async () => userId,
    onAuthChange: () => () => {},
  };
  const releaseTokens = (): void => {
    isTokenHeld = false;
    for (const release of heldTokens.splice(0)) {
      release();
    }
  };
  const {result, unmount} = renderHook(() =>
    useGptConversation({
      authProvider: provider,
      baseUrl: BASE_URL,
      historyId: "h1",
      sendTimeoutMs: 1000,
    })
  );
  let outcome = "pending" as "pending" | "resolved" | "rejected";
  let rejection: unknown;
  try {
    await settle(20);
    isTokenHeld = script.refusedBy === "account";
    await act(async () => {
      result.current.send({prompt: "refused"}).then(
        () => {
          outcome = "resolved";
        },
        (caught: unknown) => {
          outcome = "rejected";
          rejection = caught;
        }
      );
    });
    await settle(20);
    const leave = async (): Promise<void> => {
      await act(async () => {
        result.current.reset("h2");
      });
      if (script.isBack) {
        await act(async () => {
          result.current.reset("h1");
        });
      }
    };
    if (script.refusedBy === "account") {
      // Another account signs in while the send's token read is pending, unreported.
      await leave();
      await act(async () => {
        userId = "u2";
        releaseTokens();
      });
    } else if (script.switchAt === "beforeHeaders") {
      await leave();
      answerHeaders();
      await settle(20);
      finishBody();
    } else {
      answerHeaders();
      await settle(20);
      await leave();
      finishBody();
    }
    if (!(await waitUntil(() => outcome !== "pending", 3000))) {
      failures.push("the send never settled");
    }
    await settle(50);
    const posts = requests.filter((request) => request.body?.prompt === "refused");
    if (script.refusedBy === "account") {
      if (posts.length > 0) {
        failures.push(`the send went out after another account signed in: ${posts.length}`);
      }
      if (outcome !== "rejected") {
        failures.push(`the send refused for its account ${outcome}`);
      }
      if (result.current.error) {
        failures.push(`an account refusal showed as the chat's error: ${result.current.error}`);
      }
      report("refusalSwitch", seed, script, failures);
      return;
    }
    if (posts.length !== 1) {
      failures.push(`the refused send was posted ${posts.length} times`);
    }
    if (outcome !== "rejected") {
      failures.push(`the refused send ${outcome}`);
    } else if (!String((rejection as Error)?.message).includes(`Refused ${script.status}`)) {
      failures.push(`the send rejected with another error: ${String(rejection)}`);
    }
    if (script.isBack && !result.current.error?.message.includes(`Refused ${script.status}`)) {
      failures.push(`back on its chat, the refusal does not show: ${result.current.error}`);
    }
    if (!script.isBack && result.current.error) {
      failures.push(`the refusal showed in another chat: ${result.current.error.message}`);
    }
  } finally {
    answerHeaders();
    finishBody();
    unmount();
  }
  report("refusalSwitch", seed, script, failures);
};

// ---------------------------------------------------------------------------------------------
// Family N: an `{error}` ends a send's own response before any frame confirmed it.
// ---------------------------------------------------------------------------------------------

interface PreAcceptErrorScript {
  /**
   * The chat's engine: the durable engine says `refused: true` or `refused: false` on every
   * `{error}` and sends `{view}` frames; the legacy engine sends neither.
   */
  engine: "durable" | "legacy";
  /** Whether an earlier send ran on the chat before the probe, or the probe is its first send. */
  hasEarlierSend: boolean;
  /** Whether a `{done}` follows the error on the probe's own response. */
  isFollowedByDone: boolean;
  /** The durable engine's `refused` field on the error; unused on the legacy engine. */
  isRefused: boolean;
  /** Where the user is when the error lands: on the chat, gone, or gone and back. */
  place: "stay" | "leave" | "leaveAndBack";
  /** How the probe's response ends: the server closes it, or the connection fails. */
  ending: "close" | "cut";
}

const makePreAcceptErrorScript = (rng: Rng): PreAcceptErrorScript => {
  const engine = rng.pick(["durable", "legacy"] as const);
  const place = rng.pick(["stay", "leave", "leaveAndBack"] as const);
  return {
    // Drawn last, so every earlier seed keeps the rest of its script.
    ending: rng.pick(["close", "cut"] as const),
    engine,
    hasEarlierSend: rng.chance(0.5),
    // A let-go send reads only the first frame of its response, so on the legacy engine (no
    // field) a `{done}` after the error matters only while the user stays on the chat.
    isFollowedByDone: (engine === "durable" || place === "stay") && rng.chance(0.3),
    isRefused: engine === "durable" && rng.chance(0.5),
    place,
  };
};

const runPreAcceptErrorScenario = async (seed: number): Promise<void> => {
  const rng = rngOf(seed);
  const script = makePreAcceptErrorScript(rng);
  const failures: string[] = [];
  const isDurable = script.engine === "durable";
  const probe = openBody();
  let probePosts = 0;
  installRoute((request) => {
    if (request.method === "GET" && request.url.endsWith("/gpt/histories/h1/stream")) {
      // The accepted turn failed: its resume ends it.
      return finishedBody([
        sse({view: {historyId: "h1", messages: [{text: "probe", type: "user"}]}}, "5"),
        sse({done: true}, "6"),
      ]);
    }
    if (!request.url.endsWith("/gpt/prompt")) {
      return new Response("{}", {status: 404});
    }
    const requestId = request.headers["x-request-id"];
    if (request.body?.historyId !== "h1") {
      return finishedBody([
        sse({historyId: "h2", requestId, started: true, streamId: `s-${requestId}`}, "1"),
        sse({done: true, historyId: "h2"}, "2"),
      ]);
    }
    if (request.body?.prompt === "first") {
      const started = {historyId: "h1", requestId, started: true, streamId: "s1"};
      return finishedBody(
        isDurable
          ? [
              sse(started, "1"),
              sse({view: {historyId: "h1", messages: [{text: "first", type: "user"}]}}, "1.1"),
              sse({done: true}, "2"),
            ]
          : [sse(started), sse({done: true})]
      );
    }
    if (probePosts > 0) {
      // A repeat of the accepted request joins the turn it started (the durable engine).
      probePosts += 1;
      return finishedBody([
        sse({historyId: "h1", requestId, started: true, streamId: "s-probe"}, "7"),
        sse({error: "prompt-failed", refused: false}, "8"),
        sse({done: true}, "9"),
      ]);
    }
    probePosts += 1;
    return probe.response;
  });
  const {result, unmount} = renderHook(() =>
    useGptConversation({authProvider, baseUrl: BASE_URL, historyId: "h1", sendTimeoutMs: 1000})
  );
  let outcome = "pending" as "pending" | "resolved" | "rejected";
  let rejection: unknown;
  try {
    if (script.hasEarlierSend) {
      await act(async () => {
        await result.current.send({prompt: "first"});
      });
    }
    await act(async () => {
      result.current.send({prompt: "probe"}).then(
        () => {
          outcome = "resolved";
        },
        (caught: unknown) => {
          outcome = "rejected";
          rejection = caught;
        }
      );
    });
    await settle(20);
    if (script.place !== "stay") {
      await act(async () => {
        result.current.reset("h2");
      });
      if (script.place === "leaveAndBack") {
        await act(async () => {
          result.current.reset("h1");
        });
      }
    }
    probe.push(sse({error: "prompt-failed", ...(isDurable ? {refused: script.isRefused} : {})}));
    if (script.isFollowedByDone) {
      probe.push(sse({done: true}));
    }
    if (script.ending === "cut") {
      // Read what was sent first: a failed body drops the chunks its reader has not taken yet.
      await settle(20);
      probe.fail();
    } else {
      probe.close();
    }
    if (!(await waitUntil(() => outcome !== "pending", 3000))) {
      failures.push("the send never settled");
    }
    await settle(50);
    const posts = requests.filter((request) => request.body?.prompt === "probe");
    // A durable send accepted with no `{done}` and no turn named goes out once more under its
    // request id, which joins the turn it started.
    const isJoined =
      isDurable && !script.isRefused && !script.isFollowedByDone && script.place === "stay";
    if (posts.length !== (isJoined ? 2 : 1)) {
      failures.push(`the send was posted ${posts.length} times`);
    }
    if (new Set(posts.map((request) => request.headers["x-request-id"])).size !== 1) {
      failures.push("the send went out again under another request id");
    }
    // The durable engine's field decides, however the response ends; with none (legacy), an
    // unnumbered error refuses the send only when the server ends the body with no `{done}`
    // after it: a cut connection decides nothing (on screen the chat resumes, off screen the
    // send counts as delivered).
    const isRefused = isDurable
      ? script.isRefused
      : !script.isFollowedByDone && script.ending === "close";
    if (isRefused) {
      if (outcome !== "rejected") {
        failures.push(`the refused send ${outcome}`);
      } else if ((rejection as Error)?.message !== "prompt-failed") {
        failures.push(`the send rejected with another error: ${String(rejection)}`);
      }
      if (requests.some((request) => request.url.endsWith("/stream"))) {
        failures.push("a refused send resumed its chat");
      }
    } else if (outcome !== "resolved") {
      failures.push(`an accepted send whose turn failed ${outcome}: ${String(rejection)}`);
    }
    const isOnChat = script.place !== "leave";
    const shown = result.current.error?.message;
    if (script.place === "stay" && shown !== "prompt-failed") {
      failures.push(`the error does not show in its chat: ${shown}`);
    }
    if (!isOnChat && shown !== undefined) {
      failures.push(`the error showed in another chat: ${shown}`);
    }
  } finally {
    probe.close();
    unmount();
  }
  report("preAcceptError", seed, script, failures);
};

// ---------------------------------------------------------------------------------------------
// Family M: the bearer token and the confirmed account change apart, as Better Auth's do.
// ---------------------------------------------------------------------------------------------

interface TokenSplitScript {
  /**
   * When another account's bearer lands in the local cache: before the send, just after it (before
   * its request reads a token), while a session read of the send is in flight, or never.
   */
  switchAt: "beforeSend" | "afterSend" | "duringRead" | "never";
  /** How session reads answer once the send is made: at once, late, or failing (offline). */
  session: "ok" | "slow" | "fail";
  /** Whether the session atom reports the new account, and after how long. */
  emitMs: number | undefined;
  /** Whether session reads fail while the screen mounts (the app opened offline). */
  isOfflineAtMount: boolean;
}

const makeTokenSplitScript = (rng: Rng): TokenSplitScript => ({
  emitMs: rng.chance(0.5) ? rng.pick([0, 30]) : undefined,
  isOfflineAtMount: rng.chance(0.4),
  session: rng.pick(["ok", "slow", "fail"] as const),
  switchAt: rng.pick(["beforeSend", "afterSend", "duringRead", "never"] as const),
});

const runTokenSplitScenario = async (seed: number): Promise<void> => {
  const rng = rngOf(seed);
  const script = makeTokenSplitScript(rng);
  const failures: string[] = [];
  installRoute((request) => {
    if (!request.url.endsWith("/gpt/prompt")) {
      return new Response("{}", {status: 404});
    }
    const historyId = String(request.body?.historyId);
    const requestId = request.headers["x-request-id"];
    return finishedBody([
      sse({historyId, requestId, started: true, streamId: `s-${requestId}`}, "1"),
      sse({done: true, historyId}, "2"),
    ]);
  });
  // The bearer cache and the session server: a session read answers for the bearer it was sent
  // with. A new sign-in writes the bearer first; the atom reports it later, or not at all.
  let bearer = "tok-u1";
  let sessionMode: TokenSplitScript["session"] = script.isOfflineAtMount ? "fail" : "ok";
  let onRead: (() => void) | undefined;
  const userOf = (token: string): string => token.slice("tok-".length);
  const atomListeners = new Set<(value: unknown) => void>();
  const client = {
    getSession: async (): Promise<unknown> => {
      const sentWith = bearer;
      const hook = onRead;
      onRead = undefined;
      hook?.();
      if (sessionMode === "fail") {
        throw new TypeError("offline");
      }
      if (sessionMode === "slow") {
        await realSleep(20);
      }
      return {data: {session: {token: sentWith}, user: {id: userOf(sentWith)}}};
    },
    useSession: {
      subscribe: (listener: (value: unknown) => void): (() => void) => {
        atomListeners.add(listener);
        // Offline, the atom holds the failed read, which confirms no one.
        listener(
          sessionMode === "fail"
            ? {data: null, error: {message: "offline", status: 0}}
            : {data: {session: {token: bearer}, user: {id: userOf(bearer)}}}
        );
        return () => atomListeners.delete(listener);
      },
    },
  };
  const provider = betterAuthAdapter(client as never, {getBearerToken: () => bearer});
  const switchAccount = (): void => {
    bearer = "tok-u2";
    if (script.emitMs === undefined) {
      return;
    }
    const emit = (): void => {
      for (const listener of atomListeners) {
        listener({data: {session: {token: "tok-u2"}, user: {id: "u2"}}});
      }
    };
    if (script.emitMs === 0) {
      emit();
    } else {
      realSetTimeout(emit, script.emitMs);
    }
  };
  const {result, unmount} = renderHook(() =>
    useGptConversation({authProvider: provider, baseUrl: BASE_URL, historyId: "h1"})
  );
  let outcome = "pending" as "pending" | "resolved" | "rejected";
  try {
    await settle(20);
    await act(async () => {
      result.current.reset("h1", {messages: [{text: "hello-u1", type: "user"}]});
    });
    await act(async () => {
      sessionMode = script.session;
      if (script.switchAt === "beforeSend") {
        switchAccount();
      }
    });
    await settle(5);
    // The account the screen shows when the send is made: the send is that account's.
    const shownAtSend = shownRows(result.current.view)
      .map((row) => String(row.text ?? ""))
      .join("|");
    const sendAccount = shownAtSend.includes("hello-u1") ? "u1" : "u2";
    await act(async () => {
      if (script.switchAt === "duringRead") {
        onRead = switchAccount;
      }
      result.current.send({prompt: "secret-p"}).then(
        () => {
          outcome = "resolved";
        },
        () => {
          outcome = "rejected";
        }
      );
      if (script.switchAt === "afterSend") {
        switchAccount();
      }
    });
    if (!(await waitUntil(() => outcome !== "pending", 4000))) {
      failures.push("the send never settled");
    }
    await settle(40);
    const posts = requests.filter((request) => request.body?.prompt === "secret-p");
    const tokens = posts.map((request) => request.headers.authorization);
    const foreign = tokens.filter((token) => token !== `Bearer tok-${sendAccount}`);
    if (foreign.length > 0) {
      failures.push(`${sendAccount}'s send went out as ${foreign.join(",")}`);
    }
    if (posts.length === 0 && outcome === "resolved") {
      failures.push("a send that never went out resolved");
    }
    if (script.switchAt === "never" && script.session !== "fail") {
      if (posts.length !== 1 || outcome !== "resolved") {
        failures.push(
          `an unchanged account's send did not go out once: ${posts.length} ${outcome}`
        );
      }
    }
  } finally {
    unmount();
  }
  report("tokenSplit", seed, script, failures);
};

// ---------------------------------------------------------------------------------------------
// Family O: a legacy `{error}` answers a send the user left (let go or detached).
// ---------------------------------------------------------------------------------------------

interface LegacyOffScreenScript {
  /** How the send is off screen: let go by a chat switch, or sent detached. */
  path: "letGo" | "detached";
  /** Whether the `{error}` carries an event id (a recorded turn event) or none. */
  isNumbered: boolean;
  /**
   * What follows the error: the turn's `{done}`, the server ending the body, or the connection
   * failing or stalling. After an unnumbered error the answer is then unknown, and the send counts
   * as delivered: the legacy engine does not join a repeat of a turn that failed before its first
   * part, so posting it again would run the prompt twice.
   */
  end: "done" | "eof" | "cut" | "stall";
}

const makeLegacyOffScreenScript = (rng: Rng): LegacyOffScreenScript => ({
  end: rng.pick(["done", "eof", "cut", "stall"] as const),
  isNumbered: rng.chance(0.3),
  path: rng.pick(["letGo", "detached"] as const),
});

const runLegacyOffScreenScenario = async (seed: number): Promise<void> => {
  const rng = rngOf(seed);
  const script = makeLegacyOffScreenScript(rng);
  const failures: string[] = [];
  const probe = openBody();
  let cutProbe: (() => void) | undefined;
  const probeBody = new ReadableStream<Uint8Array>({
    cancel: () => probe.close(),
    start: (controller) => {
      cutProbe = () => controller.error(new TypeError("network error"));
      const reader = probe.response.body?.getReader();
      const pump = async (): Promise<void> => {
        for (;;) {
          const chunk = await reader?.read();
          if (!chunk || chunk.done) {
            try {
              controller.close();
            } catch {
              // already failed
            }
            return;
          }
          try {
            controller.enqueue(chunk.value);
          } catch {
            return;
          }
        }
      };
      void pump();
    },
  });
  let probePosts = 0;
  installRoute((request, signal) => {
    if (!request.url.endsWith("/gpt/prompt")) {
      return hang(signal);
    }
    if (request.body?.prompt === "probe" && probePosts > 0) {
      // A turn that failed before its first part saved no reply row naming the request id, so
      // the legacy engine runs a repeat as a new turn.
      probePosts += 1;
      return finishedBody([sse({text: "ran-again"}), sse({done: true, historyId: "h1"})]);
    }
    if (request.body?.prompt !== "probe") {
      const requestId = request.headers["x-request-id"];
      return finishedBody([
        sse({historyId: "h2", requestId, started: true, streamId: `s-${requestId}`}),
        sse({done: true, historyId: "h2"}),
      ]);
    }
    probePosts += 1;
    return new Response(probeBody, {headers: {"content-type": "text/event-stream"}, status: 200});
  });
  const {result, unmount} = renderHook(() =>
    useGptConversation({authProvider, baseUrl: BASE_URL, historyId: "h1", sendTimeoutMs: 1000})
  );
  let outcome = "pending" as "pending" | "resolved" | "rejected";
  let rejection: unknown;
  const track = (sending: Promise<void>): void => {
    sending.then(
      () => {
        outcome = "resolved";
      },
      (caught: unknown) => {
        outcome = "rejected";
        rejection = caught;
      }
    );
  };
  try {
    await settle(20);
    await act(async () => {
      if (script.path === "detached") {
        result.current.reset("h2");
        track(result.current.sendDetached({historyId: "h1", prompt: "probe"}));
      } else {
        track(result.current.send({prompt: "probe"}));
      }
    });
    await settle(20);
    if (script.path === "letGo") {
      await act(async () => {
        result.current.reset("h2");
      });
    }
    probe.push(sse({error: "prompt-failed"}, script.isNumbered ? "3" : undefined));
    await settle(10);
    if (script.end === "done") {
      probe.push(sse({done: true}, script.isNumbered ? "4" : undefined));
    }
    if (script.end === "cut") {
      cutProbe?.();
    } else if (script.end !== "stall") {
      probe.close();
    }
    if (!(await waitUntil(() => outcome !== "pending", 3000))) {
      failures.push("the send never settled");
    }
    await settle(30);
    const posts = requests.filter((request) => request.body?.prompt === "probe");
    // Whatever follows the error, the send goes out once: a cut or stall after an unnumbered
    // error leaves the answer unknown, and a repeat would run the legacy turn again.
    if (posts.length !== 1) {
      failures.push(`the send was posted ${posts.length} times`);
    }
    if (new Set(posts.map((request) => request.headers["x-request-id"])).size !== 1) {
      failures.push("the send went out again under another request id");
    }
    // One classifier for every path: an unmarked, unnumbered error refuses the send unless a
    // `{done}` follows it on the same response; a numbered one is a recorded, failed turn.
    const isRefused = !script.isNumbered && script.end === "eof";
    if (isRefused) {
      if (outcome !== "rejected" || (rejection as Error)?.message !== "prompt-failed") {
        failures.push(`the refused send ${outcome}: ${String(rejection)}`);
      }
    } else if (outcome !== "resolved") {
      failures.push(`an accepted send whose turn failed ${outcome}: ${String(rejection)}`);
    }
  } finally {
    probe.close();
    unmount();
  }
  report("legacyOffScreen", seed, script, failures);
};

// ---------------------------------------------------------------------------------------------
// Family P: a provider swap whose first lookup fails, then a send while the account is unknown.
// ---------------------------------------------------------------------------------------------

interface UnknownAccountScript {
  /** Whether another account signs in on the new provider while the send's lookup is held. */
  isOtherSignIn: boolean;
  /** Whether the send's own lookup fails (a session read that cannot tell) instead of answering. */
  isOwnLookupFailing: boolean;
  /** Whether the auth change's lookup answers before the send's own lookup does. */
  isChangeFirst: boolean;
  /** How long the send's own lookup is held. */
  heldMs: number;
}

const makeUnknownAccountScript = (rng: Rng): UnknownAccountScript => ({
  heldMs: rng.pick([20, 60]),
  isChangeFirst: rng.chance(0.7),
  isOtherSignIn: rng.chance(0.6),
  isOwnLookupFailing: rng.chance(0.25),
});

const runUnknownAccountScenario = async (seed: number): Promise<void> => {
  const rng = rngOf(seed);
  const script = makeUnknownAccountScript(rng);
  const failures: string[] = [];
  installRoute((request) => {
    if (!request.url.endsWith("/gpt/prompt")) {
      return new Response("{}", {status: 404});
    }
    const requestId = request.headers["x-request-id"];
    return finishedBody([
      sse({historyId: "h1", requestId, started: true, streamId: `s-${requestId}`}, "1"),
      sse({done: true, historyId: "h1"}, "2"),
    ]);
  });
  const first: AuthProvider = {
    getAuthSnapshot: async () => ({token: "tok-A", userId: "A"}),
    getToken: async () => "tok-A",
    getUserId: async () => "A",
    onAuthChange: () => () => {},
  };
  // The second provider: its first lookup fails, the next (the send's own) is held and answers
  // who was signed in when it was asked; every later one answers at once.
  let userId = "A";
  let calls = 0;
  const held: Array<() => void> = [];
  const listeners = new Set<() => void>();
  const snapshotNow = (): {token: string; userId: string} => ({token: `tok-${userId}`, userId});
  const second: AuthProvider = {
    getAuthSnapshot: () => {
      calls += 1;
      if (calls === 1) {
        return Promise.reject(new Error("session read failed"));
      }
      const asked = snapshotNow();
      if (calls === 2) {
        return new Promise((resolve, reject) => {
          held.push(() =>
            script.isOwnLookupFailing ? reject(new Error("session read failed")) : resolve(asked)
          );
        });
      }
      return Promise.resolve(asked);
    },
    getToken: async () => `tok-${userId}`,
    getUserId: async () => userId,
    onAuthChange: (callback) => {
      listeners.add(callback);
      return () => listeners.delete(callback);
    },
  };
  const {result, rerender, unmount} = renderHook(
    ({provider}: {provider: AuthProvider}) =>
      useGptConversation({authProvider: provider, baseUrl: BASE_URL, historyId: "h1"}),
    {initialProps: {provider: first}}
  );
  let outcome = "pending" as "pending" | "resolved" | "rejected";
  let rejection: unknown;
  try {
    await settle(20);
    await act(async () => {
      rerender({provider: second});
    });
    await settle(20);
    await act(async () => {
      result.current.send({prompt: "secret-a"}).then(
        () => {
          outcome = "resolved";
        },
        (caught: unknown) => {
          outcome = "rejected";
          rejection = caught;
        }
      );
    });
    const change = (): void => {
      if (script.isOtherSignIn) {
        userId = "B";
      }
      for (const listener of listeners) {
        listener();
      }
    };
    const release = (): void => {
      for (const answer of held) {
        answer();
      }
    };
    await act(async () => {
      if (script.isChangeFirst) {
        change();
      }
    });
    await settle(script.heldMs);
    await act(async () => {
      release();
      if (!script.isChangeFirst) {
        change();
      }
    });
    if (!(await waitUntil(() => outcome !== "pending", 3000))) {
      failures.push("the send never settled");
    }
    await settle(20);
    const posts = requests.filter((request) => request.body?.prompt === "secret-a");
    const tokens = posts.map((request) => request.headers.authorization).join(",");
    if (script.isOwnLookupFailing) {
      // The send's own lookup named no account: nothing can vouch for it, and a retry reads the
      // same failed answer.
      if (posts.length > 0 || outcome !== "rejected") {
        failures.push(`a send whose own lookup failed went out: ${tokens} ${outcome}`);
      } else if (
        script.isChangeFirst &&
        (rejection as Error)?.message !== "Could not confirm the signed-in account"
      ) {
        failures.push(`a send whose own lookup failed said: ${String(rejection)}`);
      }
    } else if (script.isOtherSignIn) {
      if (posts.some((request) => request.headers.authorization === "Bearer tok-B")) {
        failures.push(`a send made under A went out as B: ${tokens}`);
      }
      if (outcome !== "rejected") {
        failures.push(`a send made under A ${outcome} after B signed in: ${tokens}`);
      }
    } else if (posts.length !== 1 || tokens !== "Bearer tok-A" || outcome !== "resolved") {
      failures.push(`a send under an unchanged account did not go out once: ${tokens} ${outcome}`);
    }
  } finally {
    unmount();
  }
  report("unknownAccount", seed, script, failures);
};

// ---------------------------------------------------------------------------------------------
// Family Q: an accepted send whose response named no turn drops while another turn runs, or a
// send whose first try loses every frame while another turn runs in its chat.
// ---------------------------------------------------------------------------------------------

interface AcceptedNoTurnScript {
  /** Whether the server acknowledged the send as queued before its `{error}`. */
  isQueued: boolean;
  /** How the send's response ends after the error: a clean close or a failed connection. */
  end: "close" | "fail";
  /** Whether the send is a chat's first, to an id this client minted, or goes to a saved chat. */
  chat: "saved" | "new";
  /** Whether the response sends the `{error}` after its acknowledgement (a queued send may not). */
  hasError: boolean;
  /**
   * How the send's first try loses every frame, or `none` when it gets the frames above: the
   * request fails, the server answers 503, or the body closes or fails before any frame.
   */
  firstLoss: "none" | "reject" | "5xx" | "emptyClose" | "emptyFail";
  /**
   * `legacy`: the response's `{error}` states no `refused` and names no turn (the legacy engine
   * fails a turn before its first part so), numbered when `isNumbered`; it never queues.
   */
  engine: "durable" | "legacy";
  isNumbered: boolean;
  /**
   * On the legacy engine, a first try that lost every frame because the engine saved the prompt
   * and failed its turn before the first part: the saved chat ends with the prompt, no reply row
   * after it, and a repeat would run the prompt again.
   */
  isSavedFailedLegacy: boolean;
}

const makeAcceptedNoTurnScript = (rng: Rng): AcceptedNoTurnScript => {
  const end = rng.pick(["close", "fail"] as const);
  const isQueued = rng.chance(0.5);
  // Drawn last, so every earlier seed keeps the rest of its script.
  const chat = rng.pick(["saved", "new"] as const);
  const hasError = !isQueued || rng.chance(0.5);
  // Drawn after the rest, so every earlier seed keeps its script.
  const firstLoss = rng.chance(0.5)
    ? "none"
    : rng.pick(["reject", "5xx", "emptyClose", "emptyFail"] as const);
  // Drawn after the rest, so every earlier durable seed keeps its script.
  const engine = rng.chance(0.3) ? "legacy" : "durable";
  const isLegacy = engine === "legacy";
  const isNumbered = isLegacy && rng.chance(0.5);
  // Drawn last, so every earlier seed keeps the rest of its script.
  const isSavedFailedLegacy =
    isLegacy && firstLoss !== "none" && firstLoss !== "5xx" && rng.chance(0.6);
  return {
    chat,
    end,
    engine,
    firstLoss,
    hasError: hasError || isLegacy,
    isNumbered,
    isQueued: isQueued && !isLegacy,
    isSavedFailedLegacy,
  };
};

/** A response that sends `chunks`, then fails its connection. */
const failingBody = (chunks: string[]): Response => {
  const body = new ReadableStream<Uint8Array>({
    start: (controller) => {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      realSetTimeout(() => controller.error(new TypeError("network error")), 5);
    },
  });
  return new Response(body, {headers: {"content-type": "text/event-stream"}, status: 200});
};

const runAcceptedNoTurnScenario = async (seed: number): Promise<void> => {
  const rng = rngOf(seed);
  const script = makeAcceptedNoTurnScript(rng);
  const failures: string[] = [];
  let probeId: string | undefined;
  installRoute((request) => {
    const streamOf = /\/gpt\/histories\/([^/?]+)\/stream$/.exec(request.url);
    if (request.method === "GET" && streamOf) {
      // The chat's latest turn is another one, another tab's: a view client gets its views.
      const busy = {
        historyId: streamOf[1],
        messages: [{text: "other-prompt", type: "user"}],
        status: "busy",
        streaming: {text: "<other>", toolCalls: []},
      };
      return finishedBody([
        sse({view: busy}, "20"),
        sse({text: " more"}, "21"),
        sse({done: true}, "22"),
      ]);
    }
    if (request.method === "GET" && script.isSavedFailedLegacy && probeId !== undefined) {
      // The legacy engine saved the prompt, then failed its turn before the first part.
      const earlier = script.chat === "saved" ? [{text: "earlier", type: "user"}] : [];
      return new Response(
        JSON.stringify({data: {prompts: [...earlier, {text: "probe", type: "user"}]}}),
        {headers: {"content-type": "application/json"}, status: 200}
      );
    }
    if (request.method === "GET") {
      // The saved chat holds the other tab's turn after its prompt, past this send's.
      return new Response(
        JSON.stringify({
          data: {
            prompts: [
              {text: "probe", type: "user"},
              {text: "other-prompt", type: "user"},
              {status: "streaming", streamId: "s-other", text: "<other>", type: "assistant"},
            ],
          },
        }),
        {headers: {"content-type": "application/json"}, status: 200}
      );
    }
    const requestId = request.headers["x-request-id"];
    const historyId = String(request.body?.historyId);
    if (probeId === undefined) {
      probeId = requestId;
      // The first try loses every frame: only the same request can show the send arrived.
      if (script.firstLoss === "reject") {
        throw new TypeError("Network request failed");
      }
      if (script.firstLoss === "5xx") {
        return new Response("{}", {status: 503});
      }
      if (script.firstLoss !== "none") {
        return script.firstLoss === "emptyClose" ? finishedBody([]) : failingBody([]);
      }
      if (script.engine === "legacy") {
        const legacyError = sse({error: "turn-failed"}, script.isNumbered ? "11" : undefined);
        return script.end === "close" ? finishedBody([legacyError]) : failingBody([legacyError]);
      }
      const frames = [
        ...(script.isQueued ? [sse({historyId, queued: true, requestId}, "10")] : []),
        ...(script.hasError
          ? [sse({error: "turn-failed", refused: false}, script.isQueued ? "11" : undefined)]
          : []),
      ];
      return script.end === "close" ? finishedBody(frames) : failingBody(frames);
    }
    // The same request again joins the turn it started (the durable engine's retry).
    return finishedBody([
      sse({historyId, requestId, started: true, streamId: "s-probe"}, "12"),
      sse({error: "turn-failed", refused: false}, "13"),
      sse({done: true}, "14"),
    ]);
  });
  const isNewChat = script.chat === "new";
  const {result, unmount} = renderHook(() =>
    useGptConversation({
      authProvider,
      baseUrl: BASE_URL,
      historyId: isNewChat ? undefined : "h1",
      sendTimeoutMs: 1000,
    })
  );
  let outcome = "pending" as "pending" | "resolved" | "rejected";
  let rejection: unknown;
  try {
    await settle(20);
    if (!isNewChat) {
      await act(async () => {
        result.current.reset("h1", {messages: [{text: "earlier", type: "user"}]});
      });
    }
    await act(async () => {
      result.current.send({prompt: "probe"}).then(
        () => {
          outcome = "resolved";
        },
        (caught: unknown) => {
          outcome = "rejected";
          rejection = caught;
        }
      );
    });
    if (!(await waitUntil(() => outcome !== "pending", 3000))) {
      failures.push("the send never settled");
    }
    await waitUntil(() => !result.current.isStreaming, 2000);
    await settle(30);
    const shown = shownRows(result.current.view)
      .map((row) => String(row.text ?? ""))
      .join("|");
    if (shown.includes("<other>")) {
      failures.push(`the send followed another turn: ${shown}`);
    }
    if (requests.some((request) => /\/stream$/.test(request.url))) {
      failures.push("the send resumed the chat's latest turn instead of its own");
    }
    const posts = requests.filter((request) => request.body?.prompt === "probe");
    if (posts.some((request) => request.headers["x-request-id"] !== probeId)) {
      failures.push("the send went out again under another request id");
    }
    // A legacy error that named no turn: the legacy engine runs a repeat of such a turn again.
    const isLegacyAnswer = script.engine === "legacy" && script.firstLoss === "none";
    if (isLegacyAnswer && posts.length !== 1) {
      failures.push(`a legacy send that failed before its turn went out ${posts.length} times`);
    }
    // Every frame lost, and the saved chat shows the legacy engine failed the turn it ran.
    if (script.isSavedFailedLegacy && posts.length !== 1) {
      failures.push(`a legacy send whose saved prompt failed went out ${posts.length} times`);
    }
    // An unnumbered legacy error in a body the server ended is a refusal before acceptance.
    const isRefused = isLegacyAnswer && !script.isNumbered && script.end === "close";
    if (isRefused ? outcome !== "rejected" : outcome !== "resolved") {
      failures.push(`the send ${outcome}: ${String(rejection)}`);
    }
  } finally {
    unmount();
  }
  report("acceptedNoTurn", seed, script, failures);
};

describe("useGptConversation frame-sequence properties", () => {
  it("replays, rewinds, stalls and server errors never duplicate text, rewind the cursor, or retry past the budget", async () => {
    for (const seed of seedsFor(1000, 14)) {
      await runReplayScenario(seed);
    }
    expectNoBrokenSeeds();
  }, 120_000);

  it("a chat's stalled sends and abort never hold or write to another chat", async () => {
    for (const seed of seedsFor(2000, 8)) {
      await runTwoChatScenario(seed);
    }
    expectNoBrokenSeeds();
  }, 120_000);

  it("an answer posts only for the pending ask, and a resolution changes only its own row", async () => {
    for (const seed of seedsFor(3000, 24)) {
      await runAskScenario(seed);
    }
    expectNoBrokenSeeds();
  }, 60_000);

  it("a synced save of a reply the hook finished itself confirms that reply", async () => {
    for (const seed of seedsFor(4000, 12)) {
      await runSavedFollowScenario(seed);
    }
    expectNoBrokenSeeds();
  }, 120_000);

  it("a provider swap to another account leaves none of the previous account's rows or stream", async () => {
    for (const seed of seedsFor(5000, 12)) {
      await runProviderSwapScenario(seed);
    }
    expectNoBrokenSeeds();
  }, 60_000);

  it("a send bound before an account change never shows or goes out after it", async () => {
    for (const seed of seedsFor(7000, 24)) {
      await runBoundSendScenario(seed);
    }
    expectNoBrokenSeeds();
  }, 60_000);

  it("bound sends, chat switches and detached sends reach each chat in the order sent there", async () => {
    for (const seed of seedsFor(8000, 40)) {
      await runSendOrderScenario(seed);
    }
    expectNoBrokenSeeds();
  }, 120_000);

  it("files a legacy tool streamed stay downloadable after done and the saved read", async () => {
    for (const seed of seedsFor(6000, 16)) {
      await runDownloadScenario(seed);
    }
    expectNoBrokenSeeds();
  }, 60_000);

  it("a chat's stalled account lookup or answer never holds another chat, and every send's outcome reaches its own caller and chat", async () => {
    for (const seed of seedsFor(9000, 40)) {
      await runCrossChatScenario(seed);
    }
    expectNoBrokenSeeds();
  }, 180_000);

  it("an account lookup that answers after the next account was adopted changes nothing", async () => {
    for (const seed of seedsFor(9500, 16)) {
      await runLateLookupScenario(seed);
    }
    expectNoBrokenSeeds();
  }, 60_000);

  it("a send waits for the account it was made under and goes out only as it; a refusal rejects to its caller", async () => {
    for (const seed of seedsFor(9700, 24)) {
      await runAccountFenceScenario(seed);
    }
    expectNoBrokenSeeds();
  }, 120_000);

  it("a send the server refused is never posted again by a chat switch, and its caller hears of it", async () => {
    for (const seed of seedsFor(9800, 16)) {
      await runRefusalSwitchScenario(seed);
    }
    expectNoBrokenSeeds();
  }, 120_000);

  it("a send goes out only with a token of the account it was made under, however the token and the confirmed account change apart", async () => {
    for (const seed of seedsFor(9900, 32)) {
      await runTokenSplitScenario(seed);
    }
    expectNoBrokenSeeds();
  }, 180_000);

  it("an error before a send's turn started rejects the send only when the server refused it, and an accepted send's failure resolves, on a chat's first send too", async () => {
    for (const seed of seedsFor(10_000, 64)) {
      await runPreAcceptErrorScenario(seed);
    }
    expectNoBrokenSeeds();
  }, 120_000);

  it("a legacy error answers a send off screen as it answers one on screen: refused only when no done follows an unnumbered error", async () => {
    for (const seed of seedsFor(11_000, 32)) {
      await runLegacyOffScreenScenario(seed);
    }
    expectNoBrokenSeeds();
  }, 120_000);

  it("a send made while a new provider's account is unknown goes out only as the account its own lookup named", async () => {
    for (const seed of seedsFor(12_000, 16)) {
      await runUnknownAccountScenario(seed);
    }
    expectNoBrokenSeeds();
  }, 120_000);

  it("an accepted send whose response named no turn, or a send whose first try lost every frame, resumes by its own request id, never another turn", async () => {
    for (const seed of seedsFor(13_000, 32)) {
      await runAcceptedNoTurnScenario(seed);
    }
    expectNoBrokenSeeds();
  }, 120_000);

  it("the PRNG replays a seed", () => {
    const a = rngOf(7);
    const b = rngOf(7);
    expect([a.int(0, 100), a.int(0, 100)]).toEqual([b.int(0, 100), b.int(0, 100)]);
  });
});
