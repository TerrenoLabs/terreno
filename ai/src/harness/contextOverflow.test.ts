import {afterEach, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout} from "bun:test";
import {APICallError, type LanguageModel} from "ai";
import mongoose from "mongoose";
import {createLocalObservabilityPlugin} from "../observability/local/localPlugin";
import {registerObsSpan} from "../observability/local/models/obsSpan";
import {registerObsTrace} from "../observability/local/models/obsTrace";
import {withGenerateStreaming} from "../tests/generateStream";
import type {HarnessAgentDefinition, HarnessAgentDefinitionInput} from "../types/harness";
import type {ObsSpanModel, ObsTraceModel} from "../types/observability";
import {HARNESS_ERRORS} from "./errors";
import {defineAgent, Harness, type HarnessModelRef, InProcessRunner} from "./harness";
import {isContextOverflowError} from "./modelCall";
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

const overflowError = (): APICallError =>
  new APICallError({
    isRetryable: false,
    message: "Bad Request",
    requestBodyValues: {},
    responseBody: '{"error":{"message":"prompt is too long: 210000 tokens > 200000 maximum"}}',
    statusCode: 400,
    url: "https://mock.invalid",
  });

/** Mock model; the zero-based call indexes in `overflowOn` throw a context-overflow error. */
const mockModel = ({
  modelId,
  overflowOn = [],
  text,
}: {
  modelId: string;
  overflowOn?: number[];
  text: string;
}) => {
  const calls: Call[] = [];
  const doGenerate = async (options: Call) => {
    const index = calls.length;
    calls.push(options);
    if (overflowOn.includes(index)) {
      throw overflowError();
    }
    return {
      content: [{text, type: "text" as const}],
      finishReason: "stop" as const,
      usage: {inputTokens: 100, outputTokens: 10, totalTokens: 110},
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

const firstHistoryText = (call: Call | undefined): string => {
  const first = call?.prompt.find((message) => message.role !== "system");
  return JSON.stringify(first?.content ?? "");
};

const openHarnesses: Harness[] = [];

// A tiny window of history: the token budget never triggers, only the provider error does.
const agentWith = (context?: Record<string, unknown>): HarnessAgentDefinition =>
  defineAgent({
    instructions: "Answer the clinician.",
    model: PRIMARY,
    name: "test.contextOverflow",
    tools: [],
    ...(context ? {context} : {}),
  } as HarnessAgentDefinitionInput);

const setup = async ({
  agent,
  primary,
  summarizer = mockModel({modelId: SUMMARIZER.modelId, text: "SUMMARY-OVERFLOW"}),
}: {
  agent: HarnessAgentDefinition;
  primary: Mock;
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
  conversationId,
  count,
}: {
  conversationId: string;
  count: number;
}): Promise<void> => {
  const rows = Array.from({length: count}, (_, index) => ({
    conversationId,
    parts: [{text: `MSG-${index + 1} history text`, type: "text"}],
    role: index % 2 === 0 ? "user" : "assistant",
    seq: index + 1,
  }));
  await MessageModel.insertMany(rows);
  await ConversationModel.updateOne({_id: conversationId}, {$set: {seq: count}});
};

const boundaries = async (conversationId: string) =>
  MessageModel.find({conversationId, "parts.type": "boundary"}).sort({seq: 1});

describe("context overflow compacts and retries once", () => {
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

  it("compacts once and completes the turn when the first request overflows", async () => {
    const primary = mockModel({modelId: PRIMARY.modelId, overflowOn: [0], text: "Noted."});
    const {conversation, harness, summarizer} = await setup({
      agent: agentWith({compactionModel: SUMMARIZER}),
      primary,
    });
    await seedMessages({conversationId: conversation.id, count: 10});

    const turn = await conversation.submit({content: "NEWQUESTION", requestId: "r1"});
    const done = await harness.waitForTask(turn._id, {timeout: {seconds: 30}});

    expect(done.status).toBe("completed");
    expect(await boundaries(conversation.id)).toHaveLength(1);
    expect(summarizer.calls.length).toBeGreaterThanOrEqual(1);
    // One overflowing request, then exactly one retry built from the summary.
    expect(primary.calls).toHaveLength(2);
    expect(promptText(primary.calls[0])).toContain("MSG-1 ");
    expect(firstHistoryText(primary.calls[1])).toContain(
      "Summary of the earlier conversation:\\nSUMMARY-OVERFLOW"
    );
    expect(promptText(primary.calls[1])).toContain("NEWQUESTION");
    expect(promptText(primary.calls[1])).not.toContain("MSG-1 ");
  });

  it("fails the turn with harness-context-overflow when the retry overflows too", async () => {
    // The kind must exist with this exact code, whatever the registry key is called.
    expect(Object.values(HARNESS_ERRORS).map((kind) => kind.code)).toContain(
      "harness-context-overflow"
    );
    const primary = mockModel({modelId: PRIMARY.modelId, overflowOn: [0, 1], text: "Noted."});
    const {conversation, harness} = await setup({
      agent: agentWith({compactionModel: SUMMARIZER}),
      primary,
    });
    await seedMessages({conversationId: conversation.id, count: 10});

    const turn = await conversation.submit({content: "NEWQUESTION", requestId: "r1"});
    const done = await harness.waitForTask(turn._id, {timeout: {seconds: 30}});

    expect(done.status).toBe("failed");
    expect(typeof done.toObject().outcome?.error).toBe("string");
    // The failure is identifiable as a context overflow on the task or its audit spans.
    const spans = await SpanModel.find({traceId: done.traceId});
    expect(JSON.stringify([done.toObject(), ...spans.map((span) => span.toObject())])).toContain(
      "harness-context-overflow"
    );
    // Never a third request, and never a second compaction.
    expect(primary.calls).toHaveLength(2);
    expect(await boundaries(conversation.id)).toHaveLength(1);
  });

  it("compacts with defaults and retries once on an agent with no context config", async () => {
    // Call 0 overflows; calls after it are the summary (own model) and the retried request.
    const primary = mockModel({modelId: PRIMARY.modelId, overflowOn: [0], text: "SUMMARY-DEFAULT"});
    const {conversation, harness} = await setup({agent: agentWith(), primary});
    await seedMessages({conversationId: conversation.id, count: 10});

    const turn = await conversation.submit({content: "NEWQUESTION", requestId: "r1"});
    const done = await harness.waitForTask(turn._id, {timeout: {seconds: 30}});

    expect(done.status).toBe("completed");
    expect(await boundaries(conversation.id)).toHaveLength(1);
    expect(firstHistoryText(primary.calls.at(-1))).toContain(
      "Summary of the earlier conversation:"
    );
    expect(promptText(primary.calls.at(-1))).toContain("NEWQUESTION");
  });

  it("does not retry the overflowing request before compacting", async () => {
    // callModelWithFallback must not retry a 400: the first compaction happens after
    // exactly one overflowing request, so the summarizer ran before any second primary call.
    const order: string[] = [];
    const primary = mockModel({modelId: PRIMARY.modelId, overflowOn: [0], text: "Noted."});
    const summarizer = mockModel({modelId: SUMMARIZER.modelId, text: "SUMMARY-OVERFLOW"});
    const trace = (mock: Mock, name: string): void => {
      const original = mock.model.doGenerate as (options: Call) => Promise<unknown>;
      mock.model.doGenerate = (async (options: Call) => {
        order.push(name);
        return original(options);
      }) as typeof mock.model.doGenerate;
    };
    trace(primary, "primary");
    trace(summarizer, "summarizer");
    const {conversation, harness} = await setup({
      agent: agentWith({compactionModel: SUMMARIZER}),
      primary,
      summarizer,
    });
    await seedMessages({conversationId: conversation.id, count: 10});

    const turn = await conversation.submit({content: "NEWQUESTION", requestId: "r1"});
    await harness.waitForTask(turn._id, {timeout: {seconds: 30}});

    expect(order[0]).toBe("primary");
    expect(order[1]).toBe("summarizer");
  });

  it("does not compact when the request succeeds", async () => {
    const primary = mockModel({modelId: PRIMARY.modelId, text: "Noted."});
    const {conversation, harness} = await setup({
      agent: agentWith({compactionModel: SUMMARIZER}),
      primary,
    });
    await seedMessages({conversationId: conversation.id, count: 10});

    const turn = await conversation.submit({content: "NEWQUESTION", requestId: "r1"});
    await harness.waitForTask(turn._id, {timeout: {seconds: 30}});

    expect(await boundaries(conversation.id)).toHaveLength(0);
    expect(await TaskModel.find({name: COMPACT_TASK})).toHaveLength(0);
  });
});

const apiError = ({
  body,
  message = "Bad Request",
  statusCode,
}: {
  body?: string;
  message?: string;
  statusCode: number;
}): APICallError =>
  new APICallError({
    isRetryable: false,
    message,
    requestBodyValues: {},
    responseBody: body,
    statusCode,
    url: "https://mock.invalid",
  });

describe("isContextOverflowError", () => {
  it("is true for an Anthropic 400 'prompt is too long'", () => {
    expect(
      isContextOverflowError(
        apiError({
          body: '{"error":{"message":"prompt is too long: 210000 tokens"}}',
          statusCode: 400,
        })
      )
    ).toBe(true);
  });

  it("is true for an OpenAI 400 context_length_exceeded", () => {
    expect(
      isContextOverflowError(
        apiError({body: '{"error":{"code":"context_length_exceeded"}}', statusCode: 400})
      )
    ).toBe(true);
  });

  it("is true for a Gemini 400 'exceeds the maximum number of tokens'", () => {
    expect(
      isContextOverflowError(
        apiError({
          message: "The input token count exceeds the maximum number of tokens allowed",
          statusCode: 400,
        })
      )
    ).toBe(true);
  });

  it("is false for a 503, even with an overflow marker", () => {
    expect(isContextOverflowError(apiError({body: "prompt is too long", statusCode: 503}))).toBe(
      false
    );
  });

  it("is false for an unrelated 400 and for non-API errors", () => {
    expect(isContextOverflowError(apiError({body: "invalid api key", statusCode: 400}))).toBe(
      false
    );
    expect(isContextOverflowError(new Error("prompt is too long"))).toBe(false);
    expect(isContextOverflowError(undefined)).toBe(false);
  });
});
