import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  setDefaultTimeout,
  spyOn,
} from "bun:test";
import {logger, z} from "@terreno/api";
import {APICallError, type LanguageModel} from "ai";
import mongoose from "mongoose";
import {createLocalObservabilityPlugin} from "../observability/local/localPlugin";
import {registerObsSpan} from "../observability/local/models/obsSpan";
import {registerObsTrace} from "../observability/local/models/obsTrace";
import {withGenerateStreaming} from "../tests/generateStream";
import type {HarnessAgentDefinition, HarnessAgentDefinitionInput} from "../types/harness";
import type {ObsSpanModel, ObsTraceModel} from "../types/observability";
import {
  defineAgent,
  defineTool,
  HARNESS_API_KEY_MISSING_ERROR,
  Harness,
  type HarnessModelRef,
  InProcessRunner,
} from "./harness";
import {registerHarnessConversation} from "./models/harnessConversation";
import {registerHarnessEvent} from "./models/harnessEvent";
import {registerHarnessMessage} from "./models/harnessMessage";
import {registerHarnessOwner} from "./models/harnessOwner";
import {registerHarnessTask} from "./models/harnessTask";

setDefaultTimeout(30_000);

const PRIMARY: HarnessModelRef = {modelId: "primary-model", provider: "mock"};
const SUMMARIZER: HarnessModelRef = {modelId: "summarizer-model", provider: "mock"};
const COMPACT_TASK = "terreno.conversation.compact";
const LEASE_MS = 300;
const HEARTBEAT_MS = 50;

const TaskModel = registerHarnessTask();
const OwnerModel = registerHarnessOwner();
const ConversationModel = registerHarnessConversation();
const MessageModel = registerHarnessMessage();
const EventModel = registerHarnessEvent();
let SpanModel: ObsSpanModel;
let TraceModel: ObsTraceModel;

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

interface Call {
  prompt: Array<{content: unknown; role: string}>;
}

type Step = (context: {call: Call; index: number}) => Promise<string> | string;

/** LanguageModelV2 mock; `step` answers (or throws for) each request in order. */
const mockModel = ({modelId, step}: {modelId: string; step: Step}) => {
  const calls: Call[] = [];
  const doGenerate = async (options: Call) => {
    const index = calls.length;
    calls.push(options);
    const text = await step({call: options, index});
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

const promptText = (call: Call | undefined): string => JSON.stringify(call?.prompt ?? []);

const estimatedTokens = (call: Call): number => Math.ceil(promptText(call).length / 4);

const waitFor = async (predicate: () => Promise<boolean>): Promise<void> => {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("waitFor timed out");
};

const openHarnesses: Harness[] = [];
const gates: Gate[] = [];

const newGate = (): Gate => {
  const created = gate();
  gates.push(created);
  return created;
};

type Mock = ReturnType<typeof mockModel>;

const openHarness = async ({
  agent,
  ownerId,
  primary,
  summarizer,
  isDead,
}: {
  agent: HarnessAgentDefinition;
  isDead?: () => boolean;
  ownerId?: string;
  primary: Mock;
  summarizer: Mock;
}): Promise<Harness> => {
  const harness = await Harness.open({
    models: (ref) =>
      (ref.modelId === SUMMARIZER.modelId
        ? summarizer.model
        : primary.model) as unknown as LanguageModel,
    registry: [agent],
    runner: new InProcessRunner({
      heartbeatInterval: {milliseconds: HEARTBEAT_MS},
      leaseDuration: {milliseconds: LEASE_MS},
      ownerId,
      pollInterval: {milliseconds: 20},
    }),
    testHooks: isDead ? {isHeartbeatSuspended: isDead} : undefined,
  });
  openHarnesses.push(harness);
  await harness.start();
  return harness;
};

/** `context` arrives with the token-budget task; the compaction task already reads it. */
const compactingAgent = ({
  contextWindow,
  extra,
  tools,
}: {
  contextWindow?: number;
  extra?: Partial<HarnessAgentDefinitionInput>;
  tools?: HarnessAgentDefinitionInput["tools"];
} = {}): HarnessAgentDefinition =>
  defineAgent({
    instructions: "Answer the clinician.",
    model: PRIMARY,
    modelRetry: {backoffMs: 1, maxAttempts: 3, maxBackoffMs: 5},
    name: "test.compaction",
    tools: tools ?? [],
    ...(contextWindow === undefined
      ? {context: {compactionModel: SUMMARIZER}}
      : {context: {compactionModel: SUMMARIZER, contextWindow}}),
    ...extra,
  } as HarnessAgentDefinitionInput);

const seedMessages = async ({
  charsEach = 20,
  conversationId,
  count,
  prefix = "MSG",
}: {
  charsEach?: number;
  conversationId: string;
  count: number;
  prefix?: string;
}): Promise<void> => {
  const rows = Array.from({length: count}, (_, index) => ({
    conversationId,
    parts: [{text: `${prefix}-${index + 1} ${"x".repeat(charsEach)}`, type: "text"}],
    role: index % 2 === 0 ? "user" : "assistant",
    seq: index + 1,
  }));
  await MessageModel.insertMany(rows);
  await ConversationModel.updateOne({_id: conversationId}, {$set: {seq: count}});
};

const boundaries = async (conversationId: string) =>
  MessageModel.find({conversationId, "parts.type": "boundary"}).sort({seq: 1});

const compactedEvents = async (conversationId: string) =>
  EventModel.find({streamId: conversationId, type: "context.compacted" as never}).sort({seq: 1});

const boundaryPart = (row: {parts: unknown[]} | undefined) =>
  row?.parts[0] as {coversToSeq: number; kind: string; text: string; type: string} | undefined;

const httpError = (statusCode: number, message: string, isRetryable = false): APICallError =>
  new APICallError({
    isRetryable,
    message,
    requestBodyValues: {},
    statusCode,
    url: "https://mock.invalid",
  });

describe("terreno.conversation.compact", () => {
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
    for (const created of gates.splice(0)) {
      created.release();
    }
    await Promise.all(openHarnesses.splice(0).map((harness) => harness.stop()));
  });

  const setup = async ({
    agent = compactingAgent(),
    primary = mockModel({modelId: PRIMARY.modelId, step: () => "Noted."}),
    summarizer = mockModel({modelId: SUMMARIZER.modelId, step: () => "SUMMARY-1"}),
  }: {
    agent?: HarnessAgentDefinition;
    primary?: Mock;
    summarizer?: Mock;
  } = {}) => {
    const harness = await openHarness({agent, primary, summarizer});
    const conversation = await harness.createConversation({
      agent,
      userId: new mongoose.Types.ObjectId(),
    });
    return {agent, conversation, harness, primary, summarizer};
  };

  it("compacts an idle 20-message conversation into one boundary and one event", async () => {
    const {conversation, harness, primary, summarizer} = await setup();
    await seedMessages({conversationId: conversation.id, count: 20});

    const task = await conversation.compact({});
    const done = await harness.waitForTask(task._id, {timeout: {seconds: 15}});

    expect(done.status).toBe("completed");
    expect(done.name).toBe(COMPACT_TASK);
    expect(done.version).toBe(1);
    expect(done.outcome?.result).toMatchObject({coversToSeq: 20, summary: "SUMMARY-1"});
    const rows = await boundaries(conversation.id);
    expect(rows).toHaveLength(1);
    expect(boundaryPart(rows[0])).toMatchObject({
      coversToSeq: 20,
      kind: "compaction",
      text: "SUMMARY-1",
    });
    expect(rows[0]?.role).toBe("system");
    expect(rows[0]?.seq).toBe(21);
    const events = await compactedEvents(conversation.id);
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toEqual({boundarySeq: 21, coversToSeq: 20});
    expect(summarizer.calls).toHaveLength(1);

    const turn = await conversation.submit({content: "NEWQUESTION", requestId: "r1"});
    const turnDone = await harness.waitForTask(turn._id, {timeout: {seconds: 15}});
    expect(turnDone.status).toBe("completed");
    const prompt = promptText(primary.calls[0]);
    expect(prompt).toContain("Summary of the earlier conversation:\\nSUMMARY-1");
    expect(prompt).toContain("NEWQUESTION");
    expect(prompt).not.toContain("MSG-1 ");
    expect(prompt).not.toContain("MSG-20 ");
  });

  it("never covers a step whose ask the conversation still waits on, even when the step's other call has its result", async () => {
    const {conversation, harness} = await setup();
    const id = new mongoose.Types.ObjectId(conversation.id);
    await MessageModel.insertMany([
      {conversationId: id, parts: [{text: "Hello", type: "text"}], role: "user", seq: 1},
      {conversationId: id, parts: [{text: "Hi.", type: "text"}], role: "assistant", seq: 2},
      {conversationId: id, parts: [{text: "Plan?", type: "text"}], role: "user", seq: 3},
      {
        conversationId: id,
        parts: [
          {input: {}, toolCallId: "ask-1", toolName: "ask_choice", type: "tool-call"},
          {input: {}, toolCallId: "srv-1", toolName: "lookup", type: "tool-call"},
        ],
        role: "assistant",
        seq: 4,
      },
      {
        conversationId: id,
        parts: [
          {
            isError: false,
            output: {ok: true},
            toolCallId: "srv-1",
            toolName: "lookup",
            type: "tool-result",
          },
        ],
        role: "tool",
        seq: 5,
      },
    ]);
    await ConversationModel.updateOne(
      {_id: id},
      {
        $set: {
          pendingToolCall: {input: {}, toolCallId: "ask-1", toolName: "ask_choice"},
          seq: 5,
        },
      }
    );

    const task = await conversation.compact({});
    const done = await harness.waitForTask(task._id, {timeout: {seconds: 15}});

    expect(done.status).toBe("completed");
    expect(done.outcome?.result).toMatchObject({coversToSeq: 3});
  });

  it("never covers a step whose ask the running turn is answering", async () => {
    const primaryStarted = newGate();
    const primaryRelease = newGate();
    const primary = (() => {
      const calls: Call[] = [];
      const doGenerate = async (options: Call) => {
        calls.push(options);
        primaryStarted.release();
        await primaryRelease.promise;
        return {
          content: [{text: "Plan a it is.", type: "text" as const}],
          finishReason: "stop" as const,
          usage: {inputTokens: 1, outputTokens: 1, totalTokens: 2},
          warnings: [],
        };
      };
      const model = withGenerateStreaming({
        doGenerate,
        modelId: PRIMARY.modelId,
        provider: "mock",
        specificationVersion: "v2" as const,
        supportedUrls: {},
      });
      return {calls, model} as Mock;
    })();
    const {conversation, harness} = await setup({primary});
    const id = new mongoose.Types.ObjectId(conversation.id);
    const toolResult = (toolCallId: string, toolName: string, output: unknown) => ({
      isError: false,
      output,
      toolCallId,
      toolName,
      type: "tool-result" as const,
    });
    await MessageModel.insertMany([
      {conversationId: id, parts: [{text: "Hello", type: "text"}], role: "user", seq: 1},
      {conversationId: id, parts: [{text: "Hi.", type: "text"}], role: "assistant", seq: 2},
      {conversationId: id, parts: [{text: "Plan?", type: "text"}], role: "user", seq: 3},
      {
        conversationId: id,
        parts: [
          {input: {}, toolCallId: "ask-1", toolName: "ask_choice", type: "tool-call"},
          {input: {}, toolCallId: "srv-1", toolName: "lookup", type: "tool-call"},
        ],
        role: "assistant",
        seq: 4,
      },
      {
        conversationId: id,
        parts: [toolResult("srv-1", "lookup", {ok: true})],
        role: "tool",
        seq: 5,
      },
    ]);
    await ConversationModel.updateOne({_id: id}, {$set: {seq: 5}});
    const turn = await conversation.submit({content: "NEWQUESTION", requestId: "r1"});
    await primaryStarted.promise;
    // The answer the running turn consumes, stored as that turn's.
    await MessageModel.create({
      conversationId: id,
      parts: [toolResult("ask-1", "ask_choice", {choice: "a"})],
      role: "tool",
      seq: 100,
      turnTaskId: turn._id,
    });

    const task = await conversation.compact({});
    const done = await harness.waitForTask(task._id, {timeout: {seconds: 15}});
    primaryRelease.release();
    await harness.waitForTask(turn._id, {timeout: {seconds: 15}});

    expect(done.status).toBe("completed");
    expect(done.outcome?.result).toMatchObject({coversToSeq: 3});
  });

  it("covers past a call that was never answered when a running turn reuses its id", async () => {
    const primaryStarted = newGate();
    const primaryRelease = newGate();
    const primary = (() => {
      const calls: Call[] = [];
      const doGenerate = async (options: Call) => {
        calls.push(options);
        primaryStarted.release();
        await primaryRelease.promise;
        return {
          content: [{text: "Plan a it is.", type: "text" as const}],
          finishReason: "stop" as const,
          usage: {inputTokens: 1, outputTokens: 1, totalTokens: 2},
          warnings: [],
        };
      };
      const model = withGenerateStreaming({
        doGenerate,
        modelId: PRIMARY.modelId,
        provider: "mock",
        specificationVersion: "v2" as const,
        supportedUrls: {},
      });
      return {calls, model} as Mock;
    })();
    const {conversation, harness} = await setup({primary});
    const id = new mongoose.Types.ObjectId(conversation.id);
    const toolResult = (toolCallId: string, toolName: string, output: unknown) => ({
      isError: false,
      output,
      toolCallId,
      toolName,
      type: "tool-result" as const,
    });
    await MessageModel.insertMany([
      {conversationId: id, parts: [{text: "Hello", type: "text"}], role: "user", seq: 1},
      {conversationId: id, parts: [{text: "Hi.", type: "text"}], role: "assistant", seq: 2},
      // The run died between this call and its result.
      {
        conversationId: id,
        parts: [{input: {}, toolCallId: "c1", toolName: "lookup", type: "tool-call"}],
        role: "assistant",
        seq: 3,
      },
      {conversationId: id, parts: [{text: "Plan?", type: "text"}], role: "user", seq: 4},
      {conversationId: id, parts: [{text: "Plan a.", type: "text"}], role: "assistant", seq: 5},
    ]);
    await ConversationModel.updateOne({_id: id}, {$set: {seq: 5}});
    const turn = await conversation.submit({content: "NEWQUESTION", requestId: "r1"});
    await primaryStarted.promise;
    // The provider reuses the id in the running turn, whose result is stored past the prefix.
    await MessageModel.insertMany([
      {
        conversationId: id,
        parts: [{input: {}, toolCallId: "c1", toolName: "lookup", type: "tool-call"}],
        role: "assistant",
        seq: 100,
        turnTaskId: turn._id,
      },
      {
        conversationId: id,
        parts: [toolResult("c1", "lookup", {ok: true})],
        role: "tool",
        seq: 101,
        turnTaskId: turn._id,
      },
    ]);

    const task = await conversation.compact({});
    const done = await harness.waitForTask(task._id, {timeout: {seconds: 15}});
    primaryRelease.release();
    await harness.waitForTask(turn._id, {timeout: {seconds: 15}});

    expect(done.status).toBe("completed");
    expect(done.outcome?.result).toMatchObject({coversToSeq: 5});
  });

  it("puts optional instructions in every summarizer prompt", async () => {
    const {conversation, harness, summarizer} = await setup({
      agent: compactingAgent({contextWindow: 20_000}),
    });
    await seedMessages({charsEach: 7000, conversationId: conversation.id, count: 24});

    const task = await conversation.compact({instructions: "Keep the test names"});
    await harness.waitForTask(task._id, {timeout: {seconds: 20}});

    expect(summarizer.calls.length).toBeGreaterThanOrEqual(2);
    for (const call of summarizer.calls) {
      expect(promptText(call)).toContain("Keep the test names");
    }
  });

  it("folds chunks incrementally, each prompt within window minus 4096", async () => {
    const window = 20_000;
    const summarizer = mockModel({
      modelId: SUMMARIZER.modelId,
      step: ({index}) => `ROLLING-SUMMARY-${index + 1}`,
    });
    const {conversation, harness} = await setup({
      agent: compactingAgent({contextWindow: window}),
      summarizer,
    });
    await seedMessages({charsEach: 7000, conversationId: conversation.id, count: 24});

    const task = await conversation.compact({});
    const done = await harness.waitForTask(task._id, {timeout: {seconds: 20}});

    expect(done.status).toBe("completed");
    expect(summarizer.calls.length).toBeGreaterThanOrEqual(3);
    expect(summarizer.calls.length).toBeLessThanOrEqual(4);
    for (const call of summarizer.calls) {
      expect(estimatedTokens(call)).toBeLessThanOrEqual(window - 4096);
    }
    for (let index = 1; index < summarizer.calls.length; index++) {
      expect(promptText(summarizer.calls[index])).toContain(`ROLLING-SUMMARY-${index}`);
    }
    const rows = await boundaries(conversation.id);
    expect(rows).toHaveLength(1);
    expect(boundaryPart(rows[0])?.text).toBe(`ROLLING-SUMMARY-${summarizer.calls.length}`);
    expect(boundaryPart(rows[0])?.coversToSeq).toBe(24);
  });

  it("starts the next compaction from the previous boundary's text", async () => {
    const summarizer = mockModel({
      modelId: SUMMARIZER.modelId,
      step: ({index}) => `ROUND-${index + 1}`,
    });
    const {conversation, harness} = await setup({summarizer});
    await seedMessages({conversationId: conversation.id, count: 6});
    const first = await conversation.compact({});
    await harness.waitForTask(first._id, {timeout: {seconds: 15}});
    await MessageModel.insertMany(
      [7, 8].map((seq) => ({
        conversationId: conversation.id,
        parts: [{text: `LATE-${seq}`, type: "text"}],
        role: seq % 2 ? "user" : "assistant",
        seq: seq + 1,
      }))
    );
    await ConversationModel.updateOne({_id: conversation.id}, {$set: {seq: 8 + 1}});

    const second = await conversation.compact({});
    await harness.waitForTask(second._id, {timeout: {seconds: 15}});

    const secondPrompt = promptText(summarizer.calls.at(-1));
    expect(secondPrompt).toContain("ROUND-1");
    expect(secondPrompt).toContain("LATE-7");
    expect(secondPrompt).not.toContain("MSG-1 ");
    expect(await boundaries(conversation.id)).toHaveLength(2);
  });

  it("places a compaction requested during a busy turn at the next request phase", async () => {
    const primaryStarted = newGate();
    const primaryRelease = newGate();
    const lookup = defineTool({
      description: "Look something up",
      execute: async () => "TOOLRESULT",
      name: "lookup",
      parameters: z.object({}),
    });
    const primary = (() => {
      const calls: Call[] = [];
      const doGenerate = async (options: Call) => {
        const index = calls.length;
        calls.push(options);
        if (index === 0) {
          primaryStarted.release();
          await primaryRelease.promise;
        }
        const toolCall = index === 0;
        return {
          content: toolCall
            ? [
                {
                  input: "{}",
                  toolCallId: "c1",
                  toolName: "lookup",
                  type: "tool-call" as const,
                },
              ]
            : [{text: "All done.", type: "text" as const}],
          finishReason: toolCall ? ("tool-calls" as const) : ("stop" as const),
          usage: {inputTokens: 1, outputTokens: 1, totalTokens: 2},
          warnings: [],
        };
      };
      const model = withGenerateStreaming({
        doGenerate,
        modelId: PRIMARY.modelId,
        provider: "mock",
        specificationVersion: "v2" as const,
        supportedUrls: {},
      });
      return {calls, model} as Mock;
    })();
    const {conversation, harness} = await setup({
      agent: compactingAgent({tools: [lookup]}),
      primary,
    });
    await seedMessages({conversationId: conversation.id, count: 20});
    const turn = await conversation.submit({content: "NEWQUESTION", requestId: "r1"});
    await primaryStarted.promise;

    const compaction = await conversation.compact({});
    const compacted = await harness.waitForTask(compaction._id, {timeout: {seconds: 15}});
    expect(compacted.status).toBe("completed");
    expect(await boundaries(conversation.id)).toHaveLength(0);
    expect(await compactedEvents(conversation.id)).toHaveLength(0);

    primaryRelease.release();
    const done = await harness.waitForTask(turn._id, {timeout: {seconds: 15}});
    expect(done.status).toBe("completed");
    expect(await boundaries(conversation.id)).toHaveLength(1);
    expect(await compactedEvents(conversation.id)).toHaveLength(1);
    expect(primary.calls).toHaveLength(2);
    const second = promptText(primary.calls[1]);
    expect(second).toContain("Summary of the earlier conversation:\\nSUMMARY-1");
    expect(second).toContain("TOOLRESULT");
    expect(second).not.toContain("MSG-3 ");
  });

  it("returns the in-flight compaction when compact is called again", async () => {
    const hold = newGate();
    const summarizer = mockModel({
      modelId: SUMMARIZER.modelId,
      step: async () => {
        await hold.promise;
        return "SUMMARY-1";
      },
    });
    const {conversation, harness} = await setup({summarizer});
    await seedMessages({conversationId: conversation.id, count: 10});

    const first = await conversation.compact({});
    const second = await conversation.compact({});
    expect(String(second._id)).toBe(String(first._id));

    hold.release();
    await harness.waitForTask(first._id, {timeout: {seconds: 15}});
    expect(await TaskModel.countDocuments({name: COMPACT_TASK})).toBe(1);
    expect(await boundaries(conversation.id)).toHaveLength(1);
  });

  it("returns one task when compact is called concurrently", async () => {
    const hold = newGate();
    const summarizer = mockModel({
      modelId: SUMMARIZER.modelId,
      step: async () => {
        await hold.promise;
        return "SUMMARY-1";
      },
    });
    const {conversation, harness} = await setup({summarizer});
    await seedMessages({conversationId: conversation.id, count: 10});

    const [first, second] = await Promise.all([conversation.compact({}), conversation.compact({})]);
    expect(String(second._id)).toBe(String(first._id));

    hold.release();
    await harness.waitForTask(first._id, {timeout: {seconds: 15}});
    expect(await boundaries(conversation.id)).toHaveLength(1);
  });

  it("creates exactly one task for many concurrent callers, even once a runner is active", async () => {
    const hold = newGate();
    const summarizer = mockModel({
      modelId: SUMMARIZER.modelId,
      step: async () => {
        await hold.promise;
        return "SUMMARY-1";
      },
    });
    const {conversation, harness} = await setup({summarizer});
    await seedMessages({conversationId: conversation.id, count: 10});

    const first = await conversation.compact({});
    // Let the runner claim and start the first task before the others arrive.
    await waitFor(async () => summarizer.calls.length > 0);
    const rest = await Promise.all(Array.from({length: 6}, () => conversation.compact({})));

    for (const task of rest) {
      expect(String(task._id)).toBe(String(first._id));
    }
    expect(await TaskModel.countDocuments({name: COMPACT_TASK})).toBe(1);
    hold.release();
    await harness.waitForTask(first._id, {timeout: {seconds: 15}});
    expect(await boundaries(conversation.id)).toHaveLength(1);
  });

  it("remembers the requestId of a call coalesced onto a task in flight", async () => {
    const hold = newGate();
    const summarizer = mockModel({
      modelId: SUMMARIZER.modelId,
      step: async () => {
        await hold.promise;
        return "SUMMARY-1";
      },
    });
    const {conversation, harness} = await setup({summarizer});
    await seedMessages({conversationId: conversation.id, count: 10});

    const winner = await conversation.compact({requestId: "first"});
    const coalesced = await conversation.compact({requestId: "second"});
    expect(String(coalesced._id)).toBe(String(winner._id));
    hold.release();
    await harness.waitForTask(winner._id, {timeout: {seconds: 15}});

    const retried = await conversation.compact({requestId: "second"});
    expect(String(retried._id)).toBe(String(winner._id));
    expect(await TaskModel.countDocuments({name: COMPACT_TASK})).toBe(1);
  });

  it("starts a new compaction once the previous one has ended", async () => {
    const {conversation, harness} = await setup();
    await seedMessages({conversationId: conversation.id, count: 10});

    const first = await conversation.compact({});
    await harness.waitForTask(first._id, {timeout: {seconds: 15}});
    await MessageModel.insertMany(
      Array.from({length: 14}, (_, index) => ({
        conversationId: conversation.id,
        parts: [{text: `LATER-${index}`, type: "text"}],
        role: index % 2 === 0 ? "user" : "assistant",
        seq: 12 + index,
      }))
    );
    const second = await conversation.compact({});

    expect(String(second._id)).not.toBe(String(first._id));
    expect(await TaskModel.countDocuments({name: COMPACT_TASK})).toBe(2);
  });

  it("leaves aborted messages out of the summarizer's transcript", async () => {
    const {conversation, harness, summarizer} = await setup();
    await seedMessages({conversationId: conversation.id, count: 10});
    await MessageModel.updateOne(
      {conversationId: conversation.id, seq: 5},
      {$set: {aborted: true, parts: [{text: "ABORTED-PARTIAL-TEXT", type: "text"}]}}
    );

    const task = await conversation.compact({});
    const done = await harness.waitForTask(task._id, {timeout: {seconds: 15}});

    expect(done.status).toBe("completed");
    expect(summarizer.calls.length).toBeGreaterThanOrEqual(1);
    for (const call of summarizer.calls) {
      expect(promptText(call)).not.toContain("ABORTED-PARTIAL-TEXT");
      expect(promptText(call)).toContain("MSG-4");
    }
  });

  it("halves a chunk when the backend summarizer reports a context overflow", async () => {
    const prompts: string[] = [];
    const agent = defineAgent({
      context: {
        summarize: async ({prompt}: {prompt: string}) => {
          prompts.push(prompt);
          if (prompts.length === 1) {
            throw httpError(400, "context_length_exceeded: prompt is too long");
          }
          return {text: "BACKEND-SUMMARY", usage: {inputTokens: 1, outputTokens: 1}};
        },
      },
      instructions: "Answer the clinician.",
      model: PRIMARY,
      name: "test.compaction.backendOverflow",
      tools: [],
    });
    const {conversation, harness} = await setup({agent});
    await seedMessages({conversationId: conversation.id, count: 10});

    const task = await conversation.compact({});
    const done = await harness.waitForTask(task._id, {timeout: {seconds: 15}});

    expect(done.status).toBe("completed");
    // The first chunk overflowed and was halved: the retry is shorter, and the other half
    // follows as its own call.
    expect(prompts).toHaveLength(3);
    expect(prompts[1]?.length).toBeLessThan(prompts[0]?.length ?? 0);
    expect(boundaryPart((await boundaries(conversation.id))[0])?.text).toBe("BACKEND-SUMMARY");
  });

  it("fails with harness-compaction-overflow when the backend summarizer overflows twice", async () => {
    const agent = defineAgent({
      context: {
        summarize: async () => {
          throw httpError(400, "prompt is too long: 300000 tokens > 200000 maximum");
        },
      },
      instructions: "Answer the clinician.",
      model: PRIMARY,
      name: "test.compaction.backendOverflowTwice",
      tools: [],
    });
    const {conversation, harness} = await setup({agent});
    await seedMessages({conversationId: conversation.id, count: 10});

    const task = await conversation.compact({});
    const done = await harness.waitForTask(task._id, {timeout: {seconds: 15}});

    expect(done.status).toBe("failed");
    expect(JSON.stringify(done.toObject())).toContain("harness-compaction-overflow");
    expect(await boundaries(conversation.id)).toHaveLength(0);
  });

  it("fails a keyed conversation's compaction when no source holds the key, with no summarizer call", async () => {
    const {conversation, harness, summarizer} = await setup();
    await seedMessages({conversationId: conversation.id, count: 10});
    await ConversationModel.updateOne({_id: conversation.id}, {$set: {requiresApiKey: true}});

    const task = await conversation.compact({});
    const done = await harness.waitForTask(task._id, {timeout: {seconds: 15}});

    expect(done.status).toBe("failed");
    expect(done.outcome?.error).toBe(HARNESS_API_KEY_MISSING_ERROR);
    expect(summarizer.calls).toHaveLength(0);
  });

  it("summarizes a keyed conversation with the key its source holds", async () => {
    const {conversation, harness, summarizer} = await setup();
    harness.addApiKeySource(({conversationId}) =>
      conversationId === conversation.id ? "caller-key" : undefined
    );
    await seedMessages({conversationId: conversation.id, count: 10});
    await ConversationModel.updateOne({_id: conversation.id}, {$set: {requiresApiKey: true}});

    const task = await conversation.compact({});
    const done = await harness.waitForTask(task._id, {timeout: {seconds: 15}});

    expect(done.status).toBe("completed");
    expect(summarizer.calls).toHaveLength(1);
  });

  it("never hands a keyed conversation to a backend summarizer, which could ignore the key, and summarizes it with the keyed resolver", async () => {
    // A summarizer written before keys reached compaction: it would answer on server credentials.
    const backend = mock(async (_input: {prompt: string}) => ({text: "BACKEND-SUMMARY"}));
    const agent = defineAgent({
      context: {compactionModel: SUMMARIZER, summarize: backend},
      instructions: "Answer the clinician.",
      model: PRIMARY,
      name: "test.compaction.backendKeyed",
      tools: [],
    });
    const {conversation, harness, summarizer} = await setup({agent});
    harness.addApiKeySource(() => "caller-key");
    await seedMessages({conversationId: conversation.id, count: 10});
    await ConversationModel.updateOne({_id: conversation.id}, {$set: {requiresApiKey: true}});

    const task = await conversation.compact({});
    const done = await harness.waitForTask(task._id, {timeout: {seconds: 15}});

    expect(done.status).toBe("completed");
    expect(backend).not.toHaveBeenCalled();
    expect(summarizer.calls).toHaveLength(1);
    expect(JSON.stringify(await TaskModel.find({}).lean())).not.toContain("caller-key");
  });

  it("still hands a conversation on server credentials to the backend summarizer", async () => {
    const backend = mock(async (_input: {prompt: string}) => ({text: "BACKEND-SUMMARY"}));
    const agent = defineAgent({
      context: {summarize: backend},
      instructions: "Answer the clinician.",
      model: PRIMARY,
      name: "test.compaction.backendUnkeyed",
      tools: [],
    });
    const {conversation, harness, summarizer} = await setup({agent});
    harness.addApiKeySource(() => "caller-key");
    await seedMessages({conversationId: conversation.id, count: 10});

    const task = await conversation.compact({});
    const done = await harness.waitForTask(task._id, {timeout: {seconds: 15}});

    expect(done.status).toBe("completed");
    expect(backend).toHaveBeenCalled();
    expect(summarizer.calls).toHaveLength(0);
  });

  it("is idempotent on requestId, even after the task finished", async () => {
    const {conversation, harness} = await setup();
    await seedMessages({conversationId: conversation.id, count: 10});

    const first = await conversation.compact({requestId: "compact-1"});
    await harness.waitForTask(first._id, {timeout: {seconds: 15}});
    const again = await conversation.compact({requestId: "compact-1"});

    expect(String(again._id)).toBe(String(first._id));
    expect(await TaskModel.countDocuments({name: COMPACT_TASK})).toBe(1);
    expect(await boundaries(conversation.id)).toHaveLength(1);
    expect(await compactedEvents(conversation.id)).toHaveLength(1);
  });

  it("resumes after a lease expiry during summarize with exactly one boundary", async () => {
    const started = newGate();
    const hold = newGate();
    let isDead = false;
    const summarizer = mockModel({
      modelId: SUMMARIZER.modelId,
      step: async ({index}) => {
        if (index === 0) {
          started.release();
          await hold.promise;
        }
        return "SUMMARY-1";
      },
    });
    const primary = mockModel({modelId: PRIMARY.modelId, step: () => "Noted."});
    const agent = compactingAgent();
    const first = await openHarness({
      agent,
      isDead: () => isDead,
      ownerId: "process-1",
      primary,
      summarizer,
    });
    const conversation = await first.createConversation({
      agent,
      userId: new mongoose.Types.ObjectId(),
    });
    await seedMessages({conversationId: conversation.id, count: 10});
    const task = await conversation.compact({});
    await started.promise;
    isDead = true;

    const second = await openHarness({agent, ownerId: "process-2", primary, summarizer});
    const done = await second.waitForTask(task._id, {timeout: {seconds: 15}});

    expect(done.status).toBe("completed");
    expect(await boundaries(conversation.id)).toHaveLength(1);
    expect(await compactedEvents(conversation.id)).toHaveLength(1);
    hold.release();
    await first.stop();
    expect(await boundaries(conversation.id)).toHaveLength(1);
  });

  it("retries a summarizer that answers 503 twice, then produces one boundary", async () => {
    const summarizer = mockModel({
      modelId: SUMMARIZER.modelId,
      step: ({index}) => {
        if (index < 2) {
          throw httpError(503, "HTTP 503", true);
        }
        return "SUMMARY-1";
      },
    });
    const {conversation, harness} = await setup({summarizer});
    await seedMessages({conversationId: conversation.id, count: 10});

    const task = await conversation.compact({});
    const done = await harness.waitForTask(task._id, {timeout: {seconds: 15}});

    expect(done.status).toBe("completed");
    const rows = await boundaries(conversation.id);
    expect(rows).toHaveLength(1);
    expect(boundaryPart(rows[0])?.text).toBe("SUMMARY-1");
  });

  it("fails with harness-compaction-overflow when a chunk overflows twice, with no boundary", async () => {
    const summarizer = mockModel({
      modelId: SUMMARIZER.modelId,
      step: () => {
        throw httpError(400, "context_length_exceeded: prompt is too long");
      },
    });
    const {conversation, harness} = await setup({summarizer});
    await seedMessages({conversationId: conversation.id, count: 10});

    const task = await conversation.compact({});
    const done = await harness.waitForTask(task._id, {timeout: {seconds: 15}});

    expect(done.status).toBe("failed");
    expect(JSON.stringify(done.toObject())).toContain("harness-compaction-overflow");
    expect(await boundaries(conversation.id)).toHaveLength(0);
    expect(await compactedEvents(conversation.id)).toHaveLength(0);
    // The chunk is halved and retried once: the first attempt plus one retry.
    expect(summarizer.calls).toHaveLength(2);
    expect(estimatedTokens(summarizer.calls[1] as Call)).toBeLessThan(
      estimatedTokens(summarizer.calls[0] as Call)
    );
  });

  it("summarizes with the agent's own model when no compactionModel is set", async () => {
    const primary = mockModel({modelId: PRIMARY.modelId, step: () => "OWNMODEL-SUMMARY"});
    const summarizer = mockModel({modelId: SUMMARIZER.modelId, step: () => "WRONG"});
    const agent = defineAgent({
      instructions: "Answer the clinician.",
      model: PRIMARY,
      name: "test.compaction.default",
      tools: [],
    });
    const {conversation, harness} = await setup({agent, primary, summarizer});
    await seedMessages({conversationId: conversation.id, count: 10});

    const task = await conversation.compact({});
    const done = await harness.waitForTask(task._id, {timeout: {seconds: 15}});

    expect(done.status).toBe("completed");
    expect(summarizer.calls).toHaveLength(0);
    expect(primary.calls.length).toBeGreaterThanOrEqual(1);
    expect(boundaryPart((await boundaries(conversation.id))[0])?.text).toBe("OWNMODEL-SUMMARY");
  });

  it("summarizes with the backend's summarize when it has one, with no AI SDK call", async () => {
    const primary = mockModel({modelId: PRIMARY.modelId, step: () => "WRONG"});
    const summarizer = mockModel({modelId: SUMMARIZER.modelId, step: () => "WRONG"});
    const agent = defineAgent({
      context: {
        summarize: async () => ({text: "S", usage: {inputTokens: 1, outputTokens: 1}}),
      },
      instructions: "Answer the clinician.",
      model: PRIMARY,
      name: "test.compaction.backend",
      tools: [],
    });
    const {conversation, harness} = await setup({agent, primary, summarizer});
    await seedMessages({conversationId: conversation.id, count: 10});

    const task = await conversation.compact({});
    const done = await harness.waitForTask(task._id, {timeout: {seconds: 15}});

    expect(done.status).toBe("completed");
    expect(primary.calls).toHaveLength(0);
    expect(summarizer.calls).toHaveLength(0);
    expect(boundaryPart((await boundaries(conversation.id))[0])?.text).toBe("S");
  });

  it("records a CHAIN span with LLM children carrying usage", async () => {
    const {conversation, harness} = await setup();
    await seedMessages({conversationId: conversation.id, count: 10});

    const task = await conversation.compact({});
    const done = await harness.waitForTask(task._id, {timeout: {seconds: 15}});

    const spans = await SpanModel.find({traceId: done.traceId});
    const root = spans.find(({_id}) => String(_id) === String(done.rootSpanId));
    expect(root?.kind).toBe("CHAIN");
    expect(root?.name).toBe(`${COMPACT_TASK}@1`);
    const llm = spans.filter(({kind}) => kind === "LLM");
    expect(llm.length).toBeGreaterThanOrEqual(1);
    for (const span of llm) {
      expect(span.usage?.inputTokens).toBe(100);
      expect(span.usage?.outputTokens).toBe(10);
    }
  });

  it("keeps conversation.messages() complete after placement", async () => {
    const {conversation, harness} = await setup();
    await seedMessages({conversationId: conversation.id, count: 4});

    const task = await conversation.compact({});
    await harness.waitForTask(task._id, {timeout: {seconds: 15}});

    const all = await conversation.messages();
    expect(all.map((message) => message.seq)).toEqual([1, 2, 3, 4, 5]);
  });

  describe("a conversation a sensitive turn wrote", () => {
    const MARKER = "PHI-COMPACT-3391";

    /** Runs one sensitive turn whose prompt holds the marker, then compacts with `agent`. */
    const compactSensitive = async ({
      agent = compactingAgent(),
      summarizer,
    }: {
      agent?: HarnessAgentDefinition;
      summarizer: Mock;
    }) => {
      const {conversation, harness} = await setup({agent, summarizer});
      const turn = await conversation.submit({
        content: `Patient note ${MARKER}`,
        requestId: "sensitive-1",
        trace: {sensitive: true},
      });
      expect((await harness.waitForTask(turn._id, {timeout: {seconds: 15}})).status).toBe(
        "completed"
      );
      const task = await conversation.compact({});
      const done = await harness.waitForTask(task._id, {timeout: {seconds: 15}});
      const spans = await SpanModel.find({kind: "LLM", traceId: done.traceId}).lean();
      return {done, spans};
    };

    it("keeps a failed summarizer's provider text out of the task, its spans and the log", async () => {
      const summarizer = mockModel({
        modelId: SUMMARIZER.modelId,
        step: ({call}) => {
          throw httpError(400, `Rejected input: ${promptText(call)}`);
        },
      });
      const errorLog = spyOn(logger, "error");
      try {
        const {done, spans} = await compactSensitive({summarizer});

        expect(done.status).toBe("failed");
        expect(done.outcome?.error).toBe("[sensitive] The model call failed");
        expect(spans.length).toBeGreaterThan(0);
        expect(JSON.stringify(spans.map((span) => [span.error, span.output]))).not.toContain(
          MARKER
        );
        const errorRef = (spans.at(-1)?.output as {errorRef?: string} | undefined)?.errorRef;
        expect(typeof errorRef).toBe("string");
        expect(JSON.stringify(errorLog.mock.calls)).not.toContain(MARKER);
        expect(JSON.stringify(errorLog.mock.calls)).toContain(String(errorRef));
      } finally {
        errorLog.mockRestore();
      }
    });

    it("keeps a retried attempt's provider text out of the span when the summarizer then answers", async () => {
      const summarizer = mockModel({
        modelId: SUMMARIZER.modelId,
        step: ({call, index}) => {
          if (index === 0) {
            throw httpError(503, `Overloaded on ${promptText(call)}`, true);
          }
          return "SUMMARY-SAFE";
        },
      });

      const {done, spans} = await compactSensitive({summarizer});

      expect(done.status).toBe("completed");
      const attempts = spans.flatMap(
        (span) => (span.output as {attempts?: Array<{error?: string}>}).attempts ?? []
      );
      expect(attempts.length).toBeGreaterThan(1);
      expect(JSON.stringify(attempts)).not.toContain(MARKER);
    });

    it("redacts a fork's failed summarizer when the text it inherits came from a sensitive turn", async () => {
      const summarizer = mockModel({
        modelId: SUMMARIZER.modelId,
        step: ({call}) => {
          throw httpError(400, `Rejected input: ${promptText(call)}`);
        },
      });
      const {conversation, harness} = await setup({agent: compactingAgent(), summarizer});
      const turn = await conversation.submit({
        content: `Patient note ${MARKER}`,
        requestId: "sensitive-1",
        trace: {sensitive: true},
      });
      expect((await harness.waitForTask(turn._id, {timeout: {seconds: 15}})).status).toBe(
        "completed"
      );
      const parent = await conversation.messages();
      const child = await conversation.fork({atSeq: parent.at(-1)?.seq ?? 1});

      const task = await child.compact({});
      const done = await harness.waitForTask(task._id, {timeout: {seconds: 15}});

      expect(done.status).toBe("failed");
      expect(done.outcome?.error).toBe("[sensitive] The model call failed");
      expect(JSON.stringify(done.outcome)).not.toContain(MARKER);
    });

    it("stores the placeholder when a backend summarizer throws", async () => {
      const agent = defineAgent({
        context: {
          summarize: async ({prompt}) => {
            throw new Error(`Backend rejected ${prompt}`);
          },
        },
        instructions: "Answer the clinician.",
        model: PRIMARY,
        name: "test.compaction.backend-sensitive",
        tools: [],
      });
      const summarizer = mockModel({modelId: SUMMARIZER.modelId, step: () => "unused"});

      const {done} = await compactSensitive({agent, summarizer});

      expect(done.status).toBe("failed");
      expect(done.outcome?.error).toBe("[sensitive] The model call failed");
    });
  });
});
