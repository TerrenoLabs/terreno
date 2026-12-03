import {afterEach, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout} from "bun:test";
import {z} from "@terreno/api";
import {waitUntil} from "@terreno/test";
import type {LanguageModel} from "ai";
import mongoose from "mongoose";
import {createLocalObservabilityPlugin} from "../observability/local/localPlugin";
import {registerObsSpan} from "../observability/local/models/obsSpan";
import {registerObsTrace} from "../observability/local/models/obsTrace";
import {withGenerateStreaming} from "../tests/generateStream";
import type {AnyHarnessToolDefinition, HarnessAgentDefinition} from "../types/harness";
import type {ObsSpanModel, ObsTraceModel} from "../types/observability";
import {defineTool} from "./defineTool";
import {HarnessDefinitionError} from "./definitionError";
import {defineDoc} from "./documents";
import {
  AGENT_TURN_TASK_NAME,
  defineAgent,
  Harness,
  type HarnessConversationHandle,
  InProcessRunner,
} from "./harness";
import {registerHarnessConversation} from "./models/harnessConversation";
import {registerHarnessDoc} from "./models/harnessDoc";
import {registerHarnessEvent} from "./models/harnessEvent";
import {registerHarnessMessage} from "./models/harnessMessage";
import {registerHarnessOwner} from "./models/harnessOwner";
import {registerHarnessTask} from "./models/harnessTask";

setDefaultTimeout(30_000);

const TaskModel = registerHarnessTask();
const OwnerModel = registerHarnessOwner();
const ConversationModel = registerHarnessConversation();
const MessageModel = registerHarnessMessage();
const EventModel = registerHarnessEvent();
const DocModel = registerHarnessDoc();
let SpanModel: ObsSpanModel;
let TraceModel: ObsTraceModel;

interface Notes {
  text: string;
}

const notesSchema = z.object({text: z.string()});

const AsOfDoc = defineDoc<Notes>({
  fork: "asOf",
  history: "rewindable",
  initial: () => ({text: "asOf-initial"}),
  kind: "test.fork.asOf",
  schema: notesSchema,
  scope: "conversation",
  version: 1,
});

const CurrentDoc = defineDoc<Notes>({
  fork: "current",
  history: "latest",
  initial: () => ({text: "current-initial"}),
  kind: "test.fork.current",
  schema: notesSchema,
  scope: "conversation",
  version: 1,
});

const FreshDoc = defineDoc<Notes>({
  fork: "fresh",
  history: "latest",
  initial: () => ({text: "fresh-initial"}),
  kind: "test.fork.fresh",
  schema: notesSchema,
  scope: "conversation",
  version: 1,
});

const DOCS = [AsOfDoc, CurrentDoc, FreshDoc];

interface PromptMessage {
  content: unknown;
  role: string;
}

interface Call {
  prompt: PromptMessage[];
}

const WRITE_PATTERN = /^write:(\S+)$/;

/** Text of the last message when it is a user message, else undefined. */
const lastUserText = (prompt: PromptMessage[]): string | undefined => {
  const last = prompt.at(-1);
  if (last?.role !== "user") {
    return undefined;
  }
  if (typeof last.content === "string") {
    return last.content.trim();
  }
  if (!Array.isArray(last.content)) {
    return undefined;
  }
  return last.content
    .map((part: {text?: string}) => part?.text ?? "")
    .join("")
    .trim();
};

/**
 * Answers a user message `write:<value>` with one `write_docs` call, and anything else
 * (tool results, "Continue.", the summarizer) with plain text.
 */
const routingModel = () => {
  const calls: Call[] = [];
  let callIndex = 0;
  const doGenerate = async (options: Call) => {
    calls.push(options);
    callIndex += 1;
    const match = lastUserText(options.prompt)?.match(WRITE_PATTERN);
    const usage = {inputTokens: 10, outputTokens: 5, totalTokens: 15};
    if (match) {
      return {
        content: [
          {
            input: JSON.stringify({text: match[1]}),
            toolCallId: `call-${callIndex}`,
            toolName: "write_docs",
            type: "tool-call" as const,
          },
        ],
        finishReason: "tool-calls" as const,
        usage,
        warnings: [],
      };
    }
    return {
      content: [{text: "ok", type: "text" as const}],
      finishReason: "stop" as const,
      usage,
      warnings: [],
    };
  };
  const model = withGenerateStreaming({
    doGenerate,
    modelId: "mock-model",
    provider: "mock",
    specificationVersion: "v2" as const,
    supportedUrls: {},
  });
  return {calls, model};
};

// Shape of `api.doc(...)` only, to type the tool below.
declare const docApi: <T>(definition: unknown, scopeId: string) => {set: (value: T) => void};

const writeDocsTool: AnyHarnessToolDefinition = defineTool({
  description: "Write the text to every test document",
  execute: async (args: {text: string}, api) => {
    const doc = (api as unknown as {doc: typeof docApi}).doc;
    for (const definition of DOCS) {
      doc<Notes>(definition, api.conversationId).set({text: args.text});
    }
    return `wrote-${args.text}`;
  },
  name: "write_docs",
  parameters: z.object({text: z.string()}),
}) as AnyHarnessToolDefinition;

const agent: HarnessAgentDefinition = defineAgent({
  instructions: "Keep the notes.",
  model: {modelId: "mock-model", provider: "mock"},
  modelRetry: {backoffMs: 1, maxBackoffMs: 2},
  name: "test.documentsFork",
  tools: [writeDocsTool] as never,
});

const openHarnesses: Harness[] = [];

const setup = async (): Promise<{harness: Harness; parent: HarnessConversationHandle}> => {
  const mock = routingModel();
  const harness = await Harness.open({
    models: () => mock.model as unknown as LanguageModel,
    registry: [agent, ...DOCS] as never,
    runner: new InProcessRunner({pollInterval: {milliseconds: 20}}),
  });
  openHarnesses.push(harness);
  await harness.start();
  const parent = await harness.createConversation({
    agent,
    userId: new mongoose.Types.ObjectId(),
  });
  return {harness, parent};
};

let requestCounter = 0;

/** Submit `write:<value>` and wait for the turn; returns the seq of the tool result row. */
const writeTurn = async ({
  conversation,
  harness,
  value,
}: {
  conversation: HarnessConversationHandle;
  harness: Harness;
  value: string;
}): Promise<number> => {
  requestCounter += 1;
  const turn = await conversation.submit({
    content: `write:${value}`,
    requestId: `req-${requestCounter}`,
  });
  const done = await harness.waitForTask(turn._id, {timeout: {seconds: 15}});
  expect(done.status).toBe("completed");
  const toolRows = await MessageModel.find({conversationId: conversation.id, role: "tool"}).sort({
    seq: -1,
  });
  const seq = toolRows[0]?.seq;
  if (seq === undefined) {
    throw new Error(`no tool row after writing ${value}`);
  }
  return seq;
};

/** Parent writes "early", then "late"; returns both tool-result seqs. */
const writeEarlyThenLate = async (): Promise<{
  earlySeq: number;
  harness: Harness;
  lateSeq: number;
  parent: HarnessConversationHandle;
}> => {
  const {harness, parent} = await setup();
  const earlySeq = await writeTurn({conversation: parent, harness, value: "early"});
  const lateSeq = await writeTurn({conversation: parent, harness, value: "late"});
  expect(lateSeq).toBeGreaterThan(earlySeq + 1);
  return {earlySeq, harness, lateSeq, parent};
};

const readAll = async (harness: Harness, conversationId: string): Promise<string[]> => {
  const values = await Promise.all(
    DOCS.map((definition) => harness.docState<Notes>(definition, conversationId))
  );
  return values.map((value) => value.text);
};

const waitForCompletedTurns = async (count: number): Promise<void> => {
  await waitUntil(
    async () => {
      const tasks = await TaskModel.find({name: AGENT_TURN_TASK_NAME});
      return tasks.length >= count && tasks.every((task) => task.status === "completed");
    },
    {intervalMs: 20, label: `${count} completed turns`, timeoutMs: 20_000}
  );
};

describe("documents across forks and resets", () => {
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
      DocModel.deleteMany({}),
      SpanModel.deleteMany({}),
      TraceModel.deleteMany({}),
    ]);
  });

  afterEach(async () => {
    await Promise.all(openHarnesses.splice(0).map((harness) => harness.stop()));
  });

  describe("defineDoc fork and history", () => {
    it('throws at definition for fork: "asOf" with history: "latest"', () => {
      let thrown: unknown;
      try {
        defineDoc<Notes>({
          fork: "asOf",
          history: "latest",
          initial: () => ({text: "x"}),
          kind: "test.fork.invalid",
          schema: notesSchema,
          scope: "conversation",
          version: 1,
        });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(HarnessDefinitionError);
      expect(String((thrown as HarnessDefinitionError).detail)).toContain("asOf");
    });
  });

  describe("fork", () => {
    it("starts asOf at the parent's value at atSeq, current at its latest value, fresh at initial()", async () => {
      const {earlySeq, harness, parent} = await writeEarlyThenLate();
      const historyBefore = await harness.docHistory<Notes>(AsOfDoc, parent.id, {limit: 50});

      const child = await parent.fork({atSeq: earlySeq + 1});

      expect(await readAll(harness, child.id)).toEqual(["early", "late", "fresh-initial"]);
      expect(await readAll(harness, parent.id)).toEqual(["late", "late", "late"]);
      const historyAfter = await harness.docHistory<Notes>(AsOfDoc, parent.id, {limit: 50});
      expect(historyAfter.map((row) => [row.seq, row.value.text])).toEqual(
        historyBefore.map((row) => [row.seq, row.value.text])
      );
    });

    it("includes a write made exactly at atSeq in the asOf value", async () => {
      const {earlySeq, harness, parent} = await writeEarlyThenLate();

      const child = await parent.fork({atSeq: earlySeq});

      expect((await harness.docState<Notes>(AsOfDoc, child.id)).text).toBe("early");
    });

    it("starts asOf at initial() when the fork is before the parent's first write", async () => {
      const {harness, parent} = await writeEarlyThenLate();

      const child = await parent.fork({atSeq: 1});

      expect(await readAll(harness, child.id)).toEqual(["asOf-initial", "late", "fresh-initial"]);
    });

    it("keeps the child unchanged by later parent writes, and the parent by child writes", async () => {
      const {earlySeq, harness, parent} = await writeEarlyThenLate();
      const child = await parent.fork({atSeq: earlySeq + 1});

      await writeTurn({conversation: parent, harness, value: "parent-after"});
      expect(await readAll(harness, child.id)).toEqual(["early", "late", "fresh-initial"]);

      await writeTurn({conversation: child, harness, value: "child-own"});
      expect(await readAll(harness, child.id)).toEqual(["child-own", "child-own", "child-own"]);
      expect(await readAll(harness, parent.id)).toEqual([
        "parent-after",
        "parent-after",
        "parent-after",
      ]);
    });
  });

  describe("resets and compactions", () => {
    it("a reset leaves values and history unchanged, and a later fork still sees them", async () => {
      const {harness, parent} = await writeEarlyThenLate();
      const historyBefore = await harness.docHistory<Notes>(AsOfDoc, parent.id, {limit: 50});

      await parent.reset({note: "HANDOFF", requestId: "reset-docs"});
      await waitForCompletedTurns(3);

      expect(await readAll(harness, parent.id)).toEqual(["late", "late", "late"]);
      const historyAfter = await harness.docHistory<Notes>(AsOfDoc, parent.id, {limit: 50});
      expect(historyAfter.map((row) => [row.seq, row.value.text])).toEqual(
        historyBefore.map((row) => [row.seq, row.value.text])
      );

      const parentSeq = (await ConversationModel.findExactlyOne({_id: parent.id})).seq;
      const child = await parent.fork({atSeq: parentSeq});
      expect(await readAll(harness, child.id)).toEqual(["late", "late", "fresh-initial"]);
    });

    it("a compaction leaves values and history unchanged, and a later fork still sees them", async () => {
      const {harness, parent} = await writeEarlyThenLate();
      const historyBefore = await harness.docHistory<Notes>(AsOfDoc, parent.id, {limit: 50});

      const task = await parent.compact({});
      const done = await harness.waitForTask(task._id, {timeout: {seconds: 15}});
      expect(done.status).toBe("completed");

      expect(await readAll(harness, parent.id)).toEqual(["late", "late", "late"]);
      const historyAfter = await harness.docHistory<Notes>(AsOfDoc, parent.id, {limit: 50});
      expect(historyAfter.map((row) => [row.seq, row.value.text])).toEqual(
        historyBefore.map((row) => [row.seq, row.value.text])
      );

      const parentSeq = (await ConversationModel.findExactlyOne({_id: parent.id})).seq;
      const child = await parent.fork({atSeq: parentSeq});
      expect(await readAll(harness, child.id)).toEqual(["late", "late", "fresh-initial"]);
    });
  });
});
