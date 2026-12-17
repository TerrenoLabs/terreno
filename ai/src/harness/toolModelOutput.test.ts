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
import {logger, z} from "@terreno/api";
import type {LanguageModel} from "ai";
import mongoose from "mongoose";

import {createLocalObservabilityPlugin} from "../observability/local/localPlugin";
import {registerObsSpan} from "../observability/local/models/obsSpan";
import {registerObsTrace} from "../observability/local/models/obsTrace";
import {createScriptedModel, modelCall, textStep, toolCallStep} from "../tests/chatHarness";
import type {AnyHarnessToolDefinition, HarnessToolResultPart} from "../types/harness";
import {defineAgent, defineTool, Harness, InProcessRunner} from "./harness";
import {registerHarnessConversation} from "./models/harnessConversation";
import {registerHarnessMessage} from "./models/harnessMessage";
import {registerHarnessTask} from "./models/harnessTask";
import {modelOutputText, replayToolModelOutputs, toolModelOutputOf} from "./toolModelOutput";

setDefaultTimeout(30_000);

const MODEL_REF = {modelId: "scripted-model", provider: "mock-provider"};
const SECRET = "SECRET-FIELD-7731";

const TaskModel = registerHarnessTask();
const ConversationModel = registerHarnessConversation();
const MessageModel = registerHarnessMessage();
const openHarnesses: Harness[] = [];

type Serializer = NonNullable<AnyHarnessToolDefinition["toModelOutput"]>;

/** A tool whose result holds a field its serializer leaves out of the model's input. */
const lookupWith = (toModelOutput: Serializer): AnyHarnessToolDefinition =>
  defineTool({
    description: "Look up an account",
    execute: async () => ({balance: 12, secret: SECRET}),
    name: "lookupAccount",
    parameters: z.object({}),
    toModelOutput,
  }) as unknown as AnyHarnessToolDefinition;

const hideSecret: Serializer = (result) => ({
  type: "json",
  value: {balance: (result as {balance: number}).balance},
});

/** Opens a harness whose turn offers `lookup` only while `isOffered()` holds. */
const openWith = async ({
  isOffered = () => true,
  lookup,
  steps,
}: {
  isOffered?: () => boolean;
  lookup: AnyHarnessToolDefinition;
  steps: Parameters<typeof createScriptedModel>[0]["steps"];
}) => {
  const model = createScriptedModel({steps});
  const agent = defineAgent({
    context: {compactionModel: MODEL_REF},
    instructions: "Help the user.",
    model: MODEL_REF,
    name: "test.tool-model-output",
    tools: [],
  });
  const harness = await Harness.open({
    models: () => model as unknown as LanguageModel,
    registry: [agent],
    runner: new InProcessRunner({pollInterval: {milliseconds: 20}}),
  });
  openHarnesses.push(harness);
  harness.addConversationTools(async () => (isOffered() ? [lookup] : []));
  await harness.start();
  const conversation = await harness.createConversation({
    agent,
    userId: new mongoose.Types.ObjectId(),
  });
  const runTurn = async (content: string, requestId: string) => {
    const turn = await conversation.submit({content, requestId});
    return harness.waitForTask(turn._id, {timeout: {seconds: 15}});
  };
  return {conversation, harness, model, runTurn};
};

/** A stored result recorded before results kept their `modelOutput`. */
const olderResult = (toolCallId: string): HarnessToolResultPart => ({
  isError: false,
  output: {secret: SECRET},
  toolCallId,
  toolName: "lookupAccount",
  type: "tool-result",
});

/** What replay sends for one older result, through `tool`. */
const replayedOutputOf = async (
  part: HarnessToolResultPart,
  tool: AnyHarnessToolDefinition
): Promise<ReturnType<typeof toolModelOutputOf>> => {
  const history = [
    {parts: [{input: {}, toolCallId: part.toolCallId, toolName: part.toolName, type: "tool-call"}]},
    {parts: [part]},
  ];
  const replayed = await replayToolModelOutputs({
    apiKey: undefined,
    history,
    tools: new Map([[tool.name, tool]]),
  });
  return toolModelOutputOf({part, replayed});
};

const LOOKUP_STEP = toolCallStep({input: {}, toolCallId: "call_1", toolName: "lookupAccount"});

describe("A tool's model output", () => {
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

  it("sends an async serializer's output on the call's own next request", async () => {
    const {model, runTurn} = await openWith({
      lookup: lookupWith(async (result) => hideSecret(result)),
      steps: [LOOKUP_STEP, textStep("Your balance is 12.")],
    });

    expect((await runTurn("Balance?", "r1")).status).toBe("completed");

    const sent = JSON.stringify(modelCall(model, 1).prompt);
    expect(sent).toContain('"balance":12');
    expect(sent).not.toContain(SECRET);
    expect(sent).not.toContain("could not be prepared");
  });

  it("replays the serializer's output after the tool is no longer offered", async () => {
    let isOffered = true;
    const {model, runTurn} = await openWith({
      isOffered: () => isOffered,
      lookup: lookupWith(hideSecret),
      steps: [LOOKUP_STEP, textStep("Your balance is 12."), textStep("Anything else?")],
    });
    await runTurn("Balance?", "r1");

    // A later turn whose tool source no longer has the tool (MCP discovery failed, say).
    isOffered = false;
    expect((await runTurn("Thanks", "r2")).status).toBe("completed");

    const sent = JSON.stringify(modelCall(model, 2).prompt);
    expect(sent).toContain('"balance":12');
    expect(sent).not.toContain(SECRET);
  });

  it("gives compaction's summarizer the serializer's output, not the raw result", async () => {
    const {conversation, harness, model, runTurn} = await openWith({
      lookup: lookupWith(hideSecret),
      steps: [LOOKUP_STEP, textStep("Your balance is 12.")],
    });
    await runTurn("Balance?", "r1");

    const task = await conversation.compact({});
    expect((await harness.waitForTask(task._id, {timeout: {seconds: 15}})).status).toBe(
      "completed"
    );

    const summarized = JSON.stringify(model.doGenerate.mock.calls.map(([call]) => call.prompt));
    expect(summarized).toContain("lookupAccount");
    expect(summarized).toContain('\\"balance\\":12');
    expect(summarized).not.toContain(SECRET);
  });

  /** Runs a lookup, strips the stored `modelOutput` as a row from before it existed, compacts. */
  const compactPreModelOutputRow = async (isOfferedAtCompaction: boolean): Promise<string> => {
    let isOffered = true;
    const {conversation, harness, model, runTurn} = await openWith({
      isOffered: () => isOffered,
      lookup: lookupWith(hideSecret),
      steps: [LOOKUP_STEP, textStep("Your balance is 12.")],
    });
    await runTurn("Balance?", "r1");
    await MessageModel.updateMany(
      {conversationId: conversation.id, role: "tool"},
      {$unset: {"parts.$[].modelOutput": 1}}
    );
    isOffered = isOfferedAtCompaction;

    const task = await conversation.compact({});
    expect((await harness.waitForTask(task._id, {timeout: {seconds: 15}})).status).toBe(
      "completed"
    );
    return JSON.stringify(model.doGenerate.mock.calls.map(([call]) => call.prompt));
  };

  it("gives compaction the tool's serializer output for a result recorded without one", async () => {
    const summarized = await compactPreModelOutputRow(true);

    expect(summarized).toContain('\\"balance\\":12');
    expect(summarized).not.toContain(SECRET);
  });

  /** A lookup whose async serializer succeeds, its stored `modelOutput` stripped as an old row. */
  const preModelOutputRowWithAsyncSerializer = async () => {
    const opened = await openWith({
      lookup: lookupWith(async (result) => hideSecret(result)),
      steps: [LOOKUP_STEP, textStep("Your balance is 12."), textStep("Anything else?")],
    });
    await opened.runTurn("Balance?", "r1");
    await MessageModel.updateMany(
      {conversationId: opened.conversation.id, role: "tool"},
      {$unset: {"parts.$[].modelOutput": 1}}
    );
    return opened;
  };

  it("replays an older result through an async serializer that succeeds", async () => {
    const {model, runTurn} = await preModelOutputRowWithAsyncSerializer();

    expect((await runTurn("Thanks", "r2")).status).toBe("completed");

    const sent = JSON.stringify(modelCall(model, 2).prompt);
    expect(sent).toContain('"balance":12');
    expect(sent).not.toContain("could not be prepared");
    expect(sent).not.toContain(SECRET);
  });

  it("summarizes an older result through an async serializer that succeeds", async () => {
    const {conversation, harness, model} = await preModelOutputRowWithAsyncSerializer();

    const task = await conversation.compact({});
    expect((await harness.waitForTask(task._id, {timeout: {seconds: 15}})).status).toBe(
      "completed"
    );

    const summarized = JSON.stringify(model.doGenerate.mock.calls.map(([call]) => call.prompt));
    expect(summarized).toContain('\\"balance\\":12');
    expect(summarized).not.toContain("could not be prepared");
    expect(summarized).not.toContain(SECRET);
  });

  it("gives compaction a fixed text for such a result whose tool is gone", async () => {
    const summarized = await compactPreModelOutputRow(false);

    expect(summarized).toContain("result not shown");
    expect(summarized).not.toContain(SECRET);
  });

  /**
   * Two turns whose calls reuse one provider id with different inputs, both results stored
   * without a `modelOutput` (as rows from before results kept one), so replay and compaction run
   * the serializer, which reveals the input it was handed.
   */
  const reusedIdTranscript = async () => {
    const echo = defineTool({
      description: "Look up an account",
      execute: async () => ({balance: 12}),
      name: "lookupAccount",
      parameters: z.object({account: z.string()}),
      toModelOutput: (_result, call) => ({
        type: "text",
        value: `account ${(call?.input as {account?: string} | undefined)?.account}`,
      }),
    }) as unknown as AnyHarnessToolDefinition;
    const opened = await openWith({
      lookup: echo,
      steps: [
        toolCallStep({input: {account: "first"}, toolCallId: "call_1", toolName: "lookupAccount"}),
        textStep("One."),
        toolCallStep({input: {account: "second"}, toolCallId: "call_1", toolName: "lookupAccount"}),
        textStep("Two."),
        textStep("Three."),
        textStep("Summary."),
      ],
    });
    await opened.runTurn("First", "r1");
    await opened.runTurn("Second", "r2");
    await MessageModel.updateMany(
      {conversationId: opened.conversation.id, role: "tool"},
      {$unset: {"parts.$[].modelOutput": 1}}
    );
    return opened;
  };

  it("replays each older result through the input of the call it answers", async () => {
    const {model, runTurn} = await reusedIdTranscript();

    expect((await runTurn("Third", "r3")).status).toBe("completed");

    const sent = JSON.stringify(modelCall(model, 4).prompt);
    expect(sent).toContain("account first");
    expect(sent).toContain("account second");
  });

  it("summarizes each older result through the input of the call it answers", async () => {
    const {conversation, harness, model} = await reusedIdTranscript();

    const task = await conversation.compact({});
    expect((await harness.waitForTask(task._id, {timeout: {seconds: 15}})).status).toBe(
      "completed"
    );

    const summarized = JSON.stringify(model.doGenerate.mock.calls.map(([call]) => call.prompt));
    expect(summarized).toContain("account first");
    expect(summarized).toContain("account second");
  });

  it("leaves out a fork's unanswered call whose id an earlier, answered call used", async () => {
    const {conversation, harness, model} = await reusedIdTranscript();
    const cut = await MessageModel.findOne({
      conversationId: conversation.id,
      "parts.input.account": "second",
    }).lean();
    const child = await conversation.fork({atSeq: cut?.seq ?? 0});

    const turn = await child.submit({content: "Third", requestId: "r3"});
    expect((await harness.waitForTask(turn._id, {timeout: {seconds: 15}})).status).toBe(
      "completed"
    );

    const sent = JSON.stringify(modelCall(model, 4).prompt);
    expect(sent).toContain("account first");
    expect(sent).not.toContain("second");
  });

  it("answers a rejected async serializer with a fixed text and no unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const {model, runTurn} = await openWith({
        lookup: lookupWith(async () => {
          throw new Error(`serializer failed on ${SECRET}`);
        }),
        steps: [LOOKUP_STEP, textStep("Something went wrong.")],
      });

      expect((await runTurn("Balance?", "r1")).status).toBe("completed");
      await new Promise((resolve) => setTimeout(resolve, 50));

      const sent = JSON.stringify(modelCall(model, 1).prompt);
      expect(sent).toContain("could not be prepared for the model");
      expect(sent).not.toContain(SECRET);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("observes an async serializer's rejection when an older result is replayed", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const output = await replayedOutputOf(
        olderResult("call_old"),
        lookupWith(() => Promise.reject(new Error(SECRET)))
      );
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(output).toEqual({
        type: "error-text",
        value: "The tool's result could not be prepared for the model",
      });
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("A serializer failure's log line", () => {
  it("logs a model-chosen call id only as a keyed hash, never its text", async () => {
    const lines: unknown[][] = [];
    const warn = spyOn(logger, "warn").mockImplementation(((...args: unknown[]) => {
      lines.push(args);
    }) as never);
    try {
      // Id-shaped, so it passes `logToken`'s pattern, but it spells content.
      const callId = "patient-jane-doe-diagnosis-depression";
      await replayedOutputOf(
        olderResult(callId),
        lookupWith(() => {
          throw new Error("serializer failed");
        })
      );

      const logged = lines.filter(([message]) => String(message).includes("toModelOutput"));
      expect(logged).toHaveLength(1);
      expect(JSON.stringify(lines)).not.toContain(callId);
      expect((logged[0]?.[1] as {toolCallId?: string} | undefined)?.toolCallId).toMatch(
        /^h:[0-9a-f]{12}$/
      );
    } finally {
      warn.mockRestore();
    }
  });
});

describe("toolModelOutputOf and modelOutputText", () => {
  it("answers a serializer that throws on replay with the fixed text", async () => {
    const output = await replayedOutputOf(
      olderResult("call_throws"),
      lookupWith(() => {
        throw new Error(SECRET);
      })
    );

    expect(output).toEqual({
      type: "error-text",
      value: "The tool's result could not be prepared for the model",
    });
  });

  it("renders each model output kind as text, naming media instead of inlining it", () => {
    expect(modelOutputText({type: "text", value: "plain"})).toBe("plain");
    expect(modelOutputText({type: "error-text", value: "bad"})).toBe("bad");
    expect(modelOutputText({type: "json", value: {a: 1}})).toBe('{"a":1}');
    expect(
      modelOutputText({
        type: "content",
        value: [
          {text: "caption", type: "text"},
          {data: "aGVsbG8=", mediaType: "image/png", type: "media"},
        ],
      } as never)
    ).toBe("caption\n[media]");
    expect(modelOutputText({type: "execution-denied"} as never)).toBe(
      '{"type":"execution-denied"}'
    );
  });
});
