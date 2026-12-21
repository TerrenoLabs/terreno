import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  setDefaultTimeout,
} from "bun:test";
import type {LanguageModel} from "ai";
import {createLocalObservabilityPlugin} from "../observability/local/localPlugin";
import {registerObsSpan} from "../observability/local/models/obsSpan";
import {registerObsTrace} from "../observability/local/models/obsTrace";
import {generateToStream} from "../tests/generateStream";
import type {ObsSpanModel, ObsTraceModel} from "../types/observability";
import {defineAgent, defineTask, Harness, type HarnessModelRef, InProcessRunner} from "./harness";
import {registerHarnessConversation} from "./models/harnessConversation";
import {registerHarnessMessage} from "./models/harnessMessage";
import {registerHarnessTask} from "./models/harnessTask";

setDefaultTimeout(20_000);

const PRIMARY: HarnessModelRef = {modelId: "primary-model", provider: "mock"};

const TaskModel = registerHarnessTask();
const ConversationModel = registerHarnessConversation();
const MessageModel = registerHarnessMessage();
let SpanModel: ObsSpanModel;
let TraceModel: ObsTraceModel;

const openHarnesses: Harness[] = [];

const mockModel = (): LanguageModel => {
  const model = {
    doGenerate: mock(async () => ({
      content: [{text: "ok", type: "text" as const}],
      finishReason: "stop" as const,
      usage: {inputTokens: 10, outputTokens: 2, totalTokens: 12},
      warnings: [],
    })),
    doStream: mock(async () => generateToStream(await model.doGenerate())),
    modelId: "primary-model",
    provider: "mock",
    specificationVersion: "v2" as const,
    supportedUrls: {},
  };
  return model as unknown as LanguageModel;
};

const agent = defineAgent({
  instructions: "Answer.",
  model: PRIMARY,
  name: "test.session-agent",
  tools: [],
});

const plainTask = defineTask<{id: string}, Record<string, never>, {done: boolean}>({
  initial: () => ({phase: "only", state: {}}),
  name: "test.plain",
  phases: {
    only: {
      run: async (_task, rt) => {
        await rt.commit({terminal: {result: {done: true}, status: "completed"}});
      },
    },
  },
  version: 1,
});

const openHarness = async (): Promise<Harness> => {
  const model = mockModel();
  const harness = await Harness.open({
    models: () => model,
    registry: [agent, plainTask],
    runner: new InProcessRunner({pollInterval: {milliseconds: 20}}),
  });
  openHarnesses.push(harness);
  await harness.start();
  return harness;
};

describe("harness traces carry the conversation as session", () => {
  beforeAll(() => {
    createLocalObservabilityPlugin();
    SpanModel = registerObsSpan();
    TraceModel = registerObsTrace();
  });

  beforeEach(async () => {
    await Promise.all([
      TaskModel.deleteMany({}),
      ConversationModel.deleteMany({}),
      MessageModel.deleteMany({}),
      SpanModel.deleteMany({}),
      TraceModel.deleteMany({}),
    ]);
  });

  afterEach(async () => {
    await Promise.all(openHarnesses.splice(0).map((harness) => harness.stop()));
  });

  it("two turns in conversation C persist traces with sessionId String(C)", async () => {
    const harness = await openHarness();
    const conversation = await harness.createConversation({agent});

    const first = await conversation.submit({content: "one", requestId: "s1"});
    const firstDone = await harness.waitForTask(first._id, {timeout: {seconds: 10}});
    const second = await conversation.submit({content: "two", requestId: "s2"});
    const secondDone = await harness.waitForTask(second._id, {timeout: {seconds: 10}});

    const firstTrace = await TraceModel.findExactlyOne({_id: firstDone.traceId});
    const secondTrace = await TraceModel.findExactlyOne({_id: secondDone.traceId});
    expect(firstTrace.sessionId).toBe(conversation.id);
    expect(secondTrace.sessionId).toBe(conversation.id);
    expect(await TraceModel.countDocuments({sessionId: conversation.id})).toBe(2);
  });

  it("a task outside any conversation leaves sessionId unset", async () => {
    const harness = await openHarness();

    const created = await harness.createTask(plainTask, {id: "x"});
    const done = await harness.waitForTask(created._id, {timeout: {seconds: 10}});

    const trace = await TraceModel.findExactlyOne({_id: done.traceId});
    expect(trace.sessionId).toBeUndefined();
  });
});
