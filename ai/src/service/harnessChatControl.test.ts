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
import {APIError, logger, SyncApp, TerrenoApp} from "@terreno/api";
import {expectAPIError} from "@terreno/test";
import {jsonSchema, type LanguageModel, type Tool, tool} from "ai";
import type express from "express";
import {DateTime, Duration} from "luxon";
import mongoose from "mongoose";
import supertest from "supertest";

import {AGENT_TURN_TASK_NAME} from "../harness/agentTaskNames";
import {keepAttachmentInPieces} from "../harness/attachmentPieces";
import {HARNESS_ERRORS} from "../harness/errors";
import {
  defineAgent,
  defineTask,
  Harness,
  HarnessConversationHandle,
  InProcessRunner,
} from "../harness/harness";
import {registerHarnessAttachmentPiece} from "../harness/models/harnessAttachmentPiece";
import {registerHarnessConversation} from "../harness/models/harnessConversation";
import {registerHarnessEvent, registerHarnessEventStream} from "../harness/models/harnessEvent";
import {registerHarnessMessage} from "../harness/models/harnessMessage";
import {registerHarnessTask} from "../harness/models/harnessTask";
import {FileAttachment} from "../models/fileAttachment";
import {GptHistory} from "../models/gptHistory";
import {GptRequestClaim} from "../models/gptRequestClaim";
import {Project} from "../models/project";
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
  failingTextStep,
  type ModelCallOptions,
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
import {HARNESS_EVENT_TYPES, type HarnessTestHooks} from "../types/harness";
import {AIService} from "./aiService";
import {projectGptHistory} from "./gptProjection";
import {CHAT_VIEW_HEADER} from "./gptViewState";
import {
  finalizeInterruptedTurn,
  interruptConversation,
  interruptedTurnFrames,
  submitOrQueue,
} from "./harnessChatControl";
import {closeForDelete} from "./historyDeletes";
import {INTERRUPTED_TOOL_RESULT} from "./turnInterrupts";

setDefaultTimeout(30_000);

const MODEL_REF = {modelId: "scripted-model", provider: "mock-provider"};
const OTHER_USER = {
  admin: false,
  email: "gpt-control-other@example.com",
  name: "Other",
  password: "password",
};
const FIRST_PROMPT = "first";
const SECOND_PROMPT = "second";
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
const BACKGROUND_TASK = defineTask<unknown, unknown, unknown>({
  initial: () => ({phase: "wait"}),
  name: "test.gptControlBackground",
  phases: {
    wait: {
      run: async (_task, rt) => {
        await rt.waitFor("never");
        await rt.commit({terminal: {status: "completed"}});
      },
    },
  },
  version: 1,
});

/** Gates the abort handler of `STALLED_BACKGROUND_TASK`; afterEach releases it. */
let stalledAbortGate = deferred();

/** A background task whose abort handler does not return until its gate opens. */
const STALLED_BACKGROUND_TASK = defineTask<unknown, unknown, unknown>({
  abort: async () => {
    await stalledAbortGate.promise;
  },
  initial: () => ({phase: "wait"}),
  name: "test.gptControlStalledBackground",
  phases: {
    wait: {
      run: async (_task, rt) => {
        await rt.waitFor("never");
        await rt.commit({terminal: {status: "completed"}});
      },
    },
  },
  version: 1,
});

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

const keysOf = (frames: Frame[]): string[] => frames.map((frame) => Object.keys(frame)[0]);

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

const postPrompt = (agent: Agent, body: Record<string, unknown>) =>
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

/** A host tool that blocks until released or aborted. */
const createSlowTool = () => {
  const started = deferred();
  const release = deferred();
  const slowTool = tool({
    description: "A slow tool",
    execute: async (_input, options) => {
      started.resolve();
      setTimeout(release.resolve, HOLD_LIMIT_MS);
      await new Promise<void>((resolve, reject) => {
        options.abortSignal?.addEventListener("abort", () => reject(new Error("aborted")));
        void release.promise.then(resolve);
      });
      return {slow: true};
    },
    inputSchema: jsonSchema<Record<string, never>>({properties: {}, type: "object"}),
  });
  return {release, slowTool, started};
};

const openHarnesses: Harness[] = [];
const openServers: ServedApp[] = [];
const releases: Array<{resolve: () => void}> = [];

const openHarness = async (
  model: ScriptedModel,
  streaming?: {deltaFlushChars: number; deltaFlushInterval: {minutes: number}},
  lease?: {heartbeatInterval: {milliseconds: number}; leaseDuration: {milliseconds: number}},
  testHooks?: HarnessTestHooks
): Promise<Harness> => {
  const harness = await Harness.open({
    commitWriters: [projectGptHistory],
    models: () => model as unknown as LanguageModel,
    registry: [CHAT_AGENT, BACKGROUND_TASK, STALLED_BACKGROUND_TASK],
    runner: new InProcessRunner({pollInterval: {milliseconds: 20}, ...lease}),
    ...(streaming ? {streaming} : {}),
    ...(testHooks ? {testHooks} : {}),
  } as unknown as Parameters<typeof Harness.open>[0]);
  openHarnesses.push(harness);
  await harness.start();
  return harness;
};

const buildApp = ({
  asks,
  fileStorageService,
  harness,
  interruptWaitMs,
  model,
  tools,
}: {
  asks?: boolean;
  fileStorageService?: GptRouteOptions["fileStorageService"];
  harness: Harness;
  interruptWaitMs?: number;
  model: ScriptedModel;
  tools?: Record<string, Tool>;
}): express.Application =>
  new TerrenoApp({
    configureApp: (router, options) => {
      const chat = {
        aiService: new AIService({model: model as unknown as LanguageModel}),
        ...(asks ? {asks: true} : {}),
        ...(fileStorageService ? {fileStorageService} : {}),
        harness,
        ...(interruptWaitMs === undefined ? {} : {interruptWaitMs}),
        openApiOptions: options,
        streamResumePollIntervalMs: 20,
        ...(tools ? {tools} : {}),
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

const storedRows = async (historyId: string): Promise<Record<string, unknown>[]> => {
  const history = await GptHistory.findById(historyId);
  return (JSON.parse(JSON.stringify(history?.prompts ?? [])) as Record<string, unknown>[]).map(
    ({content: _content, created: _created, _id: _rowId, streamId: _streamId, ...row}) => row
  );
};

const assistantRows = async (
  historyId: string
): Promise<Array<{status?: unknown; text?: unknown}>> =>
  (await storedRows(historyId))
    .filter((row) => row.type === "assistant")
    .map((row) => ({status: row.status, text: row.text}));

/** Starts turn A and waits until its partial reply reached the client; returns the read and history id. */
const startTurnA = async (
  agent: Agent,
  arrived: {promise: Promise<void>},
  prompt = FIRST_PROMPT
): Promise<{first: Promise<{frames: Frame[]; status: number}>; historyId: string}> => {
  const live = readLive(agent.post("/gpt/prompt").send({prompt}));
  await arrived.promise;
  const historyId = await waitUntil(
    () => (textOf(live.frames).includes(PARTIAL) && live.historyId) || false,
    "turn A partial reply streamed"
  );
  return {first: live.result, historyId};
};

const endsInterrupted = (frames: Frame[], historyId: string): void => {
  expect(frames.at(-2)).toEqual({interrupted: true});
  expect(frames.at(-1)).toMatchObject({done: true, historyId});
};

/**
 * A mock model for Send now retries: each of its first two calls streams `PARTIAL` and holds
 * until its gate opens (finishing with "ld") or the call is aborted (erroring like a provider).
 */
const createGatedModel = () => {
  // Every model call streams a partial reply and holds until its gate opens or it is aborted.
  const gates = [deferred(), deferred()];
  const streaming = [deferred(), deferred()];
  for (const gate of gates) {
    releases.push(gate);
  }
  const model = createScriptedModel({steps: []});
  let calls = 0;
  model.doStream.mockImplementation((async (options: ModelCallOptions) => {
    const index = calls;
    calls += 1;
    const gate = gates[index];
    const signal = (options as {abortSignal?: AbortSignal}).abortSignal;
    return {
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue({type: "stream-start", warnings: []});
          controller.enqueue({id: "text-1", type: "text-start"});
          controller.enqueue({delta: PARTIAL, id: "text-1", type: "text-delta"});
          streaming[index]?.resolve();
          let isSettled = false;
          const finish = (): void => {
            if (isSettled) {
              return;
            }
            isSettled = true;
            controller.enqueue({delta: "ld", id: "text-1", type: "text-delta"});
            controller.enqueue({id: "text-1", type: "text-end"});
            controller.enqueue({finishReason: "stop", type: "finish", usage: USAGE});
            controller.close();
          };
          signal?.addEventListener("abort", () => {
            if (isSettled) {
              return;
            }
            isSettled = true;
            const error = new Error("The operation was aborted");
            error.name = "AbortError";
            controller.error(error);
          });
          if (!gate) {
            finish();
            return;
          }
          void gate.promise.then(finish);
        },
      }),
    };
  }) as never);
  return {gates, model, streaming};
};

const promptText = (call: ModelCallOptions): string => JSON.stringify(call.prompt);

describe("/gpt/prompt interrupt, queueing and abort on the harness engine", () => {
  const MessageModel = registerHarnessMessage();
  const ConversationModel = registerHarnessConversation();
  const TaskModel = registerHarnessTask();
  let otherCredentials: {email: string; password: string};

  beforeAll(async () => {
    createLocalObservabilityPlugin();
    registerObsSpan();
    registerObsTrace();
    await ensureTestUsers();
    await ensureTestUsers([OTHER_USER]);
    otherCredentials = {email: OTHER_USER.email, password: OTHER_USER.password};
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

  const setup = async (
    options: SteerOptions & {
      asks?: boolean;
      interruptWaitMs?: number;
      streaming?: Parameters<typeof openHarness>[1];
      testHooks?: HarnessTestHooks;
      tools?: Record<string, Tool>;
    } = {}
  ) => {
    const {asks, interruptWaitMs, streaming, testHooks, tools, ...steer} = options;
    const steerModel = createSteerModel(steer);
    releases.push(steerModel.release);
    const harness = await openHarness(steerModel.model, streaming, undefined, testHooks);
    const app = buildApp({asks, harness, interruptWaitMs, model: steerModel.model, tools});
    const agent = await authAsUser(app, "notAdmin");
    return {agent, app, harness, ...steerModel};
  };

  it("ends the interrupted stream with {interrupted} then {done}, projects the reply as interrupted, and the new turn sees the partial reply", async () => {
    const {agent, arrived, model, release} = await setup();
    const {first, historyId} = await startTurnA(agent, arrived);

    const second = await postPrompt(agent, {historyId, interrupt: true, prompt: SECOND_PROMPT});
    release.resolve();
    const firstResult = await first;

    endsInterrupted(firstResult.frames, historyId);
    expect(keysOf(firstResult.frames)).not.toContain("error");
    expect(second.frames.at(-1)).toMatchObject({done: true, historyId});
    expect(textOf(second.frames)).toBe(B_REPLY);
    expect(await assistantRows(historyId)).toEqual([
      {status: "interrupted", text: PARTIAL},
      {status: "complete", text: B_REPLY},
    ]);
    expect(model.doStream.mock.calls).toHaveLength(2);
    expect(promptText(model.doStream.mock.calls[1][0])).toContain(PARTIAL);
    expect(promptText(model.doStream.mock.calls[1][0])).toContain(SECOND_PROMPT);
  });

  it("acknowledges a prompt queued behind the running turn with {queued} before that turn ends (D54)", async () => {
    const {agent, arrived, release} = await setup();
    const {first, historyId} = await startTurnA(agent, arrived);

    const second = readLive(
      agent
        .post("/gpt/prompt")
        .set("x-request-id", "req-queued-ack")
        .send({historyId, prompt: SECOND_PROMPT})
    );
    const ack = await waitUntil(
      () => second.frames.find((frame) => frame.queued === true) ?? false,
      "queued acknowledgement"
    );
    // Turn A is still held: the acknowledgement came before the queued prompt's turn started.
    expect(ack).toEqual({historyId, queued: true, requestId: "req-queued-ack"});
    expect(textOf(second.frames)).toBe("");

    release.resolve();
    await first;
    const secondResult = await second.result;
    expect(secondResult.frames.filter((frame) => frame.queued === true)).toHaveLength(1);
    expect(textOf(secondResult.frames)).toBe(B_REPLY);
    expect(secondResult.frames.at(-1)).toMatchObject({done: true, historyId});
  });

  it("says refused false, keeps the claim and runs the turn once when a prompt queued and then the call failed (D83)", async () => {
    const {agent, arrived, model, release} = await setup();
    const {first, historyId} = await startTurnA(agent, arrived);
    // The prompt is committed to the queue, then the next step of the send (a Mongo failover)
    // throws before the request hears that it was queued.
    const prototype = HarnessConversationHandle.prototype as unknown as {
      enqueue: (...args: unknown[]) => Promise<unknown>;
    };
    const realEnqueue = prototype.enqueue;
    const spy = spyOn(prototype, "enqueue").mockImplementationOnce(async function (
      this: unknown,
      ...args: unknown[]
    ) {
      await realEnqueue.apply(this, args);
      throw new Error("primary stepped down");
    });
    let res: supertest.Response;
    try {
      res = await agent
        .post("/gpt/prompt")
        .set("x-request-id", "req-queued-then-failed")
        .send({historyId, prompt: SECOND_PROMPT});
    } finally {
      spy.mockRestore();
    }
    const errorFrame = parseAllFrames(res.text).find((frame) => typeof frame.error === "string");
    expect(errorFrame).toMatchObject({refused: false});

    // A retry under the same id joins the queued prompt's turn instead of sending it again.
    const retry = readLive(
      agent
        .post("/gpt/prompt")
        .set("x-request-id", "req-queued-then-failed")
        .send({historyId, prompt: SECOND_PROMPT})
    );
    await waitUntil(
      () => retry.frames.some((frame) => frame.queued === true),
      "retry acknowledged"
    );
    release.resolve();
    await first;
    const retried = await retry.result;
    expect(textOf(retried.frames)).toBe(B_REPLY);
    const turns = await registerHarnessTask()
      .find({requestId: {$regex: "req-queued-then-failed"}})
      .lean();
    expect(turns).toHaveLength(1);
    expect(model.doStream.mock.calls).toHaveLength(2);
    expect(await assistantRows(historyId)).toEqual([
      {status: "complete", text: expect.any(String)},
      {status: "complete", text: B_REPLY},
    ]);
  });

  it("acknowledges a queued prompt again on a retry whose first acknowledgement was lost (D54)", async () => {
    const {agent, arrived, release} = await setup();
    const {first, historyId} = await startTurnA(agent, arrived);
    const send = () =>
      readLive(
        agent
          .post("/gpt/prompt")
          .set("x-request-id", "req-lost-ack")
          .send({historyId, prompt: SECOND_PROMPT})
      );
    const original = send();
    await waitUntil(
      () => original.frames.some((frame) => frame.queued === true),
      "first acknowledgement"
    );

    // The client never saw that frame and retries; turn A still holds the conversation.
    const retry = send();
    const ack = await waitUntil(
      () => retry.frames.find((frame) => frame.queued === true) ?? false,
      "retry acknowledgement"
    );
    expect(ack).toEqual({historyId, queued: true, requestId: "req-lost-ack"});
    expect(textOf(retry.frames)).toBe("");

    release.resolve();
    await first;
    const [, retried] = await Promise.all([original.result, retry.result]);
    expect(retried.frames.filter((frame) => frame.queued === true)).toHaveLength(1);
    expect(textOf(retried.frames)).toBe(B_REPLY);
  });

  it("stores a queued prompt's project before its {queued} acknowledgement (D58)", async () => {
    const {agent, arrived, release} = await setup();
    const {first, historyId} = await startTurnA(agent, arrived);
    const owner = (await GptHistory.findById(historyId).lean())?.userId;
    const project = await Project.create({name: "Queued", systemContext: "CTX", userId: owner});

    const second = readLive(
      agent
        .post("/gpt/prompt")
        .set("x-request-id", "req-queued-project")
        .send({historyId, projectId: String(project._id), prompt: SECOND_PROMPT})
    );
    await waitUntil(
      () => second.frames.some((frame) => frame.queued === true),
      "queued acknowledgement"
    );
    // Turn A still holds the conversation: the project landed with the queue entry.
    expect((await GptHistory.findById(historyId).lean())?.projectId?.toString()).toBe(
      String(project._id)
    );

    release.resolve();
    await first;
    await second.result;
  });

  it("records a Stopped reply for a turn stopped before its first delta or tool call", async () => {
    const arrived = deferred();
    const model = createScriptedModel({steps: []});
    let calls = 0;
    model.doStream.mockImplementation((async (options: ModelCallOptions) => {
      calls += 1;
      if (calls > 1) {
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
      // The first request sends nothing until it is aborted.
      arrived.resolve();
      const signal = (options as {abortSignal?: AbortSignal}).abortSignal;
      return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => {
          const error = new Error("The operation was aborted");
          error.name = "AbortError";
          reject(error);
        });
      });
    }) as never);
    const harness = await openHarness(model);
    const agent = await authAsUser(buildApp({harness, model}), "notAdmin");
    const first = readLive(agent.post("/gpt/prompt").send({prompt: FIRST_PROMPT}));
    await arrived.promise;
    const historyId = await waitUntil(() => first.historyId || false, "turn A started");

    const second = await postPrompt(agent, {historyId, interrupt: true, prompt: SECOND_PROMPT});
    const firstResult = await first.result;

    endsInterrupted(firstResult.frames, historyId);
    expect(textOf(second.frames)).toBe(B_REPLY);
    expect(await assistantRows(historyId)).toEqual([
      {status: "interrupted", text: ""},
      {status: "complete", text: B_REPLY},
    ]);

    // A client that reconnects with the view header sees the Stopped reply too.
    const rejoined = await readFrames(
      agent.get(`/gpt/histories/${historyId}/stream`).set(CHAT_VIEW_HEADER, "1")
    );
    const view = rejoined.frames.find((frame) => "view" in frame)?.view as {
      messages: Array<{status?: string; text?: string; type: string}>;
    };
    expect(
      view.messages
        .filter((message) => message.type === "assistant")
        .map(({status, text}) => ({status, text}))
    ).toEqual([
      {status: "interrupted", text: ""},
      {status: "complete", text: B_REPLY},
    ]);
  });

  it("lets a repeated Send now with the same request id join the turn it started instead of aborting it", async () => {
    const {gates, model, streaming} = createGatedModel();
    const harness = await openHarness(model);
    const agent = await authAsUser(buildApp({harness, model}), "notAdmin");
    const first = readLive(agent.post("/gpt/prompt").send({prompt: FIRST_PROMPT}));
    await streaming[0].promise;
    const historyId = await waitUntil(() => first.historyId ?? false, "turn A started");

    const sendNow = (): LiveRead =>
      readLive(
        agent
          .post("/gpt/prompt")
          .set("x-request-id", "send-now-1")
          .send({historyId, interrupt: true, prompt: SECOND_PROMPT})
      );
    const original = sendNow();
    await streaming[1].promise;
    const repeated = sendNow();
    // The repeat has attached (or, before the fix, aborted the turn) once its first frame arrives.
    await waitUntil(() => repeated.historyId ?? false, "the repeated request answered");
    gates[1].resolve();
    const [originalResult, repeatedResult] = await Promise.all([original.result, repeated.result]);

    expect(originalResult.frames.at(-1)).toMatchObject({done: true, historyId});
    expect(keysOf(originalResult.frames)).not.toContain("interrupted");
    expect(keysOf(repeatedResult.frames)).not.toContain("interrupted");
    expect(await assistantRows(historyId)).toEqual([
      {status: "interrupted", text: PARTIAL},
      {status: "complete", text: `${PARTIAL}ld`},
    ]);
    expect(model.doStream.mock.calls).toHaveLength(2);
  });

  it("runs overlapping copies of one Send now on two instances once: one upload, one interrupt", async () => {
    const {gates, model, streaming} = createGatedModel();
    // The provider fetches every URL itself, so the SDK downloads none of the attachments.
    (model as unknown as {supportedUrls: Record<string, RegExp[]>}).supportedUrls = {"*/*": [/.*/]};
    const harnessA = await openHarness(model);
    const harnessB = await openHarness(model);
    let uploads = 0;
    const fileStorageService = {
      getSignedUrl: async (gcsKey: string): Promise<string> => `https://storage.test/${gcsKey}`,
      upload: async (input: {
        buffer: Buffer;
        filename: string;
        mimeType: string;
        userId: unknown;
      }) => {
        uploads += 1;
        const gcsKey = `uploads/${uploads}-${input.filename}`;
        const attachment = await FileAttachment.create({
          filename: input.filename,
          gcsKey,
          mimeType: input.mimeType,
          size: input.buffer.length,
          url: `https://storage.test/${gcsKey}`,
          userId: input.userId as mongoose.Types.ObjectId,
        });
        return {gcsKey, id: String(attachment._id), url: `https://storage.test/${gcsKey}`};
      },
    } as unknown as GptRouteOptions["fileStorageService"];
    const servedA = await serve(buildApp({fileStorageService, harness: harnessA, model}));
    const servedB = await serve(buildApp({fileStorageService, harness: harnessB, model}));
    const agentA = await authAsUser(servedA.url, "notAdmin");
    const agentB = await authAsUser(servedB.url, "notAdmin");
    const first = readLive(agentA.post("/gpt/prompt").send({prompt: FIRST_PROMPT}));
    await streaming[0].promise;
    // Turn A's partial reply is in its event log (the client got it) before Send now stops it.
    const historyId = await waitUntil(
      () => (textOf(first.frames).includes(PARTIAL) && first.historyId) || false,
      "turn A partial reply streamed"
    );

    const sendNow = (agent: Agent): LiveRead =>
      readLive(
        agent
          .post("/gpt/prompt")
          .set("x-request-id", "send-now-overlap")
          .send({
            attachments: [
              {mimeType: "image/png", type: "image", url: "data:image/png;base64,iVBORw0KGgo="},
            ],
            historyId,
            interrupt: true,
            prompt: SECOND_PROMPT,
          })
      );
    const onA = sendNow(agentA);
    const onB = sendNow(agentB);
    await streaming[1].promise;
    await waitUntil(() => (onA.historyId && onB.historyId) || false, "both copies answered");
    gates[1].resolve();
    const [resultA, resultB] = await Promise.all([onA.result, onB.result]);

    expect(uploads).toBe(1);
    for (const result of [resultA, resultB]) {
      expect(result.frames.at(-1)).toMatchObject({done: true, historyId});
      expect(keysOf(result.frames)).not.toContain("interrupted");
      expect(keysOf(result.frames)).not.toContain("error");
    }
    expect(await assistantRows(historyId)).toEqual([
      {status: "interrupted", text: PARTIAL},
      {status: "complete", text: `${PARTIAL}ld`},
    ]);
    expect(model.doStream.mock.calls).toHaveLength(2);
    const turns = await registerHarnessTask()
      .find({requestId: {$regex: "send-now-overlap"}})
      .lean();
    expect(turns).toHaveLength(1);
    expect(turns[0]?.status).toBe("completed");
  });

  describe("the refused field on an {error}", () => {
    /** A chat with one finished turn, and its history id. */
    const chatWithATurn = async (): Promise<{
      agent: Agent;
      historyId: string;
      model: ScriptedModel;
    }> => {
      const model = createScriptedModel({steps: [textStep("First."), textStep("Second.")]});
      const harness = await openHarness(model);
      const agent = await authAsUser(
        await serve(buildApp({harness, model})).then((s) => s.url),
        "notAdmin"
      );
      const created = await agent.post("/gpt/prompt").send({prompt: FIRST_PROMPT});
      return {agent, historyId: String(historyIdOf(created.text)), model};
    };

    it("marks a prompt the server refused before accepting it as refused", async () => {
      const {agent, historyId} = await chatWithATurn();
      const spy = spyOn(HarnessConversationHandle.prototype, "submit").mockImplementationOnce(() =>
        Promise.reject(new Error("primary stepped down"))
      );
      let res: supertest.Response;
      try {
        res = await agent.post("/gpt/prompt").send({historyId, prompt: SECOND_PROMPT});
      } finally {
        spy.mockRestore();
      }

      const last = parseAllFrames(res.text).at(-1);
      expect(last).toMatchObject({error: expect.any(String), refused: true});
    });

    it("leaves unmarked a turn the server accepted that then failed before it started streaming", async () => {
      const {agent, historyId} = await chatWithATurn();
      const messages = registerHarnessMessage();
      const original = messages.find.bind(messages);
      // The read right after acceptance (the ask a queued prompt settled) fails.
      const spy = spyOn(messages, "find").mockImplementation(((...args: unknown[]) => {
        const filter = args[0] as Record<string, unknown> | undefined;
        if (filter?.["parts.output.reason"] === undefined) {
          return (original as (...rest: unknown[]) => unknown)(...args);
        }
        const failing = {
          lean: () => Promise.reject(new Error("primary stepped down")),
          limit: () => failing,
          select: () => failing,
          sort: () => failing,
        };
        return failing;
      }) as never);
      let res: supertest.Response;
      try {
        res = await agent.post("/gpt/prompt").send({historyId, prompt: SECOND_PROMPT});
      } finally {
        spy.mockRestore();
      }

      const last = parseAllFrames(res.text).at(-1);
      expect(last).toMatchObject({error: expect.any(String), refused: false});
    });

    it("marks a turn that started streaming and then failed as not refused", async () => {
      const model = createScriptedModel({
        steps: [textStep("First."), failingTextStep("Sec", "Connection reset")],
      });
      const harness = await openHarness(model);
      const agent = await authAsUser(
        await serve(buildApp({harness, model})).then((s) => s.url),
        "notAdmin"
      );
      const created = await agent.post("/gpt/prompt").send({prompt: FIRST_PROMPT});
      const historyId = String(historyIdOf(created.text));

      const res = await agent.post("/gpt/prompt").send({historyId, prompt: SECOND_PROMPT});

      const frames = parseAllFrames(res.text);
      expect(frames.some((frame) => frame.started === true)).toBe(true);
      const errors = frames.filter((frame) => typeof frame.error === "string");
      expect(errors.length).toBeGreaterThan(0);
      for (const error of errors) {
        expect(error).toMatchObject({refused: false});
      }
    });
  });

  it("stops a request a retry took over while it uploaded: no turn, and its upload deleted", async () => {
    const model = createScriptedModel({steps: [textStep("First."), textStep("Second.")]});
    const harness = await openHarness(model);
    const uploadStarted = deferred();
    const uploadGate = deferred();
    const deleted: string[] = [];
    const fileStorageService = {
      delete: async (gcsKey: string): Promise<void> => {
        deleted.push(gcsKey);
      },
      getSignedUrl: async (gcsKey: string): Promise<string> => `https://storage.test/${gcsKey}`,
      upload: async () => {
        uploadStarted.resolve();
        await uploadGate.promise;
        const gcsKey = "uploads/taken-over.png";
        return {gcsKey, id: "f1", url: `https://storage.test/${gcsKey}`};
      },
    } as unknown as GptRouteOptions["fileStorageService"];
    const served = await serve(buildApp({fileStorageService, harness, model}));
    const agent = await authAsUser(served.url, "notAdmin");
    const created = await agent.post("/gpt/prompt").send({prompt: FIRST_PROMPT});
    const historyId = String(historyIdOf(created.text));

    const pending = agent
      .post("/gpt/prompt")
      .set("x-request-id", "taken-over")
      .send({
        attachments: [
          {mimeType: "image/png", type: "image", url: "data:image/png;base64,iVBORw0KGgo="},
        ],
        historyId,
        prompt: SECOND_PROMPT,
      })
      .then((res) => res);
    await uploadStarted.promise;
    // A retry on another instance took the claim over while this request's upload was stalled.
    const taken = await GptRequestClaim.updateOne(
      {key: {$regex: `:${historyId}:taken-over$`}},
      {$set: {holder: "the-retry"}}
    );
    expect(taken.modifiedCount).toBe(1);
    uploadGate.resolve();
    const res = await pending;

    expect(res.status).toBe(409);
    expect(res.body.title).toBe("A retry of this request took it over");
    expect(deleted).toEqual(["uploads/taken-over.png"]);
    expect(await registerHarnessTask().countDocuments({requestId: /taken-over/})).toBe(0);
    expect(model.doStream.mock.calls).toHaveLength(1);
  });

  it("lets the hook resend a Send now whose response it lost and finish the turn that Send now started", async () => {
    const {gates, model, streaming} = createGatedModel();
    const harness = await openHarness(model);
    const agent = await authAsUser(buildApp({harness, model}), "notAdmin");
    const first = readLive(agent.post("/gpt/prompt").send({prompt: FIRST_PROMPT}));
    await streaming[0].promise;
    const historyId = await waitUntil(() => first.historyId ?? false, "turn A started");

    // The request the conversation hook sends for Send now: the view header, its own request id
    // and interrupt: true.
    const sendNow = (): supertest.Test =>
      agent
        .post("/gpt/prompt")
        .set("x-terreno-chat-view", "1")
        .set("x-request-id", "send-now-lost")
        .send({historyId, interrupt: true, prompt: SECOND_PROMPT});
    const lostRequest = sendNow();
    const lost = readLive(lostRequest);
    const lostResult = lost.result.catch(() => undefined);
    await streaming[1].promise;
    // The connection drops before the client reads a frame, so the hook sends the same request
    // again.
    lostRequest.abort();
    await lostResult;
    const resent = readLive(sendNow());
    await waitUntil(() => resent.frames.length > 0, "the resent request answered");
    gates[1].resolve();
    const resentResult = await resent.result;

    expect(resentResult.status).toBe(200);
    expect(resentResult.frames.at(-1)).toMatchObject({done: true, historyId});
    expect(keysOf(resentResult.frames)).not.toContain("interrupted");
    expect(keysOf(resentResult.frames)).not.toContain("error");
    // Turn A was stopped once, by the first Send now; the turn it started ran to its end.
    expect(await assistantRows(historyId)).toEqual([
      {status: "interrupted", text: PARTIAL},
      {status: "complete", text: `${PARTIAL}ld`},
    ]);
    expect(model.doStream.mock.calls).toHaveLength(2);
    const turns = await registerHarnessTask()
      .find({requestId: {$regex: "send-now-lost"}})
      .lean();
    expect(turns).toHaveLength(1);
    expect(turns[0]?.status).toBe("completed");
  });

  it("gives an open tool call of the interrupted turn a cancelled result", async () => {
    const {release: releaseTool, slowTool, started} = createSlowTool();
    releases.push(releaseTool);
    const {agent, arrived, release} = await setup({toolCall: SLOW_CALL, tools: {slowTool}});
    const live = readLive(agent.post("/gpt/prompt").send({prompt: FIRST_PROMPT}));
    const first = live.result;
    await arrived.promise;
    await started.promise;
    const historyId = await waitUntil(() => live.historyId ?? false, "history id streamed");

    const second = await postPrompt(agent, {historyId, interrupt: true, prompt: SECOND_PROMPT});
    releaseTool.resolve();
    release.resolve();
    const firstResult = await first;

    endsInterrupted(firstResult.frames, historyId);
    expect(second.frames.at(-1)).toMatchObject({done: true, historyId});
    const rows = await storedRows(historyId);
    const callIndex = rows.findIndex((row) => row.type === "tool-call");
    expect(rows[callIndex + 1]).toMatchObject({
      result: {cancelled: true, reason: "interrupted"},
      toolCallId: "call_slow",
      type: "tool-result",
    });
    expect(rows.filter((row) => row.type === "tool-result")).toHaveLength(1);
    expect(
      rows.find((row) => row.type === "assistant" && row.status === "interrupted")
    ).toBeDefined();
  });

  it("interrupts a turn that runs on another instance, from a second app on the same replica set", async () => {
    const steerModel = createSteerModel();
    releases.push(steerModel.release);
    const harnessA = await openHarness(steerModel.model);
    const harnessB = await openHarness(steerModel.model);
    const servedA = await serve(buildApp({harness: harnessA, model: steerModel.model}));
    const servedB = await serve(buildApp({harness: harnessB, model: steerModel.model}));
    const agentA = await authAsUser(servedA.url, "notAdmin");
    const agentB = await authAsUser(servedB.url, "notAdmin");
    const {first, historyId} = await startTurnA(agentA, steerModel.arrived);

    const second = await postPrompt(agentB, {historyId, interrupt: true, prompt: SECOND_PROMPT});
    steerModel.release.resolve();
    const firstResult = await first;

    endsInterrupted(firstResult.frames, historyId);
    expect(second.frames.at(-1)).toMatchObject({done: true, historyId});
    expect(await assistantRows(historyId)).toEqual([
      {status: "interrupted", text: PARTIAL},
      {status: "complete", text: B_REPLY},
    ]);
    expect(promptText(steerModel.model.doStream.mock.calls[1][0])).toContain(PARTIAL);
  });

  it("marks a turn that ignores the abort as interrupted after interruptWaitMs and runs the new turn", async () => {
    const {agent, arrived, release} = await setup({ignoresAbort: true, interruptWaitMs: 100});
    const {first, historyId} = await startTurnA(agent, arrived);

    const second = await postPrompt(agent, {historyId, interrupt: true, prompt: SECOND_PROMPT});

    expect(second.frames.at(-1)).toMatchObject({done: true, historyId});
    expect(textOf(second.frames)).toBe(B_REPLY);
    release.resolve();
    const firstResult = await first;
    endsInterrupted(firstResult.frames, historyId);
    expect(await assistantRows(historyId)).toEqual([
      {status: "interrupted", text: PARTIAL},
      {status: "complete", text: B_REPLY},
    ]);
  });

  it("records the reply the runner holds in memory when Send now's deadline passes before any of it was written", async () => {
    // No delta is written for a minute, so the partial reply is only in the runner's memory.
    const {agent, arrived, harness, release} = await setup({
      interruptWaitMs: 100,
      streaming: {deltaFlushChars: 100_000, deltaFlushInterval: {minutes: 1}},
    });
    const live = readLive(agent.post("/gpt/prompt").send({prompt: FIRST_PROMPT}));
    await arrived.promise;
    const historyId = await waitUntil(() => live.historyId ?? false, "turn A started");
    const history = await GptHistory.findById(historyId).lean();
    const written = await registerHarnessEvent().countDocuments({
      "payload.text": {$ne: ""},
      streamId: history?.conversationId,
      type: HARNESS_EVENT_TYPES.delta,
    });
    expect(written).toBe(0);
    // A transaction holding the chat's event counter stalls every event write, so the stop's
    // flush of the buffered text cannot land before the deadline.
    const lock = await mongoose.startSession();
    lock.startTransaction();
    await registerHarnessEventStream().collection.updateOne(
      {_id: history?.conversationId},
      {$inc: {seq: 1}},
      {session: lock, upsert: true}
    );

    // Send now's stop, called directly: over HTTP the prompt's own queue entry is an event
    // write too, which the lock would stall before the stop starts.
    const stop = interruptConversation({
      conversationId: history?.conversationId as mongoose.Types.ObjectId,
      harness,
      historyId: new mongoose.Types.ObjectId(historyId),
      waitMs: 100,
    });
    try {
      await waitUntil(
        async () => (await assistantRows(historyId)).length > 0,
        "the interrupted reply recorded while every delta write is stalled"
      );
      expect(await assistantRows(historyId)).toEqual([{status: "interrupted", text: PARTIAL}]);
    } finally {
      await lock.abortTransaction();
      await lock.endSession();
    }
    await stop;
    release.resolve();

    expect(await assistantRows(historyId)).toEqual([{status: "interrupted", text: PARTIAL}]);
    const firstFrames = (await live.result).frames;
    endsInterrupted(firstFrames, historyId);
    // The stopped stream and a fresh resume both end with the reply the stop recorded, once,
    // with the same frame ids.
    expect(textOf(firstFrames)).toBe(PARTIAL);
    const stopped = (await GptHistory.findById(historyId).lean())?.prompts.find(
      (row) => row.status === "interrupted"
    );
    const turnA = String(stopped?.streamId);
    const resumed = await readLive(
      agent.get(`/gpt/histories/${historyId}/stream?streamId=${turnA}`)
    ).result;
    expect(textOf(resumed.frames)).toBe(PARTIAL);
    endsInterrupted(resumed.frames, historyId);
  });

  it("runs Send now's prompt at once when the old turn's abort outlasts interruptWaitMs, while that abort still runs", async () => {
    const {agent, arrived, harness} = await setup({interruptWaitMs: 100});
    // A host abort handler that does not return: the stopped turn's abort cannot commit.
    const handlerGate = deferred();
    releases.push(handlerGate);
    let isHandlerReleased = false;
    const bound = setTimeout(() => {
      isHandlerReleased = true;
      handlerGate.resolve();
    }, 5000);
    harness.addTurnAbortHandler(async () => {
      await handlerGate.promise;
    });
    const {first, historyId} = await startTurnA(agent, arrived);

    const second = await postPrompt(agent, {historyId, interrupt: true, prompt: SECOND_PROMPT});

    expect(isHandlerReleased).toBe(false);
    expect(second.frames.at(-1)).toMatchObject({done: true, historyId});
    expect(textOf(second.frames)).toBe(B_REPLY);
    endsInterrupted((await first).frames, historyId);
    expect(await assistantRows(historyId)).toEqual([
      {status: "interrupted", text: PARTIAL},
      {status: "complete", text: B_REPLY},
    ]);
    clearTimeout(bound);
    handlerGate.resolve();
    await pause(200);
    expect(await assistantRows(historyId)).toEqual([
      {status: "interrupted", text: PARTIAL},
      {status: "complete", text: B_REPLY},
    ]);
  });

  it("treats a resume stream on an interrupted reply as finished", async () => {
    const {agent, arrived, release} = await setup();
    const {first, historyId} = await startTurnA(agent, arrived);
    await postPrompt(agent, {historyId, interrupt: true, prompt: SECOND_PROMPT});
    release.resolve();
    await first;
    expect((await assistantRows(historyId))[0]).toEqual({status: "interrupted", text: PARTIAL});
    await GptHistory.collection.updateOne(
      {_id: new mongoose.Types.ObjectId(historyId)},
      {$set: {"prompts.$[row].status": "interrupted"}},
      {arrayFilters: [{"row.text": B_REPLY, "row.type": "assistant"}]}
    );

    const resumed = await readFrames(agent.get(`/gpt/histories/${historyId}/stream`));

    expect(resumed.status).toBe(200);
    expect(keysOf(resumed.frames)).not.toContain("error");
    expect(resumed.frames.at(-1)).toMatchObject({done: true});
  });

  it("queues a prompt without interrupt while a turn is busy and answers it after the first", async () => {
    const {agent, arrived, model, release} = await setup();
    const {first, historyId} = await startTurnA(agent, arrived);

    const queued = postPrompt(agent, {historyId, prompt: SECOND_PROMPT});
    await pause(300);
    expect(model.doStream.mock.calls).toHaveLength(1);
    release.resolve();
    const [firstResult, secondResult] = await Promise.all([first, queued]);

    expect(keysOf(firstResult.frames)).not.toContain("interrupted");
    expect(textOf(firstResult.frames)).toContain(FULL_FIRST);
    expect(textOf(secondResult.frames)).toBe(B_REPLY);
    expect(secondResult.frames.at(-1)).toMatchObject({done: true, historyId});
    expect(await assistantRows(historyId)).toEqual([
      {status: "complete", text: FULL_FIRST},
      {status: "complete", text: B_REPLY},
    ]);
    const userRows = (await storedRows(historyId)).filter((row) => row.type === "user");
    expect(userRows.map((row) => row.text)).toEqual([FIRST_PROMPT, SECOND_PROMPT]);
  });

  it("runs a Send now prompt next, ahead of a prompt queued before it", async () => {
    const {agent, arrived, model} = await setup();
    const {first, historyId} = await startTurnA(agent, arrived);
    const conversationId = (await GptHistory.findById(historyId).lean())?.conversationId;
    const queued = postPrompt(agent, {historyId, prompt: SECOND_PROMPT});
    await waitUntil(
      async () =>
        ((await registerHarnessConversation().findById(conversationId).lean())?.queued.length ??
          0) === 1,
      "the earlier prompt queued"
    );

    const sendNow = await postPrompt(agent, {historyId, interrupt: true, prompt: "Third"});
    const [, queuedResult] = await Promise.all([first, queued]);

    expect(textOf(sendNow.frames)).toBe(B_REPLY);
    expect(textOf(queuedResult.frames)).toBe(B_REPLY);
    // The turn after the stopped one answers Send now's prompt, not the earlier queued one.
    const secondCall = promptText(model.doStream.mock.calls[1][0]);
    expect(secondCall).toContain("Third");
    expect(secondCall).not.toContain(SECOND_PROMPT);
    const userRows = (await storedRows(historyId)).filter((row) => row.type === "user");
    expect(userRows.map((row) => row.text)).toEqual([FIRST_PROMPT, "Third", SECOND_PROMPT]);
  });

  it("clears the abort's wait timer when the abort fails at once", async () => {
    const {agent, arrived, harness, release} = await setup();
    const {first, historyId} = await startTurnA(agent, arrived);
    const history = await GptHistory.findById(historyId).lean();
    const conversationId = history?.conversationId as mongoose.Types.ObjectId;
    const running = await registerHarnessConversation().findById(conversationId).lean();
    const realAbort = harness.abort.bind(harness);
    spyOn(harness, "abort").mockImplementation(async () => {
      throw new Error("abort refused");
    });
    const waitMs = 54_321;
    const waitTimers: ReturnType<typeof setTimeout>[] = [];
    const realSetTimeout = globalThis.setTimeout;
    const setTimeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
      handler: () => void,
      delay?: number
    ) => {
      const timer = realSetTimeout(handler, delay);
      if (delay === waitMs) {
        waitTimers.push(timer);
      }
      return timer;
    }) as never);
    const clearTimeoutSpy = spyOn(globalThis, "clearTimeout");
    try {
      await expect(
        interruptConversation({
          conversationId,
          harness,
          historyId: new mongoose.Types.ObjectId(historyId),
          turnTaskId: String(running?.activeTurnTaskId),
          waitMs,
        })
      ).rejects.toThrow("abort refused");

      expect(waitTimers).toHaveLength(1);
      expect(clearTimeoutSpy.mock.calls.map(([timer]) => timer)).toContain(waitTimers[0]);
    } finally {
      for (const timer of waitTimers) {
        clearTimeout(timer);
      }
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
      (harness.abort as unknown) = realAbort;
      release.resolve();
      await first;
    }
  });

  it("logs only the shape of an abort that fails after its wait, never its message", async () => {
    const {agent, arrived, harness, release} = await setup();
    const {first, historyId} = await startTurnA(agent, arrived);
    const history = await GptHistory.findById(historyId).lean();
    const conversationId = history?.conversationId as mongoose.Types.ObjectId;
    const running = await registerHarnessConversation().findById(conversationId).lean();
    const realAbort = harness.abort.bind(harness);
    spyOn(harness, "abort").mockImplementation(async () => {
      await pause(250);
      throw new Error("db host mongo-phi-7731 refused");
    });
    const realForce = harness.forceAbort.bind(harness);
    spyOn(harness, "forceAbort").mockImplementation(async () => null as never);
    const warn = spyOn(logger, "warn");
    try {
      await interruptConversation({
        conversationId,
        harness,
        historyId: new mongoose.Types.ObjectId(historyId),
        turnTaskId: String(running?.activeTurnTaskId),
        waitMs: 100,
      });
      await pause(400);

      expect(warn.mock.calls.map((call) => JSON.stringify(call))).toEqual(
        expect.arrayContaining([expect.stringContaining("failed")])
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain("mongo-phi-7731");
    } finally {
      warn.mockRestore();
      (harness.abort as unknown) = realAbort;
      (harness.forceAbort as unknown) = realForce;
      release.resolve();
      await first;
    }
  });

  /** Turn A running, and a Send now queued behind it whose sender died before stopping it. */
  const queueSendNowThenDie = async ({
    harness,
    historyId,
    requestId,
  }: {
    harness: Harness;
    historyId: string;
    requestId: string;
  }): Promise<{conversationId: mongoose.Types.ObjectId; turnA: string}> => {
    const history = await GptHistory.findById(historyId).lean();
    const conversationId = history?.conversationId as mongoose.Types.ObjectId;
    const running = await ConversationModel.findById(conversationId).lean();
    const turnA = String(running?.activeTurnTaskId);
    const handle = await harness.conversation(conversationId);
    const sent = await handle.send({
      content: SECOND_PROMPT,
      queueFirst: true,
      requestId,
      stopRunning: true,
      whenBusy: "queue",
    });
    expect(sent.queuedBehind).toBe(turnA);
    const queued = await ConversationModel.findById(conversationId).lean();
    expect(queued?.queued[0]).toMatchObject({requestId, stopTurnTaskId: turnA});
    return {conversationId, turnA};
  };

  it("stops the turn a Send now queued behind when its sender died after the queue commit, by recovery (D64)", async () => {
    const {agent, arrived, harness} = await setup();
    const {first, historyId} = await startTurnA(agent, arrived);
    const {conversationId, turnA} = await queueSendNowThenDie({
      harness,
      historyId,
      requestId: "req-sender-died",
    });

    // Recovery leaves the stop to a live sender for the grace period, then makes it.
    await ConversationModel.updateOne(
      {_id: conversationId, "queued.requestId": "req-sender-died"},
      {
        $set: {
          // Past the harness's 30-second grace.
          "queued.$.submittedAt": DateTime.now().minus({minutes: 1}).toJSDate(),
        },
      }
    );

    endsInterrupted((await first).frames, historyId);
    expect((await TaskModel.findById(turnA).lean())?.status).toBe("aborted");
    expect(
      await waitUntil(async () => {
        const rows = await assistantRows(historyId);
        return rows.at(-1)?.status === "complete" ? rows : false;
      }, "the Send now prompt's reply")
    ).toEqual([
      {status: "interrupted", text: PARTIAL},
      {status: "complete", text: B_REPLY},
    ]);
  });

  it("ends a recovered Send now's stop within its wait when an abort handler never returns, and recovery goes on (R15)", async () => {
    const {agent, arrived, harness} = await setup({
      testHooks: {queuedStopWait: Duration.fromMillis(200)},
    });
    // A host abort handler that never returns on its own; afterEach releases it.
    const handlerGate = deferred();
    releases.push(handlerGate);
    harness.addTurnAbortHandler(async () => {
      await handlerGate.promise;
    });
    const {first, historyId} = await startTurnA(agent, arrived);
    const {conversationId, turnA} = await queueSendNowThenDie({
      harness,
      historyId,
      requestId: "req-stuck-handler",
    });
    // Unrelated work the same sweep starts: a queued prompt stranded on an idle conversation.
    const other = await harness.createConversation({
      agent: CHAT_AGENT,
      userId: (await GptHistory.findById(historyId).lean())?.userId,
    });
    await ConversationModel.updateOne(
      {_id: other.document._id},
      {
        $push: {
          queued: {
            content: "unrelated",
            requestId: "req-unrelated",
            submittedAt: DateTime.now().toJSDate(),
            whenBusy: "queue",
          },
        },
      }
    );

    await ConversationModel.updateOne(
      {_id: conversationId, "queued.requestId": "req-stuck-handler"},
      {$set: {"queued.$.submittedAt": DateTime.now().minus({minutes: 1}).toJSDate()}}
    );

    expect(
      await waitUntil(
        async () =>
          (await ConversationModel.findById(other.document._id).lean())?.queued.length === 0,
        "the unrelated queued prompt to start"
      )
    ).toBe(true);
    endsInterrupted((await first).frames, historyId);
    expect((await TaskModel.findById(turnA).lean())?.status).toBe("aborted");
    expect(
      await waitUntil(async () => {
        const rows = await assistantRows(historyId);
        return rows.at(-1)?.status === "complete" ? rows : false;
      }, "the Send now prompt's reply")
    ).toEqual([
      {status: "interrupted", text: PARTIAL},
      {status: "complete", text: B_REPLY},
    ]);
  });

  it("keeps the stopped reply when recovery force-ends a Send now's turn whose descendant's abort handler never returns (R16)", async () => {
    stalledAbortGate = deferred();
    releases.push(stalledAbortGate);
    const {agent, arrived, harness, model} = await setup({
      testHooks: {queuedStopWait: Duration.fromMillis(200)},
    });
    const {first, historyId} = await startTurnA(agent, arrived);
    const {conversationId, turnA} = await queueSendNowThenDie({
      harness,
      historyId,
      requestId: "req-stuck-descendant",
    });
    // A descendant of turn A whose abort handler holds the abort of the whole tree.
    const descendant = await harness.createTask(STALLED_BACKGROUND_TASK, {});
    await TaskModel.updateOne(
      {_id: descendant._id},
      {$set: {"ownership.id": new mongoose.Types.ObjectId(turnA), "ownership.kind": "task"}}
    );
    await ConversationModel.updateOne(
      {_id: conversationId, "queued.requestId": "req-stuck-descendant"},
      {$set: {"queued.$.submittedAt": DateTime.now().minus({minutes: 1}).toJSDate()}}
    );

    endsInterrupted((await first).frames, historyId);
    expect((await TaskModel.findById(turnA).lean())?.status).toBe("aborted");
    expect(
      await waitUntil(async () => {
        const rows = await assistantRows(historyId);
        return rows.at(-1)?.status === "complete" ? rows : false;
      }, "the Send now prompt's reply")
    ).toEqual([
      {status: "interrupted", text: PARTIAL},
      {status: "complete", text: B_REPLY},
    ]);
    // The Send now prompt's model request sees the stopped reply.
    expect(promptText(model.doStream.mock.calls.at(-1)?.[0] as ModelCallOptions)).toContain(
      PARTIAL
    );
  });

  it("stops the turn a Send now queued behind when the sender died and its retry arrives (D64)", async () => {
    const {agent, arrived, harness} = await setup();
    const {first, historyId} = await startTurnA(agent, arrived);
    const {turnA} = await queueSendNowThenDie({harness, historyId, requestId: "req-retried"});

    const {frames: retryFrames} = await readFrames(
      agent
        .post("/gpt/prompt")
        .set("x-request-id", "req-retried")
        .send({historyId, interrupt: true, prompt: SECOND_PROMPT})
    );

    endsInterrupted((await first).frames, historyId);
    expect((await TaskModel.findById(turnA).lean())?.status).toBe("aborted");
    expect(retryFrames.filter((frame) => frame.queued === true)).toHaveLength(1);
    expect(textOf(retryFrames)).toBe(B_REPLY);
    expect(await assistantRows(historyId)).toEqual([
      {status: "interrupted", text: PARTIAL},
      {status: "complete", text: B_REPLY},
    ]);
  });

  it("says refused false when a retry acknowledges a queued Send now and then its stop fails (D84)", async () => {
    const {agent, arrived, harness, release} = await setup();
    const {first, historyId} = await startTurnA(agent, arrived);
    await queueSendNowThenDie({harness, historyId, requestId: "req-stop-fails"});
    const spy = spyOn(harness, "abort").mockImplementationOnce(() =>
      Promise.reject(new Error("primary stepped down"))
    );
    let retryFrames: Record<string, unknown>[];
    try {
      ({frames: retryFrames} = await readFrames(
        agent
          .post("/gpt/prompt")
          .set("x-request-id", "req-stop-fails")
          .send({historyId, interrupt: true, prompt: SECOND_PROMPT})
      ));
    } finally {
      spy.mockRestore();
    }

    expect(retryFrames.filter((frame) => frame.queued === true)).toHaveLength(1);
    // The prompt waits in the queue: the failed stop never makes it refused.
    expect(retryFrames.find((frame) => typeof frame.error === "string")).toMatchObject({
      refused: false,
    });
    release.resolve();
    await first;
    expect(
      await waitUntil(async () => {
        const rows = await assistantRows(historyId);
        return rows.at(-1)?.text === B_REPLY ? rows : false;
      }, "the queued prompt's reply")
    ).toHaveLength(2);
  });

  it("stops only the turn Send now saw running, never the turn that started after it", async () => {
    const {agent, arrived, harness, release} = await setup();
    const {first, historyId} = await startTurnA(agent, arrived);
    const conversationId = (await GptHistory.findById(historyId).lean())
      ?.conversationId as mongoose.Types.ObjectId;

    // The turn it saw has ended (here: never existed); the running one is left alone.
    await interruptConversation({
      conversationId,
      harness,
      historyId: new mongoose.Types.ObjectId(historyId),
      turnTaskId: String(new mongoose.Types.ObjectId()),
      waitMs: 100,
    });
    release.resolve();

    expect(keysOf((await first).frames)).not.toContain("interrupted");
    expect(await assistantRows(historyId)).toEqual([{status: "complete", text: FULL_FIRST}]);
  });

  it("records an aborted turn's partial reply before the queued prompt's turn starts", async () => {
    const {agent, arrived, harness, model} = await setup();
    const {first, historyId} = await startTurnA(agent, arrived);
    const queued = postPrompt(agent, {historyId, prompt: SECOND_PROMPT});
    const history = await GptHistory.findById(historyId).lean();
    await waitUntil(
      async () =>
        ((await ConversationModel.findById(history?.conversationId).lean())?.queued?.length ?? 0) >
        0,
      "the second prompt queued"
    );
    const running = await ConversationModel.findById(history?.conversationId).lean();

    // An abort that is not a chat request (an admin, another service, a lost lease) has no route
    // to write the partial reply after it; the queued turn starts the moment the abort commits.
    await harness.abort(String(running?.activeTurnTaskId), {reason: "stopped elsewhere"});
    const [firstResult, secondResult] = await Promise.all([first, queued]);

    endsInterrupted(firstResult.frames, historyId);
    expect(secondResult.frames.at(-1)).toMatchObject({done: true, historyId});
    expect(promptText(model.doStream.mock.calls[1][0])).toContain(PARTIAL);
    expect(await assistantRows(historyId)).toEqual([
      {status: "interrupted", text: PARTIAL},
      {status: "complete", text: B_REPLY},
    ]);
  });

  it("gives the queued turn the whole partial reply when the stop lands before the text was written", async () => {
    const steerModel = createSteerModel();
    releases.push(steerModel.release);
    const {arrived, model} = steerModel;
    // No delta is written until a minute passes: the stop always lands inside the window.
    const streaming = {deltaFlushChars: 100_000, deltaFlushInterval: {minutes: 1}};
    const lease = {heartbeatInterval: {milliseconds: 200}, leaseDuration: {milliseconds: 5000}};
    const harness = await openHarness(model, streaming, lease);
    const agent = await authAsUser(buildApp({harness, model}), "notAdmin");
    const live = readLive(agent.post("/gpt/prompt").send({prompt: FIRST_PROMPT}));
    await arrived.promise;
    const historyId = await waitUntil(() => live.historyId ?? false, "turn A started");
    const queued = postPrompt(agent, {historyId, prompt: SECOND_PROMPT});
    const history = await GptHistory.findById(historyId).lean();
    await waitUntil(
      async () =>
        ((await ConversationModel.findById(history?.conversationId).lean())?.queued?.length ?? 0) >
        0,
      "the second prompt queued"
    );
    const running = await ConversationModel.findById(history?.conversationId).lean();
    const written = await registerHarnessEvent().countDocuments({
      "payload.text": {$ne: ""},
      streamId: history?.conversationId,
      type: HARNESS_EVENT_TYPES.delta,
    });
    expect(written).toBe(0);

    // The stop comes from another instance: the runner hears of it at its next heartbeat, so the
    // text it streamed is still only in its memory when the abort runs.
    const other = await openHarness(model, streaming, lease);
    // Every instance registers the chat routes, and with them the chat's abort handler.
    buildApp({harness: other, model});
    await other.abort(String(running?.activeTurnTaskId), {reason: "user pressed stop"});
    const [firstResult, secondResult] = await Promise.all([live.result, queued]);

    endsInterrupted(firstResult.frames, historyId);
    expect(secondResult.frames.at(-1)).toMatchObject({done: true, historyId});
    expect(promptText(model.doStream.mock.calls[1][0])).toContain(PARTIAL);
    expect(await assistantRows(historyId)).toEqual([
      {status: "interrupted", text: PARTIAL},
      {status: "complete", text: B_REPLY},
    ]);
  });

  it("keeps a queued prompt's own settings and attachment until it starts, leaving the running turn alone", async () => {
    const {agent, arrived, model, release} = await setup();
    const {first, historyId} = await startTurnA(agent, arrived);
    const before = await ConversationModel.findExactlyOne({historyId});

    const queued = postPrompt(agent, {
      attachments: [{mimeType: "image/png", type: "image", url: "https://images.test/pic.png"}],
      historyId,
      model: "queued-model",
      prompt: SECOND_PROMPT,
      surface: "compact",
      systemPrompt: "QUEUED-ONLY-INSTRUCTIONS",
    });
    await pause(300);
    const during = await ConversationModel.findExactlyOne({historyId});
    expect(during.agent.instructions).toBe(before.agent.instructions);
    expect(during.agent.model.modelId).toBe(before.agent.model.modelId);
    expect(during.surface).toBe(before.surface);
    expect(during.queued).toHaveLength(1);
    expect(model.doStream.mock.calls).toHaveLength(1);

    release.resolve();
    const [, secondResult] = await Promise.all([first, queued]);

    expect(secondResult.status).toBe(200);
    expect(secondResult.frames.at(-1)).toMatchObject({done: true});
    const after = await ConversationModel.findExactlyOne({historyId});
    expect(after.surface).toBe("compact");
    expect(after.agent.model.modelId).toBe("queued-model");
    expect(after.agent.instructions).toContain("QUEUED-ONLY-INSTRUCTIONS");
    const userMessages = await MessageModel.find({conversationId: after._id, role: "user"})
      .sort({seq: 1})
      .lean();
    expect(JSON.stringify(userMessages[1]?.parts)).toContain("https://images.test/pic.png");
    expect(JSON.stringify(userMessages[0]?.parts)).not.toContain("https://images.test/pic.png");
  });

  describe("POST /gpt/histories/:id/abort", () => {
    it("aborts the foreground turn: {interrupted}, {done}, and the next prompt works", async () => {
      const {agent, arrived, release} = await setup();
      const {first, historyId} = await startTurnA(agent, arrived);

      const aborted = await agent
        .post(`/gpt/histories/${historyId}/abort`)
        .send({reason: "user pressed stop", scope: "foreground"});
      release.resolve();
      const firstResult = await first;

      expect(aborted.status).toBe(200);
      endsInterrupted(firstResult.frames, historyId);
      expect(await assistantRows(historyId)).toEqual([{status: "interrupted", text: PARTIAL}]);
      const next = await postPrompt(agent, {historyId, prompt: SECOND_PROMPT});
      expect(textOf(next.frames)).toBe(B_REPLY);
      expect(next.frames.at(-1)).toMatchObject({done: true, historyId});
    });

    it("never stores the request's free-form reason in the aborted task or its span (R23 codex R2)", async () => {
      const {agent, arrived, release} = await setup();
      const {first, historyId} = await startTurnA(agent, arrived);

      const aborted = await agent
        .post(`/gpt/histories/${historyId}/abort`)
        .send({reason: "patient Jane Doe asked to stop", scope: "foreground"});
      release.resolve();
      await first;

      expect(aborted.status).toBe(200);
      const turns = await registerHarnessTask().find({status: "aborted"}).lean();
      expect(turns.length).toBeGreaterThan(0);
      expect(JSON.stringify(turns)).not.toContain("Jane Doe");
      // Nor in the abort's span, which an unflagged trace keeps with its output.
      const spans = await registerObsSpan()
        .find({traceId: {$in: turns.map((turn) => turn.traceId)}})
        .lean();
      expect(spans.some((span) => span.name === "abort")).toBe(true);
      expect(JSON.stringify(spans)).not.toContain("Jane Doe");
    });

    it("refuses a history whose stored link points at another chat's conversation", async () => {
      const {agent, arrived, release} = await setup();
      const {first, historyId} = await startTurnA(agent, arrived);
      const running = await GptHistory.findById(historyId);
      const other = await GptHistory.collection.insertOne({
        conversationId: running?.get("conversationId"),
        created: new Date(),
        deleted: false,
        prompts: [],
        updated: new Date(),
        userId: running?.get("userId"),
      });

      const refused = await agent.post(`/gpt/histories/${other.insertedId}/abort`).send({});
      expect(refused.status).toBe(404);

      // The unrelated chat's turn was not stopped.
      release.resolve();
      const firstResult = await first;
      expect(firstResult.frames.at(-1)).toMatchObject({done: true});
      expect(await assistantRows(historyId)).not.toEqual([{status: "interrupted", text: PARTIAL}]);
    });

    it("defaults to the foreground scope and needs no body", async () => {
      const {agent, arrived, release} = await setup();
      const {first, historyId} = await startTurnA(agent, arrived);

      const aborted = await agent.post(`/gpt/histories/${historyId}/abort`).send({});
      release.resolve();
      const firstResult = await first;

      expect(aborted.status).toBe(200);
      endsInterrupted(firstResult.frames, historyId);
    });

    it("with scope all also aborts every background task the conversation owns", async () => {
      const {agent, arrived, harness, release} = await setup();
      const {first, historyId} = await startTurnA(agent, arrived);
      const history = await GptHistory.findById(historyId);
      const conversationId = history?.get("conversationId") as mongoose.Types.ObjectId;
      const background = await harness.createTask(BACKGROUND_TASK, {});
      await TaskModel.updateOne(
        {_id: background._id},
        {$set: {background: true, "ownership.id": conversationId, "ownership.kind": "conversation"}}
      );
      await waitUntil(
        async () => (await TaskModel.findById(background._id))?.status === "waiting",
        "background task waiting"
      );

      const aborted = await agent
        .post(`/gpt/histories/${historyId}/abort`)
        .send({reason: "stop everything", scope: "all"});
      release.resolve();
      const firstResult = await first;

      expect(aborted.status).toBe(200);
      endsInterrupted(firstResult.frames, historyId);
      await waitUntil(
        async () => (await TaskModel.findById(background._id))?.status === "aborted",
        "background task aborted"
      );
    });

    it("with scope all force-ends a background task whose abort handler outlasts the wait, so the count it reports is of stopped tasks", async () => {
      stalledAbortGate = deferred();
      releases.push(stalledAbortGate);
      const {agent, arrived, harness, release} = await setup({interruptWaitMs: 300});
      const {first, historyId} = await startTurnA(agent, arrived);
      const history = await GptHistory.findById(historyId);
      const conversationId = history?.get("conversationId") as mongoose.Types.ObjectId;
      const background = await harness.createTask(STALLED_BACKGROUND_TASK, {});
      await TaskModel.updateOne(
        {_id: background._id},
        {$set: {background: true, "ownership.id": conversationId, "ownership.kind": "conversation"}}
      );
      await waitUntil(
        async () => (await TaskModel.findById(background._id))?.status === "waiting",
        "stalled background task waiting"
      );

      const aborted = await agent
        .post(`/gpt/histories/${historyId}/abort`)
        .send({reason: "stop everything", scope: "all"});
      release.resolve();
      await first;

      expect(aborted.status).toBe(200);
      expect(aborted.body.data.aborted).toEqual({background: 1, foreground: true});
      // Its handler still has not returned, yet the task it reported is already terminal.
      expect((await TaskModel.findById(background._id).lean())?.status).toBe("aborted");
    });

    it("with scope foreground leaves a background task running", async () => {
      const {agent, arrived, harness, release} = await setup();
      const {first, historyId} = await startTurnA(agent, arrived);
      const history = await GptHistory.findById(historyId);
      const conversationId = history?.get("conversationId") as mongoose.Types.ObjectId;
      const background = await harness.createTask(BACKGROUND_TASK, {});
      await TaskModel.updateOne(
        {_id: background._id},
        {$set: {background: true, "ownership.id": conversationId, "ownership.kind": "conversation"}}
      );

      const aborted = await agent
        .post(`/gpt/histories/${historyId}/abort`)
        .send({scope: "foreground"});
      release.resolve();
      const firstResult = await first;

      expect(aborted.status).toBe(200);
      endsInterrupted(firstResult.frames, historyId);
      expect((await TaskModel.findById(background._id))?.status).not.toBe("aborted");
    });

    it("returns 409 harness-conversation-idle while no turn runs", async () => {
      const {agent} = await setup();
      const done = await postPrompt(agent, {prompt: FIRST_PROMPT});
      const historyId = String(done.frames.find((frame) => frame.historyId)?.historyId);
      await waitUntil(async () => (await assistantRows(historyId)).length > 0, "turn finished");

      const res = await agent.post(`/gpt/histories/${historyId}/abort`).send({});

      expectAPIError(res, {code: "harness-conversation-idle", status: 409});
    });

    it("returns 403 to a user who is neither the owner nor an admin, and 401 without a token", async () => {
      const {agent, app, arrived, release} = await setup();
      const {first, historyId} = await startTurnA(agent, arrived);
      const other = await authAsUserWithCredentials(app, otherCredentials);

      const forbidden = await other.post(`/gpt/histories/${historyId}/abort`).send({});
      const anonymous = await supertest(app).post(`/gpt/histories/${historyId}/abort`).send({});
      expectAPIError(forbidden, {status: 403});
      expectAPIError(anonymous, {status: 401});
      // The refused calls stopped nothing; the owner's abort does.
      const owned = await agent.post(`/gpt/histories/${historyId}/abort`).send({});
      release.resolve();
      const firstResult = await first;
      expect(owned.status).toBe(200);
      endsInterrupted(firstResult.frames, historyId);
    });

    it("lets an admin abort another user's running turn", async () => {
      const {app, agent, arrived, release} = await setup();
      const {first, historyId} = await startTurnA(agent, arrived);
      const admin = await authAsUser(app, "admin");

      const aborted = await admin.post(`/gpt/histories/${historyId}/abort`).send({});
      release.resolve();
      const firstResult = await first;

      expect(aborted.status).toBe(200);
      endsInterrupted(firstResult.frames, historyId);
      expect(await assistantRows(historyId)).toEqual([{status: "interrupted", text: PARTIAL}]);
    });

    it("stops a running turn when its chat is deleted", async () => {
      const {agent, arrived, release} = await setup();
      const {first, historyId} = await startTurnA(agent, arrived);
      const history = await GptHistory.findById(historyId).lean();
      const conversation = await registerHarnessConversation()
        .findById(history?.conversationId)
        .select({activeTurnTaskId: 1})
        .lean();
      const turnTaskId = conversation?.activeTurnTaskId;

      await agent.delete(`/gpt/histories/${historyId}`).expect(204);
      release.resolve();
      const firstResult = await first;

      endsInterrupted(firstResult.frames, historyId);
      const turn = await registerHarnessTask().findById(turnTaskId).select({status: 1}).lean();
      expect(turn?.status).toBe("aborted");
    });

    it("starts no queued prompt on a chat once it is deleted", async () => {
      const {agent, arrived, model, release} = await setup();
      const {first, historyId} = await startTurnA(agent, arrived);
      const conversationId = (await GptHistory.findById(historyId).lean())?.conversationId;
      const queued = readLive(agent.post("/gpt/prompt").send({historyId, prompt: SECOND_PROMPT}));
      await waitUntil(
        async () =>
          ((await registerHarnessConversation().findById(conversationId).lean())?.queued.length ??
            0) === 1,
        "the prompt queued"
      );

      await agent.delete(`/gpt/histories/${historyId}`).expect(204);
      release.resolve();
      endsInterrupted((await first).frames, historyId);
      await pause(500);

      expect(model.doStream.mock.calls).toHaveLength(1);
      const turns = await registerHarnessTask()
        .find({"ownership.id": conversationId, "ownership.kind": "conversation"})
        .select({status: 1})
        .lean();
      expect(turns.map((turn) => turn.status)).toEqual(["aborted"]);
      const stored = await registerHarnessConversation().collection.findOne({_id: conversationId});
      expect(stored?.queued).toEqual([]);
      // The dropped prompt's stream ends, saying so, instead of waiting for a turn that never
      // starts or ending as if it had.
      const dropped = await queued.result;
      expect(textOf(dropped.frames)).toBe("");
      // It was accepted (queued) before it was dropped, so its error is not a refusal.
      expect(dropped.frames.at(-1)).toEqual({
        error: "The prompt was dropped before it started",
        refused: false,
      });
    });

    it("says a prompt was dropped when its chat closes between its queue write and its read-back (D84)", async () => {
      const {agent, arrived, release} = await setup();
      const {first, historyId} = await startTurnA(agent, arrived);
      const conversationId = (await GptHistory.findById(historyId).lean())
        ?.conversationId as mongoose.Types.ObjectId;
      const requestId = "closes-after-queue";
      const prototype = HarnessConversationHandle.prototype as unknown as {
        findSubmission: (id: string) => Promise<unknown>;
      };
      const original = prototype.findSubmission;
      let isClosed = false;
      // A delete closes the chat right after this request's queue write committed.
      const spy = spyOn(prototype, "findSubmission").mockImplementation(async function (
        this: unknown,
        id: string
      ) {
        const isQueued = await registerHarnessConversation().exists({
          _id: conversationId,
          "queued.requestId": requestId,
        });
        if (!isClosed && isQueued) {
          isClosed = true;
          await closeForDelete({conversationId});
        }
        return original.call(this, id);
      });
      try {
        const queued = await readFrames(
          agent
            .post("/gpt/prompt")
            .set("x-request-id", requestId)
            .send({historyId, prompt: SECOND_PROMPT})
        );
        expect(isClosed).toBe(true);
        expect(queued.frames.at(-1)).toEqual({
          error: "The prompt was dropped before it started",
          refused: false,
        });
      } finally {
        spy.mockRestore();
        release.resolve();
        await first;
      }
    });

    it("keeps a prompt it said was queued accepted when its wait then fails (D84)", async () => {
      const {agent, arrived, release} = await setup();
      const {first, historyId} = await startTurnA(agent, arrived);
      const conversationId = (await GptHistory.findById(historyId).lean())
        ?.conversationId as mongoose.Types.ObjectId;
      const requestId = "queued-then-fails";
      const conversations = registerHarnessConversation();
      const original = conversations.exists.bind(conversations);
      let hasFailed = false;
      // The wait for the queued turn throws once, after a delete already emptied the queue, so
      // nothing in the conversation still records the prompt the client was told was queued.
      const spy = spyOn(conversations, "exists").mockImplementation(((
        query: Record<string, unknown>
      ) => {
        if (!hasFailed && query["queued.requestId"] === requestId) {
          hasFailed = true;
          return conversations.collection
            .updateOne({_id: conversationId}, {$pull: {queued: {requestId}}} as never)
            .then(() => {
              throw new Error("probe wait failed");
            });
        }
        return original(query as never);
      }) as never);
      try {
        const queued = await readFrames(
          agent
            .post("/gpt/prompt")
            .set("x-request-id", requestId)
            .send({historyId, prompt: SECOND_PROMPT})
        );
        expect(hasFailed).toBe(true);
        expect(queued.frames).toContainEqual(expect.objectContaining({queued: true, requestId}));
        expect(queued.frames.at(-1)).toMatchObject({error: expect.any(String), refused: false});
        // Accepted, the request keeps its claim: a retry joins instead of running again.
        expect(await GptRequestClaim.exists({key: {$regex: requestId}})).toBeTruthy();
      } finally {
        spy.mockRestore();
        release.resolve();
        await first;
      }
    });

    it("refuses a headless prompt that waited in the queue when its chat is deleted", async () => {
      const {agent, arrived, release} = await setup({asks: true});
      const {first, historyId} = await startTurnA(agent, arrived);
      const conversationId = (await GptHistory.findById(historyId).lean())?.conversationId;
      const queued = agent.post(`/gpt/histories/${historyId}/turn`).send({prompt: SECOND_PROMPT});
      const settled = queued.then((res) => res);
      await waitUntil(
        async () =>
          ((await registerHarnessConversation().findById(conversationId).lean())?.queued.length ??
            0) === 1,
        "the prompt queued"
      );

      await agent.delete(`/gpt/histories/${historyId}`).expect(204);
      release.resolve();
      await first;

      expectAPIError(await settled, {code: "prompt-dropped", status: 409});
    });

    it("starts no prompt that another request admitted while the delete waits on the running turn", async () => {
      const {agent, arrived, harness, model, release} = await setup();
      const {first, historyId} = await startTurnA(agent, arrived);
      const conversationId = (await GptHistory.findById(historyId).lean())?.conversationId;
      // A POST that resolved the chat before the delete began holds its conversation handle.
      const admitted = await harness.conversation(String(conversationId));
      const turnId = (await registerHarnessConversation().findById(conversationId).lean())
        ?.activeTurnTaskId;

      const deleting = agent.delete(`/gpt/histories/${historyId}`);
      const deleted = deleting.then((res) => res);
      await waitUntil(
        async () =>
          Boolean((await registerHarnessTask().findById(turnId).lean())?.abortRequested?.at),
        "the delete is stopping the running turn"
      );
      const sent = await admitted
        .send({content: SECOND_PROMPT, requestId: "admitted-before-delete", whenBusy: "queue"})
        .then(
          () => "accepted",
          () => "refused"
        );
      release.resolve();
      expect((await deleted).status).toBe(204);
      await first;
      await pause(500);

      expect(model.doStream.mock.calls).toHaveLength(1);
      const turns = await registerHarnessTask()
        .find({"ownership.id": conversationId, "ownership.kind": "conversation"})
        .select({status: 1})
        .lean();
      expect(turns.map((turn) => turn.status)).toEqual(["aborted"]);
      expect(sent).toBe("refused");
      await expect(
        admitted.submit({content: "after", requestId: "after-delete"})
      ).rejects.toBeDefined();
    });

    it("deletes an idle chat without an abort error", async () => {
      const {agent, arrived, release} = await setup();
      release.resolve();
      const done = await postPrompt(agent, {prompt: FIRST_PROMPT});
      await arrived.promise;
      const historyId = String(done.frames.find((frame) => frame.historyId)?.historyId);

      await agent.delete(`/gpt/histories/${historyId}`).expect(204);
    });

    it("deletes the file pieces a deleted chat kept, and no other chat's", async () => {
      const {agent, arrived, release} = await setup();
      release.resolve();
      const done = await postPrompt(agent, {prompt: FIRST_PROMPT});
      await arrived.promise;
      const historyId = String(done.frames.find((frame) => frame.historyId)?.historyId);
      const conversationId = (await GptHistory.findById(historyId).lean())?.conversationId;
      const otherConversationId = new mongoose.Types.ObjectId();
      for (const owner of [conversationId, otherConversationId]) {
        await keepAttachmentInPieces({
          bytes: new TextEncoder().encode("a tool's file"),
          conversationId: String(owner),
          mediaType: "text/plain",
        });
      }

      await agent.delete(`/gpt/histories/${historyId}`).expect(204);

      const pieces = registerHarnessAttachmentPiece();
      expect(await pieces.countDocuments({conversationId})).toBe(0);
      expect(await pieces.countDocuments({conversationId: otherConversationId})).toBe(1);
    });

    it("rejects an unknown scope with 400", async () => {
      const {agent, arrived, release} = await setup();
      const {first, historyId} = await startTurnA(agent, arrived);

      const res = await agent.post(`/gpt/histories/${historyId}/abort`).send({scope: "everything"});
      const valid = await agent
        .post(`/gpt/histories/${historyId}/abort`)
        .send({scope: "foreground"});
      release.resolve();
      await first;

      expect(res.status).toBe(400);
      expect(valid.status).toBe(200);
    });
  });

  it("sends the same frame sequence for interrupt: true as the legacy engine does", async () => {
    const legacy = createSteerModel();
    releases.push(legacy.release);
    const legacyAgent = await authAsUser(
      buildLegacyApp({asks: true, model: legacy.model, streamPersistIntervalMs: 50}),
      "notAdmin"
    );
    const legacyLive = readLive(legacyAgent.post("/gpt/prompt").send({prompt: FIRST_PROMPT}));
    const legacyFirst = legacyLive.result;
    await legacy.arrived.promise;
    const legacyHistory = await waitUntil(
      // The legacy engine sends a step's text when the step ends, so the opening frame's history
      // id is the signal that the turn is under way, not the partial text.
      () => legacyLive.historyId || false,
      "legacy history"
    );
    // The legacy engine stops a reply it has saved as streaming (the #1781 tests wait for it too).
    await waitUntil(
      async () =>
        (await GptHistory.findById(legacyHistory))?.prompts.some(
          (row) => row.type === "assistant" && row.status === "streaming"
        ),
      "legacy reply saved as streaming"
    );
    const legacySecondRequest = postPrompt(legacyAgent, {
      historyId: legacyHistory,
      interrupt: true,
      prompt: SECOND_PROMPT,
    });
    // The legacy engine does not pass its abort signal to the scripted stream, so the first reply
    // ends when the model is released; releasing here keeps the test from waiting out the hold.
    await pause(300);
    legacy.release.resolve();
    const legacySecond = await legacySecondRequest;
    const legacyFirstResult = await legacyFirst;
    await GptHistory.collection.deleteMany({});

    const {agent, arrived, release} = await setup();
    const {first, historyId} = await startTurnA(agent, arrived);
    const second = await postPrompt(agent, {historyId, interrupt: true, prompt: SECOND_PROMPT});
    release.resolve();
    const firstResult = await first;

    // The scripted legacy turn has not stopped when its stream ends here, so only its new turn is
    // compared; the interrupted stream ends the way the #1781 tests expect: {interrupted}, {done}.
    expect(legacyFirstResult.frames.at(-1)).toMatchObject({done: true});
    expect(keysOf(firstResult.frames)).toEqual(["text", "interrupted", "done"]);
    // The durable engine also acknowledges the queued prompt with {queued} (D54); the legacy
    // engine never queues, so the rest of the sequence matches.
    expect(second.frames.filter((frame) => frame.queued === true)).toHaveLength(1);
    expect(keysOf(second.frames.filter((frame) => frame.queued !== true))).toEqual(
      keysOf(legacySecond.frames)
    );
  });
});

describe("harnessChatControl helpers", () => {
  const MessageModel = registerHarnessMessage();
  const TaskModel = registerHarnessTask();
  const ConversationModel = registerHarnessConversation();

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
    await Promise.all(openHarnesses.splice(0).map((harness) => harness.stop()));
  });

  it("ends an aborted turn's stream with whatever its recorded reply holds beyond the sent text", async () => {
    const conversationId = new mongoose.Types.ObjectId();
    const turnTaskId = String(new mongoose.Types.ObjectId());
    const framesFor = (sentText: string) =>
      interruptedTurnFrames({conversationId, sentText, turnTaskId});

    expect(await framesFor("Hello")).toEqual([{interrupted: true}]);
    await MessageModel.collection.insertOne({
      conversationId,
      deleted: false,
      parts: [{text: "Hello world", type: "text"}],
      requestId: `interrupted:${turnTaskId}`,
      role: "assistant",
      seq: 1,
      turnTaskId: new mongoose.Types.ObjectId(turnTaskId),
    });

    expect(await framesFor("Hello world")).toEqual([{interrupted: true}]);
    expect(await framesFor("Hello")).toEqual([{text: " world"}, {interrupted: true}]);
    expect(await framesFor("Other")).toEqual([
      {replace: "text", text: "Hello world"},
      {interrupted: true},
    ]);
  });

  const backgroundTaskOf = async (conversationId: mongoose.Types.ObjectId) => {
    const harness = await openHarness(createSteerModel().model);
    const task = await harness.createTask(BACKGROUND_TASK, {});
    await TaskModel.updateOne(
      {_id: task._id},
      {$set: {background: true, "ownership.id": conversationId, "ownership.kind": "conversation"}}
    );
    return {harness, task};
  };

  it("goes on when a task's abort does not return within the wait, and tolerates its later failure", async () => {
    const conversationId = new mongoose.Types.ObjectId();
    const {harness} = await backgroundTaskOf(conversationId);
    const slowAbort = (): Promise<never> =>
      new Promise((_resolve, reject) => setTimeout(() => reject(new Error("late failure")), 60));
    const forced: string[] = [];
    const fake = {
      abort: slowAbort,
      forceAbort: async (taskId: string) => {
        forced.push(taskId);
        return null;
      },
    } as unknown as Harness;

    const result = await interruptConversation({
      conversationId,
      harness: fake,
      historyId: new mongoose.Types.ObjectId(),
      scope: "all",
      waitMs: 10,
    });
    await pause(120);

    expect(result).toEqual({background: 1, isForegroundAborted: false});
    // The task whose abort outlasted the wait is force-ended, not left running.
    expect(forced).toHaveLength(1);
    expect(harness).toBeDefined();
  });

  it("records an interrupted reply once and grows it when a later call reads more of it", async () => {
    // The stop request records the reply when its wait runs out; the abort's own handler, which
    // runs once the runner sealed its text, records it again with what was streamed since.
    const conversationId = new mongoose.Types.ObjectId();
    const turnTaskId = String(new mongoose.Types.ObjectId());
    await ConversationModel.collection.insertOne({_id: conversationId, seq: 1});
    const history = await GptHistory.create({
      prompts: [{text: "go", type: "user"}],
      userId: new mongoose.Types.ObjectId(),
    });
    await MessageModel.create({
      conversationId,
      parts: [{text: "go", type: "text"}],
      role: "user",
      seq: 1,
      turnTaskId,
    });
    const delta = (seq: number, text: string) => ({
      created: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
      payload: {requestKey: "request-1", step: 0, text, turnTaskId},
      seq,
      streamId: conversationId,
      type: HARNESS_EVENT_TYPES.delta,
    });
    await registerHarnessEvent().collection.insertOne(delta(1, PARTIAL));

    await finalizeInterruptedTurn({conversationId, historyId: history._id, turnTaskId});
    await registerHarnessEvent().collection.insertOne(delta(2, "ld"));
    await Promise.all([
      finalizeInterruptedTurn({conversationId, historyId: history._id, turnTaskId}),
      finalizeInterruptedTurn({conversationId, historyId: history._id, turnTaskId}),
    ]);
    await finalizeInterruptedTurn({conversationId, historyId: history._id, turnTaskId});

    expect(await assistantRows(String(history._id))).toEqual([
      {status: "interrupted", text: FULL_FIRST},
    ]);
    const replies = await MessageModel.find({conversationId, role: "assistant"}).lean();
    expect(replies.map((message) => [message.seq, message.parts])).toEqual([
      [2, [{text: FULL_FIRST, type: "text"}]],
    ]);
  });

  /** A chat whose turn A streamed `PARTIAL` (and maybe called a tool) and is still running. */
  const stoppedTurnFixture = async ({toolCall = false}: {toolCall?: boolean} = {}) => {
    const conversationId = new mongoose.Types.ObjectId();
    const turnTaskId = String(new mongoose.Types.ObjectId());
    await ConversationModel.collection.insertOne({
      _id: conversationId,
      activeTurnTaskId: new mongoose.Types.ObjectId(turnTaskId),
      seq: toolCall ? 2 : 1,
      status: "busy",
    });
    await TaskModel.collection.insertOne({
      _id: new mongoose.Types.ObjectId(turnTaskId),
      name: AGENT_TURN_TASK_NAME,
      status: "running",
    });
    const history = await GptHistory.create({
      prompts: [{text: FIRST_PROMPT, type: "user"}],
      userId: new mongoose.Types.ObjectId(),
    });
    await MessageModel.create({
      conversationId,
      parts: [{text: FIRST_PROMPT, type: "text"}],
      role: "user",
      seq: 1,
      turnTaskId,
    });
    if (toolCall) {
      await MessageModel.create({
        conversationId,
        parts: [{input: {}, toolCallId: "call_a", toolName: "slowTool", type: "tool-call"}],
        role: "assistant",
        seq: 2,
        turnTaskId,
      });
    }
    await registerHarnessEvent().collection.insertOne({
      created: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
      payload: {requestKey: "request-1", step: 0, text: PARTIAL, turnTaskId},
      seq: 1,
      streamId: conversationId,
      type: HARNESS_EVENT_TYPES.delta,
    });
    return {conversationId, historyId: history._id, turnTaskId};
  };

  /** Ends turn A aborted and runs turn B to completion after it, as a forced stop lets it. */
  const runNextTurn = async ({
    conversationId,
    historyId,
    turnTaskId,
  }: {
    conversationId: mongoose.Types.ObjectId;
    historyId: mongoose.Types.ObjectId;
    turnTaskId: string;
  }): Promise<void> => {
    await TaskModel.collection.updateOne(
      {_id: new mongoose.Types.ObjectId(turnTaskId)},
      {$set: {status: "aborted"}}
    );
    const next = await ConversationModel.findOneAndUpdate(
      {_id: conversationId},
      {$inc: {seq: 2}},
      {returnDocument: "after"}
    );
    const turnB = String(new mongoose.Types.ObjectId());
    await TaskModel.collection.insertOne({
      _id: new mongoose.Types.ObjectId(turnB),
      name: AGENT_TURN_TASK_NAME,
      status: "completed",
    });
    const seq = next?.seq as number;
    await MessageModel.create([
      {
        conversationId,
        parts: [{text: SECOND_PROMPT, type: "text"}],
        role: "user",
        seq: seq - 1,
        turnTaskId: turnB,
      },
      {
        conversationId,
        parts: [{text: B_REPLY, type: "text"}],
        role: "assistant",
        seq,
        turnTaskId: turnB,
      },
    ]);
    await GptHistory.updateOne(
      {_id: historyId},
      {
        $push: {
          prompts: {
            $each: [
              {text: SECOND_PROMPT, type: "user"},
              {status: "complete", streamId: turnB, text: B_REPLY, type: "assistant"},
            ],
          },
        },
      }
    );
  };

  it("appends nothing for a stopped turn once a later turn wrote, so its reply never follows that turn", async () => {
    const fixture = await stoppedTurnFixture({toolCall: true});
    await runNextTurn(fixture);
    const before = await storedRows(String(fixture.historyId));

    // The forced abort's handler (or the overtaken abort's own) writes late.
    await finalizeInterruptedTurn(fixture);

    expect(await storedRows(String(fixture.historyId))).toEqual(before);
    const messages = await MessageModel.find({conversationId: fixture.conversationId})
      .sort({seq: 1})
      .lean();
    expect(messages.map(({seq}) => seq)).toEqual([1, 2, 3, 4]);
    expect(messages.some(({requestId}) => requestId?.startsWith("interrupted:"))).toBe(false);
  });

  it("still records a stopped turn's reply after a compaction boundary written during that turn", async () => {
    const fixture = await stoppedTurnFixture({toolCall: true});
    // An overflow compaction inside the turn writes a boundary with no turn of its own.
    await ConversationModel.updateOne({_id: fixture.conversationId}, {$inc: {seq: 1}});
    await MessageModel.create({
      conversationId: fixture.conversationId,
      parts: [{coversToSeq: 1, kind: "compaction", text: "summary", type: "boundary"}],
      role: "system",
      seq: 3,
    });

    await finalizeInterruptedTurn(fixture);

    const rows = await storedRows(String(fixture.historyId));
    expect(rows.map(({type}) => type)).toEqual(["user", "assistant", "tool-result"]);
    expect(await assistantRows(String(fixture.historyId))).toEqual([
      {status: "interrupted", text: PARTIAL},
    ]);
  });

  it("grows a stopped turn's recorded reply in place when it writes late, after a later turn", async () => {
    const fixture = await stoppedTurnFixture();
    await finalizeInterruptedTurn(fixture);
    await runNextTurn(fixture);
    await registerHarnessEvent().collection.insertOne({
      created: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
      payload: {requestKey: "request-1", step: 0, text: "ld", turnTaskId: fixture.turnTaskId},
      seq: 2,
      streamId: fixture.conversationId,
      type: HARNESS_EVENT_TYPES.delta,
    });

    await finalizeInterruptedTurn(fixture);

    expect(await assistantRows(String(fixture.historyId))).toEqual([
      {status: "interrupted", text: FULL_FIRST},
      {status: "complete", text: B_REPLY},
    ]);
    const replies = await MessageModel.find({
      conversationId: fixture.conversationId,
      role: "assistant",
    })
      .sort({seq: 1})
      .lean();
    expect(replies.map(({parts}) => parts)).toEqual([
      [{text: FULL_FIRST, type: "text"}],
      [{text: B_REPLY, type: "text"}],
    ]);
  });

  it("never shrinks a recorded reply when a finalizer that read a shorter text writes after a longer one", async () => {
    const fixture = await stoppedTurnFixture();
    await finalizeInterruptedTurn(fixture);
    const addDelta = (seq: number, text: string): Promise<unknown> =>
      registerHarnessEvent().collection.insertOne({
        created: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
        payload: {requestKey: "request-1", step: 0, text, turnTaskId: fixture.turnTaskId},
        seq,
        streamId: fixture.conversationId,
        type: HARNESS_EVENT_TYPES.delta,
      });
    // The shorter finalizer reads "Hello worl" and is held just before its write.
    await addDelta(2, "l");
    const realStartSession = mongoose.startSession.bind(mongoose);
    let releaseShorter: () => void = () => undefined;
    const shorterHeld = new Promise<void>((resolve) => {
      releaseShorter = resolve;
    });
    let reachedWrite: () => void = () => undefined;
    const shorterAtWrite = new Promise<void>((resolve) => {
      reachedWrite = resolve;
    });
    let calls = 0;
    const startSession = spyOn(mongoose, "startSession").mockImplementation((async () => {
      calls += 1;
      if (calls === 1) {
        reachedWrite();
        await shorterHeld;
      }
      return realStartSession();
    }) as never);
    try {
      const shorter = finalizeInterruptedTurn(fixture);
      await shorterAtWrite;
      // The longer finalizer reads the whole reply and lands first.
      await addDelta(3, "d");
      await finalizeInterruptedTurn(fixture);
      releaseShorter();
      await shorter;
    } finally {
      startSession.mockRestore();
    }

    expect(await assistantRows(String(fixture.historyId))).toEqual([
      {status: "interrupted", text: FULL_FIRST},
    ]);
    const reply = await MessageModel.findOne({
      conversationId: fixture.conversationId,
      role: "assistant",
    }).lean();
    expect(reply?.parts).toEqual([{text: FULL_FIRST, type: "text"}]);
  });

  /** A harness whose abort never returns; `forceAbort` records the history it sees when called. */
  const stuckHarness = (historyId: mongoose.Types.ObjectId) => {
    const seenAtForce: Array<Array<{status?: unknown; text?: unknown}>> = [];
    const harness = {
      abort: () => new Promise<never>(() => {}),
      forceAbort: async () => {
        seenAtForce.push(await assistantRows(String(historyId)));
        return null;
      },
    } as unknown as Harness;
    return {harness, seenAtForce};
  };

  it("records the stopped reply itself, however long that takes, before a timed-out stop frees the chat", async () => {
    const fixture = await stoppedTurnFixture();
    const {harness, seenAtForce} = stuckHarness(fixture.historyId);
    // A loaded database: recording the reply takes longer than a forced abort's handler wait.
    const realCreate = MessageModel.create.bind(MessageModel);
    const createSpy = spyOn(MessageModel, "create").mockImplementation((async (
      docs: unknown,
      ...rest: unknown[]
    ) => {
      const first = (Array.isArray(docs) ? docs[0] : docs) as {requestId?: string};
      if (first?.requestId?.startsWith("interrupted:")) {
        await pause(2500);
      }
      return (realCreate as (...args: unknown[]) => unknown)(docs, ...rest);
    }) as never);
    try {
      await interruptConversation({
        conversationId: fixture.conversationId,
        harness,
        historyId: fixture.historyId,
        waitMs: 10,
      });
    } finally {
      createSpy.mockRestore();
    }

    expect(seenAtForce).toEqual([[{status: "interrupted", text: PARTIAL}]]);
  });

  it("fails a timed-out stop, leaving the turn running, when recording the stopped reply fails", async () => {
    const fixture = await stoppedTurnFixture();
    const {harness, seenAtForce} = stuckHarness(fixture.historyId);
    const realCreate = MessageModel.create.bind(MessageModel);
    const createSpy = spyOn(MessageModel, "create").mockImplementation((async (
      docs: unknown,
      ...rest: unknown[]
    ) => {
      const first = (Array.isArray(docs) ? docs[0] : docs) as {requestId?: string};
      if (first?.requestId?.startsWith("interrupted:")) {
        throw new Error("transient write failure");
      }
      return (realCreate as (...args: unknown[]) => unknown)(docs, ...rest);
    }) as never);
    try {
      await expect(
        interruptConversation({
          conversationId: fixture.conversationId,
          harness,
          historyId: fixture.historyId,
          waitMs: 10,
        })
      ).rejects.toThrow("transient write failure");
    } finally {
      createSpy.mockRestore();
    }

    expect(seenAtForce).toEqual([]);
    expect((await ConversationModel.findById(fixture.conversationId).lean())?.status).toBe("busy");
  });

  it("keeps a blocks chat's stopped draft out of the history and the stream, however it grows", async () => {
    const DRAFT = "Draft <script>steal(4)</script>";
    const conversationId = new mongoose.Types.ObjectId();
    const turnTaskId = String(new mongoose.Types.ObjectId());
    await ConversationModel.collection.insertOne({_id: conversationId, seq: 0, uiBlocks: true});
    const history = await GptHistory.create({prompts: [], userId: new mongoose.Types.ObjectId()});
    const delta = (seq: number, text: string) => ({
      created: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
      payload: {requestKey: "request-1", step: 0, text, turnTaskId},
      seq,
      streamId: conversationId,
      type: HARNESS_EVENT_TYPES.delta,
    });
    await registerHarnessEvent().collection.insertOne(delta(1, DRAFT));

    await finalizeInterruptedTurn({conversationId, historyId: history._id, turnTaskId});
    await registerHarnessEvent().collection.insertOne(delta(2, " more steal(5)"));
    await finalizeInterruptedTurn({conversationId, historyId: history._id, turnTaskId});
    const frames = await interruptedTurnFrames({conversationId, sentText: "", turnTaskId});

    expect(await assistantRows(String(history._id))).toEqual([{status: "interrupted", text: ""}]);
    expect(frames).toEqual([{interrupted: true}]);
    // The model still reads what it said before the stop.
    const [reply] = await MessageModel.find({conversationId, role: "assistant"}).lean();
    expect(JSON.stringify(reply?.parts)).toContain("steal(5)");
  });

  it("ends a stopped tool-only turn with one Stopped reply after its cancelled tool row", async () => {
    const conversationId = new mongoose.Types.ObjectId();
    const turnTaskId = new mongoose.Types.ObjectId();
    await ConversationModel.collection.insertOne({_id: conversationId, seq: 1});
    const history = await GptHistory.create({prompts: [], userId: new mongoose.Types.ObjectId()});
    await MessageModel.collection.insertOne({
      conversationId,
      parts: [{input: {}, toolCallId: "call-1", toolName: "lookup", type: "tool-call"}],
      role: "assistant",
      seq: 1,
      turnTaskId,
    });

    const expected = [
      ["tool-result", null, "Tool result: lookup"],
      ["assistant", "interrupted", ""],
    ];
    const rowsNow = async () =>
      ((await GptHistory.findById(history._id).lean())?.prompts ?? []).map((row) => [
        row.type,
        row.status ?? null,
        row.text,
      ]);

    await finalizeInterruptedTurn({
      conversationId,
      historyId: history._id,
      turnTaskId: String(turnTaskId),
    });

    expect(await rowsNow()).toEqual(expected);
    await finalizeInterruptedTurn({
      conversationId,
      historyId: history._id,
      turnTaskId: String(turnTaskId),
    });

    expect(await rowsNow()).toEqual(expected);
    // A resumed stream shows the same Stopped ending.
    expect(
      await interruptedTurnFrames({conversationId, sentText: "", turnTaskId: String(turnTaskId)})
    ).toEqual([{interrupted: true}]);
  });

  it("cancels an open call that reuses an id an earlier turn or step already answered", async () => {
    const callPart = {input: {}, toolCallId: "call-1", toolName: "lookup", type: "tool-call"};
    const resultPart = {
      output: {found: true},
      toolCallId: "call-1",
      toolName: "lookup",
      type: "tool-result" as const,
    };
    const resultRow = {
      result: {found: true},
      text: "Tool result: lookup",
      toolCallId: "call-1",
      toolName: "lookup",
      type: "tool-result" as const,
    };
    const callRow = {
      args: {},
      text: "Tool call: lookup",
      toolCallId: "call-1",
      toolName: "lookup",
      type: "tool-call" as const,
    };
    for (const isSameTurn of [false, true]) {
      const conversationId = new mongoose.Types.ObjectId();
      const earlier = new mongoose.Types.ObjectId();
      const stopped = new mongoose.Types.ObjectId();
      // The answered call is in an earlier turn, or in an earlier step of the stopped turn.
      const answeredTurn = isSameTurn ? stopped : earlier;
      await ConversationModel.collection.insertOne({_id: conversationId, seq: 4});
      const history = await GptHistory.create({
        prompts: [callRow, resultRow, callRow],
        userId: new mongoose.Types.ObjectId(),
      });
      await MessageModel.collection.insertMany([
        {conversationId, parts: [callPart], role: "assistant", seq: 1, turnTaskId: answeredTurn},
        {conversationId, parts: [resultPart], role: "tool", seq: 2, turnTaskId: answeredTurn},
        {conversationId, parts: [callPart], role: "assistant", seq: 3, turnTaskId: stopped},
      ]);

      for (let attempt = 0; attempt < 2; attempt++) {
        await finalizeInterruptedTurn({
          conversationId,
          historyId: history._id,
          turnTaskId: String(stopped),
        });
      }

      const rows = (await GptHistory.findById(history._id).lean())?.prompts ?? [];
      const results = rows.filter((row) => row.type === "tool-result");
      // The earlier answer stays, and the open call gets exactly one cancelled result.
      expect(results).toHaveLength(2);
      expect(results[1]?.result).toEqual(INTERRUPTED_TOOL_RESULT);
    }
  });

  it("marks a whole committed reply Stopped, unless the turn's completion committed first", async () => {
    const seedCommittedReply = async (taskStatus?: string) => {
      const conversationId = new mongoose.Types.ObjectId();
      const turnTaskId = new mongoose.Types.ObjectId();
      await ConversationModel.collection.insertOne({_id: conversationId, seq: 1});
      if (taskStatus) {
        await registerHarnessTask().collection.insertOne({_id: turnTaskId, status: taskStatus});
      }
      await MessageModel.collection.insertOne({
        conversationId,
        parts: [{text: "All done", type: "text"}],
        role: "assistant",
        seq: 1,
        turnTaskId,
      });
      await registerHarnessEvent().collection.insertOne({
        created: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
        payload: {
          requestKey: "request-1",
          step: 0,
          text: "All done",
          turnTaskId: String(turnTaskId),
        },
        seq: 1,
        streamId: conversationId,
        type: HARNESS_EVENT_TYPES.delta,
      });
      const history = await GptHistory.create({
        prompts: [
          {status: "complete", streamId: String(turnTaskId), text: "All done", type: "assistant"},
        ],
        userId: new mongoose.Types.ObjectId(),
      });
      await finalizeInterruptedTurn({
        conversationId,
        historyId: history._id,
        turnTaskId: String(turnTaskId),
      });
      return assistantRows(String(history._id));
    };

    expect(await seedCommittedReply("running")).toEqual([
      {status: "interrupted", text: "All done"},
    ]);
    expect(await seedCommittedReply("completed")).toEqual([{status: "complete", text: "All done"}]);
  });

  it("records an interrupted reply once when two calls race to record it first", async () => {
    const conversationId = new mongoose.Types.ObjectId();
    const turnTaskId = String(new mongoose.Types.ObjectId());
    await ConversationModel.collection.insertOne({_id: conversationId, seq: 0});
    const history = await GptHistory.create({prompts: [], userId: new mongoose.Types.ObjectId()});
    await registerHarnessEvent().collection.insertOne({
      created: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
      payload: {requestKey: "request-1", step: 0, text: PARTIAL, turnTaskId},
      seq: 1,
      streamId: conversationId,
      type: HARNESS_EVENT_TYPES.delta,
    });

    await Promise.all(
      [1, 2, 3].map(() =>
        finalizeInterruptedTurn({conversationId, historyId: history._id, turnTaskId})
      )
    );

    expect(await assistantRows(String(history._id))).toEqual([
      {status: "interrupted", text: PARTIAL},
    ]);
    expect(await MessageModel.countDocuments({conversationId, role: "assistant"})).toBe(1);
  });

  it("saves a cancelled result for a tool call with no result and keeps one that has a result", async () => {
    const conversationId = new mongoose.Types.ObjectId();
    const turnTaskId = String(new mongoose.Types.ObjectId());
    const history = await GptHistory.create({
      prompts: [{text: "go", type: "user"}],
      userId: new mongoose.Types.ObjectId(),
    });
    await MessageModel.create([
      {
        conversationId,
        parts: [
          {input: {}, toolCallId: "call_done", toolName: "doneTool", type: "tool-call"},
          {input: {}, toolCallId: "call_open", toolName: "openTool", type: "tool-call"},
        ],
        role: "assistant",
        seq: 1,
        turnTaskId,
      },
      {
        conversationId,
        parts: [
          {
            output: {type: "json", value: {ok: true}},
            toolCallId: "call_done",
            toolName: "doneTool",
            type: "tool-result",
          },
        ],
        role: "tool",
        seq: 2,
        turnTaskId,
      },
    ]);

    await finalizeInterruptedTurn({conversationId, historyId: history._id, turnTaskId});

    const stored = await GptHistory.findById(history._id);
    const results = (stored?.prompts ?? []).filter((row) => row.type === "tool-result");
    expect(results.map((row) => row.toolCallId)).toEqual(["call_open"]);
  });

  it("saves one cancelled result for an open tool call when calls race to finalize the turn", async () => {
    const conversationId = new mongoose.Types.ObjectId();
    const turnTaskId = String(new mongoose.Types.ObjectId());
    await ConversationModel.collection.insertOne({_id: conversationId, seq: 1});
    const history = await GptHistory.create({
      prompts: [{text: "go", type: "user"}],
      userId: new mongoose.Types.ObjectId(),
    });
    await MessageModel.create({
      conversationId,
      parts: [{input: {}, toolCallId: "call_open", toolName: "openTool", type: "tool-call"}],
      role: "assistant",
      seq: 1,
      turnTaskId,
    });

    await Promise.all(
      [1, 2, 3].map(() =>
        finalizeInterruptedTurn({conversationId, historyId: history._id, turnTaskId})
      )
    );

    const stored = await GptHistory.findById(history._id);
    const results = (stored?.prompts ?? []).filter((row) => row.type === "tool-result");
    expect(results.map((row) => row.toolCallId)).toEqual(["call_open"]);
  });

  it("clears a pending ask the conversation does not wait on, and keeps the one it does", async () => {
    const pendingAsk = (toolCallId: string): Record<string, unknown> => ({
      created: new Date(),
      input: {prompt: "Go?"},
      kind: "confirm",
      promptIndex: 0,
      responseMessages: [],
      simple: {},
      toolCallId,
    });
    const fenced = new mongoose.Types.ObjectId();
    const waiting = new mongoose.Types.ObjectId();
    // A turn interrupted while finalizing wrote its ask; its fenced outcome never set the call.
    await ConversationModel.collection.insertMany([
      {_id: fenced},
      {
        _id: waiting,
        pendingToolCall: {kind: "client", toolCallId: "call_kept", toolName: "ask_confirm"},
      },
    ]);
    const [orphan, kept] = await Promise.all(
      ["call_orphan", "call_kept"].map((toolCallId) =>
        GptHistory.create({
          pendingAsk: pendingAsk(toolCallId),
          prompts: [{text: "go", type: "user"}],
          userId: new mongoose.Types.ObjectId(),
        })
      )
    );

    await finalizeInterruptedTurn({
      conversationId: fenced,
      historyId: orphan._id,
      turnTaskId: String(new mongoose.Types.ObjectId()),
    });
    await finalizeInterruptedTurn({
      conversationId: waiting,
      historyId: kept._id,
      turnTaskId: String(new mongoose.Types.ObjectId()),
    });

    expect((await GptHistory.findById(orphan._id).lean())?.pendingAsk).toBeUndefined();
    expect((await GptHistory.findById(kept._id).lean())?.pendingAsk?.toolCallId).toBe("call_kept");
  });

  it("Send now stops the turn its prompt queued behind, even when the turn it first saw ended meanwhile (D6)", async () => {
    // Every model call holds until the test releases it, or until its turn is aborted.
    const holds: Array<{
      arrived: ReturnType<typeof deferred>;
      release: ReturnType<typeof deferred>;
    }> = [];
    const model = createScriptedModel({steps: []});
    model.doStream.mockImplementation((async (options: ModelCallOptions) => {
      const hold = {arrived: deferred(), release: deferred()};
      holds.push(hold);
      releases.push(hold.release);
      const signal = (options as {abortSignal?: AbortSignal}).abortSignal;
      return {
        stream: new ReadableStream({
          start(controller) {
            hold.arrived.resolve();
            signal?.addEventListener("abort", () => {
              const error = new Error("The operation was aborted");
              error.name = "AbortError";
              controller.error(error);
            });
            void hold.release.promise.then(() => {
              for (const part of textStep("Done")) {
                controller.enqueue(part);
              }
              controller.close();
            });
          },
        }),
      };
    }) as never);
    const harness = await openHarness(model);
    const real = await harness.createConversation({
      agent: CHAT_AGENT,
      userId: new mongoose.Types.ObjectId(),
    });
    const conversationId = real.document._id;
    const turnA = await real.submit({content: "a", requestId: "req-a"});
    await waitUntil(() => holds.length > 0, "turn A streaming");
    await real.send({content: "b", requestId: "req-b", whenBusy: "queue"});
    const activeTurn = async (): Promise<string | undefined> => {
      const doc = await ConversationModel.findById(conversationId).lean();
      return doc?.activeTurnTaskId ? String(doc.activeTurnTaskId) : undefined;
    };
    // Turn A ends, and queued B starts, between Send now's read of the running turn and its queue.
    const conversation = {
      document: real.document,
      send: async (options: Parameters<HarnessConversationHandle["send"]>[0]) => {
        holds[0]?.release.resolve();
        await waitUntil(async () => {
          const active = await activeTurn();
          return active !== undefined && active !== String(turnA._id) && holds.length >= 2;
        }, "turn B running");
        return real.send(options);
      },
      submit: (options: Parameters<HarnessConversationHandle["submit"]>[0]) => real.submit(options),
    } as unknown as HarnessConversationHandle;
    const stopped: string[] = [];

    await submitOrQueue({
      conversation,
      isClosed: () => stopped.length > 0,
      stopRunningTurn: async (running) => {
        stopped.push(running);
      },
      submit: {content: "c", requestId: "req-c"},
    });

    const turnB = await activeTurn();
    expect(turnB).toBeDefined();
    expect(turnB).not.toBe(String(turnA._id));
    expect(stopped).toEqual([turnB as string]);
  });

  it("queues a prompt and returns the turn it started once the message is linked to a turn", async () => {
    const conversationId = new mongoose.Types.ObjectId();
    const requestId = "req-queued";
    const conversation = {
      document: {_id: conversationId},
      send: async () => ({}),
      submit: async () => {
        throw new APIError({
          code: HARNESS_ERRORS.conversationBusy.code,
          status: 409,
          title: "busy",
        });
      },
    } as unknown as HarnessConversationHandle;
    await ConversationModel.collection.insertOne({
      _id: conversationId,
      deleted: false,
      queued: [{content: "hi", requestId, whenBusy: "queue"}],
    });
    const waiting = submitOrQueue({
      conversation,
      isClosed: () => false,
      submit: {content: "hi", requestId} as never,
    });
    await pause(50);
    // The start saves the message and removes the queue entry.
    await MessageModel.create({
      conversationId,
      parts: [{text: "hi", type: "text"}],
      requestId,
      role: "user",
      seq: 1,
      turnTaskId: new mongoose.Types.ObjectId(),
    });
    await ConversationModel.collection.updateOne({_id: conversationId}, {$set: {queued: []}});

    expect(await waiting).toMatch(/^[0-9a-f]{24}$/);
  });

  it("returns undefined when the client left before the queued prompt started", async () => {
    const conversation = {
      document: {_id: new mongoose.Types.ObjectId()},
      send: async () => ({}),
      submit: async () => {
        throw new APIError({
          code: HARNESS_ERRORS.conversationBusy.code,
          status: 409,
          title: "busy",
        });
      },
    } as unknown as HarnessConversationHandle;
    await ConversationModel.collection.insertOne({
      _id: conversation.document._id,
      deleted: false,
      queued: [{content: "hi", requestId: "req-gone", whenBusy: "queue"}],
    });
    let polls = 0;

    const turn = await submitOrQueue({
      conversation,
      isClosed: () => {
        polls += 1;
        return polls > 1;
      },
      submit: {content: "hi", requestId: "req-gone"} as never,
    });

    expect(turn).toBeUndefined();
  });
});
