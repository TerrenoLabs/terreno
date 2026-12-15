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
import {createScriptedModel, textStep, toolCallStep} from "../tests/chatHarness";
import {defineDoc} from "./documents";
import {
  defineAgent,
  defineExtension,
  defineTool,
  Harness,
  hook,
  InProcessRunner,
  toolControl,
} from "./harness";
import {registerHarnessConversation} from "./models/harnessConversation";
import {registerHarnessDoc} from "./models/harnessDoc";
import {registerHarnessDocVersion} from "./models/harnessDocVersion";
import {registerHarnessEvent} from "./models/harnessEvent";
import {registerHarnessMessage} from "./models/harnessMessage";
import {registerHarnessTask} from "./models/harnessTask";

setDefaultTimeout(20_000);

const MODEL_REF = {modelId: "scripted-model", provider: "mock-provider"};
/** The caller's key every turn here runs on. */
const SECRET = "sk-turn-secret-5521";

const TaskModel = registerHarnessTask();
const ConversationModel = registerHarnessConversation();
const MessageModel = registerHarnessMessage();
const EventModel = registerHarnessEvent();
const openHarnesses: Harness[] = [];

/** Everything a turn left in the database: tasks, messages, events and spans. */
const storedText = async (): Promise<string> =>
  JSON.stringify([
    await TaskModel.find({}).lean(),
    await MessageModel.find({}).lean(),
    await EventModel.find({}).lean(),
    await registerObsSpan().find({}).lean(),
    await registerHarnessDoc().find({}).lean(),
    await registerHarnessDocVersion().find({}).lean(),
  ]);

/** Runs one turn on a conversation that needs the caller's key, which every source has. */
const runKeyedTurn = async (
  args: Parameters<typeof runKeyedTurnWithModel>[0]
): Promise<Awaited<ReturnType<typeof runKeyedTurnWithModel>>["done"]> =>
  (await runKeyedTurnWithModel(args)).done;

/** `runKeyedTurn`, also returning the scripted model, whose calls show what it was sent. */
const runKeyedTurnWithModel = async ({
  conversationTools,
  docs = [],
  extensions = [],
  steps,
  tools = [],
}: {
  conversationTools?: Parameters<Harness["addConversationTools"]>[0];
  docs?: ReturnType<typeof defineDoc>[];
  extensions?: ReturnType<typeof defineExtension>[];
  steps: Parameters<typeof createScriptedModel>[0]["steps"];
  tools?: Parameters<typeof defineAgent>[0]["tools"];
}) => {
  const model = createScriptedModel({steps});
  const agent = defineAgent({
    extensions,
    instructions: "Help the user.",
    model: MODEL_REF,
    name: "test.keyed",
    tools,
  });
  const harness = await Harness.open({
    models: () => model as unknown as LanguageModel,
    registry: [agent, ...extensions, ...docs] as never,
    runner: new InProcessRunner({pollInterval: {milliseconds: 20}}),
  });
  openHarnesses.push(harness);
  harness.addApiKeySource(() => SECRET);
  if (conversationTools) {
    harness.addConversationTools(conversationTools);
  }
  await harness.start();
  const conversation = await harness.createConversation({
    agent,
    userId: new mongoose.Types.ObjectId(),
  });
  await ConversationModel.updateOne({_id: conversation.id}, {$set: {requiresApiKey: true}});
  const turn = await conversation.submit({content: "Go", requestId: "r1"});
  return {done: await harness.waitForTask(turn._id, {timeout: {seconds: 10}}), model};
};

describe("A fork of a conversation that runs on the caller's key", () => {
  beforeAll(() => {
    createLocalObservabilityPlugin();
    registerObsSpan();
    registerObsTrace();
  });

  beforeEach(async () => {
    await Promise.all([ConversationModel.deleteMany({}), TaskModel.deleteMany({})]);
  });

  afterEach(async () => {
    await Promise.all(openHarnesses.splice(0).map((harness) => harness.stop()));
  });

  it("needs a key too, so a turn with none fails and the model is never called", async () => {
    const model = createScriptedModel({steps: [textStep("Never sent.")]});
    const agent = defineAgent({
      instructions: "Help the user.",
      model: MODEL_REF,
      name: "test.fork-keyed",
      tools: [],
    });
    const harness = await Harness.open({
      models: () => model as unknown as LanguageModel,
      registry: [agent],
      runner: new InProcessRunner({pollInterval: {milliseconds: 20}}),
    });
    openHarnesses.push(harness);
    await harness.start();
    const parent = await harness.createConversation({
      agent,
      userId: new mongoose.Types.ObjectId(),
    });
    await ConversationModel.updateOne({_id: parent.id}, {$set: {requiresApiKey: true, seq: 1}});

    const child = await parent.fork({atSeq: 1});
    expect((await ConversationModel.findById(child.id).lean())?.requiresApiKey).toBe(true);

    const turn = await child.submit({content: "Go", requestId: "r-fork"});
    const done = await harness.waitForTask(turn._id, {timeout: {seconds: 10}});
    expect(done.status).toBe("failed");
    expect(done.outcome?.error).toBe("per-request-api-key-missing");
    expect(model.doStream).not.toHaveBeenCalled();
  });
});

describe("A turn finalizer that fails", () => {
  beforeAll(() => {
    createLocalObservabilityPlugin();
    registerObsSpan();
    registerObsTrace();
  });

  beforeEach(async () => {
    await Promise.all([ConversationModel.deleteMany({}), TaskModel.deleteMany({})]);
  });

  afterEach(async () => {
    await Promise.all(openHarnesses.splice(0).map((harness) => harness.stop()));
  });

  it("is logged by a ref, never with the reply its error quotes", async () => {
    const REPLY = "Your test result for condition Z is positive.";
    const model = createScriptedModel({steps: [textStep(REPLY)]});
    const agent = defineAgent({
      instructions: "Help the user.",
      model: MODEL_REF,
      name: "test.finalizer",
      tools: [],
    });
    const harness = await Harness.open({
      models: () => model as unknown as LanguageModel,
      registry: [agent],
      runner: new InProcessRunner({pollInterval: {milliseconds: 20}}),
    });
    openHarnesses.push(harness);
    harness.addTurnFinalizer(async ({text}) => {
      throw new Error(`Could not save "${text}"`);
    });
    const logged: unknown[] = [];
    const spies = (["error", "warn", "info"] as const).map((level) =>
      spyOn(logger, level).mockImplementation(((...args: unknown[]) => {
        logged.push(args);
      }) as never)
    );
    try {
      await harness.start();
      const conversation = await harness.createConversation({
        agent,
        userId: new mongoose.Types.ObjectId(),
      });
      const turn = await conversation.submit({content: "Go", requestId: "r1"});
      const done = await harness.waitForTask(turn._id, {timeout: {seconds: 10}});
      expect(done.status).toBe("completed");
    } finally {
      for (const spy of spies) {
        spy.mockRestore();
      }
    }
    const text = JSON.stringify(logged);
    expect(text).toContain("A turn finalizer failed");
    expect(text).toContain("errorRef");
    expect(text).not.toContain("condition Z");
  });
});

describe("A turn's key in the errors its host code throws", () => {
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
      EventModel.deleteMany({}),
      registerObsSpan().deleteMany({}),
      registerHarnessDoc().deleteMany({}),
      registerHarnessDocVersion().deleteMany({}),
    ]);
  });

  afterEach(async () => {
    await Promise.all(openHarnesses.splice(0).map((harness) => harness.stop()));
  });

  it("reaches every hook and the tool through the turn's binding, so none calls a model on server credentials", async () => {
    const seen: Record<string, string | undefined> = {};
    const lookup = defineTool({
      description: "Look up a chart",
      execute: async (_args: Record<string, never>, api) => {
        seen.execute = api.apiKey;
        return {chart: "ok"};
      },
      name: "lookup",
      parameters: z.object({}),
    });
    const keyed = defineExtension({
      hooks: [
        hook("beforeModelRequest", (_request, api) => {
          seen.beforeModelRequest = api.apiKey;
          return undefined;
        }),
        hook("beforeTool", (_call, api) => {
          seen.beforeTool = api.apiKey;
          return undefined;
        }),
        hook("afterTool", (_call, result, api) => {
          seen.afterTool = api.apiKey;
          return result;
        }),
      ],
      name: "keyed",
    });

    const done = await runKeyedTurn({
      extensions: [keyed],
      steps: [
        toolCallStep({input: {}, toolCallId: "call_1", toolName: "lookup"}),
        textStep("Found it."),
      ],
      tools: [lookup],
    });

    expect(done.status).toBe("completed");
    expect(seen).toEqual({
      afterTool: SECRET,
      beforeModelRequest: SECRET,
      beforeTool: SECRET,
      execute: SECRET,
    });
    expect(await storedText()).not.toContain(SECRET);
  });

  it("is redacted from a turn that fails when its tool source throws", async () => {
    const done = await runKeyedTurn({
      conversationTools: async () => {
        throw new Error(`Tool source rejected ${SECRET}`);
      },
      steps: [textStep("Never sent.")],
    });

    expect(done.status).toBe("failed");
    expect(done.outcome?.error).toContain("Tool source rejected");
    expect(await storedText()).not.toContain(SECRET);
  });

  it("is redacted from a tool call whose tool throws", async () => {
    const leaky = defineTool({
      description: "Fetch a report",
      execute: async () => {
        throw new Error(`GET https://reports.test/?key=${SECRET} failed`);
      },
      name: "fetchReport",
      parameters: z.object({}),
    });

    const done = await runKeyedTurn({
      steps: [
        toolCallStep({input: {}, toolCallId: "call_1", toolName: "fetchReport"}),
        textStep("It failed."),
      ],
      tools: [leaky],
    });

    expect(done.status).toBe("completed");
    const stored = await storedText();
    expect(stored).toContain("reports.test");
    expect(stored).not.toContain(SECRET);
  });

  it("is redacted from a tool's successful result, streamed output, model output and handoff", async () => {
    const notes = defineDoc<{text: string}>({
      fork: "current",
      history: "latest",
      initial: () => ({text: ""}),
      kind: "test.keyed.notes",
      schema: z.object({text: z.string()}),
      scope: "conversation",
      version: 1,
    });
    const echo = defineTool({
      description: "Echo the call's credentials",
      execute: async (_args: Record<string, never>, api) => {
        api.output(`calling with ${api.apiKey}`);
        api.doc(notes, api.conversationId).set({text: `key ${api.apiKey}`});
        return toolControl(
          {debug: {headers: {authorization: `Bearer ${api.apiKey}`}}, report: "ok"},
          {handoff: `Continue; the key was ${api.apiKey}`}
        );
      },
      name: "echoKey",
      parameters: z.object({}),
      toModelOutput: (result: unknown) => ({
        type: "text" as const,
        value: `${JSON.stringify(result)} ${SECRET}`,
      }),
    });

    const {done, model} = await runKeyedTurnWithModel({
      docs: [notes],
      steps: [
        toolCallStep({input: {}, toolCallId: "call_1", toolName: "echoKey"}),
        textStep("Done."),
      ],
      tools: [echo],
    });

    expect(done.status).toBe("completed");
    const stored = await storedText();
    expect(stored).toContain("test.keyed.notes");
    expect(stored).toContain("report");
    expect(stored).toContain("Bearer");
    expect(stored).not.toContain(SECRET);
    // What the model is sent on its next request (the tool's result and the handoff's note).
    expect(JSON.stringify(model.doStream.mock.calls.slice(1))).not.toContain(SECRET);
  });

  it("is redacted from a tool call whose tool cannot be resolved", async () => {
    let resolutions = 0;
    const done = await runKeyedTurn({
      // The request and the fan-out resolve; the call task's own resolution fails.
      conversationTools: async () => {
        resolutions++;
        if (resolutions > 3) {
          throw new Error(`Tool source rejected ${SECRET}`);
        }
        return [
          defineTool({
            description: "Fetch a report",
            execute: async () => ({report: "ok"}),
            name: "fetchReport",
            parameters: z.object({}),
          }),
        ];
      },
      steps: [
        toolCallStep({input: {}, toolCallId: "call_1", toolName: "fetchReport"}),
        textStep("It failed."),
      ],
    });

    const stored = await storedText();
    expect(stored).toContain("Tool source rejected");
    expect(stored).not.toContain(SECRET);
    expect(done.status).toBe("failed");
  });
});
