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
import {z} from "@terreno/api";
import type {LanguageModel} from "ai";
import mongoose from "mongoose";

import {createLocalObservabilityPlugin} from "../observability/local/localPlugin";
import {registerObsSpan} from "../observability/local/models/obsSpan";
import {registerObsTrace} from "../observability/local/models/obsTrace";
import {
  createScriptedModel,
  deferred,
  modelCall,
  type ScriptedModel,
  textStep,
  toolCallStep,
} from "../tests/chatHarness";
import {commitAbort, type HarnessModels} from "./commit";
import {defineAgent, defineTool, Harness, InProcessRunner} from "./harness";
import {registerHarnessConversation} from "./models/harnessConversation";
import {registerHarnessEvent, registerHarnessEventStream} from "./models/harnessEvent";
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

const waitForCondition = async (check: () => Promise<boolean>): Promise<void> => {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await check()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("condition not met in time");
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

  it("keeps the paused call's arguments off the trace and spans of the turn that answers a sensitive chat", async () => {
    const ARGS = "PHI-ASK-ARGS-4401";
    const model = createScriptedModel({
      steps: [toolCallStep({...PICK_CALL, input: {question: ARGS}}), textStep("Done.")],
    });
    const agent = agentWith([buildPickPlan()]);
    const harness = await openHarness(model, agent);
    const conversation = await harness.createConversation({
      agent,
      userId: new mongoose.Types.ObjectId(),
    });
    const first = await conversation.submit({
      content: "Set me up",
      requestId: "r1",
      trace: {sensitive: true},
    });
    await harness.waitForTask(first._id, {timeout: {seconds: 10}});

    // The answer is not itself flagged, but its chat holds the sensitive turn.
    const answering = await conversation.answerClientTool({
      requestId: "r2",
      result: {plan: "team"},
      toolCallId: PICK_CALL.toolCallId,
    });
    const done = await harness.waitForTask(answering._id, {timeout: {seconds: 10}});
    expect(done.status).toBe("completed");

    const spans = await registerObsSpan().find({traceId: done.traceId});
    const trace = await registerObsTrace().findExactlyOne({_id: done.traceId});
    const stored = asJson([...spans.map((span) => span.toObject()), trace.toObject()]);
    expect(stored).not.toContain(ARGS);
  });

  it("drops an answer's kept file bytes in the abort's own commit, before any cleanup runs", async () => {
    const model = createScriptedModel({steps: [toolCallStep(PICK_CALL)]});
    const agent = agentWith([buildPickPlan()]);
    const harness = await openHarness(model, agent);
    const conversation = await harness.createConversation({
      agent,
      userId: new mongoose.Types.ObjectId(),
    });
    const first = await conversation.submit({content: "Set me up", requestId: "r1"});
    await harness.waitForTask(first._id, {timeout: {seconds: 10}});
    const hang = deferred();
    model.doStream.mockImplementation((async () => {
      await hang.promise;
      throw new Error("abandoned");
    }) as never);

    const answering = await conversation.answerClientTool({
      requestId: "r2",
      result: {plan: "team"},
      resultAttachments: [
        {data: "data:text/plain;base64,c2VjcmV0", mediaType: "text/plain", type: "file"},
      ],
      toolCallId: PICK_CALL.toolCallId,
    });
    await waitForCondition(async () => model.doStream.mock.calls.length > 1);
    expect(await MessageModel.exists({"parts.attachments": {$exists: true}})).toBeTruthy();

    // Only the terminal commit runs: the aborting process exits before any later cleanup.
    const models = {
      conversation: ConversationModel,
      event: registerHarnessEvent(),
      eventStream: registerHarnessEventStream(),
      message: MessageModel,
      span: registerObsSpan(),
      task: TaskModel,
      trace: registerObsTrace(),
    } as unknown as HarnessModels;
    await commitAbort({
      error: "Aborted: test",
      filter: {status: {$in: ["pending", "running"]}},
      models,
      span: {name: "abort", output: {}, status: "ok"},
      task: await TaskModel.findExactlyOne({_id: answering._id}),
    });
    hang.resolve();

    expect(await MessageModel.exists({"parts.attachments": {$exists: true}})).toBeNull();
    expect((await TaskModel.findExactlyOne({_id: answering._id})).status).toBe("aborted");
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

  describe("an answer whose turn fails before any output", () => {
    const pauseOnPick = async (
      model: ScriptedModel
    ): Promise<{
      conversation: Awaited<ReturnType<Harness["createConversation"]>>;
      harness: Harness;
    }> => {
      const agent = agentWith([buildPickPlan()]);
      const harness = await openHarness(model, agent);
      const conversation = await harness.createConversation({
        agent,
        userId: new mongoose.Types.ObjectId(),
      });
      const first = await conversation.submit({content: "Set me up", requestId: "r1"});
      await harness.waitForTask(first._id, {timeout: {seconds: 10}});
      return {conversation, harness};
    };

    it("puts the call back when the turn's key is missing", async () => {
      const model = createScriptedModel({steps: [toolCallStep(PICK_CALL), textStep("Done.")]});
      const {conversation, harness} = await pauseOnPick(model);
      await ConversationModel.updateOne({_id: conversation.id}, {$set: {requiresApiKey: true}});

      const answered = await conversation.answerClientTool({
        requestId: "r2",
        result: {plan: "team"},
        toolCallId: "call_pick",
      });
      const done = await harness.waitForTask(answered._id, {timeout: {seconds: 10}});

      expect(done.status).toBe("failed");
      expect(done.outcome?.error).toBe("per-request-api-key-missing");
      const stored = await ConversationModel.findById(conversation.id).lean();
      expect(stored?.pendingToolCall?.toolCallId).toBe("call_pick");
      expect(stored?.status).toBe("idle");
    });

    it("puts the call back when the turn throws before the model call", async () => {
      const model = createScriptedModel({steps: [toolCallStep(PICK_CALL), textStep("Done.")]});
      const {conversation, harness} = await pauseOnPick(model);
      const state = {isBroken: true};
      harness.addConversationTools(async () => {
        if (state.isBroken) {
          throw new Error("tool source down");
        }
        return [];
      });

      const answered = await conversation.answerClientTool({
        requestId: "r2",
        result: {plan: "team"},
        toolCallId: "call_pick",
      });
      const done = await harness.waitForTask(answered._id, {timeout: {seconds: 10}});

      expect(done.status).toBe("failed");
      const stored = await ConversationModel.findById(conversation.id).lean();
      expect(stored?.pendingToolCall?.toolCallId).toBe("call_pick");
      state.isBroken = false;
      const retried = await conversation.answerClientTool({
        requestId: "r3",
        result: {plan: "team"},
        toolCallId: "call_pick",
      });
      expect((await harness.waitForTask(retried._id, {timeout: {seconds: 10}})).status).toBe(
        "completed"
      );
    });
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

  describe("a call id a later turn reuses", () => {
    /**
     * Once, right before the claim that consumes or settles the pending call, a later turn's call
     * with the same provider id takes its place, as if it committed between the read and the claim.
     */
    const replaceCallBeforeClaim = (conversationId: string) => {
      const later = {
        toolCallId: "call_pick",
        toolName: "pickOther",
        turnTaskId: new mongoose.Types.ObjectId(),
      };
      const original = ConversationModel.findOneAndUpdate.bind(ConversationModel);
      let isDone = false;
      const spy = spyOn(ConversationModel, "findOneAndUpdate").mockImplementation(((
        filter: Record<string, unknown>,
        ...rest: unknown[]
      ) => {
        if (!isDone && "pendingToolCall.toolCallId" in filter) {
          isDone = true;
          return ConversationModel.updateOne(
            {_id: conversationId},
            {
              $set: {
                "pendingToolCall.toolName": later.toolName,
                "pendingToolCall.turnTaskId": later.turnTaskId,
              },
            }
          ).then(() => (original as (...args: unknown[]) => unknown)(filter, ...rest));
        }
        return (original as (...args: unknown[]) => unknown)(filter, ...rest);
      }) as never);
      return {later, spy};
    };

    it("refuses an answer that names the turn of an earlier call with the id", async () => {
      const model = createScriptedModel({
        steps: [toolCallStep(PICK_CALL), toolCallStep(PICK_CALL), textStep("Done.")],
      });
      const agent = agentWith([buildPickPlan()]);
      const harness = await openHarness(model, agent);
      const conversation = await harness.createConversation({
        agent,
        userId: new mongoose.Types.ObjectId(),
      });
      const first = await conversation.submit({content: "Set me up", requestId: "r1"});
      await harness.waitForTask(first._id, {timeout: {seconds: 10}});
      const answered = await conversation.answerClientTool({
        requestId: "r2",
        result: {plan: "team"},
        toolCallId: "call_pick",
        turnTaskId: String(first._id),
      });
      await harness.waitForTask(answered._id, {timeout: {seconds: 10}});

      await expect(
        conversation.answerClientTool({
          requestId: "r3",
          result: {plan: "solo"},
          toolCallId: "call_pick",
          turnTaskId: String(first._id),
        })
      ).rejects.toMatchObject({code: "harness-client-tool-not-pending"});
      const pending = (await ConversationModel.findById(conversation.id).lean())?.pendingToolCall;
      expect(String(pending?.turnTaskId)).toBe(String(answered._id));
      expect(model.doStream).toHaveBeenCalledTimes(2);
    });

    it("never consumes a later call that took the read call's place before the claim", async () => {
      const model = createScriptedModel({steps: [toolCallStep(PICK_CALL), textStep("Done.")]});
      const agent = agentWith([buildPickPlan()]);
      const harness = await openHarness(model, agent);
      const conversation = await harness.createConversation({
        agent,
        userId: new mongoose.Types.ObjectId(),
      });
      const first = await conversation.submit({content: "Set me up", requestId: "r1"});
      await harness.waitForTask(first._id, {timeout: {seconds: 10}});
      const {later, spy} = replaceCallBeforeClaim(conversation.id);
      try {
        await expect(
          conversation.answerClientTool({
            requestId: "r2",
            result: {plan: "team"},
            toolCallId: "call_pick",
          })
        ).rejects.toMatchObject({code: "harness-client-tool-not-pending"});
      } finally {
        spy.mockRestore();
      }
      const pending = (await ConversationModel.findById(conversation.id).lean())?.pendingToolCall;
      expect(String(pending?.turnTaskId)).toBe(String(later.turnTaskId));
    });

    it("a prompt settles the call that is pending when it claims, not the one it read", async () => {
      const model = createScriptedModel({steps: [toolCallStep(PICK_CALL), textStep("Moving on.")]});
      const agent = agentWith([buildPickPlan()]);
      const harness = await openHarness(model, agent);
      const conversation = await harness.createConversation({
        agent,
        userId: new mongoose.Types.ObjectId(),
      });
      const first = await conversation.submit({content: "Set me up", requestId: "r1"});
      await harness.waitForTask(first._id, {timeout: {seconds: 10}});
      const {later, spy} = replaceCallBeforeClaim(conversation.id);
      let second: Awaited<ReturnType<typeof conversation.submit>>;
      try {
        second = await conversation.submit({content: "Never mind", requestId: "r2"});
      } finally {
        spy.mockRestore();
      }
      await harness.waitForTask(second._id, {timeout: {seconds: 10}});
      const settled = await MessageModel.find({conversationId: conversation.id, role: "tool"});
      expect(settled.map((message) => message.toolName)).toEqual([later.toolName]);
    });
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

  it("a queued prompt settles the call the active turn paused on before its user message", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow = defineTool({
      description: "Waits for the test",
      execute: async () => {
        await gate;
        return {ok: true};
      },
      name: "slow",
      parameters: z.object({}),
    });
    const model = createScriptedModel({
      steps: [
        toolCallStep(PICK_CALL, {input: {}, toolCallId: "call_slow", toolName: "slow"}),
        textStep("Moving on."),
      ],
    });
    const agent = agentWith([buildPickPlan(), slow]);
    const harness = await openHarness(model, agent);
    const conversation = await harness.createConversation({
      agent,
      userId: new mongoose.Types.ObjectId(),
    });
    const first = await conversation.submit({content: "Set me up", requestId: "r1"});
    const queued = await conversation.send({
      content: "Never mind",
      requestId: "r2",
      whenBusy: "queue",
    });
    expect(queued.disposition).toBe("queued");
    release();
    await harness.waitForTask(first._id, {timeout: {seconds: 10}});

    await waitForCondition(
      async () =>
        (await MessageModel.countDocuments({conversationId: conversation.id, role: "user"})) === 2
    );
    const messages = await MessageModel.find({conversationId: conversation.id}).sort({seq: 1});
    const roles = messages.map((message) => message.role);
    const settledAt = messages.findIndex((message) => message.toolCallId === "call_pick");
    expect(settledAt).toBeGreaterThan(-1);
    expect(roles[settledAt]).toBe("tool");
    expect(roles[settledAt + 1]).toBe("user");
    expect(asJson(messages[settledAt].parts)).toContain("user_sent_message");
    const doc = await ConversationModel.findOneOrNone({_id: conversation.id});
    expect(doc?.pendingToolCall?.toolCallId).toBeUndefined();
    expect(new Set(messages.map((message) => message.seq)).size).toBe(messages.length);
  });

  it("a prompt submitted while the conversation waits on a client call settles that call first", async () => {
    // The GPT facade reads the pending call before it submits; a call the previous turn commits
    // after that read must still be settled, never left pending behind a new user message.
    const model = createScriptedModel({steps: [toolCallStep(PICK_CALL), textStep("Moving on.")]});
    const agent = agentWith([buildPickPlan()]);
    const harness = await openHarness(model, agent);
    const conversation = await harness.createConversation({
      agent,
      userId: new mongoose.Types.ObjectId(),
    });
    const first = await conversation.submit({content: "Set me up", requestId: "r1"});
    await harness.waitForTask(first._id, {timeout: {seconds: 10}});
    expect(
      (await ConversationModel.findById(conversation.id).lean())?.pendingToolCall
    ).toMatchObject({toolCallId: "call_pick"});

    const second = await conversation.submit({content: "Never mind", requestId: "r2"});
    await harness.waitForTask(second._id, {timeout: {seconds: 10}});

    const messages = await MessageModel.find({conversationId: conversation.id}).sort({seq: 1});
    expect(messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "user",
      "assistant",
    ]);
    expect(messages[2]?.toolCallId).toBe("call_pick");
    expect(asJson(messages[2]?.parts)).toContain("user_sent_message");
    const doc = await ConversationModel.findById(conversation.id).lean();
    expect(doc?.pendingToolCall?.toolCallId).toBeUndefined();
    expect(new Set(messages.map((message) => message.seq)).size).toBe(messages.length);
  });
});
