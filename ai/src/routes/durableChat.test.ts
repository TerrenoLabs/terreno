import {afterEach, beforeAll, describe, expect, it, spyOn} from "bun:test";
import {APIError, logger} from "@terreno/api";
import type {LanguageModel} from "ai";
import {DateTime} from "luxon";
import {defineAgent, Harness, InProcessRunner} from "../harness/harness";
import {registerHarnessOwner} from "../harness/models/harnessOwner";
import {registerHarnessTask} from "../harness/models/harnessTask";
import {GptHistory} from "../models/gptHistory";
import {createLocalObservabilityPlugin} from "../observability/local/localPlugin";
import {gptHistoryProjection} from "../service/chatHistory";
import {
  buildApp,
  createScriptedModel,
  deferred,
  type ScriptedModel,
  streamPrompt,
  textStep,
} from "../tests/chatHarness";
import {authAsUser, ensureTestUsers} from "../tests/helpers";

const agent = defineAgent({
  instructions: "Reply in plain text.",
  model: {modelId: "scripted-model", provider: "mock-provider"},
  name: "test.chat",
});
const workers: Harness[] = [];
const worker = async (
  model: ScriptedModel,
  ownerId: string,
  suspended = () => false
): Promise<Harness> => {
  const harness = await Harness.open({
    models: () => model as unknown as LanguageModel,
    projections: [gptHistoryProjection],
    registry: [agent],
    runner: new InProcessRunner({
      heartbeatInterval: {seconds: 10},
      leaseDuration: {minutes: 1},
      ownerId,
      pollInterval: {milliseconds: 20},
    }),
    streaming: {deltaFlushChars: 1},
    testHooks: {isHeartbeatSuspended: suspended},
  });
  workers.push(harness);
  await harness.start();
  return harness;
};

describe("durable GPT text chat", () => {
  beforeAll(async () => {
    createLocalObservabilityPlugin();
    await ensureTestUsers();
    await registerHarnessTask().deleteMany({});
    await registerHarnessOwner().deleteMany({});
    await GptHistory.collection.deleteMany({});
  });
  afterEach(async () => {
    await Promise.all(workers.splice(0).map((worker) => worker.stop()));
    await GptHistory.collection.deleteMany({});
  });
  it("commits a reply once, replays a retry and fences the legacy engine", async () => {
    const model = createScriptedModel({steps: [textStep("one"), textStep("two")]});
    const harness = await worker(model, "chat-normal");
    const app = buildApp({durableChat: {agent, harness}, model, streamResumePollIntervalMs: 20});
    const client = await authAsUser(app, "notAdmin");
    const first = await streamPrompt(client, {prompt: "hello"});
    expect(first.status).toBe(200);
    expect(first.events).toContainEqual(expect.objectContaining({text: "one"}));
    const historyId = first.events.at(-1)?.historyId;
    expect(historyId).toBeString();
    const send = () =>
      client
        .post("/gpt/prompt")
        .set("x-request-id", "repeat")
        .send({historyId, prompt: "again"})
        .buffer(true);
    expect((await send()).status).toBe(200);
    expect((await send()).status).toBe(200);
    const history = await GptHistory.findById(historyId);
    expect(history?.prompts.map((row) => row.text)).toEqual(["hello", "one", "again", "two"]);
    expect(model.doStream).toHaveBeenCalledTimes(2);
    const other = await authAsUser(app, "admin");
    expect((await other.post("/gpt/prompt").send({historyId, prompt: "no"})).status).toBe(404);
    const legacy = await authAsUser(buildApp({model}), "notAdmin");
    expect((await legacy.post("/gpt/prompt").send({historyId, prompt: "no"})).status).toBe(409);
  }, 30000);

  it("joins concurrent first posts even when neither has received a history id", async () => {
    const model = createScriptedModel({steps: [textStep("single answer")]});
    const harness = await worker(model, "chat-repeat");
    const client = await authAsUser(
      buildApp({durableChat: {agent, harness}, model, streamResumePollIntervalMs: 20}),
      "notAdmin"
    );
    const send = () =>
      client
        .post("/gpt/prompt")
        .set("x-request-id", "same-first")
        .send({prompt: "once"})
        .buffer(true);
    const responses = await Promise.all([send(), send()]);
    const history = await GptHistory.findExactlyOne({});
    for (const response of responses) {
      expect(response.status).toBe(200);
      expect(response.text).toContain(String(history._id));
    }
    expect(model.doStream).toHaveBeenCalledTimes(1);
    expect(history.prompts).toHaveLength(2);
    expect((await client.patch(`/gpt/histories/${history._id}`).send({prompts: []})).status).toBe(
      409
    );
  }, 30000);

  it("refuses unsupported inputs before creating a chat and leaves legacy histories alone", async () => {
    const model = createScriptedModel({steps: []});
    const harness = await worker(model, "chat-validation");
    const client = await authAsUser(buildApp({durableChat: {agent, harness}, model}), "notAdmin");
    expect(
      (await client.post("/gpt/prompt").set("x-ai-api-key", "secret").send({prompt: "hello"}))
        .status
    ).toBe(400);
    expect((await client.post("/gpt/prompt").send({model: "other", prompt: "hello"})).status).toBe(
      400
    );
    expect(await GptHistory.countDocuments({})).toBe(0);
    const legacy = await client.post("/gpt/histories").send({});
    expect(legacy.status).toBe(201);
    expect(
      (await client.post("/gpt/prompt").send({historyId: legacy.body.data._id, prompt: "hello"}))
        .status
    ).toBe(409);
    expect(model.doStream).not.toHaveBeenCalled();
  }, 30000);

  it("preserves a missing history status and logs only safe metadata on unexpected failure", async () => {
    const model = createScriptedModel({steps: []});
    const harness = await worker(model, "chat-errors");
    const client = await authAsUser(buildApp({durableChat: {agent, harness}, model}), "notAdmin");
    const create = spyOn(harness, "createConversation");
    const log = spyOn(logger, "error");
    try {
      create.mockRejectedValueOnce(new APIError({status: 404, title: "private detail"}));
      const missing = await client.post("/gpt/prompt").send({prompt: "hello"});
      expect(missing.status).toBe(404);
      expect(missing.text).not.toContain("private detail");
      create.mockRejectedValueOnce(new Error("private detail"));
      const failure = await client.post("/gpt/prompt").send({prompt: "hello"});
      expect(failure.status).toBe(503);
      expect(failure.text).not.toContain("private detail");
      expect(log).toHaveBeenCalledWith("Durable chat submission failed", {status: 503});
      expect(JSON.stringify(log.mock.calls)).not.toContain("private detail");
    } finally {
      log.mockRestore();
      create.mockRestore();
    }
  }, 30000);

  it("resumes after a committed delta and rejects competing prompts while the stream is open", async () => {
    const model = createScriptedModel({steps: []});
    const release = deferred();
    const sent = deferred();
    model.doStream.mockImplementationOnce(async () => ({
      stream: new ReadableStream({
        async start(controller) {
          const [start, first, end, finish] = textStep("first");
          controller.enqueue(start);
          controller.enqueue(first);
          controller.enqueue({...first, delta: "second"});
          await release.promise;
          controller.enqueue(end);
          controller.enqueue(finish);
          controller.close();
        },
      }),
    }));
    const harness = await worker(model, "chat-resume");
    const client = await authAsUser(
      buildApp({durableChat: {agent, harness}, model, streamResumePollIntervalMs: 20}),
      "notAdmin"
    );
    let firstSeq = "";
    const original = client
      .post("/gpt/prompt")
      .send({prompt: "stream"})
      .buffer(true)
      .parse((res, done) => {
        let source = "";
        res.on("data", (chunk: Buffer) => {
          source += chunk.toString();
          const id = /id: (\d+)\n/.exec(source);
          if (id && source.includes('"text":"first"')) {
            firstSeq = id[1];
            sent.resolve();
          }
        });
        res.on("end", () => done(null, source));
      })
      .then((response) => response.body);

    try {
      await sent.promise;
      const history = await GptHistory.findExactlyOne({});
      const historyId = String(history._id);
      const streamId = history.prompts[1].streamId;
      expect((await client.post("/gpt/prompt").send({historyId, prompt: "busy"})).status).toBe(409);
      const response = await client
        .get(`/gpt/histories/${historyId}/stream`)
        .query({streamId})
        .set("Last-Event-ID", firstSeq)
        .buffer(true)
        .parse((res, done) => {
          let source = "";
          res.on("data", (chunk: Buffer) => {
            source += chunk.toString();
            if (source.includes('"text":"second"')) {
              release.resolve();
            }
          });
          res.on("end", () => done(null, source));
        })
        .timeout(5000);
      expect(response.body).not.toContain('"text":"first"');
      expect(response.body).toContain('"text":"second"');
      expect(response.body).toContain('"replace":true,"text":"firstsecond"');
      expect(await original).toContain('"done":true');
    } finally {
      release.resolve();
    }
  }, 15000);

  it("recovers an in-flight turn on another runner and serves the saved answer after reconnect", async () => {
    const arrived = deferred();
    const release = deferred();
    let dead = false;
    const model = createScriptedModel({
      holds: {0: {arrived, release: release.promise}},
      steps: [textStep("lost")],
    });
    const first = await worker(model, "chat-first", () => dead);
    const client = await authAsUser(
      buildApp({durableChat: {agent, harness: first}, model, streamResumePollIntervalMs: 25}),
      "notAdmin"
    );
    const request = streamPrompt(client, {prompt: "survive"});
    try {
      await arrived.promise;
      const history = await GptHistory.findExactlyOne({});
      const streamId = history.prompts[1].streamId;
      expect(history.prompts[1].status).toBe("streaming");
      dead = true;
      const stopped = first.stop();
      const expired = DateTime.now().minus({minutes: 1}).toJSDate();
      await registerHarnessTask().updateOne(
        {_id: streamId, "lease.owner": "chat-first"},
        {$set: {"lease.expiresAt": expired}}
      );
      await registerHarnessOwner().updateOne({owner: "chat-first"}, {$set: {expiresAt: expired}});
      const fresh = createScriptedModel({steps: [textStep("recovered")]});
      const second = await worker(fresh, "chat-second");
      const reply = await request;
      expect(reply.events.at(-1)?.done).toBe(true);
      const reconnect = await authAsUser(
        buildApp({durableChat: {agent, harness: second}, model: fresh}),
        "notAdmin"
      );
      const resumed = await reconnect
        .get(`/gpt/histories/${history._id}/stream`)
        .query({streamId})
        .buffer(true);
      expect(resumed.text).toContain("recovered");
      release.resolve();
      await stopped;
      expect((await GptHistory.findById(history._id))?.prompts.map((row) => row.text)).toEqual([
        "survive",
        "recovered",
      ]);
    } finally {
      release.resolve();
    }
  }, 30000);
});
