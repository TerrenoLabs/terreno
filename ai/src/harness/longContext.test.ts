import {afterEach, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout} from "bun:test";
import type {LanguageModel} from "ai";
import mongoose from "mongoose";
import {createLocalObservabilityPlugin} from "../observability/local/localPlugin";
import {registerObsSpan} from "../observability/local/models/obsSpan";
import {registerObsTrace} from "../observability/local/models/obsTrace";
import {withGenerateStreaming} from "../tests/generateStream";
import type {HarnessAgentDefinition, HarnessAgentDefinitionInput} from "../types/harness";
import type {ObsSpanModel, ObsTraceModel} from "../types/observability";
import {defineAgent, Harness, type HarnessModelRef, InProcessRunner} from "./harness";
import {registerHarnessConversation} from "./models/harnessConversation";
import {registerHarnessEvent} from "./models/harnessEvent";
import {registerHarnessMessage} from "./models/harnessMessage";
import {registerHarnessOwner} from "./models/harnessOwner";
import {registerHarnessTask} from "./models/harnessTask";

setDefaultTimeout(60_000);

const PRIMARY: HarnessModelRef = {modelId: "primary-model", provider: "mock"};
const SUMMARIZER: HarnessModelRef = {modelId: "summarizer-model", provider: "mock"};
const COMPACT_TASK = "terreno.conversation.compact";

const TaskModel = registerHarnessTask();
const OwnerModel = registerHarnessOwner();
const ConversationModel = registerHarnessConversation();
const MessageModel = registerHarnessMessage();
const EventModel = registerHarnessEvent();
let SpanModel: ObsSpanModel;
let TraceModel: ObsTraceModel;

interface Call {
  prompt: Array<{content: unknown; role: string}>;
}

/** LanguageModelV2 mock; every request reports `inputTokens` of usage. */
const mockModel = ({
  inputTokens = 100,
  modelId,
  text,
}: {
  inputTokens?: number;
  modelId: string;
  text: string;
}) => {
  const calls: Call[] = [];
  const doGenerate = async (options: Call) => {
    calls.push(options);
    return {
      content: [{text, type: "text" as const}],
      finishReason: "stop" as const,
      usage: {inputTokens, outputTokens: 10, totalTokens: inputTokens + 10},
      warnings: [],
    };
  };
  const model = withGenerateStreaming({
    doGenerate,
    modelId,
    provider: "mock",
    specificationVersion: "v2" as const,
    supportedUrls: {},
  });
  return {calls, model};
};

type Mock = ReturnType<typeof mockModel>;

const promptText = (call: Call | undefined): string => JSON.stringify(call?.prompt ?? []);
const estimatedTokens = (call: Call): number => Math.ceil(promptText(call).length / 4);

/** The first non-system message of a request: where history begins. */
const firstHistoryText = (call: Call | undefined): string => {
  const first = call?.prompt.find((message) => message.role !== "system");
  return JSON.stringify(first?.content ?? "");
};

const openHarnesses: Harness[] = [];

const agentWith = (context?: Record<string, unknown>): HarnessAgentDefinition =>
  defineAgent({
    instructions: "Answer the clinician.",
    model: PRIMARY,
    name: "test.longContext",
    tools: [],
    ...(context ? {context: {compactionModel: SUMMARIZER, ...context}} : {}),
  } as HarnessAgentDefinitionInput);

const setup = async ({
  agent,
  primary = mockModel({modelId: PRIMARY.modelId, text: "Noted."}),
  summarizer = mockModel({modelId: SUMMARIZER.modelId, text: "SUMMARY-BUDGET"}),
}: {
  agent: HarnessAgentDefinition;
  primary?: Mock;
  summarizer?: Mock;
}) => {
  const harness = await Harness.open({
    models: (ref) =>
      (ref.modelId === SUMMARIZER.modelId
        ? summarizer.model
        : primary.model) as unknown as LanguageModel,
    registry: [agent],
    runner: new InProcessRunner({
      heartbeatInterval: {milliseconds: 50},
      leaseDuration: {milliseconds: 1000},
      pollInterval: {milliseconds: 20},
    }),
  });
  openHarnesses.push(harness);
  await harness.start();
  const conversation = await harness.createConversation({
    agent,
    userId: new mongoose.Types.ObjectId(),
  });
  return {conversation, harness, primary, summarizer};
};

const seedMessages = async ({
  charsEach,
  conversationId,
  count,
}: {
  charsEach: number;
  conversationId: string;
  count: number;
}): Promise<void> => {
  const rows = Array.from({length: count}, (_, index) => ({
    conversationId,
    parts: [{text: `MSG-${index + 1} ${"x".repeat(charsEach)}`, type: "text"}],
    role: index % 2 === 0 ? "user" : "assistant",
    seq: index + 1,
  }));
  await MessageModel.insertMany(rows);
  await ConversationModel.updateOne({_id: conversationId}, {$set: {seq: count}});
};

const boundaries = async (conversationId: string) =>
  MessageModel.find({conversationId, "parts.type": "boundary"}).sort({seq: 1});

const compactionTasks = async () => TaskModel.find({name: COMPACT_TASK});

const waitUntil = async (predicate: () => Promise<boolean>, label: string): Promise<void> => {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`waitUntil timed out: ${label}`);
};

describe("token budget and automatic compaction", () => {
  beforeAll(() => {
    createLocalObservabilityPlugin();
    SpanModel = registerObsSpan();
    TraceModel = registerObsTrace();
  });

  beforeEach(async () => {
    await Promise.all([
      TaskModel.deleteMany({}),
      OwnerModel.deleteMany({}),
      ConversationModel.deleteMany({}),
      MessageModel.deleteMany({}),
      EventModel.deleteMany({}),
      SpanModel.deleteMany({}),
      TraceModel.deleteMany({}),
    ]);
  });

  afterEach(async () => {
    await Promise.all(openHarnesses.splice(0).map((harness) => harness.stop()));
  });

  // window 20000, reserve 2000, background 4000: background starts at 14000 tokens, the
  // request waits at 18000 tokens (72,000 chars).
  const windowOptions = {backgroundTokens: 4000, contextWindow: 20_000, reserveTokens: 2000};

  it("starts a background compaction between the thresholds without delaying the request", async () => {
    // 40 x ~1500 chars = ~60,000 chars = ~15,000 tokens: above 14000, below 18000.
    const {conversation, harness, primary} = await setup({agent: agentWith(windowOptions)});
    await seedMessages({charsEach: 1500, conversationId: conversation.id, count: 40});

    const turn = await conversation.submit({content: "NEWQUESTION", requestId: "r1"});
    const done = await harness.waitForTask(turn._id, {timeout: {seconds: 20}});

    expect(done.status).toBe("completed");
    expect(promptText(primary.calls[0])).toContain("MSG-1 ");
    await waitUntil(async () => (await compactionTasks()).length >= 1, "compaction task created");
    expect(await compactionTasks()).toHaveLength(1);
    // It names the turn that started it, so it summarizes on that turn's key binding.
    expect(
      ((await compactionTasks())[0]?.input as {turnTaskId?: string} | undefined)?.turnTaskId
    ).toBe(String(turn._id));
  });

  it("does not compact below the background threshold", async () => {
    const {conversation, harness} = await setup({agent: agentWith(windowOptions)});
    await seedMessages({charsEach: 100, conversationId: conversation.id, count: 10});

    const turn = await conversation.submit({content: "NEWQUESTION", requestId: "r1"});
    await harness.waitForTask(turn._id, {timeout: {seconds: 20}});

    expect(await compactionTasks()).toHaveLength(0);
    expect(await boundaries(conversation.id)).toHaveLength(0);
  });

  it("waits for one compaction above the reserve and starts the request from its summary", async () => {
    // 40 x ~2000 chars = ~80,000 chars = ~20,000 tokens: above 18000.
    const {conversation, harness, primary} = await setup({agent: agentWith(windowOptions)});
    await seedMessages({charsEach: 2000, conversationId: conversation.id, count: 40});

    const turn = await conversation.submit({content: "NEWQUESTION", requestId: "r1"});
    const done = await harness.waitForTask(turn._id, {timeout: {seconds: 30}});

    expect(done.status).toBe("completed");
    const rows = await boundaries(conversation.id);
    expect(rows).toHaveLength(1);
    expect(await compactionTasks()).toHaveLength(1);
    expect(primary.calls).toHaveLength(1);
    expect(firstHistoryText(primary.calls[0])).toContain(
      "Summary of the earlier conversation:\\nSUMMARY-BUDGET"
    );
    const prompt = promptText(primary.calls[0]);
    expect(prompt).toContain("NEWQUESTION");
    expect(prompt).not.toContain("MSG-1 ");
    expect(prompt).not.toContain("MSG-40 ");
  });

  it("writes no sealed marker when the request phase waits on a compaction", async () => {
    // A seal tells an abort that everything the request streamed is written; a phase that only
    // suspended streamed nothing, and a marker left by it would end a later abort's wait early.
    const {conversation, harness} = await setup({agent: agentWith(windowOptions)});
    await seedMessages({charsEach: 2000, conversationId: conversation.id, count: 40});

    const turn = await conversation.submit({content: "NEWQUESTION", requestId: "r1"});
    const done = await harness.waitForTask(turn._id, {timeout: {seconds: 30}});

    expect(done.status).toBe("completed");
    expect(await compactionTasks()).toHaveLength(1);
    expect(
      await EventModel.countDocuments({
        "payload.sealed": true,
        "payload.turnTaskId": String(turn._id),
        streamId: conversation.id,
      })
    ).toBe(0);
  });

  it("stops the turn instead of sending a request compaction left over the window", async () => {
    // The turn's own message is not compactable, so a ~12,000-token prompt in a 2,000-token
    // window stays oversized after the (empty) compaction.
    const {conversation, harness, primary} = await setup({
      agent: agentWith({backgroundTokens: 500, contextWindow: 2000, reserveTokens: 500}),
    });

    const turn = await conversation.submit({content: "x".repeat(48_000), requestId: "r1"});
    const done = await harness.waitForTask(turn._id, {timeout: {seconds: 30}});

    expect(done.status).toBe("failed");
    expect(String(done.outcome?.error)).toContain("context window");
    expect(primary.calls).toHaveLength(0);
    expect(await boundaries(conversation.id)).toHaveLength(0);
  });

  it("counts the last request's reported input tokens toward the next request's estimate", async () => {
    // The first turn's history is tiny, but the model reports 19,000 input tokens (> 18000).
    const primary = mockModel({inputTokens: 19_000, modelId: PRIMARY.modelId, text: "Noted."});
    const {conversation, harness} = await setup({agent: agentWith(windowOptions), primary});

    const first = await conversation.submit({content: "FIRST", requestId: "r1"});
    await harness.waitForTask(first._id, {timeout: {seconds: 20}});
    expect(await boundaries(conversation.id)).toHaveLength(0);

    const second = await conversation.submit({content: "SECOND", requestId: "r2"});
    const done = await harness.waitForTask(second._id, {timeout: {seconds: 30}});

    expect(done.status).toBe("completed");
    expect(await boundaries(conversation.id)).toHaveLength(1);
    expect(firstHistoryText(primary.calls.at(-1))).toContain(
      "Summary of the earlier conversation:"
    );
  });

  it("keeps a 10k-message conversation within the window and finishes quickly", async () => {
    // Defaults: reserve 16384, background 32768 -> request must be <= 100000 - 16384 = 83,616.
    const {conversation, harness, primary, summarizer} = await setup({
      agent: agentWith({contextWindow: 100_000}),
    });
    await seedMessages({charsEach: 200, conversationId: conversation.id, count: 10_000});

    const startedAt = Date.now();
    const turn = await conversation.submit({content: "NEWQUESTION", requestId: "r1"});
    const done = await harness.waitForTask(turn._id, {timeout: {seconds: 55}});
    const elapsedMs = Date.now() - startedAt;

    expect(done.status).toBe("completed");
    expect(elapsedMs).toBeLessThan(30_000);
    expect(primary.calls).toHaveLength(1);
    expect(estimatedTokens(primary.calls[0] as Call)).toBeLessThanOrEqual(83_616);
    expect(summarizer.calls.length).toBeGreaterThanOrEqual(1);
    for (const call of summarizer.calls) {
      expect(estimatedTokens(call)).toBeLessThanOrEqual(95_904);
    }
    expect(await boundaries(conversation.id)).toHaveLength(1);
  });
});
