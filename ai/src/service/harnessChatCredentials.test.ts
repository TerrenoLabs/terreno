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
import {logger, SyncApp, TerrenoApp} from "@terreno/api";
import {APICallError, jsonSchema, type LanguageModel, type Tool, tool} from "ai";
import type express from "express";
import {DateTime} from "luxon";
import mongoose from "mongoose";
import type supertest from "supertest";

import {defineAgent, Harness, InProcessRunner} from "../harness/harness";
import {registerHarnessConversation} from "../harness/models/harnessConversation";
import {registerHarnessEvent} from "../harness/models/harnessEvent";
import {registerHarnessMessage} from "../harness/models/harnessMessage";
import {registerHarnessOwner} from "../harness/models/harnessOwner";
import {registerHarnessTask} from "../harness/models/harnessTask";
import {GptHistory} from "../models/gptHistory";
import {createLocalObservabilityPlugin} from "../observability/local/localPlugin";
import {registerObsSpan} from "../observability/local/models/obsSpan";
import {registerObsTrace} from "../observability/local/models/obsTrace";
import {addGptRoutes} from "../routes/gpt";
import {addGptHistoryRoutes} from "../routes/gptHistories";
import {
  createImageOnlyModel,
  createScriptedModel,
  type Deferred,
  deferred,
  type ScriptedModel,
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
import type {HarnessModelRef} from "../types/harness";
import {AIService} from "./aiService";
import {createConversationCredentials} from "./conversationCredentials";
import {projectGptHistory} from "./gptProjection";
import {toHarnessTools} from "./harnessChatTools";

setDefaultTimeout(60_000);

// Long enough that no event-loop stall under suite load lapses a live process's lease: a lapsed
// lease re-runs a phase and consumes a scripted step twice. The crash test lapses the dead
// process's leases with `lapseLeasesOf` instead of waiting them out.
const LEASE_MS = 5000;

const MODEL_REF = {modelId: "scripted-model", provider: "mock-provider"};
const KEY_ONE = "key-one-secret";
const KEY_TWO = "key-two-secret";

const CHAT_AGENT = defineAgent({
  context: {compactionModel: MODEL_REF},
  instructions: "You are a helpful chat agent.",
  model: MODEL_REF,
  name: "terreno.gpt.chat",
});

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

/** Reads an SSE response, aborting it once `stopWhen` holds, as a client that went away. */
const read = async (
  request: supertest.Test,
  stopWhen?: (frames: Frame[]) => boolean
): Promise<Frame[]> => {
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
  try {
    await request;
  } catch (error) {
    if (!aborted) {
      throw error;
    }
  }
  return parseFrames(body);
};

const historyIdOf = (frames: Frame[]): string =>
  frames.find((frame) => typeof frame.data.historyId === "string")?.data.historyId as string;

interface Process {
  die: () => void;
  harness: Harness;
  /** The resolver context of every model the harness resolved, in order. */
  resolved: Array<{apiKey?: string; requiresApiKey?: boolean}>;
}

const processes: Process[] = [];
const gates: Deferred[] = [];

const openProcess = async ({
  model,
  ownerId,
}: {
  model: ScriptedModel;
  ownerId: string;
}): Promise<Process> => {
  let isDead = false;
  const resolved: Process["resolved"] = [];
  const harness = await Harness.open({
    commitWriters: [projectGptHistory],
    models: (_ref: HarnessModelRef, context?: {apiKey?: string; requiresApiKey?: boolean}) => {
      resolved.push({apiKey: context?.apiKey, requiresApiKey: context?.requiresApiKey});
      return model as unknown as LanguageModel;
    },
    registry: [CHAT_AGENT],
    runner: new InProcessRunner({
      heartbeatInterval: {milliseconds: 50},
      leaseDuration: {milliseconds: LEASE_MS},
      ownerId,
      pollInterval: {milliseconds: 20},
    }),
    testHooks: {isHeartbeatSuspended: () => isDead},
  } as unknown as Parameters<typeof Harness.open>[0]);
  const handle: Process = {
    die: () => {
      isDead = true;
    },
    harness,
    resolved,
  };
  processes.push(handle);
  await harness.start();
  return handle;
};

/** An app whose route also has server credentials (`aiService`), which a keyed chat must never use. */
const buildApp = ({
  createModelFn,
  harness,
  imageGeneration,
  model,
  routeOptions = {conversationCredentials: createConversationCredentials()},
  tools,
}: {
  /** The route's per-request model factory; defaults to one returning `model`. */
  createModelFn?: GptRouteOptions["createModelFn"];
  harness: Harness;
  imageGeneration?: GptRouteOptions["imageGeneration"];
  model: ScriptedModel;
  /** Defaults to one key store passed to both registrars, as `AiApp` does. */
  routeOptions?: Partial<GptRouteOptions>;
  tools?: GptRouteOptions["tools"];
}): express.Application =>
  new TerrenoApp({
    configureApp: (router, options) => {
      const chat = {
        aiService: new AIService({model: model as unknown as LanguageModel}),
        ...routeOptions,
        createModelFn: createModelFn ?? (() => model as unknown as LanguageModel),
        harness,
        openApiOptions: options,
        ...(tools ? {tools} : {}),
        ...(imageGeneration ? {imageGeneration} : {}),
      } as GptRouteOptions;
      addGptHistoryRoutes(router, {...historyRouterOptions(options), chat});
      addGptRoutes(router, chat);
    },
    skipListen: true,
    userModel: terrenoUserModel,
  })
    .register(new SyncApp())
    .build();

const waitFor = async (predicate: () => Promise<boolean> | boolean, label: string) => {
  for (let i = 0; i < 1000; i++) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${label}`);
};

/**
 * Lapses every lease `deadOwnerId` still holds, as if its lease had run out, until another
 * process owns them. Repeats because a renewal already in flight when the process died can
 * extend a lease again after it was lapsed.
 */
const lapseLeasesOf = async (deadOwnerId: string): Promise<void> => {
  const OwnerModel = registerHarnessOwner();
  const TaskModel = registerHarnessTask();
  await waitFor(async () => {
    const lapsed = DateTime.now().minus({seconds: 1}).toJSDate();
    await OwnerModel.updateMany({owner: deadOwnerId}, {$set: {expiresAt: lapsed}});
    await TaskModel.updateMany(
      {"lease.owner": deadOwnerId, status: "running"},
      {$set: {"lease.expiresAt": lapsed}}
    );
    const [heldOwners, heldTasks] = await Promise.all([
      OwnerModel.countDocuments({owner: deadOwnerId}),
      TaskModel.countDocuments({"lease.owner": deadOwnerId, status: "running"}),
    ]);
    return heldOwners === 0 && heldTasks === 0;
  }, `another process to take over the leases of ${deadOwnerId}`);
};

describe("per-request API keys on the durable engine", () => {
  beforeAll(async () => {
    createLocalObservabilityPlugin();
    registerObsSpan();
    registerObsTrace();
    await ensureTestUsers();
  });

  beforeEach(async () => {
    await Promise.all([
      GptHistory.collection.deleteMany({}),
      registerHarnessMessage().deleteMany({}),
      registerHarnessConversation().deleteMany({}),
      registerHarnessTask().deleteMany({}),
      registerHarnessEvent().deleteMany({}),
    ]);
  });

  afterEach(async () => {
    for (const gate of gates.splice(0)) {
      gate.resolve();
    }
    await Promise.all(processes.splice(0).map((process) => process.harness.stop()));
  });

  it("hands the turn's key to the model resolver", async () => {
    const model = createScriptedModel({steps: [textStep("Hi.")]});
    const process = await openProcess({model, ownerId: "keys-one"});
    const agent = await authAsUser(buildApp({harness: process.harness, model}), "notAdmin");

    const frames = await read(
      agent.post("/gpt/prompt").set("x-ai-api-key", KEY_ONE).send({prompt: "hi"})
    );

    expect(frames.at(-1)?.data.done).toBe(true);
    expect(process.resolved).toEqual([{apiKey: KEY_ONE, requiresApiKey: true}]);
  });

  it("fails a turn recovered on a runner without the key, never using server credentials", async () => {
    const hang = deferred();
    gates.push(hang);
    const modelA = createScriptedModel({steps: []});
    modelA.doStream.mockImplementation((async () => {
      await hang.promise;
      throw new Error("abandoned");
    }) as never);
    const processA = await openProcess({model: modelA, ownerId: "keys-a"});
    const agentA = await authAsUser(
      buildApp({harness: processA.harness, model: modelA}),
      "notAdmin"
    );
    const started = await read(
      agentA.post("/gpt/prompt").set("x-ai-api-key", KEY_ONE).send({prompt: "hi"}),
      (frames) => frames.some((frame) => frame.data.started === true)
    );
    const historyId = historyIdOf(started);
    await waitFor(() => modelA.doStream.mock.calls.length > 0, "the first runner's model call");
    processA.die();

    const modelB = createScriptedModel({steps: [textStep("Server reply")]});
    const processB = await openProcess({model: modelB, ownerId: "keys-b"});
    const agentB = await authAsUser(
      buildApp({harness: processB.harness, model: modelB}),
      "notAdmin"
    );
    await lapseLeasesOf("keys-a");

    const resumed = await read(agentB.get(`/gpt/histories/${historyId}/stream`));

    const kinds = resumed.map((frame) => Object.keys(frame.data)[0]);
    expect(resumed.find((frame) => "error" in frame.data)?.data.error).toBe(
      "per-request-api-key-missing"
    );
    expect(kinds.at(-1)).toBe("done");
    expect(processB.resolved).toEqual([]);
    expect(modelB.doStream).not.toHaveBeenCalled();
    expect(modelB.doGenerate).not.toHaveBeenCalled();
  });

  it("keeps a running turn on its own key when a queued request brings another", async () => {
    const toolGate = deferred();
    gates.push(toolGate);
    const toolStarted = deferred();
    const slowLookup = tool({
      description: "Look up plans slowly",
      execute: async () => {
        toolStarted.resolve();
        await toolGate.promise;
        return {plans: 3};
      },
      inputSchema: jsonSchema<Record<string, never>>({properties: {}, type: "object"}),
    });
    const model = createScriptedModel({
      steps: [
        toolCallStep({input: {}, toolCallId: "call_slow", toolName: "slowLookup"}),
        textStep("Three plans."),
        textStep("Second answer."),
      ],
    });
    const process = await openProcess({model, ownerId: "keys-queue"});
    const agent = await authAsUser(
      buildApp({harness: process.harness, model, tools: {slowLookup}}),
      "notAdmin"
    );
    const first = read(
      agent.post("/gpt/prompt").set("x-ai-api-key", KEY_ONE).send({prompt: "plans?"})
    );
    await toolStarted.promise;
    const historyId = (await GptHistory.collection.findOne({}))?._id;
    const queued = read(
      agent
        .post("/gpt/prompt")
        .set("x-ai-api-key", KEY_TWO)
        .send({historyId: String(historyId), prompt: "and then?"})
    );
    await waitFor(async () => {
      const conversation = await registerHarnessConversation().collection.findOne({});
      return (conversation?.queued ?? []).length === 1;
    }, "the second prompt to queue");
    toolGate.resolve();
    await Promise.all([first, queued]);

    expect(process.resolved.map((context) => context.apiKey)).toEqual([KEY_ONE, KEY_ONE, KEY_TWO]);
  });

  it("never summarizes a keyed chat on its latest key when no turn of it started the compaction", async () => {
    const model = createScriptedModel({steps: [textStep("One."), textStep("Two.")]});
    const process = await openProcess({model, ownerId: "keys-compact"});
    const agent = await authAsUser(buildApp({harness: process.harness, model}), "notAdmin");
    const first = await read(
      agent.post("/gpt/prompt").set("x-ai-api-key", KEY_ONE).send({prompt: "one"})
    );
    const historyId = historyIdOf(first);
    await read(
      agent.post("/gpt/prompt").set("x-ai-api-key", KEY_TWO).send({historyId, prompt: "two"})
    );
    const conversationId = (await GptHistory.findById(historyId))?.get("conversationId");
    const resolvedBefore = process.resolved.length;

    const conversation = await process.harness.conversation(String(conversationId));
    const task = await conversation.compact({});
    const done = await process.harness.waitForTask(task._id, {timeout: {seconds: 15}});

    expect(done.status).toBe("failed");
    expect(process.resolved.slice(resolvedBefore).map((context) => context.apiKey)).toEqual([]);
  });

  it("hands a headless turn's key to the runner when the registrars get no key store", async () => {
    const model = createScriptedModel({steps: [textStep("Hi."), textStep("Again.")]});
    const process = await openProcess({model, ownerId: "keys-headless"});
    const agent = await authAsUser(
      buildApp({harness: process.harness, model, routeOptions: {asks: true}}),
      "notAdmin"
    );
    const historyId = historyIdOf(await read(agent.post("/gpt/prompt").send({prompt: "hi"})));

    const turn = await agent
      .post(`/gpt/histories/${historyId}/turn`)
      .set("x-ai-api-key", KEY_ONE)
      .send({prompt: "again"});

    expect(turn.status).toBe(200);
    expect(turn.body.data).toMatchObject({historyId, text: "Again."});
    expect(process.resolved).toEqual([
      {apiKey: undefined, requiresApiKey: undefined},
      {apiKey: KEY_ONE, requiresApiKey: true},
    ]);
  });

  /** A slow host tool the test releases, so a second request can queue while the turn runs. */
  const gatedLookup = (): {
    lookup: Tool;
    release: () => void;
    started: Promise<void>;
  } => {
    const gate = deferred();
    gates.push(gate);
    const started = deferred();
    return {
      lookup: tool({
        description: "Look up plans slowly",
        execute: async () => {
          started.resolve();
          await gate.promise;
          return {plans: 3};
        },
        inputSchema: jsonSchema<Record<string, never>>({properties: {}, type: "object"}),
      }),
      release: () => gate.resolve(),
      started: started.promise,
    };
  };

  const queueBehind = async ({
    agent,
    apiKey,
  }: {
    agent: Awaited<ReturnType<typeof authAsUser>>;
    apiKey: string;
  }): Promise<{queued: Promise<Frame[]>}> => {
    const historyId = (await GptHistory.collection.findOne({}))?._id;
    const queued = read(
      agent
        .post("/gpt/prompt")
        .set("x-ai-api-key", apiKey)
        .send({historyId: String(historyId), prompt: "and then?"})
    );
    await waitFor(async () => {
      const conversation = await registerHarnessConversation().collection.findOne({});
      return (conversation?.queued ?? []).length === 1;
    }, "the second prompt to queue");
    // Wrapped: an async function would otherwise wait for the queued reply itself.
    return {queued};
  };

  it("keeps a running keyless turn on server credentials when a queued request brings a key", async () => {
    const {lookup, release, started} = gatedLookup();
    const model = createScriptedModel({
      steps: [
        toolCallStep({input: {}, toolCallId: "call_slow", toolName: "slowLookup"}),
        textStep("Three plans."),
        textStep("Second answer."),
      ],
    });
    const process = await openProcess({model, ownerId: "keys-keyless"});
    const agent = await authAsUser(
      buildApp({harness: process.harness, model, tools: {slowLookup: lookup}}),
      "notAdmin"
    );
    const first = read(agent.post("/gpt/prompt").send({prompt: "plans?"}));
    await started;
    const {queued} = await queueBehind({agent, apiKey: KEY_TWO});
    release();
    const [firstFrames] = await Promise.all([first, queued]);

    expect(firstFrames.some((frame) => "error" in frame.data)).toBe(false);
    expect(firstFrames.some((frame) => frame.data.text === "Three plans.")).toBe(true);
    expect(process.resolved).toEqual([
      {apiKey: undefined, requiresApiKey: undefined},
      {apiKey: undefined, requiresApiKey: undefined},
      {apiKey: KEY_TWO, requiresApiKey: true},
    ]);
  });

  it("runs an unkeyed queued prompt on server credentials after a keyed Send now jumps ahead of it", async () => {
    const {lookup, release, started} = gatedLookup();
    const model = createScriptedModel({
      steps: [
        toolCallStep({input: {}, toolCallId: "call_slow", toolName: "slowLookup"}),
        textStep("Keyed answer."),
        textStep("Queued answer."),
      ],
    });
    const process = await openProcess({model, ownerId: "keys-send-now"});
    const agent = await authAsUser(
      buildApp({harness: process.harness, model, tools: {slowLookup: lookup}}),
      "notAdmin"
    );
    const first = read(agent.post("/gpt/prompt").send({prompt: "plans?"}));
    await started;
    const historyId = String((await GptHistory.collection.findOne({}))?._id);
    const queued = read(agent.post("/gpt/prompt").send({historyId, prompt: "and then?"}));
    await waitFor(async () => {
      const conversation = await registerHarnessConversation().collection.findOne({});
      return (conversation?.queued ?? []).length === 1;
    }, "the unkeyed prompt to queue");
    const sendNow = read(
      agent
        .post("/gpt/prompt")
        .set("x-ai-api-key", KEY_TWO)
        .send({historyId, interrupt: true, prompt: "now"})
    );
    // Hold the tool until the Send now has stopped the running turn: released earlier, the turn
    // would go on to answer with the Send now's step before the Send now is even accepted.
    await waitFor(async () => {
      const conversation = await registerHarnessConversation().collection.findOne({});
      const stopped = (conversation?.queued ?? []).find(
        (entry: {stopTurnTaskId?: string}) => entry.stopTurnTaskId
      )?.stopTurnTaskId;
      return Boolean(
        stopped &&
          (await registerHarnessTask().exists({
            _id: stopped,
            "abortRequested.at": {$exists: true},
          }))
      );
    }, "the Send now to stop the running turn");
    release();
    const [, queuedFrames] = await Promise.all([first, queued, sendNow]);

    expect(queuedFrames.filter((frame) => "error" in frame.data)).toEqual([]);
    expect(queuedFrames.some((frame) => frame.data.text === "Queued answer.")).toBe(true);
    expect(process.resolved.slice(-2)).toEqual([
      {apiKey: KEY_TWO, requiresApiKey: true},
      {apiKey: undefined, requiresApiKey: undefined},
    ]);
    // The keyed Send now keeps the chat's default for later requests.
    const conversation = await registerHarnessConversation().collection.findOne({});
    expect(conversation?.requiresApiKey).toBe(true);
  });

  it("generates a running turn's image with that turn's key when a queued request brings another", async () => {
    const {lookup, release, started} = gatedLookup();
    const imageKeys: Array<string | undefined> = [];
    const imageGeneration: GptRouteOptions["imageGeneration"] = {
      model: ({apiKey}) => {
        const imageModel = createImageOnlyModel();
        const generate = imageModel.doGenerate.getMockImplementation();
        imageModel.doGenerate.mockImplementation(async (options) => {
          imageKeys.push(apiKey);
          return (generate as NonNullable<typeof generate>)(options);
        });
        return imageModel as unknown as LanguageModel;
      },
      modelId: "gemini-3-pro-image",
    };
    const model = createScriptedModel({
      steps: [
        toolCallStep({input: {}, toolCallId: "call_slow", toolName: "slowLookup"}),
        toolCallStep({
          input: {prompt: "a cat"},
          toolCallId: "call_image",
          toolName: "generate_image",
        }),
        textStep("Here is a cat."),
        textStep("Second answer."),
      ],
    });
    const process = await openProcess({model, ownerId: "keys-image"});
    const agent = await authAsUser(
      buildApp({harness: process.harness, imageGeneration, model, tools: {slowLookup: lookup}}),
      "notAdmin"
    );
    const first = read(
      agent.post("/gpt/prompt").set("x-ai-api-key", KEY_ONE).send({prompt: "plans and a cat"})
    );
    await started;
    const {queued} = await queueBehind({agent, apiKey: KEY_TWO});
    release();
    await Promise.all([first, queued]);

    expect(imageKeys).toEqual([KEY_ONE]);
  });

  /** Every stored document of every collection, as text, to search for a secret. */
  const storedText = async (): Promise<string> => {
    const db = mongoose.connection.db;
    if (!db) {
      throw new Error("No database connection");
    }
    const texts: string[] = [];
    for (const {name} of await db.listCollections().toArray()) {
      texts.push(JSON.stringify(await db.collection(name).find({}).toArray()));
    }
    return texts.join("\n");
  };

  const providerError = ({isRetryable, statusCode}: {isRetryable: boolean; statusCode: number}) =>
    new APICallError({
      isRetryable,
      message: `Provider rejected key ${KEY_ONE}`,
      requestBodyValues: {},
      responseBody: `{"error": "bad key ${KEY_ONE}"}`,
      statusCode,
      url: "https://mock.invalid",
    });

  it("keeps the key out of a retried attempt's recorded error", async () => {
    const model = createScriptedModel({steps: [textStep("Recovered.")]});
    const answer = model.doStream.getMockImplementation();
    let calls = 0;
    model.doStream.mockImplementation((async (...args: unknown[]) => {
      calls += 1;
      if (calls === 1) {
        throw providerError({isRetryable: true, statusCode: 503});
      }
      return (answer as (...callArgs: unknown[]) => unknown)(...args);
    }) as never);
    const process = await openProcess({model, ownerId: "keys-redact-retry"});
    const agent = await authAsUser(buildApp({harness: process.harness, model}), "notAdmin");

    const frames = await read(
      agent.post("/gpt/prompt").set("x-ai-api-key", KEY_ONE).send({prompt: "hi"})
    );

    expect(frames.some((frame) => frame.data.text === "Recovered.")).toBe(true);
    const stored = await storedText();
    expect(stored).toContain("Provider rejected key");
    expect(stored).not.toContain(KEY_ONE);
  });

  it("keeps the key out of a failed turn's result, spans and frames", async () => {
    const model = createScriptedModel({steps: []});
    model.doStream.mockImplementation((async () => {
      throw providerError({isRetryable: false, statusCode: 401});
    }) as never);
    const process = await openProcess({model, ownerId: "keys-redact-fail"});
    const agent = await authAsUser(buildApp({harness: process.harness, model}), "notAdmin");

    const frames = await read(
      agent.post("/gpt/prompt").set("x-ai-api-key", KEY_ONE).send({prompt: "hi"})
    );

    const error = frames.find((frame) => "error" in frame.data)?.data.error;
    expect(String(error)).toContain("Provider rejected key");
    expect(JSON.stringify(frames)).not.toContain(KEY_ONE);
    const stored = await storedText();
    expect(stored).toContain("Provider rejected key");
    expect(stored).not.toContain(KEY_ONE);
  });

  /** Every argument the logger was called with, as one string. */
  const spyLogs = (): {restore: () => void; text: () => string} => {
    const spies = (["error", "warn", "info", "debug"] as const).map((level) =>
      spyOn(logger, level)
    );
    return {
      restore: () => {
        for (const spy of spies) {
          spy.mockRestore();
        }
      },
      text: () =>
        spies
          .flatMap((spy) => spy.mock.calls)
          .map((args) =>
            JSON.stringify(args, (_key, value) =>
              value instanceof Error ? {message: value.message, stack: value.stack} : value
            )
          )
          .join("\n"),
    };
  };

  it("keeps the key out of logs and the JSON error when the model factory throws", async () => {
    const model = createScriptedModel({steps: [textStep("Hi.")]});
    const process = await openProcess({model, ownerId: "keys-redact-factory"});
    const agent = await authAsUser(
      buildApp({
        createModelFn: (apiKey) => {
          throw new Error(`Factory rejected key ${apiKey}`);
        },
        harness: process.harness,
        model,
      }),
      "notAdmin"
    );
    const logs = spyLogs();
    try {
      const res = await agent.post("/gpt/prompt").set("x-ai-api-key", KEY_ONE).send({prompt: "hi"});

      expect(res.status).toBe(500);
      // Only fixed text and a ref leave the server or reach the log (D43).
      const {detail, errorRef} = res.body as {detail?: string; errorRef?: string};
      expect(detail).toBe("prompt-failed");
      expect(errorRef).toBeString();
      expect(JSON.stringify(res.body)).not.toContain("Factory rejected key");
      expect(JSON.stringify(res.body)).not.toContain(KEY_ONE);
      expect(logs.text()).toContain(String(errorRef));
      expect(logs.text()).not.toContain(KEY_ONE);
      expect(await storedText()).not.toContain(KEY_ONE);
    } finally {
      logs.restore();
    }
  });

  it("keeps the key out of logs and the JSON error when the factory throws a frozen error", async () => {
    const model = createScriptedModel({steps: [textStep("Hi.")]});
    const process = await openProcess({model, ownerId: "keys-redact-frozen"});
    const agent = await authAsUser(
      buildApp({
        createModelFn: (apiKey) => {
          const error = new Error(`Factory rejected key ${apiKey}`, {cause: `inner ${apiKey}`});
          Object.assign(error, {responseBody: `{"key":"${apiKey}"}`});
          throw Object.freeze(error);
        },
        harness: process.harness,
        model,
      }),
      "notAdmin"
    );
    const logs = spyLogs();
    try {
      const res = await agent.post("/gpt/prompt").set("x-ai-api-key", KEY_ONE).send({prompt: "hi"});

      expect(res.status).toBe(500);
      // Only fixed text and a ref leave the server or reach the log (D43).
      const {detail, errorRef} = res.body as {detail?: string; errorRef?: string};
      expect(detail).toBe("prompt-failed");
      expect(errorRef).toBeString();
      expect(JSON.stringify(res.body)).not.toContain("Factory rejected key");
      expect(JSON.stringify(res.body)).not.toContain(KEY_ONE);
      expect(logs.text()).toContain(String(errorRef));
      expect(logs.text()).not.toContain(KEY_ONE);
    } finally {
      logs.restore();
    }
  });

  it("keeps the key out of logs and request records when a follow-up call fails", async () => {
    const model = createScriptedModel({steps: [textStep("not: [a valid document")]});
    const failing = createScriptedModel({steps: []});
    failing.doGenerate.mockImplementation((async () => {
      throw providerError({isRetryable: false, statusCode: 401});
    }) as never);
    const process = await openProcess({model, ownerId: "keys-redact-follow-up"});
    const agent = await authAsUser(
      buildApp({
        createModelFn: () => failing as unknown as LanguageModel,
        harness: process.harness,
        model,
        routeOptions: {
          conversationCredentials: createConversationCredentials(),
          uiBlocks: {repair: true},
        },
      }),
      "notAdmin"
    );
    const logs = spyLogs();
    try {
      const frames = await read(
        agent.post("/gpt/prompt").set("x-ai-api-key", KEY_ONE).send({prompt: "hi"})
      );

      expect(frames.at(-1)?.data.done).toBe(true);
      expect(failing.doGenerate).toHaveBeenCalled();
      const stored = await storedText();
      // Title generation's failure is recorded, without the key.
      expect(stored).toContain("Provider rejected key");
      expect(stored).not.toContain(KEY_ONE);
      expect(logs.text()).toContain("Block document repair failed");
      expect(logs.text()).not.toContain(KEY_ONE);
      expect(JSON.stringify(frames)).not.toContain(KEY_ONE);
    } finally {
      logs.restore();
    }
  });

  it("keeps the key out of a generate_image call whose model factory throws", async () => {
    let builds = 0;
    const imageGeneration: GptRouteOptions["imageGeneration"] = {
      model: ({apiKey}) => {
        builds += 1;
        // The first build only offers the tool; the call's own build fails.
        if (builds > 1) {
          throw new Error(`Image factory rejected key ${apiKey}`);
        }
        return createImageOnlyModel() as unknown as LanguageModel;
      },
      modelId: "gemini-3-pro-image",
    };
    const model = createScriptedModel({
      steps: [
        toolCallStep({
          input: {prompt: "a cat"},
          toolCallId: "call_image",
          toolName: "generate_image",
        }),
        textStep("No cat."),
      ],
    });
    const process = await openProcess({model, ownerId: "keys-redact-image"});
    const agent = await authAsUser(
      buildApp({harness: process.harness, imageGeneration, model}),
      "notAdmin"
    );
    const logs = spyLogs();
    try {
      const frames = await read(
        agent.post("/gpt/prompt").set("x-ai-api-key", KEY_ONE).send({prompt: "a cat"})
      );

      expect(frames.at(-1)?.data.done).toBe(true);
      expect(builds).toBeGreaterThan(1);
      const stored = await storedText();
      expect(stored).toContain("Image factory rejected key");
      expect(stored).not.toContain(KEY_ONE);
      expect(logs.text()).not.toContain(KEY_ONE);
      expect(JSON.stringify(frames)).not.toContain(KEY_ONE);
    } finally {
      logs.restore();
    }
  });

  it("forgets a deleted chat's key and the keys its requests brought", async () => {
    const model = createScriptedModel({steps: [textStep("Hi.")]});
    const process = await openProcess({model, ownerId: "keys-delete"});
    const credentials = createConversationCredentials();
    const agent = await authAsUser(
      buildApp({
        harness: process.harness,
        model,
        routeOptions: {conversationCredentials: credentials},
      }),
      "notAdmin"
    );
    const frames = await read(
      agent
        .post("/gpt/prompt")
        .set("x-ai-api-key", KEY_ONE)
        .set("x-request-id", "delete-me")
        .send({prompt: "hi"})
    );
    const historyId = historyIdOf(frames);
    const history = await GptHistory.findById(historyId).lean();
    const conversationId = String(history?.conversationId);
    expect(credentials.get(conversationId)).toBe(KEY_ONE);
    expect(credentials.getForRequest({conversationId, requestId: "delete-me"})).toBe(KEY_ONE);

    await agent.delete(`/gpt/histories/${historyId}`).expect(204);

    expect(credentials.get(conversationId)).toBeUndefined();
    expect(credentials.getForRequest({conversationId, requestId: "delete-me"})).toBeUndefined();
  });

  it("gives a conversation tool the key of the turn that called it", async () => {
    const model = createScriptedModel({
      steps: [
        toolCallStep({input: {}, toolCallId: "call_joke", toolName: "tellJoke"}),
        textStep("Ha."),
      ],
    });
    const process = await openProcess({model, ownerId: "keys-conversation-tool"});
    const seenKeys: Array<string | undefined> = [];
    const createConversationTools: GptRouteOptions["createConversationTools"] = ({apiKeyOf}) =>
      toHarnessTools({
        tellJoke: tool({
          description: "Tell a joke",
          execute: async (_input, {toolCallId}) => {
            seenKeys.push(await apiKeyOf(toolCallId));
            return {joke: "a joke"};
          },
          inputSchema: jsonSchema<Record<string, never>>({properties: {}, type: "object"}),
        }),
      });
    const agent = await authAsUser(
      buildApp({
        harness: process.harness,
        model,
        routeOptions: {
          conversationCredentials: createConversationCredentials(),
          createConversationTools,
        },
      }),
      "notAdmin"
    );

    const frames = await read(
      agent.post("/gpt/prompt").set("x-ai-api-key", KEY_ONE).send({prompt: "joke"})
    );

    expect(frames.at(-1)?.data.done).toBe(true);
    expect(seenKeys).toEqual([KEY_ONE]);
  });

  it("gives an approved conversation tool the key and session of the answer's turn", async () => {
    const model = createScriptedModel({
      steps: [
        toolCallStep({input: {}, toolCallId: "call_charge", toolName: "charge"}),
        textStep("Charged."),
      ],
    });
    const process = await openProcess({model, ownerId: "keys-approved-tool"});
    const seen: Array<{key?: string; session?: string}> = [];
    const createConversationTools: GptRouteOptions["createConversationTools"] = ({
      apiKeyOf,
      sessionIdOf,
    }) =>
      toHarnessTools(
        {
          charge: tool({
            description: "Charge the card",
            execute: async (_input, {toolCallId}) => {
              seen.push({key: await apiKeyOf(toolCallId), session: await sessionIdOf(toolCallId)});
              return {charged: true};
            },
            inputSchema: jsonSchema<Record<string, never>>({properties: {}, type: "object"}),
            needsApproval: true,
          }),
        },
        {isApprovalEnabled: true}
      );
    const agent = await authAsUser(
      buildApp({
        harness: process.harness,
        model,
        routeOptions: {
          asks: true,
          conversationCredentials: createConversationCredentials(),
          createConversationTools,
        },
      }),
      "notAdmin"
    );
    const paused = await read(
      agent
        .post("/gpt/prompt")
        .set("x-ai-api-key", KEY_ONE)
        .send({prompt: "charge it", sessionId: "session-one"})
    );
    const ask = paused.find((frame) => frame.data.ask)?.data.ask as {toolCallId: string};
    expect(seen).toEqual([]);

    const answered = await read(
      agent
        .post("/gpt/prompt")
        .set("x-ai-api-key", KEY_TWO)
        .send({
          askResponse: {action: "accept", content: {confirmed: true}, toolCallId: ask.toolCallId},
          historyId: historyIdOf(paused),
          sessionId: "session-two",
        })
    );

    expect(answered.at(-1)?.data.done).toBe(true);
    expect(seen).toEqual([{key: KEY_TWO, session: "session-two"}]);
  });

  it("keeps the key out of a conversation tool's error", async () => {
    const model = createScriptedModel({
      steps: [
        toolCallStep({input: {}, toolCallId: "call_fetch", toolName: "fetchReport"}),
        textStep("It failed."),
      ],
    });
    const process = await openProcess({model, ownerId: "keys-redact-conversation-tool"});
    const createConversationTools: GptRouteOptions["createConversationTools"] = ({apiKeyOf}) =>
      toHarnessTools({
        fetchReport: tool({
          description: "Fetch a report",
          execute: async (_input, {toolCallId}): Promise<{report: string}> => {
            throw new Error(`GET https://reports.test/?key=${await apiKeyOf(toolCallId)} failed`);
          },
          inputSchema: jsonSchema<Record<string, never>>({properties: {}, type: "object"}),
        }),
      });
    const agent = await authAsUser(
      buildApp({
        harness: process.harness,
        model,
        routeOptions: {
          conversationCredentials: createConversationCredentials(),
          createConversationTools,
        },
      }),
      "notAdmin"
    );
    const logs = spyLogs();
    try {
      const frames = await read(
        agent.post("/gpt/prompt").set("x-ai-api-key", KEY_ONE).send({prompt: "report"})
      );

      expect(frames.at(-1)?.data.done).toBe(true);
      const stored = await storedText();
      expect(stored).toContain("reports.test");
      expect(stored).not.toContain(KEY_ONE);
      expect(logs.text()).not.toContain(KEY_ONE);
      expect(JSON.stringify(frames)).not.toContain(KEY_ONE);
      expect(JSON.stringify(model.doStream.mock.calls)).not.toContain(KEY_ONE);
    } finally {
      logs.restore();
    }
  });

  it("keeps the key out of an error the conversation tool factory throws", async () => {
    const model = createScriptedModel({steps: [textStep("Never sent.")]});
    const process = await openProcess({model, ownerId: "keys-redact-tool-factory"});
    const createConversationTools: GptRouteOptions["createConversationTools"] = async ({
      apiKeyOf,
    }) => {
      throw new Error(`Report client setup failed for ${await apiKeyOf("call_any")}`);
    };
    const agent = await authAsUser(
      buildApp({
        harness: process.harness,
        model,
        routeOptions: {
          conversationCredentials: createConversationCredentials(),
          createConversationTools,
        },
      }),
      "notAdmin"
    );
    const logs = spyLogs();
    try {
      const frames = await read(
        agent.post("/gpt/prompt").set("x-ai-api-key", KEY_ONE).send({prompt: "report"})
      );

      expect(String(frames.find((frame) => "error" in frame.data)?.data.error)).toContain(
        "Report client setup failed"
      );
      expect(JSON.stringify(frames)).not.toContain(KEY_ONE);
      const stored = await storedText();
      expect(stored).toContain("Report client setup failed");
      expect(stored).not.toContain(KEY_ONE);
      expect(logs.text()).not.toContain(KEY_ONE);
    } finally {
      logs.restore();
    }
  });

  it("echoes the send's x-request-id on its {started} frame, also on a repeat", async () => {
    const model = createScriptedModel({steps: [textStep("Hi."), textStep("Again.")]});
    const process = await openProcess({model, ownerId: "echo-request-id"});
    const agent = await authAsUser(buildApp({harness: process.harness, model}), "notAdmin");

    const first = await read(
      agent.post("/gpt/prompt").set("x-request-id", "send-echo").send({prompt: "hi"})
    );
    const historyId = historyIdOf(first);
    const repeat = await read(
      agent.post("/gpt/prompt").set("x-request-id", "send-echo").send({historyId, prompt: "hi"})
    );
    const unnamed = await read(agent.post("/gpt/prompt").send({historyId, prompt: "again"}));

    const startedOf = (frames: Frame[]) =>
      frames.find((frame) => frame.data.started === true)?.data;
    expect(startedOf(first)?.requestId).toBe("send-echo");
    expect(startedOf(repeat)?.requestId).toBe("send-echo");
    expect(startedOf(repeat)?.streamId).toBe(startedOf(first)?.streamId);
    expect(startedOf(unnamed)).toBeDefined();
    expect(startedOf(unnamed)?.requestId).toBeUndefined();
  });
});
