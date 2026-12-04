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
import type {HarnessAgentDefinition} from "../types/harness";
import type {HarnessModels} from "./commit";
import {defineAgent, Harness, type HarnessModelRef, InProcessRunner} from "./harness";
import {loadContextHistory} from "./history";
import {registerHarnessConversation} from "./models/harnessConversation";
import {registerHarnessMessage} from "./models/harnessMessage";
import {registerHarnessTask} from "./models/harnessTask";

setDefaultTimeout(20_000);

const PRIMARY: HarnessModelRef = {modelId: "primary-model", provider: "mock"};

const TaskModel = registerHarnessTask();
const ConversationModel = registerHarnessConversation();
const MessageModel = registerHarnessMessage();

// loadContextHistory only reads messages and conversation parents; the rest is never touched.
const models = {conversation: ConversationModel, message: MessageModel} as unknown as HarnessModels;

type Role = "assistant" | "system" | "user";

const insertText = async ({
  aborted,
  conversationId,
  role = "user",
  seq,
  text,
}: {
  aborted?: boolean;
  conversationId: mongoose.Types.ObjectId;
  role?: Role;
  seq: number;
  text: string;
}): Promise<void> => {
  await MessageModel.create({aborted, conversationId, parts: [{text, type: "text"}], role, seq});
};

const insertBoundary = async ({
  conversationId,
  coversToSeq,
  kind = "compaction",
  seq,
  text,
}: {
  conversationId: mongoose.Types.ObjectId;
  coversToSeq: number;
  kind?: "compaction" | "reset";
  seq: number;
  text: string;
}): Promise<void> => {
  await MessageModel.create({
    conversationId,
    parts: [{coversToSeq, kind, text, type: "boundary"}],
    role: "system",
    seq,
  });
};

describe("loadContextHistory", () => {
  beforeEach(async () => {
    await MessageModel.deleteMany({});
  });

  it("returns every message and no boundary when there is none", async () => {
    const conversationId = new mongoose.Types.ObjectId();
    for (const seq of [1, 2, 3, 4, 5]) {
      await insertText({conversationId, seq, text: `m${seq}`});
    }
    const result = await loadContextHistory({conversationId: String(conversationId), models});
    expect(result.boundary).toBeUndefined();
    expect(result.messages.map((message) => message.seq)).toEqual([1, 2, 3, 4, 5]);
  });

  it("starts after a boundary: the boundary, then messages past coversToSeq", async () => {
    const conversationId = new mongoose.Types.ObjectId();
    for (const seq of [1, 2, 3, 5, 6]) {
      await insertText({conversationId, seq, text: `m${seq}`});
    }
    await insertBoundary({conversationId, coversToSeq: 3, seq: 4, text: "summary"});
    const result = await loadContextHistory({conversationId: String(conversationId), models});
    expect(result.boundary?.seq).toBe(4);
    expect(result.messages.map((message) => message.seq)).toEqual([5, 6]);
  });

  it("keeps messages written before the boundary row but past coversToSeq", async () => {
    const conversationId = new mongoose.Types.ObjectId();
    for (const seq of [1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 12]) {
      await insertText({conversationId, seq, text: `m${seq}`});
    }
    await insertBoundary({conversationId, coversToSeq: 6, seq: 10, text: "summary"});
    const result = await loadContextHistory({conversationId: String(conversationId), models});
    expect(result.boundary?.seq).toBe(10);
    expect(result.messages.map((message) => message.seq)).toEqual([7, 8, 9, 11, 12]);
  });

  it("uses the newest boundary when there are several", async () => {
    const conversationId = new mongoose.Types.ObjectId();
    for (const seq of [1, 2, 3, 5, 6, 7, 9]) {
      await insertText({conversationId, seq, text: `m${seq}`});
    }
    await insertBoundary({conversationId, coversToSeq: 3, seq: 4, text: "first"});
    await insertBoundary({conversationId, coversToSeq: 7, seq: 8, text: "second"});
    const result = await loadContextHistory({conversationId: String(conversationId), models});
    expect(result.boundary?.seq).toBe(8);
    expect(result.messages.map((message) => message.seq)).toEqual([9]);
  });

  it("never returns boundary rows in messages", async () => {
    const conversationId = new mongoose.Types.ObjectId();
    await insertBoundary({conversationId, coversToSeq: 0, seq: 1, text: "early"});
    await insertText({conversationId, seq: 2, text: "m2"});
    await insertBoundary({conversationId, coversToSeq: 2, seq: 3, text: "late"});
    await insertText({conversationId, seq: 4, text: "m4"});
    const result = await loadContextHistory({conversationId: String(conversationId), models});
    expect(result.boundary?.seq).toBe(3);
    expect(result.messages.map((message) => message.seq)).toEqual([4]);
  });

  it("ignores other conversations' boundaries", async () => {
    const conversationId = new mongoose.Types.ObjectId();
    const other = new mongoose.Types.ObjectId();
    await insertText({conversationId, seq: 1, text: "m1"});
    await insertText({conversationId, seq: 2, text: "m2"});
    await insertBoundary({conversationId: other, coversToSeq: 5, seq: 3, text: "elsewhere"});
    const result = await loadContextHistory({conversationId: String(conversationId), models});
    expect(result.boundary).toBeUndefined();
    expect(result.messages.map((message) => message.seq)).toEqual([1, 2]);
  });
});

interface GenerateCall {
  prompt: Array<{content: unknown; role: string}>;
}

const mockModel = (reply: string) => {
  const calls: GenerateCall[] = [];
  const model = {
    doGenerate: mock(async (options: GenerateCall) => {
      calls.push(options);
      return {
        content: [{text: reply, type: "text" as const}],
        finishReason: "stop" as const,
        usage: {inputTokens: 10, outputTokens: 5, totalTokens: 15},
        warnings: [],
      };
    }),
    doStream: mock(async (options: GenerateCall) =>
      generateToStream(await model.doGenerate(options))
    ),
    modelId: "primary-model",
    provider: "mock",
    specificationVersion: "v2" as const,
    supportedUrls: {},
  };
  return {calls, model};
};

const openHarnesses: Harness[] = [];

describe("agent turn after a context boundary", () => {
  beforeAll(() => {
    createLocalObservabilityPlugin();
    registerObsSpan();
    registerObsTrace();
  });

  beforeEach(async () => {
    await Promise.all([
      TaskModel.deleteMany({}),
      ConversationModel.deleteMany({}),
      MessageModel.deleteMany({}),
    ]);
  });

  afterEach(async () => {
    await Promise.all(openHarnesses.splice(0).map((harness) => harness.stop()));
  });

  const runTurnAfter = async ({
    seed,
  }: {
    seed: (conversationId: mongoose.Types.ObjectId) => Promise<number>;
  }): Promise<{
    conversationId: string;
    harness: Harness;
    promptText: string;
  }> => {
    const primary = mockModel("Noted.");
    const agent: HarnessAgentDefinition = defineAgent({
      instructions: "Answer the clinician.",
      model: PRIMARY,
      name: "test.history",
      tools: [],
    });
    const harness = await Harness.open({
      models: () => primary.model as unknown as LanguageModel,
      registry: [agent],
      runner: new InProcessRunner({pollInterval: {milliseconds: 20}}),
    });
    openHarnesses.push(harness);
    await harness.start();
    const conversation = await harness.createConversation({
      agent,
      userId: new mongoose.Types.ObjectId(),
    });
    const lastSeq = await seed(new mongoose.Types.ObjectId(conversation.id));
    await ConversationModel.updateOne({_id: conversation.id}, {$set: {seq: lastSeq}});
    const turn = await conversation.submit({content: "NEWQUESTION", requestId: "r1"});
    const done = await harness.waitForTask(turn._id, {timeout: {seconds: 10}});
    expect(done.status).toBe("completed");
    return {
      conversationId: conversation.id,
      harness,
      promptText: JSON.stringify(primary.calls[0]?.prompt),
    };
  };

  it("sends the compaction summary and not the covered messages", async () => {
    const {promptText} = await runTurnAfter({
      seed: async (conversationId) => {
        await insertText({conversationId, seq: 1, text: "COVEREDQUESTION"});
        await insertText({conversationId, role: "assistant", seq: 2, text: "COVEREDANSWER"});
        await insertBoundary({conversationId, coversToSeq: 2, seq: 3, text: "SUMMARYTEXT"});
        return 3;
      },
    });
    expect(promptText).toContain("Summary of the earlier conversation:\\nSUMMARYTEXT");
    expect(promptText).toContain("NEWQUESTION");
    expect(promptText).not.toContain("COVEREDQUESTION");
    expect(promptText).not.toContain("COVEREDANSWER");
  });

  it("sends a reset boundary as a handoff note", async () => {
    const {promptText} = await runTurnAfter({
      seed: async (conversationId) => {
        await insertText({conversationId, seq: 1, text: "COVEREDQUESTION"});
        await insertBoundary({
          conversationId,
          coversToSeq: 1,
          kind: "reset",
          seq: 2,
          text: "HANDOFFTEXT",
        });
        return 2;
      },
    });
    expect(promptText).toContain("Handoff note:\\nHANDOFFTEXT");
    expect(promptText).not.toContain("COVEREDQUESTION");
  });

  it("still skips aborted messages after the boundary", async () => {
    const {promptText} = await runTurnAfter({
      seed: async (conversationId) => {
        await insertText({conversationId, seq: 1, text: "COVEREDQUESTION"});
        await insertBoundary({conversationId, coversToSeq: 1, seq: 2, text: "SUMMARYTEXT"});
        await insertText({
          aborted: true,
          conversationId,
          role: "assistant",
          seq: 3,
          text: "ABORTEDPARTIAL",
        });
        await insertText({conversationId, seq: 4, text: "KEPTAFTER"});
        return 4;
      },
    });
    expect(promptText).toContain("SUMMARYTEXT");
    expect(promptText).toContain("KEPTAFTER");
    expect(promptText).not.toContain("ABORTEDPARTIAL");
    expect(promptText).not.toContain("COVEREDQUESTION");
  });

  it("keeps conversation.messages() complete, boundary rows included", async () => {
    const {conversationId, harness} = await runTurnAfter({
      seed: async (conversationId) => {
        await insertText({conversationId, seq: 1, text: "COVEREDQUESTION"});
        await insertBoundary({conversationId, coversToSeq: 1, seq: 2, text: "SUMMARYTEXT"});
        return 2;
      },
    });
    const conversation = await harness.conversation(conversationId);
    const all = await conversation.messages();
    expect(all.map((message) => message.seq)).toEqual([1, 2, 3, 4]);
    const parts = all[1]?.parts as Array<{type: string}>;
    expect(parts[0]?.type).toBe("boundary");
  });
});
