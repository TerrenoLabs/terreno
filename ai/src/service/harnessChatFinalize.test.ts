import {afterEach, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout} from "bun:test";
import {z} from "@terreno/api";
import type {LanguageModel} from "ai";
import type express from "express";
import {DateTime} from "luxon";
import mongoose from "mongoose";

import {defineAgent, defineTool, Harness, InProcessRunner} from "../harness/harness";
import {registerHarnessConversation} from "../harness/models/harnessConversation";
import {registerHarnessEvent} from "../harness/models/harnessEvent";
import {registerHarnessMessage} from "../harness/models/harnessMessage";
import {registerHarnessOwner} from "../harness/models/harnessOwner";
import {registerHarnessTask} from "../harness/models/harnessTask";
import {GptHistory} from "../models/gptHistory";
import {createLocalObservabilityPlugin} from "../observability/local/localPlugin";
import {registerObsSpan} from "../observability/local/models/obsSpan";
import {registerObsTrace} from "../observability/local/models/obsTrace";
import {
  buildApp,
  createScriptedModel,
  type Deferred,
  deferred,
  PLAN_ASK_CALL,
  type ScriptedModel,
  textStep,
  textThenFailureStep,
  toolCallStep,
} from "../tests/chatHarness";
import {ensureTestUsers} from "../tests/helpers";
import type {GptRouteOptions} from "../types";
import {
  HARNESS_EVENT_TYPES,
  type HarnessTurnFinalizer,
  type HarnessTurnOutcomeWrite,
} from "../types/harness";
import {projectGptHistory} from "./gptProjection";
import {
  createAnswerRestoreWriter,
  createChatTurnFinalizer,
  finishedTurnFrames,
} from "./harnessChat";
import {interruptConversation} from "./harnessChatControl";
import type {TurnEventPayload} from "./harnessTurnFrames";

setDefaultTimeout(30_000);

// Long enough that no event-loop stall under suite load lapses a live process's lease: a lapsed
// lease re-runs a phase and consumes a scripted step twice. The recovery test lapses the dead
// process's leases with `lapseLeasesOf` instead of waiting them out.
const LEASE_MS = 5000;

const MODEL_REF = {modelId: "scripted-model", provider: "mock-provider"};
const INVALID_BLOCKS = "Hello durable world";

const CHAT_AGENT = defineAgent({
  context: {compactionModel: MODEL_REF},
  instructions: "You are a helpful chat agent.",
  model: MODEL_REF,
  name: "terreno.gpt.chat",
});

const ONE_STEP_AGENT = defineAgent({
  instructions: "Look things up.",
  maxSteps: 1,
  model: MODEL_REF,
  name: "test.oneStep",
  tools: [
    defineTool({
      description: "Look something up",
      execute: async () => ({found: true}),
      name: "lookup",
      parameters: z.object({}),
    }),
  ],
});

const openHarnesses: Harness[] = [];
const hung: Deferred[] = [];

const openHarness = async ({
  isDead,
  model,
  ownerId,
}: {
  isDead?: () => boolean;
  model: ScriptedModel;
  ownerId?: string;
}): Promise<Harness> => {
  const harness = await Harness.open({
    commitWriters: [projectGptHistory],
    models: () => model as unknown as LanguageModel,
    registry: [CHAT_AGENT, ONE_STEP_AGENT],
    runner: new InProcessRunner({
      heartbeatInterval: {milliseconds: 50},
      leaseDuration: {milliseconds: LEASE_MS},
      pollInterval: {milliseconds: 20},
      ...(ownerId ? {ownerId} : {}),
    }),
    ...(isDead ? {testHooks: {isHeartbeatSuspended: isDead}} : {}),
  } as unknown as Parameters<typeof Harness.open>[0]);
  openHarnesses.push(harness);
  await harness.start();
  return harness;
};

/** Registers the chat routes (and with them the turn finalizer) without serving any request. */
const registerRoutes = ({
  harness,
  model,
  ...options
}: {harness: Harness; model: ScriptedModel} & Partial<GptRouteOptions>): express.Application =>
  buildApp({harness, model, ...options});

/** A chat the way `/gpt/prompt` makes one: a conversation and the history that projects it. */
const createChat = async (
  harness: Harness,
  uiBlocks?: boolean
): Promise<{conversationId: mongoose.Types.ObjectId; historyId: mongoose.Types.ObjectId}> => {
  const historyId = new mongoose.Types.ObjectId();
  const userId = new mongoose.Types.ObjectId();
  const conversation = await harness.createConversation({
    agent: CHAT_AGENT,
    historyId,
    ...(uiBlocks === undefined ? {} : {uiBlocks}),
    userId,
  });
  await GptHistory.create({
    _id: historyId,
    conversationId: conversation.id,
    prompts: [],
    userId,
  });
  return {conversationId: conversation.document._id, historyId};
};

/** Submits a prompt straight to the harness, with no HTTP client reading the turn. */
const submitUnread = async ({
  conversationId,
  harness,
  prompt,
}: {
  conversationId: mongoose.Types.ObjectId;
  harness: Harness;
  prompt: string;
}): Promise<string> => {
  const conversation = await harness.conversation(conversationId);
  const task = await conversation.submit({content: prompt, requestId: `req-${prompt}`});
  return String(task._id);
};

const waitFor = async <T>(
  read: () => Promise<T | undefined>,
  label: string,
  timeoutMs = 15_000
): Promise<T> => {
  const deadline = DateTime.now().plus({milliseconds: timeoutMs});
  for (;;) {
    const value = await read();
    if (value !== undefined) {
      return value;
    }
    if (DateTime.now() > deadline) {
      throw new Error(`Timed out waiting for ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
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
    return heldOwners === 0 && heldTasks === 0 ? true : undefined;
  }, `another process to take over the leases of ${deadOwnerId}`);
};

describe("a chat turn finalizes itself inside the durable turn", () => {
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
    for (const gate of hung.splice(0)) {
      gate.resolve();
    }
    await Promise.all(openHarnesses.splice(0).map((harness) => harness.stop()));
  });

  it("stores the validated blocks reply and a title with no client attached", async () => {
    const model = createScriptedModel({steps: [textStep(INVALID_BLOCKS)]});
    const harness = await openHarness({model});
    registerRoutes({harness, model, uiBlocks: true});
    const {conversationId, historyId} = await createChat(harness);

    const turnTaskId = await submitUnread({conversationId, harness, prompt: "hi"});
    const task = await harness.waitForTask(turnTaskId);

    expect(task.status).toBe("completed");
    const history = await GptHistory.findById(historyId).lean();
    const reply = history?.prompts.find((row) => row.type === "assistant");
    expect(reply?.text).toContain("Block validation errors");
    expect(reply?.streamId).toBe(turnTaskId);
    expect(history?.title).toBe("Workspace setup");
    // The finished event carries what every stream sends.
    const [finished] = await registerHarnessEvent()
      .find({"payload.turnTaskId": turnTaskId, type: HARNESS_EVENT_TYPES.turnFinished})
      .lean();
    const payload = (finished?.payload ?? {}) as TurnEventPayload;
    const chat = (
      payload.outcome?.result?.finalized as {chat?: Record<string, unknown>} | undefined
    )?.chat as {blocks?: {ok: boolean}; shown?: string} | undefined;
    expect(chat?.blocks?.ok).toBe(false);
    expect(chat?.shown).toBe(INVALID_BLOCKS);
  });

  it("reports the title the user gave the chat while its title was being generated", async () => {
    const titling = deferred();
    const release = deferred();
    hung.push(release);
    const model = createScriptedModel({steps: [textStep("The whole reply")]});
    model.doGenerate.mockImplementation((async () => {
      titling.resolve();
      await release.promise;
      return {
        content: [{text: "Generated title", type: "text" as const}],
        finishReason: "stop" as const,
        usage: {inputTokens: 1, outputTokens: 1, totalTokens: 2},
      };
    }) as never);
    const harness = await openHarness({model});
    registerRoutes({harness, model});
    const {conversationId, historyId} = await createChat(harness, false);
    const turnTaskId = await submitUnread({conversationId, harness, prompt: "hi"});
    await titling.promise;

    // The user renames the chat before the generated title commits.
    await GptHistory.updateOne({_id: historyId}, {$set: {title: "My own title"}});
    release.resolve();
    expect((await harness.waitForTask(turnTaskId)).status).toBe("completed");
    const [finished] = await registerHarnessEvent()
      .find({"payload.turnTaskId": turnTaskId, type: HARNESS_EVENT_TYPES.turnFinished})
      .lean();

    const {title} = await finishedTurnFrames({
      conversationId,
      historyId,
      isHoldingText: false,
      options: {} as GptRouteOptions,
      payload: (finished?.payload ?? {}) as TurnEventPayload,
      sentText: "The whole reply",
      turnTaskId,
    });

    expect((await GptHistory.findById(historyId).lean())?.title).toBe("My own title");
    expect(title).toBe("My own title");
  });

  it("never writes a block reply's draft to the history before it is validated and sanitized", async () => {
    const DRAFT = 'v: 1\nblocks:\n  - type: html\n    html: "<p>Hi</p><script>steal(1)</script>"\n';
    const model = createScriptedModel({steps: [textStep(DRAFT)]});
    const harness = await openHarness({model});
    registerRoutes({harness, model, uiBlocks: {html: true}});
    const {conversationId, historyId} = await createChat(harness);
    // Every write to the history is what a sync client could read.
    const changes: string[] = [];
    const watch = GptHistory.collection.watch([], {fullDocument: "updateLookup"});
    watch.on("change", (change) => {
      changes.push(JSON.stringify(change));
    });
    try {
      const turnTaskId = await submitUnread({conversationId, harness, prompt: "hi"});
      await harness.waitForTask(turnTaskId);
      const reply = await waitFor(async () => {
        const history = await GptHistory.findById(historyId).lean();
        const row = history?.prompts.find((candidate) => candidate.type === "assistant");
        return row?.text ? row : undefined;
      }, "the finalized reply");
      await waitFor(
        async () => (changes.some((change) => change.includes("Hi")) ? true : undefined),
        "the change stream saw the reply"
      );

      expect(reply.text).toContain("<p>Hi</p>");
      expect(reply.text).not.toContain("<script>");
      expect(reply.streamId).toBe(turnTaskId);
      expect(changes.join("\n")).not.toContain("steal(1)");
    } finally {
      await watch.close();
    }
  });

  it("stores a block reply's text when the follow-up model factory fails", async () => {
    const DOCUMENT = 'v: 1\nblocks:\n  - type: text\n    text: "Hi there"\n';
    const model = createScriptedModel({steps: [textStep(DOCUMENT)]});
    const harness = await openHarness({model});
    registerRoutes({
      createServerModelFn: () => {
        throw new Error("model factory is down");
      },
      harness,
      model,
      uiBlocks: {repair: true},
    });
    const {conversationId, historyId} = await createChat(harness);
    const turnTaskId = await submitUnread({conversationId, harness, prompt: "hi"});
    await harness.waitForTask(turnTaskId);

    const reply = await waitFor(async () => {
      const history = await GptHistory.findById(historyId).lean();
      const row = history?.prompts.find((candidate) => candidate.type === "assistant");
      return row?.text ? row : undefined;
    }, "the stored reply");
    expect(reply.text).toContain("Hi there");
  });

  it("keeps the text a plain reply streamed before its request failed, even with a blocks: line", async () => {
    const PROSE = "Here:\nblocks: three of them\n";
    const model = createScriptedModel({steps: [textThenFailureStep(PROSE, "provider dropped")]});
    const harness = await openHarness({model});
    registerRoutes({harness, model});
    const {conversationId, historyId} = await createChat(harness);
    const turnTaskId = await submitUnread({conversationId, harness, prompt: "hi"});
    await harness.waitForTask(turnTaskId);

    const row = await waitFor(async () => {
      const history = await GptHistory.findById(historyId).lean();
      return history?.prompts.find((candidate) => candidate.type === "assistant");
    }, "the failed reply row");
    expect(row).toMatchObject({status: "error", text: PROSE});
  });

  it("never writes the draft of a block reply whose request failed to the history", async () => {
    const DRAFT = 'v: 1\nblocks:\n  - type: html\n    html: "<p>Hi</p><script>steal(2)</script>"\n';
    const model = createScriptedModel({steps: [textThenFailureStep(DRAFT, "provider dropped")]});
    const harness = await openHarness({model});
    registerRoutes({harness, model, uiBlocks: {html: true}});
    const {conversationId, historyId} = await createChat(harness);
    const changes: string[] = [];
    const watch = GptHistory.collection.watch([], {fullDocument: "updateLookup"});
    watch.on("change", (change) => {
      changes.push(JSON.stringify(change));
    });
    try {
      const turnTaskId = await submitUnread({conversationId, harness, prompt: "hi"});
      const task = await harness.waitForTask(turnTaskId);
      expect(task.status).toBe("failed");
      const row = await waitFor(async () => {
        const history = await GptHistory.findById(historyId).lean();
        return history?.prompts.find((candidate) => candidate.type === "assistant");
      }, "the failed reply row");
      await waitFor(
        async () => (changes.some((change) => change.includes(turnTaskId)) ? true : undefined),
        "the change stream saw the failed row"
      );

      expect(row.status).toBe("error");
      expect(row.text).toBe("");
      expect(changes.join("\n")).not.toContain("steal(2)");
    } finally {
      await watch.close();
    }
  });

  it("keeps a plain chat's failed reply, even when it holds a bare blocks: line", async () => {
    const FORMAT = "The format is:\nblocks:\n  - type: text\n";
    const model = createScriptedModel({steps: [textThenFailureStep(FORMAT, "provider dropped")]});
    const harness = await openHarness({model});
    registerRoutes({harness, model});
    const {conversationId, historyId} = await createChat(harness, false);
    const turnTaskId = await submitUnread({conversationId, harness, prompt: "hi"});
    await harness.waitForTask(turnTaskId);

    const row = await waitFor(async () => {
      const history = await GptHistory.findById(historyId).lean();
      return history?.prompts.find((candidate) => candidate.type === "assistant");
    }, "the failed reply row");
    expect(row).toMatchObject({status: "error", text: FORMAT});
  });

  it("replays a failed blocks chat's reply with nothing the finalizer did not sanitize", async () => {
    const PROSE = "Hello <script>steal(7)</script>";
    const model = createScriptedModel({steps: [textThenFailureStep(PROSE, "provider dropped")]});
    const harness = await openHarness({model});
    const options = {uiBlocks: {html: true}} as Partial<GptRouteOptions>;
    registerRoutes({harness, model, ...options});
    const {conversationId, historyId} = await createChat(harness, true);
    const turnTaskId = await submitUnread({conversationId, harness, prompt: "hi"});
    expect((await harness.waitForTask(turnTaskId)).status).toBe("failed");
    const [finished] = await registerHarnessEvent()
      .find({"payload.turnTaskId": turnTaskId, type: HARNESS_EVENT_TYPES.turnFinished})
      .lean();

    const {frames} = await finishedTurnFrames({
      conversationId,
      historyId,
      isHoldingText: true,
      options: options as GptRouteOptions,
      payload: (finished?.payload ?? {}) as TurnEventPayload,
      sentText: "",
      turnTaskId,
    });

    expect(JSON.stringify(frames)).not.toContain("steal(7)");
    expect(frames.some((frame) => "error" in frame)).toBe(true);
    const row = (await GptHistory.findById(historyId).lean())?.prompts.find(
      (candidate) => candidate.type === "assistant"
    );
    expect(row).toMatchObject({status: "error", text: ""});
  });

  it("marks a block reply stopped while it is being repaired as interrupted, never as a blank complete reply", async () => {
    const repairing = deferred();
    const hang = deferred();
    hung.push(hang);
    const model = createScriptedModel({steps: [textStep("v: 1\nblocks:\n  - type: nope\n")]});
    // The held repair returns a valid document once released, after the stop: the stopped
    // turn's fenced finalizer must not store it.
    model.doGenerate.mockImplementation((async () => {
      repairing.resolve();
      await hang.promise;
      return {
        content: [
          {text: "v: 1\nblocks:\n  - type: text\n    text: REPAIRED-LATE\n", type: "text" as const},
        ],
        finishReason: "stop" as const,
        usage: {inputTokens: 1, outputTokens: 1, totalTokens: 2},
      };
    }) as never);
    const harness = await openHarness({model});
    registerRoutes({harness, model, uiBlocks: {repair: true}});
    const {conversationId, historyId} = await createChat(harness);
    const turnTaskId = await submitUnread({conversationId, harness, prompt: "hi"});
    await repairing.promise;

    await interruptConversation({conversationId, harness, historyId, waitMs: 2000});
    hang.resolve();
    await harness.waitForTask(turnTaskId);

    const rows = (await GptHistory.findById(historyId).lean())?.prompts ?? [];
    const replies = rows.filter((row) => row.type === "assistant" && row.streamId === turnTaskId);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({status: "interrupted", text: ""});
    expect(JSON.stringify(rows)).not.toContain("REPAIRED-LATE");
  });

  it("ends a plain reply stopped while its title is generated as interrupted, with no title", async () => {
    const titling = deferred();
    const release = deferred();
    hung.push(release);
    const model = createScriptedModel({steps: [textStep("The whole reply")]});
    model.doGenerate.mockImplementation((async () => {
      titling.resolve();
      await release.promise;
      return {
        content: [{text: "Late title", type: "text" as const}],
        finishReason: "stop" as const,
        usage: {inputTokens: 1, outputTokens: 1, totalTokens: 2},
      };
    }) as never);
    const harness = await openHarness({model});
    registerRoutes({harness, model});
    const {conversationId, historyId} = await createChat(harness, false);
    const turnTaskId = await submitUnread({conversationId, harness, prompt: "hi"});
    await titling.promise;

    await interruptConversation({conversationId, harness, historyId, waitMs: 2000});
    release.resolve();
    await harness.waitForTask(turnTaskId);

    const history = await GptHistory.findById(historyId).lean();
    const replies = (history?.prompts ?? []).filter(
      (row) => row.type === "assistant" && row.streamId === turnTaskId
    );
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({status: "interrupted", text: "The whole reply"});
    expect(history?.title ?? "").not.toBe("Late title");
  });

  it("projects the pending ask of a turn that ends on an ask with no client attached", async () => {
    const model = createScriptedModel({steps: [toolCallStep(PLAN_ASK_CALL)]});
    const harness = await openHarness({model});
    registerRoutes({asks: true, harness, model});
    const {conversationId, historyId} = await createChat(harness);

    const turnTaskId = await submitUnread({conversationId, harness, prompt: "plan"});
    await harness.waitForTask(turnTaskId);

    const history = await GptHistory.findById(historyId).lean();
    expect(history?.pendingAsk?.toolCallId).toBe(PLAN_ASK_CALL.toolCallId);
    expect(history?.pendingAsk?.kind).toBe("choice");
  });

  it("replays a finished turn's {ask} frame with the turn that asked", async () => {
    const model = createScriptedModel({steps: [toolCallStep(PLAN_ASK_CALL)]});
    const harness = await openHarness({model});
    const options = {asks: true} as Partial<GptRouteOptions>;
    registerRoutes({harness, model, ...options});
    const {conversationId, historyId} = await createChat(harness);
    const turnTaskId = await submitUnread({conversationId, harness, prompt: "plan"});
    await harness.waitForTask(turnTaskId);
    const [finished] = await registerHarnessEvent()
      .find({"payload.turnTaskId": turnTaskId, type: HARNESS_EVENT_TYPES.turnFinished})
      .lean();

    const {frames} = await finishedTurnFrames({
      conversationId,
      historyId,
      isHoldingText: false,
      options: options as GptRouteOptions,
      payload: (finished?.payload ?? {}) as TurnEventPayload,
      sentText: "",
      turnTaskId,
    });

    const askFrame = frames.find((frame) => "ask" in frame) as
      | {ask: {toolCallId: string; turnTaskId?: string}}
      | undefined;
    expect(askFrame?.ask).toMatchObject({
      toolCallId: PLAN_ASK_CALL.toolCallId,
      turnTaskId: String(turnTaskId),
    });
  });

  it("rewrites only its own turn's row when two turns give the same reply", async () => {
    const model = createScriptedModel({
      steps: [textStep(INVALID_BLOCKS), textStep(INVALID_BLOCKS)],
    });
    const harness = await openHarness({model});
    registerRoutes({harness, model, uiBlocks: true});
    const {conversationId, historyId} = await createChat(harness);
    const first = await submitUnread({conversationId, harness, prompt: "one"});
    expect((await harness.waitForTask(first)).status).toBe("completed");
    // A stray raw copy of the reply on the first turn's row must stay untouched by the second.
    const before = await GptHistory.findById(historyId).lean();
    const firstIndex = (before?.prompts ?? []).findIndex((row) => row.streamId === first);
    await GptHistory.updateOne(
      {_id: historyId},
      {$set: {[`prompts.${firstIndex}.text`]: INVALID_BLOCKS}}
    );

    const second = await submitUnread({conversationId, harness, prompt: "two"});
    expect((await harness.waitForTask(second)).status).toBe("completed");

    const rows = (await GptHistory.findById(historyId).lean())?.prompts ?? [];
    expect(rows.find((row) => row.streamId === first)?.text).toBe(INVALID_BLOCKS);
    expect(rows.find((row) => row.streamId === second)?.text).toContain("Block validation errors");
  });

  it("finalizes a turn that another runner recovered, with no client attached", async () => {
    const hang = deferred();
    hung.push(hang);
    const modelA = createScriptedModel({steps: []});
    modelA.doStream.mockImplementation((async () => {
      await hang.promise;
      throw new Error("abandoned");
    }) as never);
    let isDead = false;
    const harnessA = await openHarness({
      isDead: () => isDead,
      model: modelA,
      ownerId: "finalize-owner-a",
    });
    registerRoutes({harness: harnessA, model: modelA, uiBlocks: true});
    const {conversationId, historyId} = await createChat(harnessA);
    const turnTaskId = await submitUnread({conversationId, harness: harnessA, prompt: "hi"});
    await waitFor(
      async () => (modelA.doStream.mock.calls.length > 0 ? true : undefined),
      "the first runner to call the model"
    );
    isDead = true;

    const modelB = createScriptedModel({steps: [textStep(INVALID_BLOCKS)]});
    const harnessB = await openHarness({model: modelB, ownerId: "finalize-owner-b"});
    registerRoutes({harness: harnessB, model: modelB, uiBlocks: true});
    await lapseLeasesOf("finalize-owner-a");

    const task = await harnessB.waitForTask(turnTaskId);
    expect(task.status).toBe("completed");
    const history = await GptHistory.findById(historyId).lean();
    expect(history?.title).toBe("Workspace setup");
    expect(history?.prompts.find((row) => row.type === "assistant")?.text).toContain(
      "Block validation errors"
    );
  });

  it("clears the history's pending ask when a queued prompt settles it, with no reader", async () => {
    const release = deferred();
    hung.push(release);
    const model = createScriptedModel({
      holds: {0: {arrived: deferred(), release: release.promise}},
      steps: [toolCallStep(PLAN_ASK_CALL), textStep("Queued reply")],
    });
    const harness = await openHarness({model});
    registerRoutes({asks: true, harness, model});
    const {conversationId, historyId} = await createChat(harness);
    const first = await submitUnread({conversationId, harness, prompt: "plan"});
    const conversation = await harness.conversation(conversationId);
    await conversation.send({content: "never mind", requestId: "req-queued", whenBusy: "queue"});
    release.resolve();
    await harness.waitForTask(first);

    const settled = await waitFor(async () => {
      const history = await GptHistory.findById(historyId).lean();
      const cancelled = history?.prompts.find(
        (row) => row.toolCallId === PLAN_ASK_CALL.toolCallId && row.type === "tool-call"
      );
      return cancelled?.ask?.status === "cancelled" ? history : undefined;
    }, "the queued turn to settle the ask");
    expect(settled?.pendingAsk).toBeUndefined();
  });

  it("completes the turn when a finalizer throws, and merges what finalizers return", async () => {
    const model = createScriptedModel({steps: [textStep("plain")]});
    const harness = await openHarness({model});
    const failing: HarnessTurnFinalizer = async () => {
      throw new Error("finalizer broke");
    };
    const marking: HarnessTurnFinalizer = async ({finishReason, text}) => ({
      marker: `${finishReason}:${text}`,
    });
    harness.addTurnFinalizer(failing);
    harness.addTurnFinalizer(marking);
    harness.addTurnFinalizer(marking);
    const conversation = await harness.createConversation({agent: CHAT_AGENT});

    const task = await conversation.submit({content: "hi", requestId: "req-plain"});
    const done = await harness.waitForTask(task._id);

    expect(done.status).toBe("completed");
    expect((done.outcome?.result as {finalized?: unknown} | undefined)?.finalized).toEqual({
      marker: "stop:plain",
    });
  });

  it("finalizes a turn that stops at its step limit before freeing the conversation", async () => {
    const model = createScriptedModel({
      steps: [toolCallStep({input: {}, toolCallId: "call-lookup", toolName: "lookup"})],
    });
    const harness = await openHarness({model});
    const seen: string[] = [];
    harness.addTurnFinalizer(async ({conversation, finishReason}) => {
      seen.push(`${finishReason}:${conversation.status}`);
      return undefined;
    });
    const conversation = await harness.createConversation({agent: ONE_STEP_AGENT});

    const task = await conversation.submit({content: "look", requestId: "req-steps"});
    const done = await harness.waitForTask(task._id);

    expect((done.outcome?.result as {finishReason?: string} | undefined)?.finishReason).toBe(
      "max-steps"
    );
    expect(seen).toEqual(["max-steps:busy"]);
    expect((await harness.conversation(conversation.id)).document.status).toBe("idle");
  });

  it("lands a finalizer's outcome write with the turn's commit, and not at all once it is aborted", async () => {
    const model = createScriptedModel({steps: [textStep("Hi."), textStep("Hi again.")]});
    const harness = await openHarness({model});
    const held = deferred();
    hung.push(held);
    const reached = deferred();
    let shouldHold = false;
    harness.addTurnFinalizer(async ({conversation, onOutcomeCommit}) => {
      onOutcomeCommit(async ({session}) => {
        await GptHistory.create(
          [
            {
              prompts: [],
              title: `outcome of ${conversation._id}`,
              userId: new mongoose.Types.ObjectId(),
            },
          ],
          {session}
        );
      });
      if (shouldHold) {
        reached.resolve();
        await held.promise;
      }
      return undefined;
    });
    const kept = await harness.createConversation({agent: ONE_STEP_AGENT});
    await harness.waitForTask((await kept.submit({content: "hi", requestId: "kept"}))._id);
    expect(await GptHistory.countDocuments({title: `outcome of ${kept.id}`})).toBe(1);

    shouldHold = true;
    const aborted = await harness.createConversation({agent: ONE_STEP_AGENT});
    const task = await aborted.submit({content: "hi", requestId: "aborted"});
    await reached.promise;
    const abort = harness.abort(String(task._id), {reason: "user pressed stop"});
    // Wait for the abort to revoke the turn's lease, not only to record its request: a turn
    // released before the revoke can commit its outcome first.
    for (let i = 0; i < 100; i++) {
      if (await registerHarnessTask().exists({_id: task._id, "lease.token": /^abort:/})) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    held.resolve();
    await abort;
    await harness.waitForTask(task._id);

    expect((await registerHarnessTask().findById(task._id).lean())?.status).toBe("aborted");
    expect(await GptHistory.countDocuments({title: `outcome of ${aborted.id}`})).toBe(0);
  });

  it("hands the ask to the outcome commit instead of writing it itself", async () => {
    const finalizer = createChatTurnFinalizer({options: {asks: true}});
    const history = await GptHistory.create({
      prompts: [{text: "go", type: "user"}],
      userId: new mongoose.Types.ObjectId(),
    });
    const writes: HarnessTurnOutcomeWrite[] = [];

    await finalizer({
      conversation: {
        _id: new mongoose.Types.ObjectId(),
        agent: {name: "terreno.gpt.chat"},
        historyId: history._id,
      } as never,
      finishReason: "client-tool",
      onOutcomeCommit: (write) => {
        writes.push(write);
      },
      pendingToolCall: {
        input: {prompt: "Delete it?"},
        kind: "client",
        toolCallId: "call_confirm",
        toolName: "ask_confirm",
      },
      signal: new AbortController().signal,
      text: "",
      turnTaskId: new mongoose.Types.ObjectId(),
    });

    expect((await GptHistory.findById(history._id).lean())?.pendingAsk).toBeUndefined();
    expect(writes).toHaveLength(1);
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        await writes[0]?.({session});
      });
    } finally {
      await session.endSession();
    }
    expect((await GptHistory.findById(history._id).lean())?.pendingAsk?.toolCallId).toBe(
      "call_confirm"
    );
  });

  it("puts back only the answer of the restored ask, not an earlier turn's ask that reused its id", async () => {
    const writer = createAnswerRestoreWriter({options: {asks: true}});
    const conversationId = new mongoose.Types.ObjectId();
    const askCall = (status: "answered" | "pending") => ({
      args: {prompt: "Delete it?"},
      ask: {kind: "confirm" as const, status},
      text: "Tool call: ask_confirm",
      toolCallId: "call_confirm",
      toolName: "ask_confirm",
      type: "tool-call" as const,
    });
    const askResult = (action: string) => ({
      result: {action},
      text: "Tool result: ask_confirm",
      toolCallId: "call_confirm",
      toolName: "ask_confirm",
      type: "tool-result" as const,
    });
    const history = await GptHistory.create({
      conversationId,
      prompts: [
        {text: "first", type: "user" as const},
        askCall("answered"),
        askResult("decline"),
        {text: "second", type: "user" as const},
        askCall("answered"),
        askResult("accept"),
      ],
      userId: new mongoose.Types.ObjectId(),
    });
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        await writer({
          conversationId,
          pending: {
            input: {prompt: "Delete it?"},
            kind: "client",
            toolCallId: "call_confirm",
            toolName: "ask_confirm",
          },
          session,
          turnTaskId: new mongoose.Types.ObjectId(),
        });
      });
    } finally {
      await session.endSession();
    }

    const stored = await GptHistory.findById(history._id).lean();
    expect(
      stored?.prompts.map((row) => [row.type, row.ask?.status ?? null, row.result ?? null])
    ).toEqual([
      ["user", null, null],
      ["tool-call", "answered", null],
      ["tool-result", null, {action: "decline"}],
      ["user", null, null],
      ["tool-call", "pending", null],
    ]);
    expect(stored?.pendingAsk?.toolCallId).toBe("call_confirm");
  });

  it("keeps the ask and the reply when the follow-up model factory fails", async () => {
    const finalizer = createChatTurnFinalizer({
      options: {
        asks: true,
        createServerModelFn: () => {
          throw new Error("model factory is down");
        },
      },
    });
    const history = await GptHistory.create({
      prompts: [{text: "go", type: "user"}],
      userId: new mongoose.Types.ObjectId(),
    });
    const writes: HarnessTurnOutcomeWrite[] = [];

    await finalizer({
      conversation: {
        _id: new mongoose.Types.ObjectId(),
        agent: {model: {modelId: "server-model", provider: "mock"}, name: "terreno.gpt.chat"},
        historyId: history._id,
      } as never,
      finishReason: "client-tool",
      onOutcomeCommit: (write) => {
        writes.push(write);
      },
      pendingToolCall: {
        input: {prompt: "Delete it?"},
        kind: "client",
        toolCallId: "call_confirm",
        toolName: "ask_confirm",
      },
      signal: new AbortController().signal,
      text: "",
      turnTaskId: new mongoose.Types.ObjectId(),
    });

    expect(writes).toHaveLength(1);
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        await writes[0]?.({session});
      });
    } finally {
      await session.endSession();
    }
    expect((await GptHistory.findById(history._id).lean())?.pendingAsk?.toolCallId).toBe(
      "call_confirm"
    );
  });

  it("skips a conversation of another agent or with no history", async () => {
    const finalizer = createChatTurnFinalizer({options: {}});
    const signal = new AbortController().signal;
    const base = {
      finishReason: "stop" as const,
      onOutcomeCommit: () => {},
      signal,
      text: "",
      turnTaskId: new mongoose.Types.ObjectId(),
    };

    expect(
      await finalizer({
        ...base,
        conversation: {_id: new mongoose.Types.ObjectId(), agent: {name: "other"}} as never,
      })
    ).toBeUndefined();
    expect(
      await finalizer({
        ...base,
        conversation: {
          _id: new mongoose.Types.ObjectId(),
          agent: {name: "terreno.gpt.chat"},
        } as never,
      })
    ).toBeUndefined();
  });
});
