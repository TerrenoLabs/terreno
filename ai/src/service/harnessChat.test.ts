import {afterEach, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout} from "bun:test";
import {SyncApp, TerrenoApp} from "@terreno/api";
import {expectAPIError} from "@terreno/test";
import type {LanguageModel} from "ai";
import type express from "express";
import mongoose from "mongoose";
import supertest from "supertest";

import {defineAgent, Harness, InProcessRunner} from "../harness/harness";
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
  conversationOf,
  createScriptedModel,
  failingTextStep,
  modelCall,
  type ScriptedModel,
  textStep,
  textThenFailureStep,
} from "../tests/chatHarness";
import {
  type AiTestUserDoc,
  authAsUser,
  authAsUserWithCredentials,
  ensureTestUsers,
  historyRouterOptions,
  terrenoUserModel,
} from "../tests/helpers";
import type {GptRouteOptions} from "../types";
import {AIService} from "./aiService";
import {projectGptHistory} from "./gptProjection";

setDefaultTimeout(30_000);

const MODEL_REF = {modelId: "scripted-model", provider: "mock-provider"};
const OTHER_USER = {
  admin: false,
  email: "harness-chat-other@example.com",
  name: "Other",
  password: "password",
};

interface Frame {
  data: Record<string, unknown>;
  id?: string;
}

interface Streamed {
  body: string;
  frames: Frame[];
  status: number;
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

const collect = (
  res: {on: (event: string, handler: (chunk: Buffer) => void) => void},
  callback: (error: Error | null, body: string) => void
): void => {
  let body = "";
  res.on("data", (chunk: Buffer) => {
    body += chunk.toString();
  });
  res.on("end", () => callback(null, body));
};

const post = async (agent: Agent, body: Record<string, unknown>): Promise<Streamed> => {
  const res = await agent
    .post("/gpt/prompt")
    .send(body)
    .buffer(true)
    .parse(collect as never);
  const text = res.body as string;
  const isStream = String(res.headers["content-type"]).includes("text/event-stream");
  return {body: text, frames: isStream ? parseFrames(text) : [], status: res.status};
};

const kinds = (streamed: Streamed): string[] =>
  streamed.frames.map((frame) => Object.keys(frame.data).find((key) => key !== "historyId") ?? "");

const textOf = (streamed: Streamed): string =>
  streamed.frames
    .map((frame) => (typeof frame.data.text === "string" ? frame.data.text : ""))
    .join("");

const frameWith = (streamed: Streamed, key: string): Record<string, unknown> => {
  const found = streamed.frames.find((frame) => key in frame.data);
  if (!found) {
    expect.unreachable(`No ${key} frame in ${streamed.body}`);
  }
  return found.data;
};

// Mongoose debug args carry the transaction `session`, which is cyclic and not part of the write.
const plain = (value: unknown): unknown =>
  JSON.parse(JSON.stringify(value, (key, inner) => (key === "session" ? undefined : inner)));

interface Row {
  rating?: string;
  status?: string;
  text?: string;
  type: string;
}

const rowsOf = async (historyId: string): Promise<Row[]> => {
  const history = await GptHistory.findById(historyId);
  return (plain(history?.prompts ?? []) as Row[]).map(({rating, status, text, type}) => ({
    ...(rating ? {rating} : {}),
    ...(status ? {status} : {}),
    text,
    type,
  }));
};

const CHAT_AGENT = defineAgent({
  context: {compactionModel: MODEL_REF},
  instructions: "You are a helpful chat agent.",
  model: MODEL_REF,
  name: "terreno.gpt.chat",
});

const openHarnesses: Harness[] = [];

const openHarness = async ({
  commitWriters = [projectGptHistory],
  model,
  resolved,
}: {
  commitWriters?: Array<(context: never) => Promise<void>>;
  model: ScriptedModel;
  /** Collects the model id of every model a turn resolves, in order. */
  resolved?: string[];
}): Promise<Harness> => {
  // `commitWriters` is the harness seam this task adds.
  const harness = await Harness.open({
    commitWriters,
    models: (ref: {modelId: string}, context?: {conversationId: string}) => {
      if (ref.modelId.startsWith("unknown-")) {
        throw new Error(`No model ${ref.modelId}`);
      }
      // The route's request-time check names no conversation; only turns are recorded.
      if (context?.conversationId) {
        resolved?.push(ref.modelId);
      }
      return model as unknown as LanguageModel;
    },
    registry: [CHAT_AGENT],
    runner: new InProcessRunner({pollInterval: {milliseconds: 20}}),
  } as unknown as Parameters<typeof Harness.open>[0]);
  openHarnesses.push(harness);
  await harness.start();
  return harness;
};

const buildApp = ({
  createModelFn,
  harness,
  hasCreateModelFn = false,
  isModelAllowed,
  model,
}: {
  createModelFn?: GptRouteOptions["createModelFn"];
  harness?: Harness;
  hasCreateModelFn?: boolean;
  isModelAllowed?: GptRouteOptions["isModelAllowed"];
  model: ScriptedModel;
}): express.Application =>
  new TerrenoApp({
    configureApp: (router, options) => {
      const chat = {
        aiService: new AIService({model: model as unknown as LanguageModel}),
        harness,
        openApiOptions: options,
        ...(hasCreateModelFn ? {createModelFn: () => model as unknown as LanguageModel} : {}),
        ...(createModelFn ? {createModelFn} : {}),
        ...(isModelAllowed ? {isModelAllowed} : {}),
      } as GptRouteOptions;
      addGptHistoryRoutes(router, {...historyRouterOptions(options), chat});
      addGptRoutes(router, chat);
    },
    skipListen: true,
    userModel: terrenoUserModel,
  })
    .register(new SyncApp())
    .build();

const userIdOf = (user: AiTestUserDoc): string =>
  String((user as AiTestUserDoc & {_id: mongoose.Types.ObjectId})._id);

describe("/gpt/prompt on the harness engine (text turn)", () => {
  const MessageModel = registerHarnessMessage();
  const ConversationModel = registerHarnessConversation();
  const TaskModel = registerHarnessTask();
  let ownerId: string;
  let otherId: string;

  beforeAll(async () => {
    createLocalObservabilityPlugin();
    registerObsSpan();
    registerObsTrace();
    const [, notAdmin] = await ensureTestUsers();
    const [other] = await ensureTestUsers([OTHER_USER]);
    ownerId = userIdOf(notAdmin);
    otherId = userIdOf(other);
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
    await Promise.all(openHarnesses.splice(0).map((harness) => harness.stop()));
  });

  it("streams started, text, and done for a new chat and projects two prompts", async () => {
    const model = createScriptedModel({steps: [textStep("Hello from the harness")]});
    const harness = await openHarness({model});
    const agent = await authAsUser(buildApp({harness, model}), "notAdmin");

    const streamed = await post(agent, {prompt: "hi"});

    expect(streamed.status).toBe(200);
    const sequence = kinds(streamed);
    expect(sequence[0]).toBe("started");
    expect(sequence.at(-1)).toBe("done");
    expect(sequence.slice(1, -1).every((kind) => kind === "text")).toBe(true);
    expect(textOf(streamed)).toBe("Hello from the harness");
    const started = frameWith(streamed, "started");
    const done = frameWith(streamed, "done");
    expect(typeof started.historyId).toBe("string");
    expect(typeof started.streamId).toBe("string");
    expect(done.historyId).toBe(started.historyId);
    expect(typeof done.title).toBe("string");
    expect((done.title as string).length).toBeGreaterThan(0);

    const historyId = started.historyId as string;
    expect(await rowsOf(historyId)).toEqual([
      {text: "hi", type: "user"},
      {status: "complete", text: "Hello from the harness", type: "assistant"},
    ]);
    const history = await GptHistory.findById(historyId);
    expect(history?.get("conversationId")).toBeInstanceOf(mongoose.Types.ObjectId);
    const conversation = await harness.conversation(
      history?.get("conversationId") as mongoose.Types.ObjectId
    );
    expect(conversation.document.agent.name).toBe("terreno.gpt.chat");
    expect(history?.prompts[1].traceId).toBeTruthy();
  });

  it("stores the route's uiBlocks on a new chat, and on a chat from before the flag at its next prompt", async () => {
    const model = createScriptedModel({steps: [textStep("one"), textStep("two")]});
    const harness = await openHarness({model});
    const agent = await authAsUser(buildApp({harness, model}), "notAdmin");
    const first = await post(agent, {prompt: "hi"});
    const historyId = frameWith(first, "started").historyId as string;
    const conversationId = (await GptHistory.findById(historyId))?.get("conversationId");
    expect((await ConversationModel.findById(conversationId).lean())?.uiBlocks).toBe(false);
    // A conversation from before the flag (a bulk migration writes none).
    await ConversationModel.collection.updateOne({_id: conversationId}, {$unset: {uiBlocks: 1}});

    await post(agent, {historyId, prompt: "again"});

    expect((await ConversationModel.findById(conversationId).lean())?.uiBlocks).toBe(false);
  });

  it("puts an id line holding the event seq on every frame", async () => {
    const model = createScriptedModel({steps: [textStep("ids please")]});
    const harness = await openHarness({model});
    const agent = await authAsUser(buildApp({harness, model}), "notAdmin");

    const streamed = await post(agent, {prompt: "hi"});

    expect(streamed.frames.length).toBeGreaterThanOrEqual(3);
    // An event's first frame is `seq`, its later frames `seq.k`; the ending's empty text slot
    // takes `seq` without a frame, so `{done}` is `seq.1` (D84).
    for (const frame of streamed.frames) {
      expect(frame.id).toMatch(/^\d+(\.\d+)?$/);
    }
    const ids = streamed.frames.map((frame) => Number(frame.id?.split(".")[0]));
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
    expect(streamed.frames.at(-1)?.id).toMatch(/^\d+\.1$/);
  });

  it("answers a second prompt in the same conversation with the first exchange as context", async () => {
    const model = createScriptedModel({steps: [textStep("first reply"), textStep("second reply")]});
    const harness = await openHarness({model});
    const agent = await authAsUser(buildApp({harness, model}), "notAdmin");
    const first = await post(agent, {prompt: "first question"});
    const historyId = frameWith(first, "started").historyId as string;
    const conversationId = (await GptHistory.findById(historyId))?.get("conversationId");

    const second = await post(agent, {historyId, prompt: "second question"});

    expect(textOf(second)).toBe("second reply");
    expect(await rowsOf(historyId)).toEqual([
      {text: "first question", type: "user"},
      {status: "complete", text: "first reply", type: "assistant"},
      {text: "second question", type: "user"},
      {status: "complete", text: "second reply", type: "assistant"},
    ]);
    expect((await GptHistory.findById(historyId))?.get("conversationId")).toEqual(conversationId);
    expect(await ConversationModel.countDocuments({})).toBe(1);
    const seen = JSON.stringify(conversationOf(modelCall(model, 1)));
    expect(seen).toContain("first question");
    expect(seen).toContain("first reply");
    expect(seen).toContain("second question");
  });

  it("keeps 403 and 401 on the harness engine after a chat has run on it", async () => {
    const model = createScriptedModel({steps: [textStep("warm up")]});
    const harness = await openHarness({model});
    const app = buildApp({harness, model});
    const agent = await authAsUser(app, "notAdmin");
    await post(agent, {prompt: "hi"});
    expect(await ConversationModel.countDocuments({})).toBe(1);
    const messagesBefore = await MessageModel.countDocuments({});
    const othersHistory = await GptHistory.create({prompts: [], userId: otherId});

    const forbidden = await agent
      .post("/gpt/prompt")
      .send({historyId: othersHistory._id.toString(), prompt: "hi"});
    const anonymous = await supertest(app).post("/gpt/prompt").send({prompt: "hi"});

    expectAPIError(forbidden, {status: 403});
    expectAPIError(anonymous, {status: 401});
    expect(await MessageModel.countDocuments({})).toBe(messagesBefore);
    expect(await ConversationModel.countDocuments({})).toBe(1);
  });

  describe("conversationId is server-only", () => {
    it("ignores a conversationId a client sets on create and update", async () => {
      const model = createScriptedModel({steps: [textStep("victim reply")]});
      const harness = await openHarness({model});
      const app = buildApp({harness, model});
      const victim = await authAsUserWithCredentials(app, OTHER_USER);
      const victimChat = await post(victim, {prompt: "secret"});
      const victimConversationId = String((await ConversationModel.findOneOrNone({}))?._id);
      expect(victimChat.status).toBe(200);
      const agent = await authAsUser(app, "notAdmin");

      const created = await agent
        .post("/gpt/histories")
        .send({conversationId: victimConversationId, title: "Mine"});
      const mine = await agent.post("/gpt/histories").send({title: "Mine too"});
      await agent
        .patch(`/gpt/histories/${mine.body.data._id}`)
        .send({conversationId: victimConversationId, title: "Renamed"})
        .expect(200);

      expect(created.status).toBe(201);
      expect((await GptHistory.findById(created.body.data._id))?.get("conversationId")).toBeFalsy();
      const patched = await GptHistory.findById(mine.body.data._id);
      expect(patched?.title).toBe("Renamed");
      expect(patched?.get("conversationId")).toBeFalsy();
    });

    it("refuses to run a chat on a conversation that belongs to another user", async () => {
      const model = createScriptedModel({steps: [textStep("victim reply"), textStep("never")]});
      const harness = await openHarness({model});
      const app = buildApp({harness, model});
      const victim = await authAsUserWithCredentials(app, OTHER_USER);
      await post(victim, {prompt: "secret"});
      const victimConversation = await ConversationModel.findOneOrNone({});
      const messagesBefore = await MessageModel.countDocuments({});
      // A row written outside the API (or before the rule) that points at the victim's chat.
      const planted = await GptHistory.create({
        conversationId: victimConversation?._id,
        prompts: [],
        userId: ownerId,
      });
      const agent = await authAsUser(app, "notAdmin");

      const res = await agent
        .post("/gpt/prompt")
        .send({historyId: planted._id.toString(), prompt: "read it"});

      expectAPIError(res, {status: 404});
      expect(await MessageModel.countDocuments({})).toBe(messagesBefore);
    });
  });

  it("writes the projection only with $push or $set on prompts.N, never a whole prompts array", async () => {
    const model = createScriptedModel({
      steps: [textStep("reply one"), textStep("reply two"), textStep("reply three")],
    });
    const harness = await openHarness({model});
    const agent = await authAsUser(buildApp({harness, model}), "notAdmin");
    const first = await post(agent, {prompt: "one"});
    const historyId = frameWith(first, "started").historyId as string;

    const operations: unknown[] = [];
    mongoose.set("debug", (collection: string, method: string, ...args: unknown[]) => {
      if (collection === GptHistory.collection.name) {
        operations.push({args, method});
      }
    });
    try {
      await post(agent, {historyId, prompt: "two"});
      await post(agent, {historyId, prompt: "three"});
    } finally {
      mongoose.set("debug", false);
    }

    const replacesPrompts = (value: unknown): boolean => {
      if (Array.isArray(value)) {
        return value.some(replacesPrompts);
      }
      if (!value || typeof value !== "object") {
        return false;
      }
      return Object.entries(value as Record<string, unknown>).some(
        ([key, inner]) =>
          (key === "$set" && inner && typeof inner === "object" && "prompts" in inner) ||
          replacesPrompts(inner)
      );
    };
    const serialized = JSON.stringify(plain(operations));
    expect(operations.length).toBeGreaterThan(0);
    expect(replacesPrompts(plain(operations))).toBe(false);
    expect(serialized).toMatch(/\$push|prompts\.\d+/);
    expect(await rowsOf(historyId)).toHaveLength(6);
    expect(await ConversationModel.countDocuments({})).toBe(1);
    expect(await MessageModel.countDocuments({role: "assistant"})).toBe(3);
  });

  it("rolls the commit back and ends the stream with {error} when the commit writer throws", async () => {
    const model = createScriptedModel({steps: [textStep("never saved")]});
    const harness = await openHarness({
      commitWriters: [
        async () => {
          throw new Error("projection failed");
        },
      ],
      model,
    });
    const agent = await authAsUser(buildApp({harness, model}), "notAdmin");

    const streamed = await post(agent, {prompt: "hi"});

    expect(streamed.frames.at(-1)?.data).toHaveProperty("error");
    expect(streamed.frames.some((frame) => "done" in frame.data)).toBe(false);
    expect(await MessageModel.countDocuments({})).toBe(0);
    const histories = await GptHistory.find({});
    expect(histories.flatMap((history) => history.prompts)).toHaveLength(0);
  });

  it("does not project a compaction boundary, so a rating index keeps pointing at its prompt", async () => {
    const model = createScriptedModel({steps: [textStep("first reply"), textStep("second reply")]});
    const harness = await openHarness({model});
    const agent = await authAsUser(buildApp({harness, model}), "notAdmin");
    const first = await post(agent, {prompt: "first question"});
    const historyId = frameWith(first, "started").historyId as string;
    await GptHistory.collection.updateOne(
      {_id: new mongoose.Types.ObjectId(historyId)},
      {$set: {"prompts.1.rating": "up"}}
    );
    const conversationId = (await GptHistory.findById(historyId))?.get("conversationId");
    const conversation = await harness.conversation(conversationId as mongoose.Types.ObjectId);
    const compaction = await conversation.compact({});
    await harness.waitForTask(compaction._id, {timeout: {seconds: 15}});
    expect(await MessageModel.countDocuments({"parts.type": "boundary"})).toBe(1);

    await post(agent, {historyId, prompt: "second question"});

    const rows = await rowsOf(historyId);
    expect(rows.map((row) => row.type)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(rows[1]).toEqual({
      rating: "up",
      status: "complete",
      text: "first reply",
      type: "assistant",
    });
    expect(JSON.stringify(rows)).not.toContain("compaction");
  });

  it("delivers the projected history to the owner's sync stream", async () => {
    const model = createScriptedModel({steps: [textStep("synced reply")]});
    const harness = await openHarness({model});
    const agent = await authAsUser(buildApp({harness, model}), "notAdmin");
    const streamed = await post(agent, {prompt: "sync me"});
    const historyId = frameWith(streamed, "started").historyId as string;

    const res = await agent
      .get(`/sync/snapshot?stream=${encodeURIComponent(`gpt/histories|owner:${ownerId}`)}`)
      .expect(200);

    const entity = (
      res.body.entities as Array<{data: {prompts: Array<{text: string}>}; id: string; seq: number}>
    ).find((candidate) => candidate.id === historyId);
    expect(entity?.seq).toBeGreaterThan(0);
    expect(entity?.data.prompts.map((row) => row.text)).toEqual(["sync me", "synced reply"]);
    expect(await ConversationModel.countDocuments({})).toBe(1);
  });
  it("answers 400 for a missing prompt and for an interrupt that is not a boolean", async () => {
    const model = createScriptedModel({steps: []});
    const harness = await openHarness({model});
    const agent = await authAsUser(buildApp({harness, model}), "notAdmin");

    const missing = await agent.post("/gpt/prompt").send({});
    const interrupt = await agent.post("/gpt/prompt").send({interrupt: "yes", prompt: "hi"});

    expectAPIError(missing, {status: 400});
    expectAPIError(interrupt, {status: 400});
    expect(await ConversationModel.countDocuments({})).toBe(0);
  });

  it("starts a conversation for an empty history that has none", async () => {
    const model = createScriptedModel({steps: [textStep("filled in")]});
    const harness = await openHarness({model});
    const history = await GptHistory.create({prompts: [], userId: ownerId});
    const agent = await authAsUser(buildApp({harness, model}), "notAdmin");

    const streamed = await post(agent, {historyId: history._id.toString(), prompt: "hi"});

    expect(textOf(streamed)).toBe("filled in");
    expect(await rowsOf(history._id.toString())).toHaveLength(2);
    expect(await ConversationModel.countDocuments({})).toBe(1);
    expect((await GptHistory.findById(history._id))?.get("conversationId")).toBeTruthy();
  });

  it("links one conversation when two first sends race on an existing empty history", async () => {
    const model = createScriptedModel({steps: [textStep("one"), textStep("two")]});
    const harness = await openHarness({model});
    const history = await GptHistory.create({prompts: [], userId: ownerId});
    const agent = await authAsUser(buildApp({harness, model}), "notAdmin");

    const [first, second] = await Promise.all([
      post(agent, {historyId: history._id.toString(), prompt: "a"}),
      post(agent, {historyId: history._id.toString(), prompt: "b"}),
    ]);

    expect([first.status, second.status]).toEqual([200, 200]);
    expect(await ConversationModel.countDocuments({})).toBe(1);
    const linked = (await GptHistory.findById(history._id))?.get("conversationId");
    expect(String(linked)).toBe(String((await ConversationModel.find({}).lean())[0]?._id));
  });

  it("ends with {error} then {done} when the model fails every attempt", async () => {
    const model = createScriptedModel({
      steps: Array.from({length: 6}, () => failingTextStep("", "model exploded")),
    });
    const harness = await openHarness({model});
    const agent = await authAsUser(buildApp({harness, model}), "notAdmin");

    const streamed = await post(agent, {prompt: "hi"});

    const sequence = kinds(streamed);
    expect(sequence.at(-1)).toBe("done");
    expect(sequence).toContain("error");
    expect(sequence.indexOf("error")).toBeLessThan(sequence.length - 1);
  });
  it("keeps the reply the model started before it failed, in the stream, the history and the next request", async () => {
    const model = createScriptedModel({
      steps: [textThenFailureStep("Setting up", "model exploded"), textStep("Done now.")],
    });
    const harness = await openHarness({model});
    const agent = await authAsUser(buildApp({harness, model}), "notAdmin");

    const failed = await post(agent, {prompt: "hi"});
    const historyId = frameWith(failed, "started").historyId as string;

    const shown = failed.frames.reduce(
      (text, {data}) =>
        typeof data.text !== "string"
          ? text
          : data.replace === undefined
            ? text + data.text
            : data.text,
      ""
    );
    expect(shown).toBe("Setting up");
    expect(kinds(failed).slice(-2)).toEqual(["error", "done"]);
    expect(await rowsOf(historyId)).toEqual([
      {text: "hi", type: "user"},
      {status: "error", text: "Setting up", type: "assistant"},
    ]);
    // The resume stream of the failed turn ends the same way.
    const resumed = await agent
      .get(`/gpt/histories/${historyId}/stream`)
      .buffer(true)
      .parse(collect as never);
    const resumedText = parseFrames(resumed.body as string).reduce(
      (text, {data}) =>
        typeof data.text !== "string"
          ? text
          : data.replace === undefined
            ? text + data.text
            : data.text,
      ""
    );
    expect(resumedText).toBe("Setting up");

    await post(agent, {historyId, prompt: "again"});
    expect(JSON.stringify(modelCall(model, 1).prompt)).toContain("Setting up");
  });

  it("runs every prompt on the model it names, and keeps the chat's model when a prompt names none", async () => {
    const model = createScriptedModel({
      steps: [textStep("one"), textStep("two"), textStep("three")],
    });
    const resolved: string[] = [];
    const harness = await openHarness({model, resolved});
    const agent = await authAsUser(buildApp({harness, model}), "notAdmin");

    const first = await post(agent, {model: "model-a", prompt: "one"});
    const historyId = frameWith(first, "started").historyId as string;
    await post(agent, {historyId, model: "model-b", prompt: "two"});
    await post(agent, {historyId, prompt: "three"});

    expect(resolved).toEqual(["model-a", "model-b", "model-b"]);
    const conversation = await ConversationModel.findOneOrNone({historyId});
    expect(conversation?.agent.model.modelId).toBe("model-b");
  });

  it("answers 400 for a model the app cannot resolve or does not allow, and later turns keep the chat's model", async () => {
    const model = createScriptedModel({steps: [textStep("one"), textStep("two")]});
    const resolved: string[] = [];
    const harness = await openHarness({model, resolved});
    const agent = await authAsUser(
      buildApp({harness, isModelAllowed: (modelId) => modelId !== "blocked-model", model}),
      "notAdmin"
    );
    const first = await post(agent, {model: "model-a", prompt: "one"});
    const historyId = frameWith(first, "started").historyId as string;

    for (const bad of ["unknown-model", "blocked-model", 42]) {
      const res = await agent.post("/gpt/prompt").send({historyId, model: bad, prompt: "two"});
      expect(res.status).toBe(400);
      expect(res.body.title).toBe("model is not available");
    }
    const unknownNew = await agent.post("/gpt/prompt").send({model: "unknown-x", prompt: "hi"});
    expect(unknownNew.status).toBe(400);

    const next = await post(agent, {historyId, prompt: "two"});
    expect(next.status).toBe(200);
    expect(kinds(next)).not.toContain("error");
    expect(resolved).toEqual(["model-a", "model-a"]);
    const conversation = await ConversationModel.findOneOrNone({historyId});
    expect(conversation?.agent.model.modelId).toBe("model-a");
    expect(await GptHistory.countDocuments({})).toBe(1);
  });

  it("answers 400 for a model it does not allow before the per-request model factory sees it", async () => {
    const model = createScriptedModel({steps: []});
    const harness = await openHarness({model});
    const built: unknown[] = [];
    const createModelFn: GptRouteOptions["createModelFn"] = (_apiKey, modelId) => {
      built.push(modelId);
      if (modelId !== undefined && modelId !== "model-a") {
        throw new TypeError(`Unknown model ${String(modelId)}`);
      }
      return model as unknown as LanguageModel;
    };
    const agent = await authAsUser(
      buildApp({
        createModelFn,
        harness,
        isModelAllowed: (modelId) => modelId === "model-a",
        model,
      }),
      "notAdmin"
    );

    for (const bad of ["blocked-model", {}]) {
      const res = await agent
        .post("/gpt/prompt")
        .set("x-ai-api-key", "sk-model-check")
        .send({model: bad, prompt: "hi"});
      expect(res.status).toBe(400);
      expect(res.body.title).toBe("model is not available");
    }
    expect(built).toEqual([]);
    expect(await GptHistory.countDocuments({})).toBe(0);
  });

  describe("a client-minted history id", () => {
    it("starts a new chat owned by the caller under that id", async () => {
      const model = createScriptedModel({steps: [textStep("minted")]});
      const harness = await openHarness({model});
      const agent = await authAsUser(buildApp({harness, model}), "notAdmin");
      const historyId = new mongoose.Types.ObjectId().toString();

      const streamed = await post(agent, {historyId, prompt: "hi"});

      expect(streamed.status).toBe(200);
      expect(frameWith(streamed, "started").historyId).toBe(historyId);
      const history = await GptHistory.findById(historyId);
      expect(String(history?.userId)).toBe(ownerId);
      expect(history?.get("conversationId")).toBeTruthy();
      expect(await rowsOf(historyId)).toHaveLength(2);
    });

    it("keeps the minted chat live when its first turn fails, so a retry with the same id answers", async () => {
      const model = createScriptedModel({steps: [textStep("never saved"), textStep("retried")]});
      let writes = 0;
      const harness = await openHarness({
        commitWriters: [
          async (context: never) => {
            writes += 1;
            if (writes === 1) {
              throw new Error("projection failed");
            }
            await projectGptHistory(context);
          },
        ],
        model,
      });
      const agent = await authAsUser(buildApp({harness, model}), "notAdmin");
      const historyId = new mongoose.Types.ObjectId().toString();

      const failed = await post(agent, {historyId, prompt: "hi"});
      expect(failed.frames.at(-1)?.data).toHaveProperty("error");
      expect((await GptHistory.findById(historyId))?.deleted).not.toBe(true);

      const retried = await post(agent, {historyId, prompt: "hi again"});

      expect(retried.status).toBe(200);
      expect(retried.frames.some((frame) => "done" in frame.data)).toBe(true);
      expect(await GptHistory.countDocuments({})).toBe(1);
    });

    it("starts a new chat under the id when the host builds models per request", async () => {
      const model = createScriptedModel({steps: [textStep("per request")]});
      const harness = await openHarness({model});
      const agent = await authAsUser(
        buildApp({harness, hasCreateModelFn: true, model}),
        "notAdmin"
      );
      const historyId = new mongoose.Types.ObjectId().toString();

      const streamed = await post(agent, {historyId, prompt: "hi"});

      expect(streamed.status).toBe(200);
      expect(await rowsOf(historyId)).toHaveLength(2);
    });

    it("answers 403 for an id another user owns", async () => {
      const model = createScriptedModel({steps: []});
      const harness = await openHarness({model});
      const history = await GptHistory.create({prompts: [], userId: otherId});
      const agent = await authAsUser(buildApp({harness, model}), "notAdmin");

      const res = await agent
        .post("/gpt/prompt")
        .send({historyId: String(history._id), prompt: "hi"});

      expect(res.status).toBe(403);
    });

    it("answers 404 for a soft-deleted id", async () => {
      const model = createScriptedModel({steps: []});
      const harness = await openHarness({model});
      const history = await GptHistory.create({deleted: true, prompts: [], userId: ownerId});
      const agent = await authAsUser(buildApp({harness, model}), "notAdmin");

      const res = await agent
        .post("/gpt/prompt")
        .send({historyId: String(history._id), prompt: "hi"});

      expect(res.status).toBe(404);
      expect(res.body.title).toBe("History not found");
    });

    it("answers 400 for a malformed id", async () => {
      const model = createScriptedModel({steps: []});
      const harness = await openHarness({model});
      const agent = await authAsUser(buildApp({harness, model}), "notAdmin");

      const res = await agent.post("/gpt/prompt").send({historyId: "not-hex", prompt: "hi"});

      expect(res.status).toBe(400);
      expect(res.body.title).toBe("historyId is not valid");
    });

    it("answers 400 for a falsy malformed id on both engines, and starts a new chat for null", async () => {
      const model = createScriptedModel({steps: [textStep("new"), textStep("legacy new")]});
      const harness = await openHarness({model});
      const apps = [buildApp({harness, model}), buildApp({model})];
      for (const app of apps) {
        const agent = await authAsUser(app, "notAdmin");
        for (const historyId of ["", 0, false]) {
          const res = await agent.post("/gpt/prompt").send({historyId, prompt: "hi"});

          expect(res.status).toBe(400);
          expect(res.body.title).toBe("historyId is not valid");
        }
        expect(await GptHistory.countDocuments({})).toBe(apps.indexOf(app));

        const started = await post(agent, {historyId: null, prompt: "hi"});
        expect(started.status).toBe(200);
        expect(frameWith(started, "started").historyId).toMatch(/^[0-9a-f]{24}$/);
      }
    });

    it("creates one history when two first sends race on the same id", async () => {
      const model = createScriptedModel({steps: [textStep("one"), textStep("two")]});
      const harness = await openHarness({model});
      const agent = await authAsUser(buildApp({harness, model}), "notAdmin");
      const historyId = new mongoose.Types.ObjectId().toString();

      const [first, second] = await Promise.all([
        post(agent, {historyId, prompt: "a"}),
        post(agent, {historyId, prompt: "b"}),
      ]);

      expect([first.status, second.status]).toEqual([200, 200]);
      expect(
        await GptHistory.collection.countDocuments({_id: new mongoose.Types.ObjectId(historyId)})
      ).toBe(1);
      expect(await ConversationModel.countDocuments({})).toBe(1);
    });
  });
});
