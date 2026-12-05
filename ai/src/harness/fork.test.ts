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
import mongoose from "mongoose";
import {createLocalObservabilityPlugin} from "../observability/local/localPlugin";
import {registerObsSpan} from "../observability/local/models/obsSpan";
import {registerObsTrace} from "../observability/local/models/obsTrace";
import {generateToStream} from "../tests/generateStream";
import type {ObsSpanModel, ObsTraceModel} from "../types/observability";
import {
  defineAgent,
  Harness,
  type HarnessConversationHandle,
  type HarnessModelRef,
  InProcessRunner,
} from "./harness";
import {registerHarnessConversation} from "./models/harnessConversation";
import {registerHarnessEvent} from "./models/harnessEvent";
import {registerHarnessMessage} from "./models/harnessMessage";
import {registerHarnessOwner} from "./models/harnessOwner";
import {registerHarnessTask} from "./models/harnessTask";

setDefaultTimeout(30_000);

const MODEL: HarnessModelRef = {modelId: "mock-model", provider: "mock"};

const TaskModel = registerHarnessTask();
const OwnerModel = registerHarnessOwner();
const ConversationModel = registerHarnessConversation();
const MessageModel = registerHarnessMessage();
const EventModel = registerHarnessEvent();
let SpanModel: ObsSpanModel;
let TraceModel: ObsTraceModel;

interface GenerateCall {
  prompt: Array<{content: unknown; role: string}>;
}

/** LanguageModelV2 mock that answers every request with text and records the prompts. */
const answeringModel = () => {
  const calls: GenerateCall[] = [];
  const model = {
    doGenerate: mock(async (options: GenerateCall) => {
      calls.push(JSON.parse(JSON.stringify(options)));
      return {
        content: [{text: "ok", type: "text" as const}],
        finishReason: "stop" as const,
        usage: {inputTokens: 10, outputTokens: 2, totalTokens: 12},
        warnings: [],
      };
    }),
    doStream: mock(async (options: GenerateCall) =>
      generateToStream(await model.doGenerate(options))
    ),
    modelId: "mock-model",
    provider: "mock",
    specificationVersion: "v2" as const,
    supportedUrls: {},
  };
  return {calls, model};
};

const agent = defineAgent({
  extensions: ["historySearch"],
  instructions: "Parent instructions.",
  model: MODEL,
  modelRetry: {backoffMs: 1, maxBackoffMs: 2},
  name: "test.fork",
  tools: [],
});

const openHarnesses: Harness[] = [];

const setup = async () => {
  const scripted = answeringModel();
  const harness = await Harness.open({
    models: () => scripted.model as unknown as LanguageModel,
    registry: [agent],
    runner: new InProcessRunner({pollInterval: {milliseconds: 20}}),
  });
  openHarnesses.push(harness);
  await harness.start();
  const userId = new mongoose.Types.ObjectId();
  const parent = await harness.createConversation({agent, userId});
  return {harness, parent, scripted, userId};
};

/** Insert one text message per entry, `seq` startSeq.., and move the counter. */
const seedTexts = async ({
  conversationId,
  startSeq = 1,
  texts,
}: {
  conversationId: string;
  startSeq?: number;
  texts: string[];
}): Promise<void> => {
  await MessageModel.insertMany(
    texts.map((text, index) => ({
      conversationId,
      parts: [{text, type: "text"}],
      role: (startSeq + index) % 2 ? "user" : "assistant",
      seq: startSeq + index,
    }))
  );
  await ConversationModel.updateOne(
    {_id: conversationId},
    {$set: {seq: startSeq + texts.length - 1}}
  );
};

const seedBoundary = async ({
  conversationId,
  coversToSeq,
  seq,
  text,
}: {
  conversationId: string;
  coversToSeq: number;
  seq: number;
  text: string;
}): Promise<void> => {
  await MessageModel.create({
    conversationId,
    parts: [{coversToSeq, kind: "compaction", text, type: "boundary"}],
    role: "system",
    seq,
  });
  await ConversationModel.updateOne({_id: conversationId}, {$set: {seq}});
};

/** Submit one message to the conversation and wait for its turn to finish. */
const runTurn = async ({
  conversation,
  harness,
  text,
}: {
  conversation: HarnessConversationHandle;
  harness: Harness;
  text: string;
}): Promise<void> => {
  const turn = await conversation.submit({content: text, requestId: `req-${text}`});
  await harness.waitForTask(turn._id);
};

const promptText = (call: GenerateCall | undefined): string => JSON.stringify(call?.prompt ?? []);

const SIX = ["m1-one", "m2-two", "m3-three", "m4-four", "m5-five", "m6-six"];

describe("conversation forks", () => {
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

  it("records the parent, starts the child's seq at atSeq, and copies nothing", async () => {
    const {parent} = await setup();
    await seedTexts({conversationId: parent.id, texts: SIX});

    const child = await parent.fork({atSeq: 3});

    expect(child.id).not.toBe(parent.id);
    expect(String(child.document.parent?.conversationId)).toBe(parent.id);
    expect(child.document.parent?.seq).toBe(3);
    expect(child.document.seq).toBe(3);
    expect(await MessageModel.countDocuments({conversationId: child.id})).toBe(0);
    expect(await MessageModel.countDocuments({conversationId: parent.id})).toBe(6);
  });

  it("gives the child the parent's owner and ownership kind", async () => {
    const {harness, parent, userId} = await setup();
    await seedTexts({conversationId: parent.id, texts: SIX});

    const child = await parent.fork({atSeq: 2});

    const stored = await harness.conversation(child.id);
    expect(String(stored.document.userId)).toBe(String(userId));
    expect(stored.document.ownership?.kind).toBe("root");
    expect(stored.document.agent.name).toBe("test.fork");
  });

  it("overrides the parent's agent snapshot with the given agent fields only", async () => {
    const {parent} = await setup();
    await seedTexts({conversationId: parent.id, texts: SIX});

    const child = await parent.fork({
      agent: {instructions: "Child instructions.", model: {modelId: "other", provider: "mock"}},
      atSeq: 3,
    });

    expect(child.document.agent.instructions).toBe("Child instructions.");
    expect(child.document.agent.model).toMatchObject({modelId: "other", provider: "mock"});
    expect(child.document.agent.name).toBe("test.fork");
    expect(child.document.agent.extensions).toEqual(["historySearch"]);
    expect(parent.document.agent.instructions).toBe("Parent instructions.");
  });

  it("keeps the parent's agent snapshot when no agent override is given", async () => {
    const {parent} = await setup();
    await seedTexts({conversationId: parent.id, texts: SIX});

    const child = await parent.fork({atSeq: 3});

    expect(child.document.agent.instructions).toBe("Parent instructions.");
    expect(child.document.agent.model).toMatchObject(MODEL);
  });

  it("sends the child's first prompt only the parent's messages 1 to atSeq", async () => {
    const {harness, parent, scripted} = await setup();
    await seedTexts({conversationId: parent.id, texts: SIX});
    const child = await parent.fork({atSeq: 3});

    await runTurn({conversation: child, harness, text: "CHILD-QUESTION"});

    expect(scripted.calls).toHaveLength(1);
    const prompt = promptText(scripted.calls[0]);
    for (const text of SIX.slice(0, 3)) {
      expect(prompt).toContain(text);
    }
    for (const text of SIX.slice(3)) {
      expect(prompt).not.toContain(text);
    }
    expect(prompt).toContain("CHILD-QUESTION");
    // The child's own messages continue after the fork point.
    const own = await child.messages();
    expect(own.map(({seq}) => seq)[0]).toBe(4);
  });

  it("leaves the child unaffected when the parent keeps growing", async () => {
    const {harness, parent, scripted} = await setup();
    await seedTexts({conversationId: parent.id, texts: SIX});
    const child = await parent.fork({atSeq: 3});

    await seedTexts({
      conversationId: parent.id,
      startSeq: 7,
      texts: ["m7-seven", "m8-eight", "m9-nine", "m10-ten"],
    });
    await runTurn({conversation: child, harness, text: "CHILD-QUESTION"});

    const prompt = promptText(scripted.calls[0]);
    expect(prompt).toContain("m3-three");
    for (const text of ["m4-four", "m7-seven", "m10-ten"]) {
      expect(prompt).not.toContain(text);
    }
  });

  it("keeps child messages out of the parent's messages()", async () => {
    const {harness, parent} = await setup();
    await seedTexts({conversationId: parent.id, texts: SIX});
    const child = await parent.fork({atSeq: 3});

    await runTurn({conversation: child, harness, text: "CHILD-QUESTION"});

    const parentMessages = await parent.messages();
    expect(parentMessages).toHaveLength(6);
    expect(JSON.stringify(parentMessages.map(({parts}) => parts))).not.toContain("CHILD-QUESTION");
    expect((await child.messages()).length).toBeGreaterThan(0);
  });

  it("concatenates a three-level chain in order", async () => {
    const {harness, parent, scripted} = await setup();
    await seedTexts({conversationId: parent.id, texts: SIX});
    const second = await parent.fork({atSeq: 4});
    await seedTexts({
      conversationId: second.id,
      startSeq: 5,
      texts: ["b5-five", "b6-six"],
    });
    const third = await second.fork({atSeq: 6});

    await runTurn({conversation: third, harness, text: "THIRD-QUESTION"});

    const prompt = promptText(scripted.calls[0]);
    const order = ["m1-one", "m4-four", "b5-five", "b6-six", "THIRD-QUESTION"].map((text) =>
      prompt.indexOf(text)
    );
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(prompt).not.toContain("m5-five");
    expect(prompt).not.toContain("m6-six");
  });

  it("starts the child at the parent's boundary when the fork is past it", async () => {
    const {harness, parent, scripted} = await setup();
    await seedTexts({conversationId: parent.id, texts: ["m1-one"]});
    await seedBoundary({
      conversationId: parent.id,
      coversToSeq: 1,
      seq: 2,
      text: "PARENT-SUMMARY",
    });
    await seedTexts({
      conversationId: parent.id,
      startSeq: 3,
      texts: ["m3-three", "m4-four", "m5-five", "m6-six"],
    });
    const child = await parent.fork({atSeq: 5});

    await runTurn({conversation: child, harness, text: "CHILD-QUESTION"});

    const prompt = promptText(scripted.calls[0]);
    expect(prompt).toContain("Summary of the earlier conversation:\\nPARENT-SUMMARY");
    expect(prompt).toContain("m3-three");
    expect(prompt).toContain("m5-five");
    expect(prompt).not.toContain("m1-one");
    expect(prompt).not.toContain("m6-six");
  });

  it("lets a boundary in the child's own messages win over the parent's", async () => {
    const {harness, parent, scripted} = await setup();
    await seedTexts({conversationId: parent.id, texts: ["m1-one"]});
    await seedBoundary({
      conversationId: parent.id,
      coversToSeq: 1,
      seq: 2,
      text: "PARENT-SUMMARY",
    });
    await seedTexts({conversationId: parent.id, startSeq: 3, texts: ["m3-three"]});
    const child = await parent.fork({atSeq: 3});
    await seedTexts({conversationId: child.id, startSeq: 4, texts: ["c4-four"]});
    await seedBoundary({
      conversationId: child.id,
      coversToSeq: 4,
      seq: 5,
      text: "CHILD-SUMMARY",
    });
    await seedTexts({conversationId: child.id, startSeq: 6, texts: ["c6-six"]});

    await runTurn({conversation: child, harness, text: "CHILD-QUESTION"});

    const prompt = promptText(scripted.calls[0]);
    expect(prompt).toContain("CHILD-SUMMARY");
    expect(prompt).toContain("c6-six");
    expect(prompt).not.toContain("PARENT-SUMMARY");
    expect(prompt).not.toContain("m3-three");
    expect(prompt).not.toContain("c4-four");
  });

  it.each([7, 0, -1])(
    "throws harness-invalid-fork-seq for atSeq %d of a 6-message parent",
    async (atSeq) => {
      const {parent} = await setup();
      await seedTexts({conversationId: parent.id, texts: SIX});

      await expect(parent.fork({atSeq})).rejects.toMatchObject({
        code: "harness-invalid-fork-seq",
      });

      expect(await ConversationModel.countDocuments({})).toBe(1);
    }
  );

  it("allows a fork at the parent's last seq", async () => {
    const {parent} = await setup();
    await seedTexts({conversationId: parent.id, texts: SIX});

    const child = await parent.fork({atSeq: 6});

    expect(child.document.parent?.seq).toBe(6);
    expect(child.document.seq).toBe(6);
  });

  it("emits conversation.forked on the parent's stream", async () => {
    const {parent} = await setup();
    await seedTexts({conversationId: parent.id, texts: SIX});

    const child = await parent.fork({atSeq: 3});

    const events = await EventModel.find({
      streamId: parent.id,
      type: "conversation.forked" as never,
    });
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toMatchObject({atSeq: 3, childId: child.id});
    expect(
      await EventModel.countDocuments({streamId: child.id, type: "conversation.forked" as never})
    ).toBe(0);
  });

  it("searches ancestor messages up to the fork seq from the child", async () => {
    const {parent} = await setup();
    await seedTexts({
      conversationId: parent.id,
      texts: ["needle one", "needle two", "needle three", "needle four", "needle five", "x"],
    });
    const child = await parent.fork({atSeq: 3});
    await seedTexts({conversationId: child.id, startSeq: 4, texts: ["needle child"]});

    const result = await child.searchHistory("needle");

    expect(result.matches.map(({seq}) => seq).sort((a, b) => a - b)).toEqual([1, 2, 3, 4]);
    expect(JSON.stringify(result.matches)).not.toContain("needle five");
    // The parent's own search is unchanged and never sees the child.
    const parentResult = await parent.searchHistory("needle");
    expect(parentResult.matches).toHaveLength(5);
    expect(JSON.stringify(parentResult.matches)).not.toContain("needle child");
  });

  it("sends no tool call without its result when forked at a tool call or between parallel results", async () => {
    const {harness, parent, scripted} = await setup();
    await MessageModel.insertMany([
      {conversationId: parent.id, parts: [{text: "start", type: "text"}], role: "user", seq: 1},
      {
        conversationId: parent.id,
        parts: [
          {input: {}, toolCallId: "call-a", toolName: "lookup", type: "tool-call"},
          {input: {}, toolCallId: "call-b", toolName: "lookup", type: "tool-call"},
        ],
        role: "assistant",
        seq: 2,
      },
      {
        conversationId: parent.id,
        parts: [
          {
            isError: false,
            output: "RESULT-A",
            toolCallId: "call-a",
            toolName: "lookup",
            type: "tool-result",
          },
        ],
        role: "tool",
        seq: 3,
        toolCallId: "call-a",
        toolName: "lookup",
      },
      {
        conversationId: parent.id,
        parts: [
          {
            isError: false,
            output: "RESULT-B",
            toolCallId: "call-b",
            toolName: "lookup",
            type: "tool-result",
          },
        ],
        role: "tool",
        seq: 4,
        toolCallId: "call-b",
        toolName: "lookup",
      },
    ]);
    await ConversationModel.updateOne({_id: parent.id}, {$set: {seq: 4}});

    const atCall = await parent.fork({atSeq: 2});
    await runTurn({conversation: atCall, harness, text: "after-call"});
    const betweenResults = await parent.fork({atSeq: 3});
    await runTurn({conversation: betweenResults, harness, text: "between"});

    const [first, second] = scripted.calls;
    expect(promptText(first)).not.toContain("call-a");
    expect(promptText(first)).toContain("start");
    // Forked after the first result only: that pair stays, the unanswered call goes.
    expect(promptText(second)).toContain("RESULT-A");
    expect(promptText(second)).toContain("call-a");
    expect(promptText(second)).not.toContain("call-b");
  });
});
