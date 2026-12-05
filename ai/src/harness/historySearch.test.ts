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
  type HarnessModelRef,
  InProcessRunner,
  historySearch as publicHistorySearch,
} from "./harness";
import {historySearch} from "./historySearch";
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

interface ScriptStep {
  text?: string;
  toolCalls?: Array<{id: string; input: Record<string, unknown>; name: string}>;
}

interface GenerateCall {
  prompt: Array<{content: unknown; role: string}>;
}

/** LanguageModelV2 mock that answers each request with the next scripted step. */
const scriptedModel = (steps: ScriptStep[]) => {
  const calls: GenerateCall[] = [];
  const model = {
    doGenerate: mock(async (options: GenerateCall) => {
      calls.push(JSON.parse(JSON.stringify(options)));
      const step = steps.shift() ?? {text: "done"};
      const toolCalls = step.toolCalls ?? [];
      return {
        content: [
          ...(step.text ? [{text: step.text, type: "text" as const}] : []),
          ...toolCalls.map((call) => ({
            input: JSON.stringify(call.input),
            toolCallId: call.id,
            toolName: call.name,
            type: "tool-call" as const,
          })),
        ],
        finishReason: toolCalls.length > 0 ? ("tool-calls" as const) : ("stop" as const),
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

const openHarnesses: Harness[] = [];

const agent = defineAgent({
  extensions: ["historySearch"],
  instructions: "Answer the clinician.",
  model: MODEL,
  modelRetry: {backoffMs: 1, maxBackoffMs: 2},
  name: "test.historySearch",
  tools: [],
});

const setup = async (steps: ScriptStep[] = []) => {
  const scripted = scriptedModel(steps);
  const harness = await Harness.open({
    models: () => scripted.model as unknown as LanguageModel,
    registry: [agent],
    runner: new InProcessRunner({pollInterval: {milliseconds: 20}}),
  });
  openHarnesses.push(harness);
  await harness.start();
  const conversation = await harness.createConversation({
    agent,
    userId: new mongoose.Types.ObjectId(),
  });
  return {conversation, harness, scripted};
};

/** Insert one text message per entry, `seq` 1..n, and move the conversation's counter. */
const seedTexts = async ({
  conversationId,
  texts,
  startSeq = 1,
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

const seqsOf = (matches: Array<{seq: number}>): number[] => matches.map(({seq}) => seq);

describe("search_history", () => {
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

  it("is a safe-to-replay tool named search_history on the historySearch extension", () => {
    expect(historySearch.name).toBe("historySearch");
    expect(historySearch.tools.map(({name}) => name)).toEqual(["search_history"]);
    expect(historySearch.tools[0]?.replay).toBe("safe");
  });

  it("finds a hit in a message covered by a boundary", async () => {
    const {conversation} = await setup();
    await seedTexts({
      conversationId: conversation.id,
      texts: ["intro", "the code word is ZEPHYR-9", "reply", "more", "tail", "end"],
    });
    await MessageModel.create({
      conversationId: conversation.id,
      parts: [{coversToSeq: 6, kind: "compaction", text: "SUMMARY", type: "boundary"}],
      role: "system",
      seq: 7,
    });
    await ConversationModel.updateOne({_id: conversation.id}, {$set: {seq: 7}});

    const result = await conversation.searchHistory("zephyr-9");

    expect(seqsOf(result.matches)).toEqual([2]);
    expect(result.matches[0]?.role).toBe("assistant");
    expect(result.matches[0]?.text).toContain("ZEPHYR-9");
    expect(result.more).toBe(false);
  });

  it("is exported from the public harness entry point", () => {
    expect(publicHistorySearch).toBe(historySearch);
  });

  it("applies the tool's argument limits to conversation.searchHistory", async () => {
    const {conversation} = await setup();
    await seedTexts({conversationId: conversation.id, texts: ["needle one"]});

    const detailOf = async (call: Promise<unknown>): Promise<string> => {
      try {
        await call;
      } catch (error: unknown) {
        return String((error as {detail?: string}).detail);
      }
      return "did not throw";
    };
    expect(await detailOf(conversation.searchHistory(""))).toContain("query");
    expect(await detailOf(conversation.searchHistory("needle", {limit: 10_000}))).toContain(
      "limit"
    );
    expect(await detailOf(conversation.searchHistory("needle", {limit: 0}))).toContain("limit");
    expect(await detailOf(conversation.searchHistory("needle", {beforeSeq: 1.5}))).toContain(
      "beforeSeq"
    );
  });

  it("matches a query containing regex metacharacters as literal text", async () => {
    const {conversation} = await setup();
    await seedTexts({
      conversationId: conversation.id,
      texts: ["call a.b(1) here", "call axb(1) here", "just a.b with no paren", "call a.b( again"],
    });

    const result = await conversation.searchHistory("a.b(");

    expect(seqsOf(result.matches)).toEqual([4, 1]);
  });

  it("matches case-insensitively", async () => {
    const {conversation} = await setup();
    await seedTexts({conversationId: conversation.id, texts: ["Sertraline 50mg", "unrelated"]});

    const result = await conversation.searchHistory("SERTRALINE");

    expect(seqsOf(result.matches)).toEqual([1]);
  });

  it("returns newest first and caps at limit with more: true", async () => {
    const {conversation} = await setup();
    await seedTexts({
      conversationId: conversation.id,
      texts: ["needle 1", "hay", "needle 2", "hay", "needle 3", "needle 4", "needle 5"],
    });

    const result = await conversation.searchHistory("needle", {limit: 2});

    expect(result.matches).toHaveLength(2);
    expect(seqsOf(result.matches)).toEqual([7, 6]);
    expect(result.more).toBe(true);
  });

  it("reports more: false when the hits exactly fill the limit", async () => {
    const {conversation} = await setup();
    await seedTexts({conversationId: conversation.id, texts: ["needle", "needle", "needle"]});

    const result = await conversation.searchHistory("needle", {limit: 3});

    expect(seqsOf(result.matches)).toEqual([3, 2, 1]);
    expect(result.more).toBe(false);
  });

  it("defaults the limit to 20", async () => {
    const {conversation} = await setup();
    await seedTexts({
      conversationId: conversation.id,
      texts: Array.from({length: 25}, (_, index) => `needle ${index + 1}`),
    });

    const result = await conversation.searchHistory("needle");

    expect(result.matches).toHaveLength(20);
    expect(result.matches[0]?.seq).toBe(25);
    expect(result.more).toBe(true);
  });

  it("pages older hits with beforeSeq", async () => {
    const {conversation} = await setup();
    await seedTexts({
      conversationId: conversation.id,
      texts: ["needle", "needle", "needle", "needle", "needle"],
    });

    const first = await conversation.searchHistory("needle", {limit: 2});
    const second = await conversation.searchHistory("needle", {
      beforeSeq: first.matches.at(-1)?.seq,
      limit: 2,
    });
    const third = await conversation.searchHistory("needle", {
      beforeSeq: second.matches.at(-1)?.seq,
      limit: 2,
    });

    expect(seqsOf(first.matches)).toEqual([5, 4]);
    expect(first.more).toBe(true);
    expect(seqsOf(second.matches)).toEqual([3, 2]);
    expect(second.more).toBe(true);
    expect(seqsOf(third.matches)).toEqual([1]);
    expect(third.more).toBe(false);
  });

  it("returns no matches and more: false when nothing hits", async () => {
    const {conversation} = await setup();
    await seedTexts({conversationId: conversation.id, texts: ["alpha", "beta"]});

    expect(await conversation.searchHistory("gamma")).toEqual({matches: [], more: false});
  });

  it("does not return another conversation's messages", async () => {
    const {conversation, harness} = await setup();
    const other = await harness.createConversation({
      agent,
      userId: new mongoose.Types.ObjectId(),
    });
    await seedTexts({conversationId: conversation.id, texts: ["needle mine"]});
    await seedTexts({conversationId: other.id, texts: ["needle theirs"]});

    const result = await conversation.searchHistory("needle");

    expect(result.matches).toHaveLength(1);
    expect(result.matches[0]?.text).toContain("mine");
  });

  it("returns at most 500 characters of text around the hit", async () => {
    const {conversation} = await setup();
    const long = `${"a".repeat(1500)} NEEDLE-IN-MIDDLE ${"b".repeat(1500)}`;
    await seedTexts({conversationId: conversation.id, texts: [long]});

    const result = await conversation.searchHistory("NEEDLE-IN-MIDDLE");

    expect(result.matches).toHaveLength(1);
    expect(result.matches[0]?.text.length).toBeLessThanOrEqual(500);
    expect(result.matches[0]?.text).toContain("NEEDLE-IN-MIDDLE");
  });

  it("runs through the tool's execute with the same result shape", async () => {
    const {conversation} = await setup();
    await seedTexts({conversationId: conversation.id, texts: ["needle one", "hay", "needle two"]});
    const tool = historySearch.tools[0] as unknown as {
      execute: (input: unknown, context: unknown) => Promise<unknown>;
    };

    const result = await tool.execute(
      {limit: 1, query: "needle"},
      {
        conversationId: conversation.id,
        output: () => {},
        signal: new AbortController().signal,
        taskId: String(new mongoose.Types.ObjectId()),
      }
    );

    expect(result).toMatchObject({more: true});
    expect(seqsOf((result as {matches: Array<{seq: number}>}).matches)).toEqual([3]);
  });

  it("answers a model's search_history call with the matches", async () => {
    const {conversation, harness, scripted} = await setup([
      {toolCalls: [{id: "c1", input: {query: "ZEPHYR"}, name: "search_history"}]},
      {text: "Found it."},
    ]);
    await seedTexts({conversationId: conversation.id, texts: ["the code word is ZEPHYR-9"]});

    const turn = await conversation.submit({content: "What was the code word?", requestId: "r1"});
    const done = await harness.waitForTask(turn._id, {timeout: {seconds: 15}});

    expect(done.status).toBe("completed");
    const toolMessage = (await conversation.messages()).find(({role}) => role === "tool");
    expect(toolMessage?.status).not.toBe("error");
    expect(JSON.stringify(toolMessage?.parts)).toContain("ZEPHYR-9");
    expect(JSON.stringify(scripted.calls[1]?.prompt)).toContain("ZEPHYR-9");
  });

  it("returns the zod error to the model for an empty query", async () => {
    const {conversation, harness} = await setup([
      {toolCalls: [{id: "c1", input: {query: ""}, name: "search_history"}]},
      {text: "Sorry."},
    ]);

    const turn = await conversation.submit({content: "Search", requestId: "r1"});
    const done = await harness.waitForTask(turn._id, {timeout: {seconds: 15}});

    expect(done.status).toBe("completed");
    const toolMessage = (await conversation.messages()).find(({role}) => role === "tool");
    expect(toolMessage?.status).toBe("error");
    const output = (toolMessage as {parts: {output: string}[]}).parts[0].output;
    expect(output).toStartWith('Invalid arguments for tool "search_history":');
  });

  it("rejects a limit outside 1-50", async () => {
    const {conversation, harness} = await setup([
      {
        toolCalls: [
          {id: "c1", input: {limit: 0, query: "x"}, name: "search_history"},
          {id: "c2", input: {limit: 51, query: "x"}, name: "search_history"},
        ],
      },
      {text: "Sorry."},
    ]);

    const turn = await conversation.submit({content: "Search", requestId: "r1"});
    await harness.waitForTask(turn._id, {timeout: {seconds: 15}});

    const tools = (await conversation.messages()).filter(({role}) => role === "tool");
    expect(tools.map(({status}) => status)).toEqual(["error", "error"]);
  });

  it("searches 10,000 seeded messages in under 2 seconds", async () => {
    const {conversation} = await setup();
    await seedTexts({
      conversationId: conversation.id,
      texts: Array.from({length: 10_000}, (_, index) =>
        index === 1234 ? "the RARE-TOKEN appears once" : `filler message number ${index + 1}`
      ),
    });

    const startedAt = performance.now();
    const result = await conversation.searchHistory("RARE-TOKEN");
    const elapsedMs = performance.now() - startedAt;

    expect(seqsOf(result.matches)).toEqual([1235]);
    expect(elapsedMs).toBeLessThan(2000);
  });
});
