import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  setDefaultTimeout,
  spyOn,
} from "bun:test";
import {EventEmitter} from "node:events";
import {
  configureOpenApiValidator,
  logger,
  resetOpenApiValidatorConfig,
  SyncApp,
  TerrenoApp,
} from "@terreno/api";
import {expectAPIError} from "@terreno/test";
import type {LanguageModel} from "ai";
import type express from "express";
import mongoose from "mongoose";
import supertest from "supertest";

import {HarnessEventHub} from "../harness/eventHub";
import {defineAgent, Harness, InProcessRunner} from "../harness/harness";
import {registerHarnessConversation} from "../harness/models/harnessConversation";
import {registerHarnessEvent} from "../harness/models/harnessEvent";
import {registerHarnessMessage} from "../harness/models/harnessMessage";
import {registerHarnessTask} from "../harness/models/harnessTask";
import {FileAttachment} from "../models/fileAttachment";
import {GptHistory} from "../models/gptHistory";
import {createLocalObservabilityPlugin} from "../observability/local/localPlugin";
import {registerObsSpan} from "../observability/local/models/obsSpan";
import {registerObsTrace} from "../observability/local/models/obsTrace";
import {addGptRoutes} from "../routes/gpt";
import {addGptHistoryRoutes} from "../routes/gptHistories";
import {
  type Agent,
  createScriptedModel,
  deferred,
  LOOKUP_CALL,
  lookupPlans,
  PLAN_ASK_INPUT,
  type ScriptedModel,
  type ServedApp,
  serveApp,
  textStep,
  toolCallStep,
} from "../tests/chatHarness";
import {
  authAsUser,
  authAsUserWithCredentials,
  ensureTestUsers,
  historyRouterOptions,
  terrenoUserModel,
} from "../tests/helpers";
import type {GptRouteOptions} from "../types";
import {HARNESS_EVENT_TYPES} from "../types/harness";
import {AIService} from "./aiService";
import {projectGptHistory} from "./gptProjection";
import {streamHarnessResume} from "./gptResume";
import {CHAT_VIEW_HEADER} from "./gptViewState";

setDefaultTimeout(30_000);

const MODEL_REF = {modelId: "scripted-model", provider: "mock-provider"};
const OTHER_USER = {
  admin: false,
  email: "gpt-resume-other@example.com",
  name: "Other",
  password: "password",
};

const DELTAS = ["Hello ", "durable ", "world, ", "this ", "works"];
const FULL_TEXT = DELTAS.join("");
const LEASE_MS = 300;
/** The `{error}` code a resume stream sends when it cannot read or sign its frames. */
const RESUME_FAILED_ERROR = "resume-failed";

interface Frame {
  data: Record<string, unknown>;
  id?: string;
}

const parseFrames = (body: string): Frame[] =>
  body
    .split("\n\n")
    .filter((block) => block.includes("data: "))
    .map((block) => {
      const lines = block.split("\n");
      const data = lines.find((line) => line.startsWith("data: "));
      const id = lines.find((line) => line.startsWith("id: "));
      return {
        data: JSON.parse((data as string).slice("data: ".length)) as Record<string, unknown>,
        id: id?.slice("id: ".length),
      };
    });

const textOf = (frames: Frame[]): string =>
  frames.map((frame) => (typeof frame.data.text === "string" ? frame.data.text : "")).join("");

/** The reply a client ends up showing: appended text, reset by each replace frame. */
const shownOf = (frames: Frame[]): string =>
  frames.reduce((shown, {data}) => {
    if (typeof data.text !== "string") {
      return shown;
    }
    return data.replace === undefined ? shown + data.text : data.text;
  }, "");

const hasKey = (frames: Frame[], key: string): boolean => frames.some((frame) => key in frame.data);

interface Gate {
  promise: Promise<void>;
  release: () => void;
}

const gate = (): Gate => {
  let release: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {promise, release};
};

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const waitUntil = async (
  predicate: () => Promise<boolean> | boolean,
  label: string
): Promise<void> => {
  for (let i = 0; i < 1000; i++) {
    if (await predicate()) {
      return;
    }
    await pause(20);
  }
  throw new Error(`waitUntil timed out: ${label}`);
};

/**
 * A model whose first reply streams `DELTAS` one by one, pausing on `hold` after
 * `deltasBeforeHold` of them, so a test can disconnect and resume mid-reply.
 */
const gatedModel = ({
  deltasBeforeHold,
  hold,
}: {
  deltasBeforeHold: number;
  hold: Gate;
}): ScriptedModel => {
  const model = createScriptedModel({steps: []});
  model.doStream.mockImplementation((async () => ({
    stream: new ReadableStream({
      async start(controller) {
        controller.enqueue({id: "text-1", type: "text-start"});
        for (const [index, delta] of DELTAS.entries()) {
          if (index === deltasBeforeHold) {
            await hold.promise;
          }
          controller.enqueue({delta, id: "text-1", type: "text-delta"});
          await pause(15);
        }
        controller.enqueue({id: "text-1", type: "text-end"});
        controller.enqueue({
          finishReason: "stop",
          type: "finish",
          usage: {inputTokens: 1, outputTokens: 1, totalTokens: 2},
        });
        controller.close();
      },
    }),
  })) as never);
  return model;
};

interface Read {
  aborted: boolean;
  frames: Frame[];
  status?: number;
}

/**
 * Reads an SSE response. When `stopWhen` returns true for the frames so far the request is
 * aborted, as a browser that lost its connection would.
 */
const read = async (
  request: supertest.Test,
  stopWhen?: (frames: Frame[]) => boolean
): Promise<Read> => {
  let body = "";
  let aborted = false;
  request
    .buffer(true)
    .parse((res: supertest.Response, cb: (error: Error | null, body: string) => void): void => {
      res.on("data", (chunk: Buffer) => {
        body += chunk.toString();
        if (!aborted && stopWhen?.(parseFrames(body))) {
          aborted = true;
          request.abort();
        }
      });
      res.on("end", () => cb(null, body));
    });
  let status: number | undefined;
  try {
    const res = await request;
    status = res.status;
  } catch (error) {
    if (!aborted) {
      throw error;
    }
  }
  return {aborted, frames: parseFrames(body), status};
};

const CHAT_AGENT = defineAgent({
  context: {compactionModel: MODEL_REF},
  instructions: "You are a helpful chat agent.",
  model: MODEL_REF,
  name: "terreno.gpt.chat",
});

const openHarnesses: Harness[] = [];
const openServers: ServedApp[] = [];
const hungGates: Gate[] = [];

const openHarness = async ({
  isDead,
  leaseMs,
  model,
  ownerId,
}: {
  isDead?: () => boolean;
  leaseMs?: number;
  model: ScriptedModel;
  ownerId?: string;
}): Promise<Harness> => {
  const harness = await Harness.open({
    commitWriters: [projectGptHistory],
    models: () => model as unknown as LanguageModel,
    registry: [CHAT_AGENT],
    runner: new InProcessRunner({
      ...(leaseMs
        ? {heartbeatInterval: {milliseconds: 50}, leaseDuration: {milliseconds: leaseMs}}
        : {}),
      ...(ownerId ? {ownerId} : {}),
      pollInterval: {milliseconds: 20},
    }),
    ...(isDead ? {testHooks: {isHeartbeatSuspended: isDead}} : {}),
  } as unknown as Parameters<typeof Harness.open>[0]);
  openHarnesses.push(harness);
  await harness.start();
  return harness;
};

const buildApp = ({
  asks,
  fileStorageService,
  harness,
  model,
  tools,
  uiBlocks,
}: {
  asks?: boolean;
  fileStorageService?: GptRouteOptions["fileStorageService"];
  harness: Harness;
  model: ScriptedModel;
  tools?: GptRouteOptions["tools"];
  uiBlocks?: boolean;
}): express.Application =>
  new TerrenoApp({
    configureApp: (router, options) => {
      const chat = {
        aiService: new AIService({model: model as unknown as LanguageModel}),
        harness,
        openApiOptions: options,
        streamResumeFirstTurnWaitMs: 300,
        streamResumePollIntervalMs: 20,
        ...(asks ? {asks: true} : {}),
        ...(fileStorageService ? {fileStorageService} : {}),
        ...(tools ? {tools} : {}),
        ...(uiBlocks ? {uiBlocks: true} : {}),
      } as GptRouteOptions;
      addGptHistoryRoutes(router, {...historyRouterOptions(options), chat});
      addGptRoutes(router, chat);
    },
    skipListen: true,
    userModel: terrenoUserModel,
  })
    .register(new SyncApp())
    .build();

const serve = async (app: express.Application): Promise<ServedApp> => {
  const served = await serveApp(app);
  openServers.push(served);
  return served;
};

const startPrompt = (agent: Agent, prompt: string) => agent.post("/gpt/prompt").send({prompt});

const historyIdOf = (frames: Frame[]): string => {
  const found = frames.find((frame) => typeof frame.data.historyId === "string");
  if (!found) {
    expect.unreachable("No frame carried a historyId");
  }
  return found.data.historyId as string;
};

const lastId = (frames: Frame[]): string => {
  const ids = frames.map((frame) => frame.id).filter((id): id is string => Boolean(id));
  return ids[ids.length - 1];
};

const assistantRows = async (
  historyId: string
): Promise<Array<{status?: string; text?: string}>> => {
  const history = await GptHistory.findById(historyId);
  return (history?.prompts ?? [])
    .filter((prompt) => prompt.type === "assistant")
    .map((prompt) => ({status: prompt.status, text: prompt.text}));
};

describe("GET /gpt/histories/:id/stream on the harness engine", () => {
  const MessageModel = registerHarnessMessage();
  const ConversationModel = registerHarnessConversation();
  const TaskModel = registerHarnessTask();
  let otherAgentCredentials: {email: string; password: string};

  beforeAll(async () => {
    createLocalObservabilityPlugin();
    registerObsSpan();
    registerObsTrace();
    await ensureTestUsers();
    await ensureTestUsers([OTHER_USER]);
    otherAgentCredentials = {email: OTHER_USER.email, password: OTHER_USER.password};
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
    for (const hung of hungGates.splice(0)) {
      hung.release();
    }
    await Promise.all(openServers.splice(0).map((served) => served.close()));
    await Promise.all(openHarnesses.splice(0).map((harness) => harness.stop()));
  });

  it("ends with done when the client was cut after the last event of a finished turn", async () => {
    const hold = gate();
    hold.release();
    const model = gatedModel({deltasBeforeHold: 2, hold});
    const harness = await openHarness({model});
    const served = await serve(buildApp({harness, model}));
    const agent = await authAsUser(served.url, "notAdmin");
    const first = await read(startPrompt(agent, "hi"));
    const historyId = historyIdOf(first.frames);

    // The turn's terminal frames carry the id of its `turnFinished` event.
    const resumed = await read(
      agent.get(`/gpt/histories/${historyId}/stream`).set("Last-Event-ID", lastId(first.frames))
    );

    expect(resumed.status).toBe(200);
    expect(Object.keys(resumed.frames.at(-1)?.data ?? {})).toContain("done");
    expect(textOf(resumed.frames)).toBe("");
  });

  it.each([
    {headers: {}, kind: "plain"},
    {headers: {[CHAT_VIEW_HEADER]: "1"}, kind: "view"},
  ])(
    "ends a $kind resume of a finished turn with done when Last-Event-ID is past the conversation's last event",
    async ({headers}) => {
      const hold = gate();
      hold.release();
      const model = gatedModel({deltasBeforeHold: 2, hold});
      const harness = await openHarness({model});
      const served = await serve(buildApp({harness, model}));
      const agent = await authAsUser(served.url, "notAdmin");
      const first = await read(startPrompt(agent, "hi"));
      const historyId = historyIdOf(first.frames);
      const lastSeq = Number(lastId(first.frames).split(".")[0]);

      for (const cursor of [`${lastSeq + 1000}`, `${lastSeq + 1000}.3`]) {
        let isCut = false;
        const request = agent
          .get(`/gpt/histories/${historyId}/stream`)
          .set(headers)
          .set("Last-Event-ID", cursor);
        // A stream left open is cut here, so the test fails on its frames, not on its timeout.
        const timer = setTimeout(() => {
          isCut = true;
          request.abort();
        }, 5000);
        const resumed = await read(request);
        clearTimeout(timer);

        expect(isCut).toBe(false);
        expect(Object.keys(resumed.frames.at(-1)?.data ?? {})).toContain("done");
        expect(textOf(resumed.frames)).toBe("");
      }
    }
  );

  it("follows a running turn to its end when Last-Event-ID is past the conversation's last event", async () => {
    const hold = gate();
    hungGates.push(hold);
    const model = gatedModel({deltasBeforeHold: 2, hold});
    const harness = await openHarness({model});
    const agent = await authAsUser((await serve(buildApp({harness, model}))).url, "notAdmin");
    const first = await read(
      startPrompt(agent, "hi"),
      (frames) => textOf(frames).length >= DELTAS[0].length + DELTAS[1].length
    );
    const historyId = historyIdOf(first.frames);
    const lastSeq = Number(lastId(first.frames).split(".")[0]);

    const resumed = read(
      agent.get(`/gpt/histories/${historyId}/stream`).set("Last-Event-ID", `${lastSeq + 1000}`)
    );
    await pause(100);
    hold.release();
    const rest = await resumed;

    // The cursor is taken to have every frame so far; the frames after it, the end included, come.
    expect(textOf(rest.frames)).toBe(DELTAS.slice(2).join(""));
    expect(Object.keys(rest.frames.at(-1)?.data ?? {})).toContain("done");
  });

  it("treats a Last-Event-ID whose numbers are not safe integers as no cursor", async () => {
    const hold = gate();
    hold.release();
    const model = gatedModel({deltasBeforeHold: 2, hold});
    const harness = await openHarness({model});
    const agent = await authAsUser((await serve(buildApp({harness, model}))).url, "notAdmin");
    const first = await read(startPrompt(agent, "hi"));
    const historyId = historyIdOf(first.frames);

    const resumed = await read(
      agent
        .get(`/gpt/histories/${historyId}/stream`)
        .set("Last-Event-ID", "99999999999999999999999")
    );

    expect(Object.keys(resumed.frames.at(-1)?.data ?? {})).toContain("done");
    expect(textOf(resumed.frames)).toBe(textOf(first.frames));
  });

  it.each([
    {headers: {}, kind: "plain"},
    {headers: {[CHAT_VIEW_HEADER]: "1"}, kind: "view"},
  ])(
    "numbers a $kind POST stream's frames as a resume does, so a cut after any of them resumes exactly",
    async ({headers}) => {
      const hold = gate();
      hold.release();
      const model = gatedModel({deltasBeforeHold: 2, hold});
      const harness = await openHarness({model});
      const agent = await authAsUser((await serve(buildApp({harness, model}))).url, "notAdmin");
      const whole = await read(agent.post("/gpt/prompt").set(headers).send({prompt: "hi"}));
      const historyId = historyIdOf(whole.frames);
      const posted = whole.frames.filter((frame) => frame.id);
      // The `{started}` frame (and a view client's first view) are the POST's own preamble on the
      // turn's start event; a resume sends a fresh view instead, so only later frames compare.
      const startSeq = posted[0]?.id;
      const afterStart = (frames: Frame[]): Frame[] =>
        frames.filter((frame) => (frame.id as string).split(".")[0] !== startSeq);

      expect(new Set(posted.map((frame) => frame.id)).size).toBe(posted.length);
      for (let index = 0; index < posted.length - 1; index++) {
        const resumed = await read(
          agent
            .get(`/gpt/histories/${historyId}/stream`)
            .set(headers)
            .set("Last-Event-ID", posted[index]?.id as string)
        );
        const rest = afterStart(resumed.frames.filter((frame) => frame.id));
        const expected = afterStart(posted.slice(index + 1));
        expect(rest.map((frame) => frame.id)).toEqual(expected.map((frame) => frame.id));
        expect(rest.map((frame) => Object.keys(frame.data)[0])).toEqual(
          expected.map((frame) => Object.keys(frame.data)[0])
        );
      }
    }
  );

  it("numbers a finished turn's no-cursor resume as a cursor resume does, so a cut after any frame resumes exactly", async () => {
    const hold = gate();
    hold.release();
    const model = gatedModel({deltasBeforeHold: 2, hold});
    const harness = await openHarness({model});
    const agent = await authAsUser((await serve(buildApp({harness, model}))).url, "notAdmin");
    const historyId = historyIdOf((await read(startPrompt(agent, "hi"))).frames);

    const joined = await read(agent.get(`/gpt/histories/${historyId}/stream`));
    const numbered = joined.frames.filter((frame) => frame.id);

    expect(textOf(joined.frames)).toBe(FULL_TEXT);
    expect(Object.keys(numbered.at(-1)?.data ?? {})).toContain("done");
    expect(new Set(numbered.map((frame) => frame.id)).size).toBe(numbered.length);
    for (let index = 0; index < numbered.length - 1; index++) {
      const resumed = await read(
        agent
          .get(`/gpt/histories/${historyId}/stream`)
          .set("Last-Event-ID", numbered[index]?.id as string)
      );
      const rest = resumed.frames.filter((frame) => frame.id);
      const expected = numbered.slice(index + 1);
      expect(rest.map((frame) => frame.id)).toEqual(expected.map((frame) => frame.id));
      expect(rest.map((frame) => frame.data)).toEqual(expected.map((frame) => frame.data));
    }
  });

  it("numbers a finished turn's no-cursor view join as a cursor resume does when the turn ends on an ask after tool-step text", async () => {
    // The step's text sits beside the ask call, so the finished turn's reply is empty and its
    // ending replaces the streamed text before the ask.
    const model = createScriptedModel({
      steps: [
        [
          ...textStep("Let me ask.").slice(0, 3),
          ...toolCallStep({input: PLAN_ASK_INPUT, toolCallId: "call_plan", toolName: "ask_choice"}),
        ],
      ],
    });
    const harness = await openHarness({model});
    const agent = await authAsUser(
      (await serve(buildApp({asks: true, harness, model}))).url,
      "notAdmin"
    );
    const historyId = historyIdOf((await read(startPrompt(agent, "Set up"))).frames);
    const viewStream = (cursor?: string) => {
      const request = agent.get(`/gpt/histories/${historyId}/stream`).set(CHAT_VIEW_HEADER, "1");
      return read(cursor ? request.set("Last-Event-ID", cursor) : request);
    };

    const joined = await viewStream();
    const numbered = joined.frames.filter((frame) => frame.id && !("view" in frame.data));

    expect(hasKey(numbered, "ask")).toBe(true);
    expect(hasKey(numbered, "text")).toBe(false);
    for (let index = 0; index < numbered.length - 1; index++) {
      const resumed = await viewStream(numbered[index]?.id as string);
      const rest = resumed.frames.filter((frame) => frame.id && !("view" in frame.data));
      const expected = numbered.slice(index + 1);
      expect(rest.map((frame) => frame.id)).toEqual(expected.map((frame) => frame.id));
      expect(rest.map((frame) => frame.data)).toEqual(expected.map((frame) => frame.data));
    }
  });

  it("sends the ask to a client cut after the turn's ending replace, once the turn's deltas expired (D84)", async () => {
    // The step's text sits beside the ask call, so the turn's ending replaces the streamed text
    // and then sends the ask.
    const model = createScriptedModel({
      steps: [
        [
          ...textStep("Let me ask.").slice(0, 3),
          ...toolCallStep({input: PLAN_ASK_INPUT, toolCallId: "call_plan", toolName: "ask_choice"}),
        ],
      ],
    });
    const harness = await openHarness({model});
    const agent = await authAsUser(buildApp({asks: true, harness, model}), "notAdmin");
    const first = await read(startPrompt(agent, "Set up"));
    const historyId = historyIdOf(first.frames);
    const replaceAt = first.frames.findIndex((frame) => frame.data.replace !== undefined);
    expect(replaceAt).toBeGreaterThan(-1);
    expect(hasKey(first.frames.slice(replaceAt + 1), "ask")).toBe(true);
    const cursor = first.frames[replaceAt]?.id as string;
    // The client slept past the delta TTL: the text it streamed is gone from the log.
    const conversationId = (await GptHistory.findById(historyId))?.conversationId;
    await registerHarnessEvent().deleteMany({
      streamId: conversationId,
      type: HARNESS_EVENT_TYPES.delta,
    });

    const resumed = await read(
      agent.get(`/gpt/histories/${historyId}/stream`).set("Last-Event-ID", cursor)
    );

    expect(resumed.frames.filter((frame) => "ask" in frame.data)).toHaveLength(1);
    expect(Object.keys(resumed.frames.at(-1)?.data ?? {})).toContain("done");
    // Every frame after the cursor keeps the id the POST stream gave it.
    const sentAfter = first.frames.slice(replaceAt + 1).filter((frame) => frame.id);
    expect(resumed.frames.filter((frame) => frame.id).map((frame) => frame.id)).toEqual(
      sentAfter.map((frame) => frame.id)
    );
  });

  it("resumes on a second app with Last-Event-ID and sends the rest of the reply exactly once", async () => {
    const hold = gate();
    hungGates.push(hold);
    const model = gatedModel({deltasBeforeHold: 2, hold});
    const harnessA = await openHarness({model});
    const harnessB = await openHarness({model});
    const servedA = await serve(buildApp({harness: harnessA, model}));
    const servedB = await serve(buildApp({harness: harnessB, model}));
    const agentA = await authAsUser(servedA.url, "notAdmin");
    const agentB = await authAsUser(servedB.url, "notAdmin");

    const first = await read(
      startPrompt(agentA, "hi"),
      (frames) => textOf(frames).length >= DELTAS[0].length + DELTAS[1].length
    );
    expect(first.aborted).toBe(true);
    const received = textOf(first.frames);
    expect(received).toBe(DELTAS[0] + DELTAS[1]);
    const historyId = historyIdOf(first.frames);

    const resumed = read(
      agentB.get(`/gpt/histories/${historyId}/stream`).set("Last-Event-ID", lastId(first.frames))
    );
    await pause(100);
    hold.release();
    const rest = await resumed;

    expect(rest.status).toBe(200);
    expect(hasKey(rest.frames, "replace")).toBe(false);
    expect(textOf(rest.frames)).toBe(DELTAS.slice(2).join(""));
    expect(received + textOf(rest.frames)).toBe(FULL_TEXT);
    expect(Object.keys(rest.frames.at(-1)?.data ?? {})).toContain("done");
    expect(await assistantRows(historyId)).toEqual([{status: "complete", text: FULL_TEXT}]);
  });

  it("sends the whole reply so far for ?offset as a replace frame, then live frames, each character once", async () => {
    const hold = gate();
    hungGates.push(hold);
    const model = gatedModel({deltasBeforeHold: 3, hold});
    const harnessA = await openHarness({model});
    const harnessB = await openHarness({model});
    const servedA = await serve(buildApp({harness: harnessA, model}));
    const servedB = await serve(buildApp({harness: harnessB, model}));
    const agentA = await authAsUser(servedA.url, "notAdmin");
    const agentB = await authAsUser(servedB.url, "notAdmin");
    const first = await read(
      startPrompt(agentA, "hi"),
      (frames) => textOf(frames).length >= DELTAS.slice(0, 3).join("").length
    );
    const historyId = historyIdOf(first.frames);

    const resumed = await read(
      agentB.get(`/gpt/histories/${historyId}/stream?offset=12`),
      (frames) => {
        // Release the model once the replace frame arrived, so the live frames follow it.
        if (hasKey(frames, "replace")) {
          hold.release();
        }
        return false;
      }
    );

    // `{replace: true, text}` is the whole reply so far, as on the legacy engine.
    const replaceAt = resumed.frames.findIndex((frame) => "text" in frame.data);
    expect(resumed.frames[replaceAt].data).toEqual({
      replace: true,
      text: DELTAS.slice(0, 3).join(""),
    });
    expect(textOf(resumed.frames.slice(replaceAt + 1))).toBe(DELTAS.slice(3).join(""));
    expect(shownOf(resumed.frames)).toBe(FULL_TEXT);
    expect(Object.keys(resumed.frames.at(-1)?.data ?? {})).toContain("done");
  });

  it("returns the remaining text and done at once for a finished turn", async () => {
    const hold = gate();
    hold.release();
    const model = gatedModel({deltasBeforeHold: 0, hold});
    const harnessA = await openHarness({model});
    const harnessB = await openHarness({model});
    const servedA = await serve(buildApp({harness: harnessA, model}));
    const servedB = await serve(buildApp({harness: harnessB, model}));
    const agentA = await authAsUser(servedA.url, "notAdmin");
    const agentB = await authAsUser(servedB.url, "notAdmin");
    const whole = await read(startPrompt(agentA, "hi"));
    expect(textOf(whole.frames)).toBe(FULL_TEXT);
    const historyId = historyIdOf(whole.frames);
    const firstFrame = whole.frames[0];
    const firstTextFrame = whole.frames.find((frame) => "text" in frame.data);

    const fromStart = await read(
      agentB.get(`/gpt/histories/${historyId}/stream`).set("Last-Event-ID", firstFrame.id as string)
    );
    const afterFirstText = await read(
      agentB
        .get(`/gpt/histories/${historyId}/stream`)
        .set("Last-Event-ID", firstTextFrame?.id as string)
    );
    const byOffset = await read(agentB.get(`/gpt/histories/${historyId}/stream?offset=12`));

    expect(textOf(fromStart.frames)).toBe(FULL_TEXT);
    expect(Object.keys(fromStart.frames.at(-1)?.data ?? {})).toContain("done");
    expect(textOf(afterFirstText.frames)).toBe(
      FULL_TEXT.slice(String(firstTextFrame?.data.text).length)
    );
    expect(Object.keys(afterFirstText.frames.at(-1)?.data ?? {})).toContain("done");
    expect(byOffset.frames.find((frame) => "text" in frame.data)?.data).toEqual({
      replace: true,
      text: FULL_TEXT,
    });
    expect(shownOf(byOffset.frames)).toBe(FULL_TEXT);
    expect(Object.keys(byOffset.frames.at(-1)?.data ?? {})).toContain("done");
    expect(await assistantRows(historyId)).toEqual([{status: "complete", text: FULL_TEXT}]);
  });

  it("finishes a turn whose runner was abandoned, once another harness takes it over", async () => {
    const hang = gate();
    hungGates.push(hang);
    const modelA = createScriptedModel({steps: []});
    // The first runner starts a model call that never returns, as a process that froze would.
    modelA.doStream.mockImplementation((async () => {
      await hang.promise;
      throw new Error("abandoned");
    }) as never);
    let isDead = false;
    const harnessA = await openHarness({
      isDead: () => isDead,
      leaseMs: LEASE_MS,
      model: modelA,
      ownerId: "resume-owner-a",
    });
    const servedA = await serve(buildApp({harness: harnessA, model: modelA}));
    const agentA = await authAsUser(servedA.url, "notAdmin");
    const first = await read(startPrompt(agentA, "hi"), (frames) =>
      frames.some((frame) => typeof frame.data.historyId === "string")
    );
    const historyId = historyIdOf(first.frames);
    await waitUntil(async () => modelA.doStream.mock.calls.length > 0, "first runner started");
    isDead = true;

    const modelB = createScriptedModel({steps: [textStep("recovered reply")]});
    const harnessB = await openHarness({
      leaseMs: LEASE_MS,
      model: modelB,
      ownerId: "resume-owner-b",
    });
    const servedB = await serve(buildApp({harness: harnessB, model: modelB}));
    const agentB = await authAsUser(servedB.url, "notAdmin");

    const resumed = await read(agentB.get(`/gpt/histories/${historyId}/stream`));

    expect(Object.keys(resumed.frames.at(-1)?.data ?? {})).toContain("done");
    expect(hasKey(resumed.frames, "error")).toBe(false);
    expect(await assistantRows(historyId)).toEqual([{status: "complete", text: "recovered reply"}]);
  });

  it("returns 403 to another user and 401 without a token", async () => {
    const hold = gate();
    hold.release();
    const model = gatedModel({deltasBeforeHold: 0, hold});
    const harness = await openHarness({model});
    const app = buildApp({harness, model});
    const owner = await authAsUser(app, "notAdmin");
    const whole = await read(startPrompt(owner, "hi"));
    const historyId = historyIdOf(whole.frames);
    const other = await authAsUserWithCredentials(app, otherAgentCredentials);

    const forbidden = await other.get(`/gpt/histories/${historyId}/stream`);
    const anonymous = await supertest(app).get(`/gpt/histories/${historyId}/stream`);
    const unknown = await owner.get(`/gpt/histories/${new mongoose.Types.ObjectId()}/stream`);

    expectAPIError(forbidden, {status: 403});
    expectAPIError(anonymous, {status: 401});
    expectAPIError(unknown, {status: 404});
    const ownerResume = await read(owner.get(`/gpt/histories/${historyId}/stream?offset=12`));
    expect(shownOf(ownerResume.frames)).toBe(FULL_TEXT);
  });
  /**
   * Runs one turn, then appends a finished turn whose tool result carries an image (two frames
   * from one event) and whose failure ends it (error and done from one event).
   */
  const seedToolTurn = async (): Promise<{
    base: number;
    historyId: string;
    owner: Awaited<ReturnType<typeof authAsUser>>;
    turn: string;
  }> => {
    const hold = gate();
    hold.release();
    const model = gatedModel({deltasBeforeHold: 0, hold});
    const harness = await openHarness({model});
    const app = buildApp({harness, model});
    const owner = await authAsUser(app, "notAdmin");
    const whole = await read(startPrompt(owner, "hi"));
    const historyId = historyIdOf(whole.frames);
    const history = await GptHistory.findById(historyId);
    const conversationId = history?.get("conversationId") as mongoose.Types.ObjectId;
    const events = registerHarnessEvent();
    const [last] = await events.find({streamId: conversationId}).sort({seq: -1}).limit(1).lean();
    const turnTaskId = new mongoose.Types.ObjectId();
    const base = last.seq;
    const turn = String(turnTaskId);
    const rows = [
      {payload: {turnTaskId: turn}, type: HARNESS_EVENT_TYPES.turnStarted},
      {
        payload: {args: {q: 1}, toolCallId: "c1", toolName: "lookup", turnTaskId: turn},
        type: HARNESS_EVENT_TYPES.toolStarted,
      },
      {
        payload: {
          outcome: {
            result: {value: {image: {mimeType: "image/png", url: "https://x.test/a.png"}}},
            status: "completed",
          },
          toolCallId: "c1",
          toolName: "lookup",
          turnTaskId: turn,
        },
        type: HARNESS_EVENT_TYPES.toolFinished,
      },
      {
        payload: {
          outcome: {status: "failed"},
          toolCallId: "c2",
          toolName: "lookup",
          turnTaskId: turn,
        },
        type: HARNESS_EVENT_TYPES.toolFinished,
      },
      {
        payload: {outcome: {error: "boom"}, status: "failed", turnTaskId: turn},
        type: HARNESS_EVENT_TYPES.turnFinished,
      },
    ];
    await events.insertMany(
      rows.map((row, index) => ({
        ...row,
        created: new Date(),
        seq: base + 1 + index,
        streamId: conversationId,
        taskId: turnTaskId,
        taskPath: [],
      }))
    );

    return {base, historyId, owner, turn};
  };

  it("replays tool, media and failure events after Last-Event-ID, then ends with done", async () => {
    const {base, historyId, owner, turn} = await seedToolTurn();

    const resumed = await read(
      owner
        .get(`/gpt/histories/${historyId}/stream?streamId=${turn}`)
        .set("Last-Event-ID", String(base))
    );

    const keys = resumed.frames.map((frame) => Object.keys(frame.data)[0]);
    expect(keys).toEqual([
      "historyId",
      "toolCall",
      "toolResult",
      "image",
      "toolResult",
      "error",
      "done",
    ]);
    expect(resumed.frames[1].data).toEqual({
      toolCall: {args: {q: 1}, toolCallId: "c1", toolName: "lookup"},
    });
    expect((resumed.frames[4].data.toolResult as {result: string}).result).toBe("Tool call failed");
    expect(resumed.frames[5].data.error).toBe("boom");
  });

  describe("when signing a stored image fails", () => {
    const MARKER = "bucket-PHI-9931";
    const GCS_KEY = "uploads/resume-failure.png";

    const seedStoredImageTurn = async (): Promise<{
      base: number;
      errors: unknown[][];
      historyId: string;
      owner: Awaited<ReturnType<typeof authAsUser>>;
      turn: string;
    }> => {
      const hold = gate();
      hold.release();
      const model = gatedModel({deltasBeforeHold: 0, hold});
      const harness = await openHarness({model});
      const fileStorageService = {
        getSignedUrl: async (): Promise<string> => {
          throw new Error(`storage denied for ${MARKER}`);
        },
      } as unknown as GptRouteOptions["fileStorageService"];
      const app = buildApp({fileStorageService, harness, model});
      const owner = await authAsUser(app, "notAdmin");
      const whole = await read(startPrompt(owner, "hi"));
      const historyId = historyIdOf(whole.frames);
      const history = await GptHistory.findById(historyId);
      const conversationId = history?.get("conversationId") as mongoose.Types.ObjectId;
      await FileAttachment.deleteMany({gcsKey: GCS_KEY});
      await FileAttachment.create({
        filename: "resume-failure.png",
        gcsKey: GCS_KEY,
        mimeType: "image/png",
        size: 1,
        url: "https://storage.test/resume-failure.png",
        userId: history?.get("userId"),
      });
      const events = registerHarnessEvent();
      const [last] = await events.find({streamId: conversationId}).sort({seq: -1}).limit(1).lean();
      const turnTaskId = new mongoose.Types.ObjectId();
      const turn = String(turnTaskId);
      const rows = [
        {payload: {turnTaskId: turn}, type: HARNESS_EVENT_TYPES.turnStarted},
        {
          payload: {
            outcome: {
              result: {
                value: {
                  storedImage: {gcsKey: GCS_KEY, mimeType: "image/png", url: "https://x.test/i"},
                },
              },
              status: "completed",
            },
            toolCallId: "c1",
            toolName: "generate_image",
            turnTaskId: turn,
          },
          type: HARNESS_EVENT_TYPES.toolFinished,
        },
        {payload: {status: "completed", turnTaskId: turn}, type: HARNESS_EVENT_TYPES.turnFinished},
      ];
      await events.insertMany(
        rows.map((row, index) => ({
          ...row,
          created: new Date(),
          seq: last.seq + 1 + index,
          streamId: conversationId,
          taskId: turnTaskId,
          taskPath: [],
        }))
      );
      const errors: unknown[][] = [];
      for (const level of ["error", "warn"] as const) {
        spies.push(
          spyOn(logger, level).mockImplementation(((...args: unknown[]) => {
            errors.push(args);
          }) as never)
        );
      }
      return {base: last.seq, errors, historyId, owner, turn};
    };

    const spies: Array<{mockRestore: () => void}> = [];
    afterEach(async () => {
      for (const spy of spies.splice(0)) {
        spy.mockRestore();
      }
      await FileAttachment.deleteMany({gcsKey: GCS_KEY});
    });

    const expectStoredUrl = (frames: Frame[], errors: unknown[][]): void => {
      const keys = frames.map((frame) => Object.keys(frame.data)[0]);
      // Signing fails for one image only: it keeps its stored URL and the stream goes on.
      expect(keys).toContain("image");
      expect(keys.at(-1)).toBe("done");
      expect(keys).not.toContain("error");
      expect(JSON.stringify(frames)).not.toContain(MARKER);
      expect(JSON.stringify(errors)).not.toContain(MARKER);
    };

    it("sends the stored URL and done, never the storage error, when the first replay signs", async () => {
      const {errors, historyId, owner, turn} = await seedStoredImageTurn();

      const resumed = await read(owner.get(`/gpt/histories/${historyId}/stream?streamId=${turn}`));

      expectStoredUrl(resumed.frames, errors);
    });

    it("sends a generic error and a ref, never the database error, when a replay read fails", async () => {
      const {errors, historyId, owner, turn} = await seedStoredImageTurn();
      spies.push(
        spyOn(FileAttachment, "find").mockImplementation((() => {
          throw new Error(`read failed for ${MARKER}`);
        }) as never)
      );

      const resumed = await read(owner.get(`/gpt/histories/${historyId}/stream?streamId=${turn}`));

      const keys = resumed.frames.map((frame) => Object.keys(frame.data)[0]);
      expect(keys.slice(-2)).toEqual(["error", "done"]);
      const failure = resumed.frames.at(-2)?.data as {error: string; errorRef: string};
      expect(failure.error).toBe(RESUME_FAILED_ERROR);
      expect(JSON.stringify(resumed.frames)).not.toContain(MARKER);
      const logged = errors.filter(([message]) => message === "Error resuming harness stream");
      expect(logged[0]?.[1]).toEqual({errorName: "Error", errorRef: failure.errorRef});
      expect(JSON.stringify(errors)).not.toContain(MARKER);
    });

    it("answers a fixed resume-failed 500 and a ref, never the database error, when a read before the stream opens fails", async () => {
      const {errors, historyId, owner, turn} = await seedStoredImageTurn();
      const conversations = registerHarnessConversation();
      spies.push(
        spyOn(conversations, "findOneOrNone").mockImplementation((() => {
          throw new Error(`ownership read failed for ${MARKER}`);
        }) as never)
      );

      const res = await owner.get(`/gpt/histories/${historyId}/stream?streamId=${turn}`);

      expect(res.status).toBe(500);
      expect(res.body.detail).toBe(RESUME_FAILED_ERROR);
      expect(res.body.meta?.errorRef).toEqual(expect.any(String));
      expect(JSON.stringify(res.body)).not.toContain(MARKER);
      const logged = errors.filter(([message]) => message === "Error resuming a chat stream");
      expect(logged[0]?.[1]).toEqual({errorName: "Error", errorRef: res.body.meta.errorRef});
      expect(JSON.stringify(errors)).not.toContain(MARKER);
    });

    it("answers a fixed resume-failed 500 when the stream setup's own read fails", async () => {
      const {errors, historyId, owner, turn} = await seedStoredImageTurn();
      const events = registerHarnessEvent();
      spies.push(
        spyOn(events, "find").mockImplementationOnce((() => {
          throw new Error(`turn read failed for ${MARKER}`);
        }) as never)
      );

      const res = await owner.get(`/gpt/histories/${historyId}/stream?streamId=${turn}`);

      expect(res.status).toBe(500);
      expect(res.body.detail).toBe(RESUME_FAILED_ERROR);
      expect(JSON.stringify(res.body)).not.toContain(MARKER);
      expect(JSON.stringify(errors)).not.toContain(MARKER);
    });

    it("sends the stored URL and done, never the storage error, when a live event signs", async () => {
      const {base, errors, historyId, owner, turn} = await seedStoredImageTurn();

      const resumed = await read(
        owner
          .get(`/gpt/histories/${historyId}/stream?streamId=${turn}`)
          .set("Last-Event-ID", String(base))
      );

      expectStoredUrl(resumed.frames, errors);
    });
  });

  it("addresses each frame of a multi-frame event, so a cut between two of them resumes exactly", async () => {
    const {base, historyId, owner, turn} = await seedToolTurn();
    const resumeAfter = async (id: string): Promise<Frame[]> =>
      (
        await read(
          owner.get(`/gpt/histories/${historyId}/stream?streamId=${turn}`).set("Last-Event-ID", id)
        )
      ).frames.slice(1);

    const whole = await resumeAfter(String(base));

    expect(whole.map((frame) => [Object.keys(frame.data)[0], frame.id])).toEqual([
      ["toolCall", `${base + 2}`],
      ["toolResult", `${base + 3}`],
      ["image", `${base + 3}.1`],
      ["toolResult", `${base + 4}`],
      // The ending's empty text slot takes `${base + 5}` without a frame (D84).
      ["error", `${base + 5}.1`],
      ["done", `${base + 5}.2`],
    ]);
    // Cut after each frame: the resume sends exactly the frames after it, with the same ids.
    for (let index = 0; index < whole.length - 1; index++) {
      const rest = await resumeAfter(whole[index]?.id as string);
      expect(rest.map((frame) => frame.id)).toEqual(
        whole.slice(index + 1).map((frame) => frame.id)
      );
      expect(rest.map((frame) => frame.data)).toEqual(
        whole.slice(index + 1).map((frame) => frame.data)
      );
    }
  });

  it("declares the lastEventId cursor as a string and resumes from it verbatim under request validation", async () => {
    configureOpenApiValidator();
    try {
      const {base, historyId, owner, turn} = await seedToolTurn();
      const spec = await owner.get("/openapi.json").expect(200);
      const parameters = spec.body.paths["/gpt/histories/{id}/stream"].get.parameters as Array<{
        name: string;
        schema: {type: string};
      }>;
      expect(parameters.find((parameter) => parameter.name === "lastEventId")?.schema.type).toBe(
        "string"
      );

      const rest = (
        await read(
          owner.get(`/gpt/histories/${historyId}/stream?streamId=${turn}&lastEventId=${base + 3}.1`)
        )
      ).frames.slice(1);

      expect(rest.map((frame) => frame.id)).toEqual([
        `${base + 4}`,
        `${base + 5}.1`,
        `${base + 5}.2`,
      ]);
    } finally {
      resetOpenApiValidatorConfig();
    }
  });

  it("ignores a ?streamId that is not a turn of this conversation and follows the latest turn", async () => {
    const hold = gate();
    hold.release();
    const model = gatedModel({deltasBeforeHold: 0, hold});
    const harness = await openHarness({model});
    const app = buildApp({harness, model});
    const owner = await authAsUser(app, "notAdmin");
    const whole = await read(startPrompt(owner, "hi"));
    const historyId = historyIdOf(whole.frames);

    const resumed = await read(
      owner.get(`/gpt/histories/${historyId}/stream?streamId=${new mongoose.Types.ObjectId()}`)
    );

    expect(resumed.frames.some((frame) => frame.data.done === true)).toBe(true);
    expect(textOf(resumed.frames)).toBe(FULL_TEXT);
  });

  it("ignores a legacy UUID ?streamId and follows the latest turn", async () => {
    const hold = gate();
    hold.release();
    const model = gatedModel({deltasBeforeHold: 0, hold});
    const harness = await openHarness({model});
    const app = buildApp({harness, model});
    const owner = await authAsUser(app, "notAdmin");
    const whole = await read(startPrompt(owner, "hi"));
    const historyId = historyIdOf(whole.frames);

    const resumed = await read(
      owner.get(`/gpt/histories/${historyId}/stream?streamId=${crypto.randomUUID()}`)
    );

    expect(resumed.status).toBe(200);
    expect(resumed.frames.some((frame) => frame.data.done === true)).toBe(true);
    expect(shownOf(resumed.frames)).toBe(FULL_TEXT);
  });

  it("ends a no-cursor join with the terminal frames when the turn finishes during its first replay", async () => {
    const hold = gate();
    hungGates.push(hold);
    const model = gatedModel({deltasBeforeHold: 2, hold});
    const harness = await openHarness({model});
    const app = buildApp({harness, model});
    const owner = await authAsUser(app, "notAdmin");
    const first = await read(
      startPrompt(owner, "hi"),
      (frames) => textOf(frames).length >= DELTAS[0].length + DELTAS[1].length
    );
    const historyId = historyIdOf(first.frames);
    const history = await GptHistory.findById(historyId).lean();
    const conversationId = history?.conversationId as mongoose.Types.ObjectId;

    // The join's first lookup sees no finish. Its replay query (the only event query with
    // `$or`) runs only once the turn has finished, so the replay reads the `turnFinished` event.
    const events = registerHarnessEvent();
    const originalFind = events.find;
    const finishLogged = async (): Promise<boolean> =>
      Boolean(
        await events.countDocuments({
          streamId: conversationId,
          type: HARNESS_EVENT_TYPES.turnFinished,
        })
      );
    let replaysAfterFinish = 0;
    events.find = function (this: unknown, ...args: unknown[]) {
      const query = (
        originalFind as (...rest: unknown[]) => mongoose.Query<unknown, unknown>
      ).apply(this, args);
      const filter = args[0] as Record<string, unknown> | undefined;
      if (!filter || !("$or" in filter)) {
        return query;
      }
      const exec = query.exec.bind(query);
      query.exec = (async () => {
        hold.release();
        await waitUntil(finishLogged, "the turn finished");
        replaysAfterFinish += 1;
        return exec();
      }) as typeof query.exec;
      return query;
    } as typeof events.find;
    let resumed: Read | "timed out";
    try {
      resumed = await Promise.race([
        read(owner.get(`/gpt/histories/${historyId}/stream`)),
        pause(5000).then(() => "timed out" as const),
      ]);
    } finally {
      events.find = originalFind;
    }

    expect(replaysAfterFinish).toBe(1);
    expect(resumed).not.toBe("timed out");
    const frames = (resumed as Read).frames;
    expect(frames.at(-1)?.data).toMatchObject({done: true, historyId});
    expect(shownOf(frames)).toBe(FULL_TEXT);
  });

  it("answers 404 for a history linked to a conversation that is not its own", async () => {
    const hold = gate();
    hold.release();
    const model = gatedModel({deltasBeforeHold: 0, hold});
    const harness = await openHarness({model});
    const app = buildApp({harness, model});
    const owner = await authAsUser(app, "notAdmin");
    const whole = await read(startPrompt(owner, "hi"));
    const historyId = historyIdOf(whole.frames);
    const history = await GptHistory.findById(historyId);
    await ConversationModel.updateOne(
      {_id: history?.get("conversationId")},
      {$set: {historyId: new mongoose.Types.ObjectId()}}
    );

    const resumed = await owner.get(`/gpt/histories/${historyId}/stream`);
    const deleted = await owner.delete(`/gpt/histories/${historyId}`);

    expectAPIError(resumed, {status: 404});
    expect(deleted.status).toBeLessThan(300);
    const conversation = await ConversationModel.findById(history?.get("conversationId")).lean();
    expect(conversation?.deleted).not.toBe(true);
  });

  it("answers 404 to a retried POST on a history linked to a conversation that is not its own", async () => {
    const hold = gate();
    hold.release();
    const model = gatedModel({deltasBeforeHold: 0, hold});
    const harness = await openHarness({model});
    const app = buildApp({harness, model});
    const owner = await authAsUser(app, "notAdmin");
    const historyId = new mongoose.Types.ObjectId().toString();
    const body = {historyId, prompt: "hi"};
    await read(owner.post("/gpt/prompt").set("x-request-id", "req-linked").send(body));
    const history = await GptHistory.findById(historyId);
    await ConversationModel.updateOne(
      {_id: history?.get("conversationId")},
      {$set: {historyId: new mongoose.Types.ObjectId()}}
    );

    const retried = await owner.post("/gpt/prompt").set("x-request-id", "req-linked").send(body);

    expectAPIError(retried, {status: 404});
  });

  it("waits for the first turn of a new empty chat, then ends with done when none starts", async () => {
    const hold = gate();
    hold.release();
    const model = gatedModel({deltasBeforeHold: 0, hold});
    const harness = await openHarness({model});
    const app = buildApp({harness, model});
    const owner = await authAsUser(app, "notAdmin");
    const whole = await read(startPrompt(owner, "hi"));
    const historyId = historyIdOf(whole.frames);
    const history = await GptHistory.findById(historyId);
    await registerHarnessEvent().deleteMany({streamId: history?.get("conversationId")});
    await GptHistory.collection.updateOne(
      {_id: new mongoose.Types.ObjectId(historyId)},
      {$set: {prompts: []}}
    );

    const startedAt = Date.now();
    const resumed = await read(owner.get(`/gpt/histories/${historyId}/stream`));

    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(250);
    expect(resumed.frames.some((frame) => frame.data.done === true)).toBe(true);
  });

  it("ends at once with done when the conversation has no turn", async () => {
    const hold = gate();
    hold.release();
    const model = gatedModel({deltasBeforeHold: 0, hold});
    const harness = await openHarness({model});
    const app = buildApp({harness, model});
    const owner = await authAsUser(app, "notAdmin");
    const whole = await read(startPrompt(owner, "hi"));
    const historyId = historyIdOf(whole.frames);
    const history = await GptHistory.findById(historyId);
    await MessageModel.deleteMany({});
    await registerHarnessEvent().deleteMany({streamId: history?.get("conversationId")});

    const resumed = await read(owner.get(`/gpt/histories/${historyId}/stream`));

    expect(resumed.frames.map((frame) => Object.keys(frame.data)[0])).toEqual([
      "historyId",
      "done",
    ]);
  });
  it("stops reading the turn's events when a resume client disconnects, while the turn goes on", async () => {
    const active = new Set<string>();
    let subscriptions = 0;
    const subscribe = HarnessEventHub.prototype.subscribe;
    const spy = spyOn(HarnessEventHub.prototype, "subscribe").mockImplementation(async function (
      this: HarnessEventHub,
      subscriber
    ) {
      subscriptions += 1;
      const id = String(subscriptions);
      active.add(id);
      const unsubscribe = await subscribe.call(this, subscriber);
      return () => {
        active.delete(id);
        unsubscribe();
      };
    });
    try {
      const hold = gate();
      hungGates.push(hold);
      const model = gatedModel({deltasBeforeHold: 2, hold});
      const harness = await openHarness({model});
      const served = await serve(buildApp({harness, model}));
      const owner = await authAsUser(served.url, "notAdmin");
      const first = await read(
        startPrompt(owner, "hi"),
        (frames) => textOf(frames).length >= DELTAS[0].length + DELTAS[1].length
      );
      const historyId = historyIdOf(first.frames);
      await waitUntil(() => active.size === 0, "the dropped POST stream stopped reading");

      const resumed = await read(owner.get(`/gpt/histories/${historyId}/stream`), (frames) =>
        hasKey(frames, "text")
      );
      expect(resumed.aborted).toBe(true);

      // The turn is still held, yet the dropped GET no longer reads its events.
      await waitUntil(() => active.size === 0, "the dropped GET stream stopped reading");
      hold.release();
      await waitUntil(
        async () => (await assistantRows(historyId)).some((row) => row.text === FULL_TEXT),
        "the turn finished"
      );
    } finally {
      spy.mockRestore();
    }
  });

  it("returns as soon as its response closes, even when the caller's isClosed never turns true", async () => {
    const hold = gate();
    hungGates.push(hold);
    const model = gatedModel({deltasBeforeHold: 2, hold});
    const harness = await openHarness({model});
    const owner = await authAsUser(buildApp({harness, model}), "notAdmin");
    const first = await read(
      startPrompt(owner, "hi"),
      (frames) => textOf(frames).length >= DELTAS[0].length + DELTAS[1].length
    );
    const history = await GptHistory.findById(historyIdOf(first.frames));
    if (!history) {
      return expect.unreachable("No history");
    }
    const written: string[] = [];
    const res = Object.assign(new EventEmitter(), {
      end: () => {},
      setHeader: () => {},
      write: (chunk: string) => {
        written.push(chunk);
        return true;
      },
    });

    const streaming = streamHarnessResume({
      conversationId: history.get("conversationId") as mongoose.Types.ObjectId,
      historyId: history._id,
      isClosed: () => false,
      offset: 0,
      options: {harness} as unknown as GptRouteOptions,
      ownerId: history.userId,
      res: res as unknown as express.Response,
    });
    await waitUntil(() => written.join("").includes(DELTAS[0]), "the resume sent the text so far");
    res.emit("close");
    const ended = await Promise.race([streaming.then(() => true), pause(500).then(() => false)]);

    expect(ended).toBe(true);
    hold.release();
  });

  it("sends the text so far as a plain text frame when resuming mid-turn without params", async () => {
    const hold = gate();
    hungGates.push(hold);
    const model = gatedModel({deltasBeforeHold: 2, hold});
    const harness = await openHarness({model});
    const app = buildApp({harness, model});
    const owner = await authAsUser(app, "notAdmin");
    const first = await read(
      startPrompt(owner, "hi"),
      (frames) => textOf(frames).length >= DELTAS[0].length + DELTAS[1].length
    );
    const historyId = historyIdOf(first.frames);

    const resumed = await read(owner.get(`/gpt/histories/${historyId}/stream`), (frames) => {
      if (hasKey(frames, "text")) {
        hold.release();
      }
      return false;
    });

    expect(resumed.frames[1].data).toEqual({text: DELTAS[0] + DELTAS[1]});
    expect(textOf(resumed.frames)).toBe(FULL_TEXT);
  });

  it("holds deltas back and sends the reply the stream showed, with its blocks report, once when uiBlocks is on", async () => {
    const hold = gate();
    hold.release();
    const model = gatedModel({deltasBeforeHold: 0, hold});
    const harness = await openHarness({model});
    const app = buildApp({harness, model, uiBlocks: true});
    const owner = await authAsUser(app, "notAdmin");
    const whole = await read(startPrompt(owner, "hi"));
    const historyId = historyIdOf(whole.frames);
    const [stored] = await assistantRows(historyId);
    const startFrame = whole.frames.find((frame) => "started" in frame.data);

    const fromStart = await read(
      owner.get(`/gpt/histories/${historyId}/stream`).set("Last-Event-ID", startFrame?.id as string)
    );
    const noParams = await read(owner.get(`/gpt/histories/${historyId}/stream`));

    // A resumed stream ends as the original did: the shown reply (not the stored text with its
    // validation errors appended) and the same `{blocks}` report.
    const sentBlocks = whole.frames.find((frame) => "blocks" in frame.data)?.data;
    expect(stored.text).toContain("Block validation errors");
    expect(sentBlocks).toBeDefined();
    for (const resumed of [fromStart, noParams]) {
      expect(resumed.frames.filter((frame) => "text" in frame.data)).toHaveLength(1);
      expect(textOf(resumed.frames)).toBe(textOf(whole.frames));
      expect(resumed.frames.find((frame) => "blocks" in frame.data)?.data).toEqual(sentBlocks);
    }
  });

  it("streams a plain chat's deltas on a blocks route, live and resumed", async () => {
    const hold = gate();
    hungGates.push(hold);
    const model = gatedModel({deltasBeforeHold: 2, hold});
    const harness = await openHarness({model});
    const owner = await authAsUser(buildApp({harness, model, uiBlocks: true}), "notAdmin");
    // A chat that started as a plain chat stays one, whatever the route says now.
    const created = await owner
      .post("/gpt/histories")
      .send({prompts: [{text: "earlier", type: "user"}], title: "Plain"})
      .expect(201);
    const historyId = String(created.body.data._id);
    const conversationId = (await GptHistory.findById(historyId))?.get(
      "conversationId"
    ) as mongoose.Types.ObjectId;
    await registerHarnessConversation().collection.updateOne(
      {_id: conversationId},
      {$set: {uiBlocks: false}}
    );
    const hasText = (frames: Frame[]): boolean => frames.some((frame) => "text" in frame.data);
    const withinTwoSeconds = (reading: Promise<Read>): Promise<Read | undefined> =>
      Promise.race([reading, pause(2000).then(() => undefined)]);
    const live = read(owner.post("/gpt/prompt").send({historyId, prompt: "hi"}), hasText);
    // While the model is still streaming, the live stream and a resume both show text.
    const liveSoFar = await withinTwoSeconds(live);
    const resumedSoFar = await withinTwoSeconds(
      read(owner.get(`/gpt/histories/${historyId}/stream`), hasText)
    );
    hold.release();
    await live;

    expect(liveSoFar?.aborted).toBe(true);
    expect(resumedSoFar?.aborted).toBe(true);
  });

  it("replaces a stale placeholder with the whole blocks reply for ?offset, finished or still running", async () => {
    for (const isRunning of [false, true]) {
      const hold = gate();
      hungGates.push(hold);
      if (!isRunning) {
        hold.release();
      }
      const model = gatedModel({deltasBeforeHold: 2, hold});
      const harness = await openHarness({model});
      const owner = await authAsUser(buildApp({harness, model, uiBlocks: true}), "notAdmin");
      const whole = isRunning
        ? await read(startPrompt(owner, "hi"), (frames) => hasKey(frames, "started"))
        : await read(startPrompt(owner, "hi"));
      const historyId = historyIdOf(whole.frames);

      const resumed = await read(
        owner.get(`/gpt/histories/${historyId}/stream?offset=5`),
        (frames) => {
          if (hasKey(frames, "resumed")) {
            hold.release();
          }
          return false;
        }
      );

      // D8: a positive offset gets `{replace: true, text}` with the whole reply, blocks or not.
      const texts = resumed.frames.filter((frame) => "text" in frame.data);
      expect(texts).toHaveLength(1);
      expect(texts[0].data).toEqual({replace: true, text: FULL_TEXT});
      expect(resumed.frames.at(-1)?.data.done).toBe(true);
    }
  });

  /** Starts a blocks reply that holds after two deltas, then stops it; returns the history. */
  const stopHeldReply = async (): Promise<{historyId: string; owner: Agent}> => {
    const hold = gate();
    hungGates.push(hold);
    const model = gatedModel({deltasBeforeHold: 2, hold});
    const harness = await openHarness({model});
    const owner = await authAsUser(buildApp({harness, model, uiBlocks: true}), "notAdmin");
    const first = await read(startPrompt(owner, "hi"), (frames) => hasKey(frames, "started"));
    const historyId = historyIdOf(first.frames);
    // Stopped once the model has streamed part of the held reply.
    for (let i = 0; i < 250 && model.doStream.mock.calls.length === 0; i++) {
      await pause(20);
    }
    await pause(150);
    await owner.post(`/gpt/histories/${historyId}/abort`).send({}).expect(200);
    return {historyId, owner};
  };

  it("replaces a stale placeholder with the stopped held reply for ?offset", async () => {
    const {historyId, owner} = await stopHeldReply();

    const resumed = await read(owner.get(`/gpt/histories/${historyId}/stream?offset=5`));

    const texts = resumed.frames.filter((frame) => "text" in frame.data);
    expect(texts.map((frame) => frame.data)).toEqual([{replace: true, text: ""}]);
    expect(hasKey(resumed.frames, "interrupted")).toBe(true);
    expect(resumed.frames.at(-1)?.data.done).toBe(true);
  });

  it("numbers an offset resume's held-reply ending as a cursor resume does, so a cut after the replacement loses nothing", async () => {
    const {historyId, owner} = await stopHeldReply();
    const stream = (): supertest.Test => owner.get(`/gpt/histories/${historyId}/stream`);

    const byOffset = await read(stream().query({offset: 5}));
    // A client that saw every delta resumes from the last one's cursor.
    const conversationId = (await GptHistory.findById(historyId))?.conversationId;
    const [lastDelta] = await registerHarnessEvent()
      .find({streamId: conversationId, type: HARNESS_EVENT_TYPES.delta})
      .sort({seq: -1})
      .limit(1)
      .lean();
    const byCursor = await read(stream().set("Last-Event-ID", String(lastDelta?.seq)));
    const replacement = byOffset.frames.find((frame) => "text" in frame.data);
    expect(replacement?.data).toEqual({replace: true, text: ""});
    // The cut lands right after the replacement: a cursor resume from there still ends the turn.
    const afterCut = replacement?.id
      ? await read(stream().set("Last-Event-ID", replacement.id))
      : byOffset;

    const endingOf = (frames: Frame[]): Array<[string | undefined, string]> =>
      frames
        .filter((frame) => "interrupted" in frame.data || "done" in frame.data)
        .map((frame) => [frame.id, Object.keys(frame.data)[0] as string]);
    expect(endingOf(byCursor.frames).map(([, key]) => key)).toEqual(["interrupted", "done"]);
    expect(endingOf(byOffset.frames)).toEqual(endingOf(byCursor.frames));
    expect(hasKey(afterCut.frames, "interrupted")).toBe(true);
    expect(afterCut.frames.at(-1)?.data.done).toBe(true);
  });

  it("replaces a stale placeholder with the stopped held reply for a cursor whose event expired", async () => {
    const {historyId, owner} = await stopHeldReply();
    const conversationId = (await GptHistory.findById(historyId))?.conversationId;
    const [delta] = await registerHarnessEvent()
      .find({streamId: conversationId, type: HARNESS_EVENT_TYPES.delta})
      .sort({seq: -1})
      .limit(1)
      .lean();
    // The client's cursor names a delta that has since expired.
    await registerHarnessEvent().deleteOne({_id: delta?._id});

    const resumed = await read(
      owner.get(`/gpt/histories/${historyId}/stream`).set("Last-Event-ID", String(delta?.seq))
    );

    const texts = resumed.frames.filter((frame) => "text" in frame.data);
    expect(texts.map((frame) => frame.data)).toEqual([{replace: true, text: ""}]);
    expect(hasKey(resumed.frames, "interrupted")).toBe(true);
    expect(resumed.frames.at(-1)?.data.done).toBe(true);
  });

  it("finishes the blocks reply on resume when the sender disconnected before the turn ended", async () => {
    const hold = gate();
    hungGates.push(hold);
    const model = gatedModel({deltasBeforeHold: 0, hold});
    const harness = await openHarness({model});
    const app = buildApp({harness, model, uiBlocks: true});
    const owner = await authAsUser(app, "notAdmin");
    const first = await read(startPrompt(owner, "hi"), (frames) =>
      frames.some((frame) => "started" in frame.data)
    );
    const historyId = historyIdOf(first.frames);
    await pause(100);

    const resumed = read(owner.get(`/gpt/histories/${historyId}/stream`));
    await pause(100);
    hold.release();
    const rest = await resumed;

    expect(Object.keys(rest.frames.at(-1)?.data ?? {})).toContain("done");
    const [row] = await assistantRows(historyId);
    expect(row.text).toContain("Block validation errors");
  });
  it("follows the turn of a cursor whose event expired, never a newer turn", async () => {
    const model = createScriptedModel({steps: [textStep("first reply"), textStep("second reply")]});
    const harness = await openHarness({model});
    const app = buildApp({harness, model});
    const owner = await authAsUser(app, "notAdmin");
    const first = await read(startPrompt(owner, "one"));
    const historyId = historyIdOf(first.frames);
    const conversationId = (await GptHistory.findById(historyId))?.conversationId;
    const cursor = first.frames.find((frame) => frame.data.text === "first reply")?.id as string;
    await read(owner.post("/gpt/prompt").send({historyId, prompt: "two"}));
    // The delta the client last saw has expired from the log.
    await registerHarnessEvent().deleteOne({seq: Number(cursor), streamId: conversationId});

    const resumed = await read(
      owner.get(`/gpt/histories/${historyId}/stream`).set("Last-Event-ID", cursor)
    );

    expect(Object.keys(resumed.frames.at(-1)?.data ?? {})).toContain("done");
    expect(textOf(resumed.frames)).not.toContain("second reply");
  });

  it("follows the cursor's turn when ?streamId names an earlier turn", async () => {
    const model = createScriptedModel({steps: [textStep("first reply"), textStep("second reply")]});
    const harness = await openHarness({model});
    const app = buildApp({harness, model});
    const owner = await authAsUser(app, "notAdmin");
    const first = await read(startPrompt(owner, "one"));
    const historyId = historyIdOf(first.frames);
    const second = await read(owner.post("/gpt/prompt").send({historyId, prompt: "two"}));
    const conversationId = (await GptHistory.findById(historyId))?.conversationId;
    const [earlier] = await registerHarnessEvent()
      .find({streamId: conversationId, type: HARNESS_EVENT_TYPES.turnStarted})
      .sort({seq: 1})
      .limit(1)
      .lean();
    const cursor = second.frames.find((frame) => frame.data.text === "second reply")?.id as string;

    const resumed = await Promise.race([
      read(
        owner
          .get(`/gpt/histories/${historyId}/stream?streamId=${String(earlier?.taskId)}`)
          .set("Last-Event-ID", cursor)
      ),
      pause(5000).then(() => "timed out" as const),
    ]);

    expect(resumed).not.toBe("timed out");
    const frames = (resumed as Read).frames;
    expect(Object.keys(frames.at(-1)?.data ?? {})).toContain("done");
    expect(textOf(frames)).not.toContain("first reply");
  });

  it("shows the reply once when the cursor's event and the deltas before it expired", async () => {
    const model = createScriptedModel({steps: [textStep("first reply")]});
    const harness = await openHarness({model});
    const app = buildApp({harness, model});
    const owner = await authAsUser(app, "notAdmin");
    const first = await read(startPrompt(owner, "one"));
    const historyId = historyIdOf(first.frames);
    const conversationId = (await GptHistory.findById(historyId))?.conversationId;
    const cutAt = first.frames.findIndex((frame) => frame.data.text === "first reply");
    const cursor = first.frames[cutAt]?.id as string;
    // The client slept past the delta TTL: every delta up to its cursor is gone from the log.
    await registerHarnessEvent().deleteMany({
      seq: {$lte: Number(cursor)},
      streamId: conversationId,
      type: HARNESS_EVENT_TYPES.delta,
    });

    const resumed = await read(
      owner.get(`/gpt/histories/${historyId}/stream`).set("Last-Event-ID", cursor)
    );

    expect(shownOf([...first.frames.slice(0, cutAt + 1), ...resumed.frames])).toBe("first reply");
    expect(Object.keys(resumed.frames.at(-1)?.data ?? {})).toContain("done");
  });

  it("gives a client that joins mid-turn the turn's tool call and result, not only its text", async () => {
    const release = deferred();
    hungGates.push({promise: release.promise, release: release.resolve});
    const model = createScriptedModel({
      holds: {1: {arrived: deferred(), release: release.promise}},
      steps: [toolCallStep(LOOKUP_CALL), textStep("Three plans")],
    });
    const harness = await openHarness({model});
    const app = buildApp({harness, model, tools: {lookupPlans}});
    const owner = await authAsUser(app, "notAdmin");
    const first = await read(startPrompt(owner, "plans?"), (frames) =>
      hasKey(frames, "toolResult")
    );
    const historyId = historyIdOf(first.frames);

    const joined = await read(owner.get(`/gpt/histories/${historyId}/stream`), (frames) => {
      if (hasKey(frames, "toolResult")) {
        release.resolve();
      }
      return false;
    });

    const kinds = joined.frames.map((frame) => Object.keys(frame.data)[0]);
    expect(kinds.indexOf("toolCall")).toBeGreaterThan(0);
    expect(kinds.indexOf("toolResult")).toBeGreaterThan(kinds.indexOf("toolCall"));
    expect(textOf(joined.frames)).toBe("Three plans");
  });

  /**
   * A view client joins a finished turn with a model's inline image; `cursorOffset` names the
   * event (counted from the turn's start) whose first frame the client already has.
   */
  const joinLateViewWithImage = async (
    cursorOffset?: number,
    until: (frames: Frame[]) => boolean = (frames) => hasKey(frames, "view")
  ): Promise<{frames: Frame[]; modelKey: string; toolKey: string}> => {
    const TOOL_KEY = "uploads/late-view-tool.png";
    const MODEL_KEY = "uploads/late-view-model.png";
    const hold = gate();
    hold.release();
    const model = gatedModel({deltasBeforeHold: 0, hold});
    const harness = await openHarness({model});
    const fileStorageService = {
      getSignedUrl: async (gcsKey: string): Promise<string> => `https://signed.test/${gcsKey}`,
    } as unknown as GptRouteOptions["fileStorageService"];
    const owner = await authAsUser(buildApp({fileStorageService, harness, model}), "notAdmin");
    const whole = await read(startPrompt(owner, "hi"));
    const historyId = historyIdOf(whole.frames);
    const history = await GptHistory.findById(historyId);
    const conversationId = history?.get("conversationId") as mongoose.Types.ObjectId;
    await FileAttachment.deleteMany({gcsKey: {$in: [TOOL_KEY, MODEL_KEY]}});
    for (const gcsKey of [TOOL_KEY, MODEL_KEY]) {
      await FileAttachment.create({
        filename: "image.png",
        gcsKey,
        mimeType: "image/png",
        size: 1,
        url: `https://storage.test/${gcsKey}`,
        userId: history?.get("userId"),
      });
    }
    const turnTaskId = new mongoose.Types.ObjectId();
    const turn = String(turnTaskId);
    const modelImage = {
      gcsKey: MODEL_KEY,
      mediaType: "image/png",
      type: "file",
      url: `https://storage.test/${MODEL_KEY}`,
    };
    // The turn's answer with an inline image was committed, so its row is in the history too.
    await GptHistory.updateOne(
      {_id: historyId},
      {
        $push: {
          prompts: {
            content: [
              {gcsKey: MODEL_KEY, mimeType: "image/png", type: "image", url: modelImage.url},
            ],
            status: "complete",
            streamId: turn,
            text: "",
            type: "assistant",
          },
        },
      }
    );
    const events = registerHarnessEvent();
    const [last] = await events.find({streamId: conversationId}).sort({seq: -1}).limit(1).lean();
    const rows = [
      {payload: {turnTaskId: turn}, type: HARNESS_EVENT_TYPES.turnStarted},
      {
        payload: {message: {parts: [modelImage], role: "assistant", turnTaskId}},
        type: HARNESS_EVENT_TYPES.messageCreated,
      },
      {
        payload: {
          outcome: {
            result: {
              value: {
                storedImage: {
                  gcsKey: TOOL_KEY,
                  mimeType: "image/png",
                  url: `https://storage.test/${TOOL_KEY}`,
                },
              },
            },
            status: "completed",
          },
          toolCallId: "c1",
          toolName: "generate_image",
          turnTaskId: turn,
        },
        type: HARNESS_EVENT_TYPES.toolFinished,
      },
    ];
    await events.insertMany(
      rows.map((row, index) => ({
        ...row,
        created: new Date(),
        seq: last.seq + 1 + index,
        streamId: conversationId,
        taskId: turnTaskId,
        taskPath: [],
      }))
    );

    const request = owner.get(`/gpt/histories/${historyId}/stream`).set("x-terreno-chat-view", "1");
    const joined = await read(
      cursorOffset === undefined
        ? request
        : request.set("last-event-id", String(last.seq + 1 + cursorOffset)),
      until
    );

    const view = joined.frames[0].data.view as {
      messages: Array<{content?: Array<{url: string}>}>;
      streaming?: {media?: Array<{image?: {url: string}}>};
    };
    const media = (view.streaming?.media ?? []).map((item) => item.image?.url);
    // A client resuming at the image's frame gets the tool's image in a later frame.
    expect(media).toEqual(cursorOffset === undefined ? [`https://signed.test/${TOOL_KEY}`] : []);
    const shown = [
      ...view.messages.flatMap((message) => (message.content ?? []).map((part) => part.url)),
      ...media,
    ];
    expect(shown.filter((url) => url?.includes(MODEL_KEY))).toEqual([
      `https://signed.test/${MODEL_KEY}`,
    ]);
    expect(JSON.stringify(view)).not.toContain("https://storage.test/");
    await FileAttachment.deleteMany({gcsKey: {$in: [TOOL_KEY, MODEL_KEY]}});
    return {frames: joined.frames, modelKey: MODEL_KEY, toolKey: TOOL_KEY};
  };

  it("signs a late view's stored media and shows a model's inline image once", async () => {
    await joinLateViewWithImage();
  });

  it("shows a model's inline image once to a view client resuming at the image's own frame", async () => {
    await joinLateViewWithImage(1);
  });

  it("shows a model's inline image once to a view client cut just before it while the turn still runs", async () => {
    // The cursor names the turn's start: the image's event comes after it, but its message is
    // already in the transcript the first view shows.
    const {frames, modelKey, toolKey} = await joinLateViewWithImage(0, (seen) =>
      hasKey(seen, "toolResult")
    );

    const images = frames
      .map((frame) => (frame.data.image as {url?: string} | undefined)?.url)
      .filter((url): url is string => typeof url === "string");
    expect(images).toEqual([`https://signed.test/${toolKey}`]);
    expect(images.join()).not.toContain(modelKey);
  });

  it("shows a reply once to a view client that joins while the turn's title is generated (D84)", async () => {
    const model = createScriptedModel({steps: [textStep("Here is the plan.")]});
    const titleArrived = deferred();
    const titleRelease = deferred();
    hungGates.push({promise: titleRelease.promise, release: titleRelease.resolve});
    model.doGenerate.mockImplementation((async () => {
      titleArrived.resolve();
      await titleRelease.promise;
      return {
        content: [{text: "Plans", type: "text" as const}],
        finishReason: "stop" as const,
        usage: {inputTokens: 1, outputTokens: 1, totalTokens: 2},
      };
    }) as never);
    const harness = await openHarness({model});
    const owner = await authAsUser((await serve(buildApp({harness, model}))).url, "notAdmin");
    const sent = read(startPrompt(owner, "Plan my week"));
    await titleArrived.promise;
    // The reply is committed and projected as complete; the turn still finalizes its title.
    const [history] = await GptHistory.find({}).lean();
    const historyId = String(history?._id);
    expect(await assistantRows(historyId)).toEqual([
      {status: "complete", text: "Here is the plan."},
    ]);

    const joined = await read(
      owner.get(`/gpt/histories/${historyId}/stream`).set(CHAT_VIEW_HEADER, "1"),
      (frames) => hasKey(frames, "view")
    );
    const view = joined.frames.find((frame) => "view" in frame.data)?.data.view as {
      messages: Array<{text?: string; type: string}>;
      status: string;
      streaming?: {text: string};
    };

    expect(view.status).toBe("busy");
    const shown = [
      ...view.messages.filter((row) => row.type === "assistant").map((row) => row.text),
      view.streaming?.text,
    ].filter((text) => text?.includes("Here is the plan."));
    expect(shown).toEqual(["Here is the plan."]);
    titleRelease.resolve();
    const ended = await sent;
    expect(Object.keys(ended.frames.at(-1)?.data ?? {})).toContain("done");
  });

  it("seeds a view client that joins mid-turn with the turn's tool calls", async () => {
    const release = deferred();
    hungGates.push({promise: release.promise, release: release.resolve});
    const model = createScriptedModel({
      holds: {1: {arrived: deferred(), release: release.promise}},
      steps: [toolCallStep(LOOKUP_CALL), textStep("Three plans")],
    });
    const harness = await openHarness({model});
    const app = buildApp({harness, model, tools: {lookupPlans}});
    const owner = await authAsUser(app, "notAdmin");
    const first = await read(startPrompt(owner, "plans?"), (frames) =>
      hasKey(frames, "toolResult")
    );
    const historyId = historyIdOf(first.frames);

    const joined = await read(
      owner.get(`/gpt/histories/${historyId}/stream`).set("x-terreno-chat-view", "1"),
      (frames) => {
        if (hasKey(frames, "view")) {
          release.resolve();
        }
        return false;
      }
    );

    const firstView = joined.frames[0].data.view as {
      streaming?: {toolCalls: Array<{toolCallId: string}>};
    };
    expect(firstView.streaming?.toolCalls.map((call) => call.toolCallId)).toEqual([
      LOOKUP_CALL.toolCallId,
    ]);
  });
});
