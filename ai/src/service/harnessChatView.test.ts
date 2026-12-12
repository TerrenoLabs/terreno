import {afterEach, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout} from "bun:test";
import {SyncApp, TerrenoApp, z} from "@terreno/api";
import {type LanguageModel, tool} from "ai";
import type express from "express";
import type supertest from "supertest";

import {defineAgent, Harness, InProcessRunner} from "../harness/harness";
import {registerHarnessAttachmentPiece} from "../harness/models/harnessAttachmentPiece";
import {registerHarnessConversation} from "../harness/models/harnessConversation";
import {registerHarnessMessage} from "../harness/models/harnessMessage";
import {registerHarnessTask} from "../harness/models/harnessTask";
import {GptHistory} from "../models/gptHistory";
import {createLocalObservabilityPlugin} from "../observability/local/localPlugin";
import {registerObsSpan} from "../observability/local/models/obsSpan";
import {registerObsTrace} from "../observability/local/models/obsTrace";
import {addGptRoutes} from "../routes/gpt";
import {addGptHistoryRoutes} from "../routes/gptHistories";
import {
  type Agent,
  buildApp as buildLegacyApp,
  createScriptedModel,
  deferred,
  type ModelCallOptions,
  type ScriptedModel,
  type ServedApp,
  textStep,
  toolCallStep,
} from "../tests/chatHarness";
import {
  authAsUser,
  ensureTestUsers,
  historyRouterOptions,
  terrenoUserModel,
} from "../tests/helpers";
import type {GptRouteOptions} from "../types";
import {AIService} from "./aiService";
import {projectGptHistory} from "./gptProjection";
import type {GptChatViewFile} from "./gptViewState";

setDefaultTimeout(30_000);

const MODEL_REF = {modelId: "scripted-model", provider: "mock-provider"};
const _OTHER_USER = {
  admin: false,
  email: "gpt-control-other@example.com",
  name: "Other",
  password: "password",
};
const FIRST_PROMPT = "first";
const _SECOND_PROMPT = "second";
const PARTIAL = "Hello wor";
const FULL_FIRST = "Hello world";
const B_REPLY = "Done";
const SLOW_CALL = {input: {}, toolCallId: "call_slow", toolName: "slowTool"};
const USAGE = {inputTokens: 1, outputTokens: 1, totalTokens: 2};
// The turn that ignores an abort is released by the test; this only bounds a broken run.
const HOLD_LIMIT_MS = 15_000;

const CHAT_AGENT = defineAgent({
  context: {compactionModel: MODEL_REF},
  instructions: "You are a helpful chat agent.",
  model: MODEL_REF,
  name: "terreno.gpt.chat",
});

// A background task a conversation owns: it waits for an event that never comes.

type Frame = Record<string, unknown>;

const parseAllFrames = (body: string): Frame[] =>
  body
    .split("\n\n")
    .filter((block) => block.includes("data: "))
    .map((block) => {
      const line = block.split("\n").find((entry) => entry.startsWith("data: ")) as string;
      return JSON.parse(line.slice("data: ".length)) as Frame;
    });

const parseFrames = (body: string): Frame[] =>
  parseAllFrames(body).filter((frame) => frame.started !== true);

/** The history id the opening `{started}` frame carries; `frames` leaves that frame out. */
const historyIdOf = (body: string): string | undefined => {
  const id = parseAllFrames(body).find((frame) => typeof frame.historyId === "string")?.historyId;
  return typeof id === "string" ? id : undefined;
};

const textOf = (frames: Frame[]): string =>
  frames.map((frame) => (typeof frame.text === "string" ? frame.text : "")).join("");

const _keysOf = (frames: Frame[]): string[] => frames.map((frame) => Object.keys(frame)[0]);

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const waitUntil = async <T>(
  read: () => Promise<T | undefined | false> | T | undefined | false,
  label: string
): Promise<T> => {
  for (let i = 0; i < 1000; i++) {
    const value = await read();
    if (value) {
      return value;
    }
    await pause(20);
  }
  throw new Error(`waitUntil timed out: ${label}`);
};

interface LiveRead {
  /** Frames received so far. */
  frames: Frame[];
  /** The history id from the opening frame, once it arrived. */
  historyId?: string;
  result: Promise<{frames: Frame[]; status: number}>;
}

/** Reads an SSE response, exposing the frames as they arrive and the whole read at its end. */
const readLive = (request: supertest.Test): LiveRead => {
  let body = "";
  const live: LiveRead = {
    frames: [],
    result: Promise.resolve({frames: [], status: 0}),
  };
  live.result = (async () => {
    const res = await request.buffer(true).parse(((
      stream: supertest.Response,
      callback: (error: Error | null, body: string) => void
    ): void => {
      stream.on("data", (chunk: Buffer) => {
        body += chunk.toString();
        live.frames = parseFrames(body);
        live.historyId = historyIdOf(body);
      });
      stream.on("end", () => callback(null, body));
    }) as never);
    return {frames: parseFrames(res.body as string), status: res.status};
  })();
  return live;
};

const readFrames = (request: supertest.Test) => readLive(request).result;

const _postPrompt = (agent: Agent, body: Record<string, unknown>) =>
  readFrames(agent.post("/gpt/prompt").send(body));

interface SteerOptions {
  /** When true, turn A does not react to the abort signal; it only ends when `release` resolves. */
  ignoresAbort?: boolean;
  /** Turn A ends its first step with this tool call instead of blocking in the stream. */
  toolCall?: typeof SLOW_CALL;
}

/**
 * A mock model whose first call is turn A: it streams `PARTIAL`, then blocks until `release`
 * resolves (finishing `FULL_FIRST`) or the abort signal fires (erroring like a provider does).
 * Every later call streams `B_REPLY`.
 */
const createSteerModel = ({ignoresAbort, toolCall}: SteerOptions = {}) => {
  const release = deferred();
  const arrived = deferred();
  const model = createScriptedModel({steps: []});
  let calls = 0;
  model.doStream.mockImplementation((async (options: ModelCallOptions) => {
    const isTurnA = calls === 0;
    calls += 1;
    if (!isTurnA) {
      return {
        stream: new ReadableStream({
          start(controller) {
            for (const part of textStep(B_REPLY)) {
              controller.enqueue(part);
            }
            controller.close();
          },
        }),
      };
    }
    const signal = (options as {abortSignal?: AbortSignal}).abortSignal;
    return {
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue({type: "stream-start", warnings: []});
          controller.enqueue({id: "text-1", type: "text-start"});
          controller.enqueue({delta: PARTIAL, id: "text-1", type: "text-delta"});
          arrived.resolve();
          if (toolCall) {
            for (const part of toolCallStep(toolCall)) {
              controller.enqueue(part);
            }
            controller.close();
            return;
          }
          let isSettled = false;
          setTimeout(release.resolve, HOLD_LIMIT_MS);
          if (!ignoresAbort) {
            signal?.addEventListener("abort", () => {
              if (isSettled) {
                return;
              }
              isSettled = true;
              const error = new Error("The operation was aborted");
              error.name = "AbortError";
              controller.error(error);
            });
          }
          void release.promise.then(() => {
            if (isSettled) {
              return;
            }
            isSettled = true;
            controller.enqueue({delta: "ld", id: "text-1", type: "text-delta"});
            controller.enqueue({id: "text-1", type: "text-end"});
            controller.enqueue({finishReason: "stop", type: "finish", usage: USAGE});
            controller.close();
          });
        },
      }),
    };
  }) as never);
  return {arrived, model, release};
};

const VIEW_HEADER = {"x-terreno-chat-view": "1"};
const SIMPLE_REPLY = "Hello world";

const viewsOf = (frames: Frame[]): Array<Record<string, unknown>> =>
  frames.filter((frame) => "view" in frame).map((frame) => frame.view as Record<string, unknown>);

const frameTypes = (frames: Frame[]): string[] =>
  [...new Set(frames.map((frame) => Object.keys(frame)[0]))].sort();

const openHarnesses: Harness[] = [];
const openServers: ServedApp[] = [];
const releases: Array<{resolve: () => void}> = [];

const openHarness = async (model: ScriptedModel): Promise<Harness> => {
  const harness = await Harness.open({
    commitWriters: [projectGptHistory],
    models: () => model as unknown as LanguageModel,
    registry: [CHAT_AGENT],
    runner: new InProcessRunner({pollInterval: {milliseconds: 20}}),
  } as unknown as Parameters<typeof Harness.open>[0]);
  openHarnesses.push(harness);
  await harness.start();
  return harness;
};

const buildApp = (
  harness: Harness,
  model: ScriptedModel,
  extra: Partial<GptRouteOptions> = {}
): express.Application =>
  new TerrenoApp({
    configureApp: (router, options) => {
      const chat = {
        aiService: new AIService({model: model as unknown as LanguageModel}),
        harness,
        openApiOptions: options,
        streamResumePollIntervalMs: 20,
        ...extra,
      } as GptRouteOptions;
      addGptHistoryRoutes(router, {...historyRouterOptions(options), chat});
      addGptRoutes(router, chat);
    },
    skipListen: true,
    userModel: terrenoUserModel,
  })
    .register(new SyncApp())
    .build();

describe("/gpt/prompt {view} frames (x-terreno-chat-view: 1)", () => {
  const MessageModel = registerHarnessMessage();
  const ConversationModel = registerHarnessConversation();
  const TaskModel = registerHarnessTask();

  beforeAll(async () => {
    createLocalObservabilityPlugin();
    registerObsSpan();
    registerObsTrace();
    await ensureTestUsers();
  });

  beforeEach(async () => {
    await Promise.all([
      GptHistory.collection.deleteMany({}),
      MessageModel.deleteMany({}),
      ConversationModel.deleteMany({}),
      TaskModel.deleteMany({}),
    ]);
  });

  afterEach(async () => {
    for (const held of releases.splice(0)) {
      held.resolve();
    }
    await Promise.all(openServers.splice(0).map((served) => served.close()));
    await Promise.all(openHarnesses.splice(0).map((harness) => harness.stop()));
  });

  const setupHeld = async () => {
    const steerModel = createSteerModel();
    releases.push(steerModel.release);
    const harness = await openHarness(steerModel.model);
    const app = buildApp(harness, steerModel.model);
    const agent = await authAsUser(app, "notAdmin");
    return {agent, ...steerModel};
  };

  it("sends a view frame first and a final idle view with the finished transcript", async () => {
    const model = createScriptedModel({steps: [textStep(SIMPLE_REPLY)]});
    const agent = await authAsUser(buildApp(await openHarness(model), model), "notAdmin");
    const {frames, status} = await readFrames(
      agent.post("/gpt/prompt").set(VIEW_HEADER).send({prompt: FIRST_PROMPT})
    );
    expect(status).toBe(200);
    const views = viewsOf(frames);
    expect(Object.keys(frames[0])[0]).toBe("view");
    expect((views[0] as {status: string}).status).toBe("busy");
    const last = views.at(-1) as {messages: Array<{text: string; type: string}>; status: string};
    expect(last.status).toBe("idle");
    expect(last.messages.map((row) => [row.type, row.text])).toEqual([
      ["user", FIRST_PROMPT],
      ["assistant", SIMPLE_REPLY],
    ]);
    // The text and done frames are still sent next to the views.
    expect(textOf(frames)).toBe(SIMPLE_REPLY);
    expect(frames.at(-1)).toMatchObject({done: true});
  });

  it("joining mid-turn: the first frame is a view with the streaming text so far", async () => {
    const {agent, arrived, release} = await setupHeld();
    const live = readLive(agent.post("/gpt/prompt").send({prompt: FIRST_PROMPT}));
    await arrived.promise;
    const historyId = await waitUntil(
      () => (textOf(live.frames).includes(PARTIAL) && live.historyId) || false,
      "partial streamed"
    );
    const joined = readLive(agent.get(`/gpt/histories/${historyId}/stream`).set(VIEW_HEADER));
    await waitUntil(() => joined.frames.length > 0 || false, "joined frame");
    const first = joined.frames[0] as {view?: {status: string; streaming?: {text: string}}};
    expect(first.view?.status).toBe("busy");
    expect(first.view?.streaming?.text).toBe(PARTIAL);
    release.resolve();
    await Promise.all([live.result, joined.result]);
  });

  it("two streams with the header on one history get identical views at the turn boundary", async () => {
    const {agent, arrived, release} = await setupHeld();
    const live = readLive(agent.post("/gpt/prompt").set(VIEW_HEADER).send({prompt: FIRST_PROMPT}));
    await arrived.promise;
    const historyId = await waitUntil(
      () => (textOf(live.frames).includes(PARTIAL) && live.historyId) || false,
      "partial streamed"
    );
    const second = readLive(agent.get(`/gpt/histories/${historyId}/stream`).set(VIEW_HEADER));
    await waitUntil(() => second.frames.length > 0 || false, "second stream attached");
    release.resolve();
    const [a, b] = await Promise.all([live.result, second.result]);
    const finalA = viewsOf(a.frames).at(-1);
    const finalB = viewsOf(b.frames).at(-1);
    expect(finalA).toBeDefined();
    expect(finalA).toEqual(finalB);
    expect(finalA).toMatchObject({historyId, queued: 0, status: "idle"});
  });

  // Joins land before, with, and after the final event; none may miss the end of the turn.
  for (const delayMs of [-60, -20, -5, 0, 5, 20, 60]) {
    it(`a stream joined ${delayMs}ms from the turn's end still ends idle with the whole reply`, async () => {
      const {agent, arrived, release} = await setupHeld();
      const live = readLive(
        agent.post("/gpt/prompt").set(VIEW_HEADER).send({prompt: FIRST_PROMPT})
      );
      await arrived.promise;
      const historyId = await waitUntil(
        () => (textOf(live.frames).includes(PARTIAL) && live.historyId) || false,
        "partial streamed"
      );
      const join = (): ReturnType<typeof readLive> =>
        readLive(agent.get(`/gpt/histories/${historyId}/stream`).set(VIEW_HEADER));
      let joined: ReturnType<typeof readLive>;
      if (delayMs < 0) {
        joined = join();
        await pause(-delayMs);
        release.resolve();
      } else {
        release.resolve();
        await pause(delayMs);
        joined = join();
      }
      const [first, second] = await Promise.all([live.result, joined.result]);
      const views = viewsOf(second.frames);

      expect(second.frames.at(-1)).toMatchObject({done: true, historyId});
      expect(views.at(-1)).toMatchObject({historyId, status: "idle"});
      expect(JSON.stringify(views.at(-1))).toContain(FULL_FIRST);
      expect(viewsOf(first.frames).at(-1)).toEqual(views.at(-1));
    });
  }

  it("shows a tool's file to a stream that joins after it was sent, and keeps it in the finished view of both streams", async () => {
    const REPORT = {
      filename: "report.csv",
      mimeType: "text/csv",
      url: "https://files.example.com/report.csv",
    };
    const release = deferred();
    releases.push(release);
    const model = createScriptedModel({steps: []});
    let calls = 0;
    model.doStream.mockImplementation((async () => {
      calls += 1;
      if (calls === 1) {
        return {
          stream: new ReadableStream({
            start(controller) {
              for (const part of toolCallStep({
                input: {},
                toolCallId: "call_export",
                toolName: "exportReport",
              })) {
                controller.enqueue(part);
              }
              controller.close();
            },
          }),
        };
      }
      // The reply after the file waits, so a stream can join while the turn still runs.
      return {
        stream: new ReadableStream({
          start(controller) {
            void release.promise.then(() => {
              for (const part of textStep("Here is the export.")) {
                controller.enqueue(part);
              }
              controller.close();
            });
          },
        }),
      };
    }) as never);
    const exportReport = tool({
      description: "Export the report",
      execute: async () => ({
        fileData: REPORT.url,
        filename: REPORT.filename,
        mimeType: REPORT.mimeType,
      }),
      inputSchema: z.object({}),
    } as never);
    const agent = await authAsUser(
      buildApp(await openHarness(model), model, {tools: {exportReport}}),
      "notAdmin"
    );
    const live = readLive(agent.post("/gpt/prompt").set(VIEW_HEADER).send({prompt: FIRST_PROMPT}));
    const historyId = await waitUntil(
      () => (live.frames.some((frame) => "file" in frame) && live.historyId) || false,
      "file sent"
    );

    const joined = readLive(agent.get(`/gpt/histories/${historyId}/stream`).set(VIEW_HEADER));
    await waitUntil(() => viewsOf(joined.frames).length > 0 || false, "joined view");
    const firstView = viewsOf(joined.frames)[0] as {streaming?: {media?: unknown[]}};
    expect(firstView.streaming?.media).toEqual([
      {file: REPORT, toolCallId: "call_export", toolCallOccurrence: 1},
    ]);

    release.resolve();
    const [a, b] = await Promise.all([live.result, joined.result]);
    for (const frames of [a.frames, b.frames]) {
      const last = viewsOf(frames).at(-1) as {messages: Array<{content?: unknown[]}>};
      const contents = last.messages.flatMap((row) => row.content ?? []);
      expect(contents).toContainEqual({...REPORT, type: "file"});
    }
    expect(viewsOf(a.frames).at(-1)).toEqual(viewsOf(b.frames).at(-1));
  });

  it("keeps a tool's kept download, its id and its expiry, in the finished view and in a later join", async () => {
    const csv = `data:text/csv;base64,${Buffer.from("a,b\n1,2\n").toString("base64")}`;
    const model = createScriptedModel({
      steps: [
        toolCallStep({input: {}, toolCallId: "call_export", toolName: "exportReport"}),
        textStep("Here is the export."),
      ],
    });
    const exportReport = tool({
      description: "Export the report",
      execute: async () => ({fileData: csv, filename: "report.csv", mimeType: "text/csv"}),
      inputSchema: z.object({}),
    } as never);
    const agent = await authAsUser(
      buildApp(await openHarness(model), model, {tools: {exportReport}}),
      "notAdmin"
    );

    const reading = readLive(
      agent.post("/gpt/prompt").set(VIEW_HEADER).send({prompt: FIRST_PROMPT})
    );
    const live = await reading.result;
    const historyId = reading.historyId;
    const finished = viewsOf(live.frames).at(-1) as {
      downloads?: Array<{file: GptChatViewFile; toolCallId: string; toolCallOccurrence: number}>;
    };
    expect(finished.downloads).toEqual([
      {
        file: {
          filename: "report.csv",
          id: expect.stringMatching(/^kept-[0-9a-f]{24}$/),
          mimeType: "text/csv",
          url: csv,
        },
        toolCallId: "call_export",
        toolCallOccurrence: 1,
      },
    ]);
    const id = finished.downloads?.[0]?.file.id;

    const joined = await readFrames(
      agent.get(`/gpt/histories/${historyId}/stream`).set(VIEW_HEADER)
    );
    expect(viewsOf(joined.frames).at(-1)).toMatchObject({downloads: finished.downloads});

    await registerHarnessAttachmentPiece().deleteMany({});
    const expired = await readFrames(
      agent.get(`/gpt/histories/${historyId}/stream`).set(VIEW_HEADER)
    );
    expect(viewsOf(expired.frames).at(-1)).toMatchObject({
      downloads: [
        {
          file: {expired: true, filename: "report.csv", id, mimeType: "text/csv", url: ""},
          toolCallId: "call_export",
        },
      ],
    });
  });

  it("without the header the frame types equal the legacy engine's", async () => {
    const legacyModel = createScriptedModel({steps: [textStep(SIMPLE_REPLY)]});
    const legacyAgent = await authAsUser(buildLegacyApp({model: legacyModel}), "notAdmin");
    const legacy = await readFrames(legacyAgent.post("/gpt/prompt").send({prompt: FIRST_PROMPT}));

    const model = createScriptedModel({steps: [textStep(SIMPLE_REPLY)]});
    const agent = await authAsUser(buildApp(await openHarness(model), model), "notAdmin");
    const harnessRun = await readFrames(agent.post("/gpt/prompt").send({prompt: FIRST_PROMPT}));

    // Harnesses share one database, so a finished one stops before the next claims turns.
    await Promise.all(openHarnesses.splice(0).map((harness) => harness.stop()));
    expect(frameTypes(harnessRun.frames)).not.toContain("view");
    expect(frameTypes(harnessRun.frames)).toEqual(frameTypes(legacy.frames));

    // Opt-in is exactly header value 1: the same turn with it adds only the view frame type.
    const model2 = createScriptedModel({steps: [textStep(SIMPLE_REPLY)]});
    const agent2 = await authAsUser(buildApp(await openHarness(model2), model2), "notAdmin");
    const off = await readFrames(
      agent2.post("/gpt/prompt").set("x-terreno-chat-view", "0").send({prompt: FIRST_PROMPT})
    );
    expect(frameTypes(off.frames)).toEqual(frameTypes(legacy.frames));
    await Promise.all(openHarnesses.splice(0).map((harness) => harness.stop()));
    const model3 = createScriptedModel({steps: [textStep(SIMPLE_REPLY)]});
    const agent3 = await authAsUser(buildApp(await openHarness(model3), model3), "notAdmin");
    const on = await readFrames(
      agent3.post("/gpt/prompt").set(VIEW_HEADER).send({prompt: FIRST_PROMPT})
    );
    expect(frameTypes(on.frames)).toEqual([...frameTypes(legacy.frames), "view"].sort());
  });
});
