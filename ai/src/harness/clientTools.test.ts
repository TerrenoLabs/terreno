import {afterEach, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout} from "bun:test";
import {z} from "@terreno/api";
import type {LanguageModel} from "ai";
import mongoose from "mongoose";

import {createLocalObservabilityPlugin} from "../observability/local/localPlugin";
import {registerObsSpan} from "../observability/local/models/obsSpan";
import {registerObsTrace} from "../observability/local/models/obsTrace";
import {
  createScriptedModel,
  modelCall,
  type ScriptedModel,
  textStep,
  toolCallStep,
} from "../tests/chatHarness";
import {defineAgent, defineTool, Harness, InProcessRunner} from "./harness";
import {registerHarnessConversation} from "./models/harnessConversation";
import {registerHarnessMessage} from "./models/harnessMessage";
import {registerHarnessTask} from "./models/harnessTask";

setDefaultTimeout(20_000);

const MODEL_REF = {modelId: "scripted-model", provider: "mock-provider"};
const PICK_CALL = {
  input: {question: "Which plan?"},
  toolCallId: "call_pick",
  toolName: "pickPlan",
};

// A client-side tool has no `execute`: the harness hands the call to the client instead.
const buildPickPlan = () =>
  defineTool({
    description: "Ask the user's device to pick a plan",
    name: "pickPlan",
    parameters: z.object({question: z.string()}),
  } as unknown as Parameters<typeof defineTool>[0]);

const lookup = defineTool({
  description: "Look up a plan count",
  execute: async () => ({plans: 3}),
  name: "lookup",
  parameters: z.object({}),
});

const agentWith = (tools: Parameters<typeof defineAgent>[0]["tools"]) =>
  defineAgent({
    instructions: "Help the user.",
    model: MODEL_REF,
    name: "test.client-tools",
    tools,
  });

const TaskModel = registerHarnessTask();
const ConversationModel = registerHarnessConversation();
const MessageModel = registerHarnessMessage();
const openHarnesses: Harness[] = [];

const openHarness = async (
  model: ScriptedModel,
  agent: ReturnType<typeof agentWith>
): Promise<Harness> => {
  const harness = await Harness.open({
    models: () => model as unknown as LanguageModel,
    registry: [agent],
    runner: new InProcessRunner({pollInterval: {milliseconds: 20}}),
  });
  openHarnesses.push(harness);
  await harness.start();
  return harness;
};

const asJson = (value: unknown): string => JSON.stringify(value);

describe("Client-side tools", () => {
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

  it("ends the turn with finishReason client-tool and keeps the call in the transcript", async () => {
    const model = createScriptedModel({steps: [toolCallStep(PICK_CALL)]});
    const agent = agentWith([buildPickPlan()]);
    const harness = await openHarness(model, agent);
    const conversation = await harness.createConversation({
      agent,
      userId: new mongoose.Types.ObjectId(),
    });

    const turn = await conversation.submit({content: "Set me up", requestId: "r1"});
    const done = await harness.waitForTask(turn._id, {timeout: {seconds: 10}});

    expect(done.status).toBe("completed");
    expect(done.outcome?.result).toMatchObject({finishReason: "client-tool", steps: 1});
    expect(model.doStream).toHaveBeenCalledTimes(1);
    const messages = await MessageModel.find({conversationId: conversation.id}).sort({seq: 1});
    expect(messages.map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(asJson(messages[1].parts)).toContain("call_pick");
    expect((await harness.conversation(conversation.id)).document.status).toBe("idle");
  });

  it("answerClientTool appends the tool result and starts the next turn", async () => {
    const model = createScriptedModel({
      steps: [toolCallStep(PICK_CALL), textStep("Setting up Team.")],
    });
    const agent = agentWith([buildPickPlan()]);
    const harness = await openHarness(model, agent);
    const conversation = await harness.createConversation({
      agent,
      userId: new mongoose.Types.ObjectId(),
    });
    const first = await conversation.submit({content: "Set me up", requestId: "r1"});
    await harness.waitForTask(first._id, {timeout: {seconds: 10}});

    const next = await conversation.answerClientTool({
      requestId: "r2",
      result: {plan: "team"},
      toolCallId: "call_pick",
    });
    const done = await harness.waitForTask(next._id, {timeout: {seconds: 10}});

    expect(done.status).toBe("completed");
    expect(done.outcome?.result).toMatchObject({finishReason: "stop", text: "Setting up Team."});
    const prompt = asJson(modelCall(model, 1).prompt);
    expect(prompt).toContain("call_pick");
    expect(prompt).toContain('"plan":"team"');
    const messages = await MessageModel.find({conversationId: conversation.id}).sort({seq: 1});
    expect(messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "assistant",
    ]);
  });

  it("rejects an answer for a tool call that is not pending", async () => {
    const model = createScriptedModel({steps: [toolCallStep(PICK_CALL), textStep("Done.")]});
    const agent = agentWith([buildPickPlan()]);
    const harness = await openHarness(model, agent);
    const conversation = await harness.createConversation({
      agent,
      userId: new mongoose.Types.ObjectId(),
    });
    const first = await conversation.submit({content: "Set me up", requestId: "r1"});
    await harness.waitForTask(first._id, {timeout: {seconds: 10}});

    await expect(
      conversation.answerClientTool({requestId: "r2", result: {}, toolCallId: "call_other"})
    ).rejects.toBeDefined();
    const next = await conversation.answerClientTool({
      requestId: "r3",
      result: {plan: "team"},
      toolCallId: "call_pick",
    });
    await harness.waitForTask(next._id, {timeout: {seconds: 10}});
    await expect(
      conversation.answerClientTool({requestId: "r4", result: {}, toolCallId: "call_pick"})
    ).rejects.toBeDefined();
    expect(model.doStream).toHaveBeenCalledTimes(2);
  });

  it("runs a tool with execute in the same step and still ends the turn on the client tool", async () => {
    const model = createScriptedModel({
      steps: [
        toolCallStep(PICK_CALL, {input: {}, toolCallId: "call_lookup", toolName: "lookup"}),
        textStep("Three plans, Team picked."),
      ],
    });
    const agent = agentWith([buildPickPlan(), lookup]);
    const harness = await openHarness(model, agent);
    const conversation = await harness.createConversation({
      agent,
      userId: new mongoose.Types.ObjectId(),
    });
    const first = await conversation.submit({content: "Set me up", requestId: "r1"});
    const paused = await harness.waitForTask(first._id, {timeout: {seconds: 10}});
    expect(paused.outcome?.result).toMatchObject({finishReason: "client-tool"});

    const next = await conversation.answerClientTool({
      requestId: "r2",
      result: {plan: "team"},
      toolCallId: "call_pick",
    });
    await harness.waitForTask(next._id, {timeout: {seconds: 10}});

    const prompt = asJson(modelCall(model, 1).prompt);
    expect(prompt).toContain("call_lookup");
    expect(prompt).toContain('"plans":3');
    expect(prompt).toContain("call_pick");
  });
});
