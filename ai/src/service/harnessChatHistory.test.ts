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
import {createHttpChannel, createSyncDb, memoryPersisterFactory} from "@terreno/syncdb";
import {createFakeTransport} from "@terreno/syncdb/testing";
import {waitUntil} from "@terreno/test";
import type {LanguageModel} from "ai";
import type express from "express";
import {DateTime} from "luxon";
import mongoose from "mongoose";
import supertest from "supertest";

import {defineAgent, Harness, InProcessRunner} from "../harness/harness";
import {registerHarnessConversation} from "../harness/models/harnessConversation";
import {registerHarnessMessage} from "../harness/models/harnessMessage";
import {registerHarnessTask} from "../harness/models/harnessTask";
import {GptHistory} from "../models/gptHistory";
import {createLocalObservabilityPlugin} from "../observability/local/localPlugin";
import {registerObsScore} from "../observability/local/models/obsScore";
import {registerObsSpan} from "../observability/local/models/obsSpan";
import {registerObsTrace} from "../observability/local/models/obsTrace";
import {ObservabilityApp, resetObservabilityApp} from "../observability/observabilityApp";
import {addGptRoutes} from "../routes/gpt";
import {addGptHistoryRoutes} from "../routes/gptHistories";
import {
  type Agent,
  createScriptedModel,
  deferred,
  PLAN_ASK_CALL,
  type ScriptedModel,
  type ServedApp,
  serveApp,
  streamPrompt,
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
import {HARNESS_TERMINAL_STATUSES} from "../types/harness";
import {AIService} from "./aiService";
import {projectGptHistory} from "./gptProjection";
import {migrateOnDemand} from "./harnessChat";
import {finishAbandonedChatDeletes, reopenAfterAbandonedDeletes} from "./historyDeletes";

setDefaultTimeout(30_000);

const MODEL_REF = {modelId: "scripted-model", provider: "mock-provider"};

const CHAT_AGENT = defineAgent({
  context: {compactionModel: MODEL_REF},
  instructions: "You are a helpful chat agent.",
  model: MODEL_REF,
  name: "terreno.gpt.chat",
});

const TWO_PROMPTS = [
  {text: "first question", type: "user"},
  {text: "first answer", type: "assistant"},
];

const OTHER_USER = {
  admin: false,
  email: "otherUser@example.com",
  name: "Other",
  password: "password",
};
const OWNER_USER = {
  admin: false,
  email: "notAdmin@example.com",
  name: "User",
  password: "password",
};
const ADMIN_USER = {
  admin: true,
  email: "admin@example.com",
  name: "Admin",
  password: "securePassword",
};

const openHarnesses: Harness[] = [];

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

const buildApp = ({
  chatOptions,
  harness,
  historyOptions,
  model,
}: {
  chatOptions?: Partial<GptRouteOptions>;
  /** Host options for the history router, such as a refusing `preUpdate`. */
  historyOptions?: Record<string, unknown>;
  /** Left out for an instance that serves chats on the legacy engine (a rollback or mixed fleet). */
  harness?: Harness;
  model: ScriptedModel;
}): express.Application =>
  new TerrenoApp({
    configureApp: (router, options) => {
      const chat = {
        aiService: new AIService({model: model as unknown as LanguageModel}),
        asks: true,
        ...(harness ? {harness} : {}),
        openApiOptions: options,
        ...chatOptions,
      } as GptRouteOptions;
      addGptHistoryRoutes(router, {...historyRouterOptions(options), ...historyOptions, chat});
      addGptRoutes(router, chat);
    },
    skipListen: true,
    userModel: terrenoUserModel,
  })
    .register(new SyncApp())
    .build();

interface Row {
  rating?: string;
  text?: string;
  type: string;
}

const rowsOf = async (historyId: string): Promise<Row[]> => {
  const history = await GptHistory.findById(historyId);
  return (JSON.parse(JSON.stringify(history?.prompts ?? [])) as Row[]).map(
    ({rating, text, type}) => ({...(rating ? {rating} : {}), text, type})
  );
};

/** Whether a raw conversation update is a delete's close (`closeForDelete`'s pipeline). */
const isDeleteClose = (update: unknown): boolean =>
  Array.isArray(update) && (update[0] as {$set?: {closed?: unknown}})?.$set?.closed === true;

/** Ages every delete token on `conversationId` past the abandoned-delete age. */
const ageDeleteTokens = async (conversationId: mongoose.Types.ObjectId): Promise<void> => {
  await registerHarnessConversation().collection.updateOne({_id: conversationId}, [
    {
      $set: {
        deletesInFlight: {
          $map: {
            as: "token",
            in: {at: DateTime.now().minus({minutes: 11}).toJSDate(), id: "$$token.id"},
            input: {$ifNull: ["$deletesInFlight", []]},
          },
        },
      },
    },
  ]);
};

describe("/gpt/histories routes on a harness-backed history", () => {
  const MessageModel = registerHarnessMessage();
  const ConversationModel = registerHarnessConversation();
  const TaskModel = registerHarnessTask();
  let model: ScriptedModel;
  let served: ServedApp;
  let agent: Agent;
  let otherAgent: Agent;
  let adminAgent: Agent;

  const startObservability = (): void => {
    resetObservabilityApp();
    new ObservabilityApp({plugins: [createLocalObservabilityPlugin()]});
  };

  const start = async (steps: ReturnType<typeof textStep>[]): Promise<void> => {
    model = createScriptedModel({steps});
    const harness = await openHarness(model);
    served = await serveApp(buildApp({harness, model}));
    agent = await authAsUser(served.url, "notAdmin");
    adminAgent = await authAsUser(served.url, "admin");
    otherAgent = await authAsUserWithCredentials(served.url, {
      email: OTHER_USER.email,
      password: OTHER_USER.password,
    });
  };

  beforeAll(async () => {
    registerObsSpan();
    registerObsTrace();
    registerObsScore();
    await ensureTestUsers([ADMIN_USER, OWNER_USER, OTHER_USER]);
  });

  beforeEach(async () => {
    startObservability();
    await Promise.all([
      GptHistory.collection.deleteMany({}),
      MessageModel.deleteMany({}),
      ConversationModel.deleteMany({}),
      TaskModel.deleteMany({}),
      registerObsTrace().deleteMany({}),
      registerObsScore().collection.deleteMany({}),
    ]);
    await start([textStep("headless reply")]);
  });

  afterEach(async () => {
    await Promise.all(openHarnesses.splice(0).map((harness) => harness.stop()));
    await served.close();
  });

  /** Creates a history with two prompts through the route, which migrates it at once. */
  const createMigrated = async (): Promise<{conversationId: string; historyId: string}> => {
    const created = await agent
      .post("/gpt/histories")
      .send({prompts: TWO_PROMPTS, title: "Seeded"})
      .expect(201);
    const historyId = String(created.body.data._id);
    const conversationId = (await GptHistory.findById(historyId))?.get("conversationId");
    return {conversationId: String(conversationId), historyId};
  };

  describe("create, PATCH, rating", () => {
    it("POST with 2 prompts creates the history and migrates it at once to a 2-message conversation", async () => {
      const {conversationId, historyId} = await createMigrated();

      expect(conversationId).not.toBe("undefined");
      expect(await MessageModel.countDocuments({conversationId})).toBe(2);
      expect(await rowsOf(historyId)).toEqual(TWO_PROMPTS);
    });

    it("answers the create with the linked history", async () => {
      const created = await agent
        .post("/gpt/histories")
        .send({prompts: TWO_PROMPTS, title: "Seeded"})
        .expect(201);

      const stored = await GptHistory.findById(created.body.data._id);
      expect(String(created.body.data.conversationId)).toBe(String(stored?.get("conversationId")));
    });

    it("keeps a created history whose move fails, with no error text, and moves it on its first send", async () => {
      const transaction = spyOn(mongoose, "startSession").mockImplementationOnce((() => {
        throw new Error("transaction failed for patient-jane-doe");
      }) as never);
      const errors = spyOn(logger, "error").mockImplementation((() => undefined) as never);
      let historyId: string;
      try {
        const created = await agent
          .post("/gpt/histories")
          .send({prompts: TWO_PROMPTS, title: "Seeded"})
          .expect(201);
        historyId = String(created.body.data._id);
        expect(created.body.data.conversationId).toBeUndefined();
        expect(JSON.stringify(errors.mock.calls)).not.toContain("patient-jane-doe");
      } finally {
        transaction.mockRestore();
        errors.mockRestore();
      }
      expect(await GptHistory.countDocuments({})).toBe(1);
      expect((await GptHistory.findById(historyId))?.get("conversationId")).toBeUndefined();

      const sent = await agent.post("/gpt/prompt").send({historyId, prompt: "And then?"});

      expect(sent.status).toBe(200);
      const conversationId = (await GptHistory.findById(historyId))?.get("conversationId");
      expect(await MessageModel.countDocuments({conversationId})).toBeGreaterThanOrEqual(4);
    });

    it("PATCH with transcript fields answers 200 and leaves prompts unchanged", async () => {
      const {historyId} = await createMigrated();

      const res = await agent.patch(`/gpt/histories/${historyId}`).send({
        prompts: [{text: "rewritten", type: "user"}, TWO_PROMPTS[1]],
      });

      expect(res.status).toBe(200);
      expect(await rowsOf(historyId)).toEqual(TWO_PROMPTS);
    });

    it("logs how many transcript paths a write dropped, never the paths a client named", async () => {
      const {historyId} = await createMigrated();
      const debug = spyOn(logger, "debug");
      try {
        await agent
          .patch(`/gpt/histories/${historyId}`)
          .send({"prompts.Jane Doe has bipolar disorder": "x", title: "Renamed"})
          .expect(200);

        const logged = debug.mock.calls.filter(([message]) =>
          String(message).includes("Dropped transcript writes")
        );
        expect(logged).toHaveLength(1);
        expect(JSON.stringify(logged)).not.toContain("Jane Doe");
        expect(logged[0]?.[1]).toMatchObject({fieldCount: 1});
      } finally {
        debug.mockRestore();
      }
    });

    it("PATCH renames the title, with or without transcript fields in the body", async () => {
      const {historyId} = await createMigrated();

      await agent.patch(`/gpt/histories/${historyId}`).send({title: "Renamed"}).expect(200);
      expect((await GptHistory.findById(historyId))?.title).toBe("Renamed");

      await agent
        .patch(`/gpt/histories/${historyId}`)
        .send({prompts: [{text: "rewritten", type: "user"}], title: "Renamed again"})
        .expect(200);
      expect((await GptHistory.findById(historyId))?.title).toBe("Renamed again");
      expect(await rowsOf(historyId)).toEqual(TWO_PROMPTS);
    });

    it("rating index 1 is stored on the row and recorded as thumbs feedback on the reply's trace", async () => {
      await streamPrompt(agent, {prompt: "Hello"}).then(({status}) => expect(status).toBe(200));
      const [history] = await GptHistory.find({});
      const historyId = String(history?._id);
      const traceId = ((history?.prompts ?? [])[1] as unknown as {traceId?: string}).traceId;
      expect(traceId).toMatch(/^[0-9a-f]{24}$/);

      const res = await agent
        .patch(`/gpt/histories/${historyId}/rating`)
        .send({comment: "Too vague", promptIndex: 1, rating: "down"});

      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({promptIndex: 1, rating: "down"});
      expect((await rowsOf(historyId))[1]).toMatchObject({rating: "down"});
      const scores = await registerObsScore().find({deleted: false, traceId});
      expect(scores).toHaveLength(1);
      expect(scores[0]?.toObject()).toMatchObject({
        comment: "Too vague",
        name: "thumbs_up",
        source: "user-feedback",
        value: false,
      });
    });

    it("rating a migrated row keeps the other prompts and answers 200", async () => {
      const {historyId} = await createMigrated();

      await agent
        .patch(`/gpt/histories/${historyId}/rating`)
        .send({promptIndex: 1, rating: "up"})
        .expect(200);

      expect(await rowsOf(historyId)).toEqual([TWO_PROMPTS[0], {...TWO_PROMPTS[1], rating: "up"}]);
    });
  });

  describe("sync push", () => {
    it("a push that changes a prompt's text is acked and leaves the server transcript unchanged", async () => {
      const {historyId} = await createMigrated();
      const userId = String((await GptHistory.findById(historyId))?.userId);
      const snapshotPath = `/sync/snapshot?stream=${encodeURIComponent(`gpt/histories|owner:${userId}`)}`;
      const before = await agent.get(snapshotPath).expect(200);
      const baseSeq = (before.body.entities as Array<{id: string; seq: number}>).find(
        (entity) => entity.id === historyId
      )?.seq as number;

      const pushed = await agent.post("/sync/mutate").send({
        baseVersion: baseSeq,
        collection: "gpt/histories",
        data: {prompts: [{text: "client edit", type: "user"}, TWO_PROMPTS[1]]},
        id: historyId,
        mutationId: `edit-${historyId}`,
        operation: "update",
      });

      expect(pushed.status).toBe(200);
      expect(await rowsOf(historyId)).toEqual(TWO_PROMPTS);
    });

    it("the pushing syncdb client gets a delta that restores its local prompts, with no conflict left", async () => {
      const {historyId} = await createMigrated();
      const login = await supertest(served.url)
        .post("/auth/login")
        .send({email: OWNER_USER.email, password: OWNER_USER.password})
        .expect(200);
      const token = String(login.body.data.token);
      const userId = String(login.body.data.userId);
      const stream = `gpt/histories|owner:${userId}`;
      const authProvider = {
        getToken: async (): Promise<string> => token,
        getUserId: async (): Promise<string> => userId,
        onAuthChange: (): (() => void) => () => {},
      };
      const transport = createFakeTransport();
      const channel = createHttpChannel({authProvider, baseUrl: served.url});
      const replies: Array<{type: string}> = [];
      transport.respondWith(async (request) => {
        const reply = await channel.sendMutation(request);
        replies.push(reply);
        return reply;
      });
      const client = createSyncDb({
        authProvider,
        baseUrl: served.url,
        collections: ["gpt/histories"],
        idFormats: {"gpt/histories": "objectId"},
        name: `t10-sync-${historyId}`,
        persisterFactory: memoryPersisterFactory,
        reconcileIntervalMs: 0,
        transport,
      });
      type LocalHistory = {prompts: Array<{text: string}>} | null;
      const localTexts = (): string[] | undefined =>
        client.store
          .getEntity<LocalHistory>({collection: "gpt/histories", id: historyId})
          ?.data?.prompts?.map((prompt) => prompt.text);

      try {
        await client.start();
        await waitUntil(() => localTexts() !== undefined, {
          label: "the history in the client's local store",
        });
        const baseSeq = (
          (await agent.get(`/sync/snapshot?stream=${encodeURIComponent(stream)}`).expect(200)).body
            .entities as Array<{id: string; seq: number}>
        ).find((entity) => entity.id === historyId)?.seq as number;

        client.mutate({
          collection: "gpt/histories",
          data: {prompts: [{text: "client edit", type: "user"}, TWO_PROMPTS[1]]},
          id: historyId,
          operation: "update",
        });
        expect(localTexts()?.[0]).toBe("client edit");
        await waitUntil(() => transport.sentMutations.length === 1, {
          label: "the edit pushed through the transport",
        });
        await waitUntil(() => replies.length === 1, {label: "the server's reply to the push"});
        expect(replies[0]?.type).toBe("ack");

        // The server's authoritative state, as a socket delta would carry it.
        const after = await agent.get(`/sync/snapshot?stream=${encodeURIComponent(stream)}`);
        const entity = (
          after.body.entities as Array<{data: unknown; id: string; seq: number}>
        ).find((candidate) => candidate.id === historyId);
        expect(entity?.seq).toBeGreaterThan(baseSeq);
        transport.deliverDelta({
          collection: "gpt/histories",
          data: entity?.data,
          id: historyId,
          method: "update",
          seq: entity?.seq as number,
          stream,
        });

        await waitUntil(() => localTexts()?.[0] === "first question", {
          label: "the client's local prompts restored",
        });
        expect(localTexts()).toEqual(["first question", "first answer"]);
        const status = client.getSyncStatus();
        expect(status.conflictCount).toBe(0);
        expect(status.queuedCount).toBe(0);
        expect(status.failedCount).toBe(0);
      } finally {
        await client.stop();
      }
    });
  });

  describe("a rejected transcript push", () => {
    const stateOf = async (
      historyId: string,
      via: Agent
    ): Promise<{seq: number; updated: string}> => {
      const userId = String((await GptHistory.findById(historyId))?.userId);
      const snapshot = await via
        .get(`/sync/snapshot?stream=${encodeURIComponent(`gpt/histories|owner:${userId}`)}`)
        .expect(200);
      const seq = (snapshot.body.entities as Array<{id: string; seq: number}>).find(
        (entity) => entity.id === historyId
      )?.seq as number;
      const updated = String(
        (await GptHistory.collection.findOne({_id: new mongoose.Types.ObjectId(historyId)}))
          ?.updated
      );
      return {seq, updated};
    };
    const transcriptPush = (historyId: string, baseVersion: number) => ({
      baseVersion,
      collection: "gpt/histories",
      data: {prompts: [{text: "client edit", type: "user"}, TWO_PROMPTS[1]]},
      id: historyId,
      mutationId: `edit-${historyId}-${baseVersion}`,
      operation: "update",
    });

    it("leaves the history's updated time and sync seq alone when a host preUpdate refuses it", async () => {
      const refusing = await serveApp(
        buildApp({
          harness: openHarnesses[0],
          historyOptions: {preUpdate: () => null},
          model,
        })
      );
      try {
        const refusingAgent = await authAsUser(refusing.url, "notAdmin");
        const {historyId} = await createMigrated();
        const before = await stateOf(historyId, refusingAgent);

        const patched = await refusingAgent
          .patch(`/gpt/histories/${historyId}`)
          .send({prompts: [{text: "rewritten", type: "user"}, TWO_PROMPTS[1]]});
        const pushed = await refusingAgent
          .post("/sync/mutate")
          .send(transcriptPush(historyId, before.seq));

        expect(patched.status).toBe(403);
        expect(pushed.body.type ?? pushed.status).not.toBe("ack");
        expect(await stateOf(historyId, refusingAgent)).toEqual(before);
      } finally {
        await refusing.close();
      }
    });

    it("leaves them alone when the push's base is stale, and corrects an accepted push", async () => {
      const {historyId} = await createMigrated();
      const first = await stateOf(historyId, agent);
      await agent.patch(`/gpt/histories/${historyId}`).send({title: "Renamed"}).expect(200);
      const before = await stateOf(historyId, agent);

      const stale = await agent.post("/sync/mutate").send(transcriptPush(historyId, first.seq));

      expect(stale.status === 409 || stale.body.type === "conflict").toBe(true);
      expect(await stateOf(historyId, agent)).toEqual(before);

      const accepted = await agent.post("/sync/mutate").send(transcriptPush(historyId, before.seq));
      expect(accepted.status).toBe(200);
      expect((await stateOf(historyId, agent)).seq).toBeGreaterThan(before.seq);
      expect(await rowsOf(historyId)).toEqual(TWO_PROMPTS);
    });

    it("acks a corrected push only with the seq of the save that corrects it, so a failed one is retried and corrects then", async () => {
      const {historyId} = await createMigrated();
      const before = await stateOf(historyId, agent);
      const push = transcriptPush(historyId, before.seq);
      // A transient database failure, which the sync ledger lets the same mutation retry.
      const save = spyOn(GptHistory.prototype, "save").mockImplementationOnce((async () => {
        throw new mongoose.mongo.MongoNetworkError("write failed for patient-jane-doe");
      }) as never);
      let failed: supertest.Response;
      try {
        failed = await agent.post("/sync/mutate").send(push);
      } finally {
        save.mockRestore();
      }
      expect(failed.body.ack).toBeUndefined();
      expect(JSON.stringify(failed.body)).not.toContain("patient-jane-doe");
      expect(await stateOf(historyId, agent)).toEqual(before);

      const retried = await agent.post("/sync/mutate").send(push);

      expect(retried.body.ack).toBeDefined();
      const after = await stateOf(historyId, agent);
      expect(after.seq).toBeGreaterThan(before.seq);
      // The ack names the correcting save's seq, so its delta reaches the pushing client.
      expect(retried.body.ack.seq).toBe(after.seq);
      expect(await rowsOf(historyId)).toEqual(TWO_PROMPTS);
    });
  });

  describe("delete", () => {
    it("DELETE soft-deletes the history and marks its conversation deleted, and /gpt/prompt with that id is 404", async () => {
      const {conversationId, historyId} = await createMigrated();

      await agent.delete(`/gpt/histories/${historyId}`).expect(204);

      const history = await GptHistory.collection.findOne({
        _id: new mongoose.Types.ObjectId(historyId),
      });
      expect(history?.deleted).toBe(true);
      const conversation = await ConversationModel.collection.findOne({
        _id: new mongoose.Types.ObjectId(conversationId),
      });
      expect(conversation?.deleted).toBe(true);
      await agent.post("/gpt/prompt").send({historyId, prompt: "still there?"}).expect(404);
    });

    /** A chat a delete closed, as a process that exited before the soft delete leaves it. */
    const closeAsAbandonedDelete = async (
      closedAt: DateTime = DateTime.now()
    ): Promise<{
      conversationId: string;
      historyId: string;
    }> => {
      const created = await createMigrated();
      await ConversationModel.collection.updateOne(
        {_id: new mongoose.Types.ObjectId(created.conversationId)},
        {
          $set: {
            closed: true,
            deletesInFlight: [{at: closedAt.toJSDate(), id: crypto.randomUUID()}],
            queued: [],
          },
        }
      );
      return created;
    };

    it("reopens a live chat whose delete was abandoned long ago when its next prompt arrives", async () => {
      const {conversationId, historyId} = await closeAsAbandonedDelete(
        DateTime.now().minus({hours: 1})
      );

      const res = await agent.post("/gpt/prompt").send({historyId, prompt: "Hello again"});

      expect(res.status).toBe(200);
      const conversation = await ConversationModel.collection.findOne({
        _id: new mongoose.Types.ObjectId(conversationId),
      });
      expect(conversation?.closed).toBe(false);
      expect(conversation?.deletesInFlight ?? []).toEqual([]);
      expect(res.text).toContain("headless reply");
    });

    it("keeps a chat closed while its delete is recent, so a delete in flight is never undone", async () => {
      const {conversationId, historyId} = await closeAsAbandonedDelete();

      await agent.post("/gpt/prompt").send({historyId, prompt: "Hello again"});

      const conversation = await ConversationModel.collection.findOne({
        _id: new mongoose.Types.ObjectId(conversationId),
      });
      expect(conversation?.closed).toBe(true);
      expect(conversation?.deletesInFlight).toHaveLength(1);
    });

    it("finishes, on a later delete, a delete whose process exited after the soft delete", async () => {
      const abandoned = await closeAsAbandonedDelete(DateTime.now().minus({hours: 1}));
      // The exited delete's soft delete committed; its cleanup never ran.
      await GptHistory.collection.updateOne(
        {_id: new mongoose.Types.ObjectId(abandoned.historyId)},
        {$set: {deleted: true}}
      );
      const other = await createMigrated();

      await agent.delete(`/gpt/histories/${other.historyId}`).expect(204);

      // The sweep runs detached from the delete that started it.
      const abandonedId = new mongoose.Types.ObjectId(abandoned.conversationId);
      await waitUntil(
        async () =>
          (await ConversationModel.collection.findOne({_id: abandonedId}))?.deleted === true,
        {label: "abandoned delete finished", timeoutMs: 5000}
      );
      const conversation = await ConversationModel.collection.findOne({_id: abandonedId});
      expect(conversation?.deleted).toBe(true);
      expect(conversation?.closed).toBe(true);
    });

    it("answers a delete without waiting for the sweep of other processes' abandoned deletes", async () => {
      const {historyId} = await createMigrated();
      let releaseSweep: () => void = () => undefined;
      const sweepHeld = new Promise<void>((resolve) => {
        releaseSweep = resolve;
      });
      let isSweepStarted = false;
      const original = ConversationModel.find.bind(ConversationModel);
      // The sweep's candidate read hangs until the test lets it go.
      const spy = spyOn(ConversationModel, "find").mockImplementation(((...args: unknown[]) => {
        const filter = args[0] as Record<string, unknown> | undefined;
        if (filter?.["deletesInFlight.at"] === undefined) {
          return (original as (...rest: unknown[]) => unknown)(...args);
        }
        isSweepStarted = true;
        const held = {
          lean: async () => {
            await sweepHeld;
            return [];
          },
          limit: () => held,
          select: () => held,
        };
        return held;
      }) as never);
      try {
        await agent.delete(`/gpt/histories/${historyId}`).expect(204);
        expect(isSweepStarted).toBe(true);
      } finally {
        releaseSweep();
        spy.mockRestore();
      }
    });

    it("closes the chat and drops its queue before a host postDelete that fails runs (R16)", async () => {
      const {conversationId, historyId} = await createMigrated();
      await ConversationModel.collection.updateOne(
        {_id: new mongoose.Types.ObjectId(conversationId)},
        {
          $push: {
            queued: {
              content: "queued before the delete",
              requestId: "req-queued",
              submittedAt: new Date(),
              whenBusy: "queue",
            },
          },
        } as never
      );
      await served.close();
      const harness = await openHarness(model);
      served = await serveApp(
        buildApp({
          harness,
          historyOptions: {
            postDelete: async (): Promise<void> => {
              throw new Error("host cleanup failed");
            },
          },
          model,
        })
      );
      agent = await authAsUser(served.url, "notAdmin");

      // Whatever the route answers for the host's failure, the chat it deleted is closed.
      await agent.delete(`/gpt/histories/${historyId}`);

      const history = await GptHistory.collection.findOne({
        _id: new mongoose.Types.ObjectId(historyId),
      });
      expect(history?.deleted).toBe(true);
      const conversation = await ConversationModel.collection.findOne({
        _id: new mongoose.Types.ObjectId(conversationId),
      });
      expect(conversation?.closed).toBe(true);
      expect(conversation?.queued).toEqual([]);
    });

    it("reopens the chat when the soft delete fails after its close, and a retry deletes it", async () => {
      const {conversationId, historyId} = await createMigrated();
      const original = ConversationModel.collection.updateOne.bind(ConversationModel.collection);
      let isRaced = false;
      // A write that lands between the close and the soft delete: the save fails its version check.
      const spy = spyOn(ConversationModel.collection, "updateOne").mockImplementation(((
        ...args: unknown[]
      ) => {
        const query = (original as (...rest: unknown[]) => Promise<unknown>)(...args);
        if (isRaced || !isDeleteClose(args[1])) {
          return query;
        }
        isRaced = true;
        return query.then(async (result) => {
          await GptHistory.collection.updateOne(
            {_id: new mongoose.Types.ObjectId(historyId)},
            {$inc: {__v: 1}}
          );
          return result;
        });
      }) as never);
      try {
        const failed = await agent.delete(`/gpt/histories/${historyId}`);
        expect(failed.status).toBe(409);
      } finally {
        spy.mockRestore();
      }
      expect(isRaced).toBe(true);
      const history = await GptHistory.collection.findOne({
        _id: new mongoose.Types.ObjectId(historyId),
      });
      expect(history?.deleted).toBe(false);
      const reopened = await ConversationModel.collection.findOne({
        _id: new mongoose.Types.ObjectId(conversationId),
      });
      expect(reopened?.closed).toBe(false);
      expect(reopened?.deleted).toBe(false);

      await agent.delete(`/gpt/histories/${historyId}`).expect(204);
      const conversation = await ConversationModel.collection.findOne({
        _id: new mongoose.Types.ObjectId(conversationId),
      });
      expect(conversation?.closed).toBe(true);
      expect(conversation?.deleted).toBe(true);
    });

    it("keeps the chat closed when a failed delete's soft delete loses to another delete in flight", async () => {
      const {conversationId, historyId} = await createMigrated();
      const original = ConversationModel.collection.updateOne.bind(ConversationModel.collection);
      let isRaced = false;
      // After this delete closes the chat, a second delete closes it too (it holds its own token
      // and is about to tombstone the history), and its write fails this delete's version check.
      const spy = spyOn(ConversationModel.collection, "updateOne").mockImplementation(((
        ...args: unknown[]
      ) => {
        const query = (original as (...rest: unknown[]) => Promise<unknown>)(...args);
        if (isRaced || !isDeleteClose(args[1])) {
          return query;
        }
        isRaced = true;
        return query.then(async (result) => {
          await ConversationModel.collection.updateOne(
            {_id: new mongoose.Types.ObjectId(conversationId)},
            {
              $push: {deletesInFlight: {at: new Date(), id: "the-other-delete"}},
              $set: {closed: true},
            } as never
          );
          await GptHistory.collection.updateOne(
            {_id: new mongoose.Types.ObjectId(historyId)},
            {$inc: {__v: 1}}
          );
          return result;
        });
      }) as never);
      try {
        const failed = await agent.delete(`/gpt/histories/${historyId}`);
        expect(failed.status).toBe(409);
      } finally {
        spy.mockRestore();
      }

      expect(isRaced).toBe(true);
      const conversation = await ConversationModel.collection.findOne({
        _id: new mongoose.Types.ObjectId(conversationId),
      });
      expect(conversation?.closed).toBe(true);
      // Only the other delete's token is left: once it finishes or fails, nothing waits on this one.
      expect(
        (conversation?.deletesInFlight as Array<{id: string}> | undefined)?.map((token) => token.id)
      ).toEqual(["the-other-delete"]);
    });

    it("reopens the chat once the last of two overlapping failed deletes finishes, whatever their order", async () => {
      const {conversationId, historyId} = await createMigrated();
      const original = ConversationModel.collection.updateOne.bind(ConversationModel.collection);
      let arrived = 0;
      let releaseBoth: () => void = () => undefined;
      const bothArrived = new Promise<void>((resolve) => {
        releaseBoth = resolve;
      });
      const spy = spyOn(ConversationModel.collection, "updateOne").mockImplementation(((
        ...args: unknown[]
      ) => {
        const write = (): Promise<unknown> =>
          (original as (...rest: unknown[]) => Promise<unknown>)(...args);
        // Each delete's soft delete fails its version check: a write lands right after its close.
        if (isDeleteClose(args[1])) {
          return write().then(async (result) => {
            await GptHistory.collection.updateOne(
              {_id: new mongoose.Types.ObjectId(historyId)},
              {$inc: {__v: 1}}
            );
            return result;
          });
        }
        // Both failed deletes reach their token write while both tokens are still held.
        const filter = args[0] as Record<string, unknown> | undefined;
        if (filter?.["deletesInFlight.id"] === undefined || arrived >= 2) {
          return write();
        }
        arrived += 1;
        if (arrived === 2) {
          releaseBoth();
        }
        return bothArrived.then(write);
      }) as never);
      try {
        const [first, second] = await Promise.all([
          agent.delete(`/gpt/histories/${historyId}`),
          agent.delete(`/gpt/histories/${historyId}`),
        ]);
        expect([first.status, second.status]).toEqual([409, 409]);
      } finally {
        spy.mockRestore();
      }

      expect(arrived).toBe(2);
      const conversation = await ConversationModel.collection.findOne({
        _id: new mongoose.Types.ObjectId(conversationId),
      });
      expect(conversation?.closed).toBe(false);
      expect(conversation?.deleted).toBe(false);
      expect(conversation?.deletesInFlight ?? []).toEqual([]);
    });

    it("answers a retryable 503 with no error text, and deletes nothing, when closing the chat fails", async () => {
      const {conversationId, historyId} = await createMigrated();
      const SECRET = "lost primary at db-7.internal";
      const original = ConversationModel.collection.updateOne.bind(ConversationModel.collection);
      const spy = spyOn(ConversationModel.collection, "updateOne").mockImplementation(((
        ...args: unknown[]
      ) => {
        if (isDeleteClose(args[1])) {
          return Promise.reject(new Error(SECRET));
        }
        return (original as (...rest: unknown[]) => unknown)(...args);
      }) as never);
      let failed: supertest.Response;
      try {
        failed = await agent.delete(`/gpt/histories/${historyId}`);
      } finally {
        spy.mockRestore();
      }

      expect(failed.status).toBe(503);
      expect(JSON.stringify(failed.body)).not.toContain(SECRET);
      const history = await GptHistory.collection.findOne({
        _id: new mongoose.Types.ObjectId(historyId),
      });
      expect(history?.deleted).toBe(false);
      const conversation = await ConversationModel.collection.findOne({
        _id: new mongoose.Types.ObjectId(conversationId),
      });
      expect(conversation?.closed).not.toBe(true);
    });

    it("an admin deleting the owner's history also marks the linked conversation deleted", async () => {
      const {conversationId, historyId} = await createMigrated();

      await adminAgent.delete(`/gpt/histories/${historyId}`).expect(204);

      const conversation = await ConversationModel.collection.findOne({
        _id: new mongoose.Types.ObjectId(conversationId),
      });
      expect(conversation?.deleted).toBe(true);
    });
  });

  describe("a delete racing a first send's link of an empty history (D58)", () => {
    const createEmpty = async (): Promise<string> => {
      const created = await agent.post("/gpt/histories").send({}).expect(201);
      return String(created.body.data._id);
    };

    it("closes the conversation a send linked between the delete's read and its soft delete", async () => {
      const historyId = await createEmpty();
      const stored = await GptHistory.collection.findOne({
        _id: new mongoose.Types.ObjectId(historyId),
      });
      const conversation = await openHarnesses[0].createConversation({
        agent: CHAT_AGENT,
        historyId: new mongoose.Types.ObjectId(historyId),
        userId: stored?.userId as mongoose.Types.ObjectId,
      });
      const original = GptHistory.prototype.save;
      let isLinked = false;
      const spy = spyOn(GptHistory.prototype, "save").mockImplementation(async function (
        this: InstanceType<typeof GptHistory>,
        ...args: unknown[]
      ) {
        if (!isLinked && this.get("deleted") === true) {
          isLinked = true;
          await GptHistory.collection.updateOne(
            {_id: new mongoose.Types.ObjectId(historyId)},
            {$set: {conversationId: conversation.document._id}}
          );
        }
        return (original as (...rest: unknown[]) => unknown).apply(this, args);
      } as never);
      try {
        await agent.delete(`/gpt/histories/${historyId}`).expect(204);
      } finally {
        spy.mockRestore();
      }

      expect(isLinked).toBe(true);
      const after = await ConversationModel.collection.findOne({_id: conversation.document._id});
      expect(after?.closed).toBe(true);
    });

    it("runs no turn for a send whose link lands after the delete", async () => {
      const historyId = await createEmpty();
      const original = GptHistory.updateOne.bind(GptHistory);
      let isDeleted = false;
      const spy = spyOn(GptHistory, "updateOne").mockImplementation(((
        filter: Record<string, unknown>,
        ...rest: unknown[]
      ) => {
        if (!isDeleted && "$or" in filter && String(filter._id) === historyId) {
          isDeleted = true;
          return GptHistory.collection
            .updateOne({_id: new mongoose.Types.ObjectId(historyId)}, {$set: {deleted: true}})
            .then(() => (original as (...args: unknown[]) => unknown)(filter, ...rest));
        }
        return (original as (...args: unknown[]) => unknown)(filter, ...rest);
      }) as never);
      let status: number;
      try {
        status = (await agent.post("/gpt/prompt").send({historyId, prompt: "Hello"})).status;
      } finally {
        spy.mockRestore();
      }

      expect(isDeleted).toBe(true);
      expect(status).toBe(404);
      expect(await ConversationModel.collection.countDocuments({})).toBe(0);
      expect(model.doStream).not.toHaveBeenCalled();
    });
  });

  describe("a stale delete (R23 codex R4)", () => {
    it("deletes nothing when a later prompt reopened the chat after the delete closed it", async () => {
      const {conversationId, historyId} = await createMigrated();
      const conversationObjectId = new mongoose.Types.ObjectId(conversationId);
      const original = GptHistory.prototype.save;
      let isReopened = false;
      // The delete stalls between its close and its soft delete for longer than any delete takes,
      // and a prompt to the still-listed history reopens the chat meanwhile.
      const spy = spyOn(GptHistory.prototype, "save").mockImplementation(async function (
        this: InstanceType<typeof GptHistory>,
        ...args: unknown[]
      ) {
        if (!isReopened && this.get("deleted") === true) {
          isReopened = true;
          await ageDeleteTokens(conversationObjectId);
          await reopenAfterAbandonedDeletes({
            conversationId: conversationObjectId,
            historyId: new mongoose.Types.ObjectId(historyId),
          });
        }
        return (original as (...rest: unknown[]) => unknown).apply(this, args);
      } as never);
      let status: number;
      try {
        status = (await agent.delete(`/gpt/histories/${historyId}`)).status;
      } finally {
        spy.mockRestore();
      }

      expect(isReopened).toBe(true);
      expect(status).toBe(409);
      const history = await GptHistory.collection.findOne({
        _id: new mongoose.Types.ObjectId(historyId),
      });
      expect(history?.deleted).not.toBe(true);
      const conversation = await ConversationModel.collection.findOne({_id: conversationObjectId});
      expect(conversation?.deleted).not.toBe(true);
      expect(conversation?.closed).toBe(false);
      // The chat still takes prompts, and a retried delete deletes it.
      await agent.delete(`/gpt/histories/${historyId}`).expect(204);
    });

    it("leaves a token on a conversation it closed after its soft delete, for a sweep", async () => {
      const historyId = String(
        (await agent.post("/gpt/histories").send({}).expect(201)).body.data._id
      );
      const stored = await GptHistory.collection.findOne({
        _id: new mongoose.Types.ObjectId(historyId),
      });
      const conversation = await openHarnesses[0].createConversation({
        agent: CHAT_AGENT,
        historyId: new mongoose.Types.ObjectId(historyId),
        userId: stored?.userId as mongoose.Types.ObjectId,
      });
      const conversationId = conversation.document._id as mongoose.Types.ObjectId;
      const originalSave = GptHistory.prototype.save;
      let isLinked = false;
      // A first send links the empty history between the delete's read and its soft delete.
      const saveSpy = spyOn(GptHistory.prototype, "save").mockImplementation(async function (
        this: InstanceType<typeof GptHistory>,
        ...args: unknown[]
      ) {
        if (!isLinked && this.get("deleted") === true) {
          isLinked = true;
          await GptHistory.collection.updateOne(
            {_id: new mongoose.Types.ObjectId(historyId)},
            {$set: {conversationId}}
          );
        }
        return (originalSave as (...rest: unknown[]) => unknown).apply(this, args);
      } as never);
      // The process is lost after the delete closed that conversation and before its cleanup.
      const dropSpy = spyOn(ConversationModel, "updateOne").mockImplementation((() => {
        throw new Error("process lost");
      }) as never);
      try {
        await agent.delete(`/gpt/histories/${historyId}`);
      } finally {
        saveSpy.mockRestore();
        dropSpy.mockRestore();
      }

      expect(isLinked).toBe(true);
      const closed = await ConversationModel.collection.findOne({_id: conversationId});
      expect(closed?.closed).toBe(true);
      expect(closed?.deleted).not.toBe(true);
      expect(closed?.deletesInFlight?.length).toBe(1);
      await ageDeleteTokens(conversationId);
      expect(await finishAbandonedChatDeletes({chat: undefined, force: true})).toBe(1);
      expect((await ConversationModel.collection.findOne({_id: conversationId}))?.deleted).toBe(
        true
      );
    });
  });

  describe("a delete racing a send's migration of a non-empty history", () => {
    /** A history with a transcript and no conversation, as the legacy engine left it. */
    const createLegacy = async (): Promise<string> => {
      const owner = await terrenoUserModel.collection.findOne({email: OWNER_USER.email});
      const inserted = await GptHistory.collection.insertOne({
        __v: 0,
        created: new Date(),
        deleted: false,
        prompts: TWO_PROMPTS,
        title: "Legacy",
        updated: new Date(),
        userId: owner?._id,
      });
      return String(inserted.insertedId);
    };

    it("answers a send 404 and runs no turn when the delete lands before the migration's link", async () => {
      const historyId = await createLegacy();
      const original = GptHistory.updateOne.bind(GptHistory);
      let isDeleted = false;
      const spy = spyOn(GptHistory, "updateOne").mockImplementation(((
        filter: Record<string, unknown>,
        ...rest: unknown[]
      ) => {
        if (!isDeleted && "$or" in filter && String(filter._id) === historyId) {
          isDeleted = true;
          return GptHistory.collection
            .updateOne({_id: new mongoose.Types.ObjectId(historyId)}, {$set: {deleted: true}})
            .then(() => (original as (...args: unknown[]) => unknown)(filter, ...rest));
        }
        return (original as (...args: unknown[]) => unknown)(filter, ...rest);
      }) as never);
      let status: number;
      try {
        status = (await agent.post("/gpt/prompt").send({historyId, prompt: "Hello"})).status;
      } finally {
        spy.mockRestore();
      }

      expect(isDeleted).toBe(true);
      expect(status).toBe(404);
      expect(await ConversationModel.collection.countDocuments({deleted: {$ne: true}})).toBe(0);
      expect(model.doStream).not.toHaveBeenCalled();
    });

    it("answers 409 to a delete whose read came before the migration's link, and a retry deletes the chat", async () => {
      const historyId = await createLegacy();
      const original = GptHistory.prototype.save;
      let migrated: mongoose.Types.ObjectId | undefined;
      // The migration links the history after the delete read it, before its soft delete saves.
      const spy = spyOn(GptHistory.prototype, "save").mockImplementation(async function (
        this: InstanceType<typeof GptHistory>,
        ...args: unknown[]
      ) {
        if (!migrated && this.get("deleted") === true) {
          migrated = await migrateOnDemand({
            harness: openHarnesses[0],
            historyId: new mongoose.Types.ObjectId(historyId),
          });
        }
        return (original as (...rest: unknown[]) => unknown).apply(this, args);
      } as never);
      let status: number;
      try {
        status = (await agent.delete(`/gpt/histories/${historyId}`)).status;
      } finally {
        spy.mockRestore();
      }

      expect(migrated).toBeDefined();
      expect(status).toBe(409);
      const kept = await GptHistory.collection.findOne({
        _id: new mongoose.Types.ObjectId(historyId),
      });
      expect(kept?.deleted).toBe(false);
      expect(String(kept?.conversationId)).toBe(String(migrated));

      await agent.delete(`/gpt/histories/${historyId}`).expect(204);
      const history = await GptHistory.collection.findOne({
        _id: new mongoose.Types.ObjectId(historyId),
      });
      expect(history?.deleted).toBe(true);
      const conversation = await ConversationModel.collection.findOne({_id: migrated});
      expect(conversation?.closed).toBe(true);
      expect(conversation?.deleted).toBe(true);
    });
  });

  describe("on an instance without a harness (rollback or mixed deployment)", () => {
    let legacy: ServedApp;
    let legacyAgent: Agent;

    beforeEach(async () => {
      legacy = await serveApp(buildApp({model}));
      legacyAgent = await authAsUser(legacy.url, "notAdmin");
    });

    afterEach(async () => {
      await legacy.close();
    });

    it("PATCH and a sync push leave a linked history's transcript unchanged", async () => {
      const {historyId} = await createMigrated();

      await legacyAgent
        .patch(`/gpt/histories/${historyId}`)
        .send({prompts: [{text: "rewritten", type: "user"}, TWO_PROMPTS[1]]})
        .expect(200);
      const userId = String((await GptHistory.findById(historyId))?.userId);
      const snapshot = await legacyAgent
        .get(`/sync/snapshot?stream=${encodeURIComponent(`gpt/histories|owner:${userId}`)}`)
        .expect(200);
      const baseSeq = (snapshot.body.entities as Array<{id: string; seq: number}>).find(
        (entity) => entity.id === historyId
      )?.seq as number;
      const pushed = await legacyAgent.post("/sync/mutate").send({
        baseVersion: baseSeq,
        collection: "gpt/histories",
        data: {prompts: [{text: "client edit", type: "user"}, TWO_PROMPTS[1]]},
        id: historyId,
        mutationId: `legacy-edit-${historyId}`,
        operation: "update",
      });

      expect(pushed.status).toBe(200);
      expect(await rowsOf(historyId)).toEqual(TWO_PROMPTS);
    });

    it("keeps PATCH and sync push writes to a legacy history whose link is an explicit null", async () => {
      const created = await legacyAgent
        .post("/gpt/histories")
        .send({prompts: TWO_PROMPTS})
        .expect(201);
      const historyId = String(created.body.data._id);
      await GptHistory.collection.updateOne(
        {_id: new mongoose.Types.ObjectId(historyId)},
        {$set: {conversationId: null}}
      );
      const patched = [{text: "rewritten", type: "user"}, TWO_PROMPTS[1]];

      await legacyAgent.patch(`/gpt/histories/${historyId}`).send({prompts: patched}).expect(200);
      expect((await rowsOf(historyId))[0]).toMatchObject({text: "rewritten"});
      const userId = String((await GptHistory.findById(historyId))?.userId);
      const snapshot = await legacyAgent
        .get(`/sync/snapshot?stream=${encodeURIComponent(`gpt/histories|owner:${userId}`)}`)
        .expect(200);
      const baseSeq = (snapshot.body.entities as Array<{id: string; seq: number}>).find(
        (entity) => entity.id === historyId
      )?.seq as number;
      const pushed = await legacyAgent.post("/sync/mutate").send({
        baseVersion: baseSeq,
        collection: "gpt/histories",
        data: {prompts: [{text: "client edit", type: "user"}, TWO_PROMPTS[1]]},
        id: historyId,
        mutationId: `legacy-null-link-${historyId}`,
        operation: "update",
      });

      expect(pushed.status).toBe(200);
      expect((await rowsOf(historyId))[0]).toMatchObject({text: "client edit"});
    });

    it("DELETE marks the linked conversation deleted too", async () => {
      const {conversationId, historyId} = await createMigrated();

      await legacyAgent.delete(`/gpt/histories/${historyId}`).expect(204);

      const conversation = await ConversationModel.collection.findOne({
        _id: new mongoose.Types.ObjectId(conversationId),
      });
      expect(conversation?.deleted).toBe(true);
    });

    it("leaves a chat another instance still runs closed and recoverable, never tombstoned (R23 codex R3)", async () => {
      await Promise.all(openHarnesses.splice(0).map((harness) => harness.stop()));
      await served.close();
      const hang = deferred();
      model = createScriptedModel({steps: []});
      model.doStream.mockImplementation((async () => {
        await hang.promise;
        throw new Error("abandoned");
      }) as never);
      const harness = await openHarness(model);
      served = await serveApp(buildApp({harness, model}));
      agent = await authAsUser(served.url, "notAdmin");
      const {conversationId, historyId} = await createMigrated();
      const conversationObjectId = new mongoose.Types.ObjectId(conversationId);
      const isRunning = async (): Promise<boolean> =>
        (await TaskModel.countDocuments({
          "ownership.id": conversationObjectId,
          status: {$nin: [...HARNESS_TERMINAL_STATUSES]},
        })) > 0;
      // A runner executes the turn under a live lease, not merely queued.
      const isLeased = async (): Promise<boolean> =>
        (await TaskModel.countDocuments({
          "lease.expiresAt": {$gt: new Date()},
          "ownership.id": conversationObjectId,
          status: "running",
        })) > 0;
      // The harness instance runs a turn; the delete lands on the legacy instance.
      const turn = agent
        .post(`/gpt/histories/${historyId}/turn`)
        .send({prompt: "more"})
        .then(
          () => undefined,
          () => undefined
        );
      await waitUntil(isLeased, {label: "running turn"});
      try {
        await legacyAgent.delete(`/gpt/histories/${historyId}`).expect(204);
        const conversation = await ConversationModel.collection.findOne({
          _id: conversationObjectId,
        });
        expect(conversation?.closed).toBe(true);
        expect(conversation?.deleted).not.toBe(true);
        expect(conversation?.deletesInFlight?.length).toBe(1);
      } finally {
        hang.resolve();
        await turn;
      }
      // Once nothing runs, a sweep on any instance (the legacy one too) finishes the delete.
      await waitUntil(async () => !(await isRunning()), {label: "turn ended"});
      await ageDeleteTokens(conversationObjectId);
      expect(await finishAbandonedChatDeletes({chat: undefined, force: true})).toBe(1);
      expect(
        (await ConversationModel.collection.findOne({_id: conversationObjectId}))?.deleted
      ).toBe(true);
    });
  });

  describe("headless turn", () => {
    it("runs on the harness and returns {historyId, text}", async () => {
      const {conversationId, historyId} = await createMigrated();

      const res = await agent.post(`/gpt/histories/${historyId}/turn`).send({prompt: "more"});

      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({historyId, text: "headless reply"});
      expect(res.body.data.pendingAsk).toBeUndefined();
      expect(await MessageModel.countDocuments({conversationId})).toBe(4);
      expect((await rowsOf(historyId)).map((row) => row.text)).toEqual([
        "first question",
        "first answer",
        "more",
        "headless reply",
      ]);
    });

    it("runs a history with no conversation on the harness, linking it first", async () => {
      const created = await agent.post("/gpt/histories").send({title: "Empty"}).expect(201);
      const historyId = String(created.body.data._id);
      expect((await GptHistory.findById(historyId))?.get("conversationId")).toBeUndefined();

      const res = await agent.post(`/gpt/histories/${historyId}/turn`).send({prompt: "hi"});

      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({historyId, text: "headless reply"});
      const conversationId = (await GptHistory.findById(historyId))?.get("conversationId");
      expect(conversationId).toBeDefined();
      expect(await TaskModel.countDocuments({"ownership.id": conversationId})).toBe(1);
      expect(await MessageModel.countDocuments({conversationId})).toBe(2);
    });

    it("answers 504 when the turn does not finish within headlessTurnTimeoutMs", async () => {
      await Promise.all(openHarnesses.splice(0).map((harness) => harness.stop()));
      await served.close();
      const hang = deferred();
      model = createScriptedModel({steps: []});
      model.doStream.mockImplementation((async () => {
        await hang.promise;
        throw new Error("abandoned");
      }) as never);
      const harness = await openHarness(model);
      served = await serveApp(
        buildApp({chatOptions: {headlessTurnTimeoutMs: 500}, harness, model})
      );
      agent = await authAsUser(served.url, "notAdmin");
      const {historyId} = await createMigrated();

      try {
        const res = await agent.post(`/gpt/histories/${historyId}/turn`).send({prompt: "more"});

        expect(res.status).toBe(504);
      } finally {
        hang.resolve();
      }
    });

    it("answers 504 when preparing the turn outlasts headlessTurnTimeoutMs", async () => {
      await Promise.all(openHarnesses.splice(0).map((harness) => harness.stop()));
      await served.close();
      const hang = deferred();
      model = createScriptedModel({steps: [textStep("late")]});
      const harness = await openHarness(model);
      served = await serveApp(
        buildApp({
          chatOptions: {
            // A host hook that hangs while the turn is prepared, before the turn starts.
            defaultSystemPrompt: async () => {
              await hang.promise;
              return "late";
            },
            headlessTurnTimeoutMs: 500,
          },
          harness,
          model,
        })
      );
      agent = await authAsUser(served.url, "notAdmin");
      const {historyId} = await createMigrated();

      try {
        const res = await agent
          .post(`/gpt/histories/${historyId}/turn`)
          .send({prompt: "more"})
          .timeout(5000);

        expect(res.status).toBe(504);
      } finally {
        hang.resolve();
      }
    });

    it("returns the generated title when the history had none", async () => {
      const created = await agent
        .post("/gpt/histories")
        .send({prompts: [{text: "hello", type: "user"}]})
        .expect(201);
      const historyId = String(created.body.data._id);

      const res = await agent.post(`/gpt/histories/${historyId}/turn`).send({prompt: "more"});

      expect(res.status).toBe(200);
      const stored = (await GptHistory.findById(historyId))?.title;
      expect(stored).toBeString();
      expect(stored?.length).toBeGreaterThan(0);
      expect(res.body.data.title).toBe(stored);
    });
  });

  describe("headless turn and pendingAsks with an ask", () => {
    beforeEach(async () => {
      await Promise.all(openHarnesses.splice(0).map((harness) => harness.stop()));
      await served.close();
      await start([toolCallStep(PLAN_ASK_CALL), textStep("Plan ready")]);
    });

    const askTurn = async (): Promise<string> => {
      const {historyId} = await createMigrated();
      const res = await agent.post(`/gpt/histories/${historyId}/turn`).send({prompt: "Set up"});
      expect(res.status).toBe(200);
      expect(res.body.data.pendingAsk).toMatchObject({toolCallId: "call_plan"});
      return historyId;
    };

    it("a turn that asks returns pendingAsk, and GET /gpt/histories/pendingAsks lists it for the owner", async () => {
      const historyId = await askTurn();

      const res = await agent.get("/gpt/histories/pendingAsks");

      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(1);
      expect(JSON.stringify(res.body.data[0])).toContain("call_plan");
      expect(JSON.stringify(res.body.data[0])).toContain(historyId);
      const others = await otherAgent.get("/gpt/histories/pendingAsks");
      expect(others.status).toBe(200);
      expect(others.body.data).toEqual([]);
    });

    it("an askResponse answers the ask and returns the reply text", async () => {
      const historyId = await askTurn();

      const res = await agent.post(`/gpt/histories/${historyId}/turn`).send({
        askResponse: {action: "accept", content: {selected: ["team"]}, toolCallId: "call_plan"},
      });

      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({historyId, text: "Plan ready"});
      expect(res.body.data.pendingAsk).toBeUndefined();
    });

    it("a simple-card buttonId answers the ask and returns the reply text", async () => {
      const historyId = await askTurn();

      const res = await agent
        .post(`/gpt/histories/${historyId}/turn`)
        .send({buttonId: "option:team", toolCallId: "call_plan"});

      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({historyId, text: "Plan ready"});
      expect(res.body.data.pendingAsk).toBeUndefined();
    });
  });

  describe("permissions", () => {
    it("a user who does not own the history gets 403 on rating, PATCH, DELETE and the turn", async () => {
      const {historyId} = await createMigrated();

      await otherAgent
        .patch(`/gpt/histories/${historyId}/rating`)
        .send({promptIndex: 1, rating: "up"})
        .expect(403);
      await otherAgent.patch(`/gpt/histories/${historyId}`).send({title: "Mine now"}).expect(403);
      await otherAgent.delete(`/gpt/histories/${historyId}`).expect(403);
      await otherAgent.post(`/gpt/histories/${historyId}/turn`).send({prompt: "hi"}).expect(403);

      expect((await GptHistory.findById(historyId))?.title).toBe("Seeded");
      expect(
        (await GptHistory.collection.findOne({_id: new mongoose.Types.ObjectId(historyId)}))
          ?.deleted
      ).not.toBe(true);
    });

    it("an admin gets 403 on the owners-only headless turn and sees none of the owner's pending asks", async () => {
      const {historyId} = await createMigrated();

      await adminAgent.post(`/gpt/histories/${historyId}/turn`).send({prompt: "hi"}).expect(403);
      const asks = await adminAgent.get("/gpt/histories/pendingAsks").expect(200);
      expect(asks.body.data).toEqual([]);
    });

    it("a request with no token gets 401 on every route", async () => {
      const {historyId} = await createMigrated();
      const anonymous = supertest(served.url);

      await anonymous
        .patch(`/gpt/histories/${historyId}/rating`)
        .send({promptIndex: 1, rating: "up"})
        .expect(401);
      await anonymous.patch(`/gpt/histories/${historyId}`).send({title: "x"}).expect(401);
      await anonymous.delete(`/gpt/histories/${historyId}`).expect(401);
      await anonymous.post(`/gpt/histories/${historyId}/turn`).send({prompt: "hi"}).expect(401);
      await anonymous.get("/gpt/histories/pendingAsks").expect(401);
    });
  });
});
