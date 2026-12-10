import {afterEach, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout} from "bun:test";
import {z} from "@terreno/api";
import type {LanguageModel} from "ai";
import mongoose from "mongoose";

import {createLocalObservabilityPlugin} from "../observability/local/localPlugin";
import {registerObsSpan} from "../observability/local/models/obsSpan";
import {registerObsTrace} from "../observability/local/models/obsTrace";
import {createScriptedModel, textStep, toolCallStep} from "../tests/chatHarness";
import {defineAgent, defineTool, Harness, InProcessRunner} from "./harness";
import {registerHarnessConversation} from "./models/harnessConversation";
import {registerHarnessMessage} from "./models/harnessMessage";
import {registerHarnessTask} from "./models/harnessTask";

setDefaultTimeout(20_000);

const MODEL_REF = {modelId: "scripted-model", provider: "mock-provider"};

const TaskModel = registerHarnessTask();
const ConversationModel = registerHarnessConversation();
const MessageModel = registerHarnessMessage();
const openHarnesses: Harness[] = [];

type Rule = Parameters<typeof defineTool>[0]["needsApproval"];

/** A tool whose approval is decided by `rule`; `ran` records each execution. */
const toolWith = (rule: Rule, ran: unknown[]) =>
  defineTool({
    description: "Delete a record",
    execute: async (args: {id: string}) => {
      ran.push(args);
      return {deleted: args.id};
    },
    name: "deleteRecord",
    needsApproval: rule,
    parameters: z.object({id: z.string()}),
  });

const runTurn = async ({
  rule,
  steps,
  ran,
}: {
  ran: unknown[];
  rule: Rule;
  steps: Parameters<typeof createScriptedModel>[0]["steps"];
}) => {
  const model = createScriptedModel({steps});
  const agent = defineAgent({
    instructions: "Help the user.",
    model: MODEL_REF,
    name: "test.needs-approval",
    tools: [toolWith(rule, ran)],
  });
  const harness = await Harness.open({
    models: () => model as unknown as LanguageModel,
    registry: [agent],
    runner: new InProcessRunner({pollInterval: {milliseconds: 20}}),
  });
  openHarnesses.push(harness);
  await harness.start();
  const conversation = await harness.createConversation({
    agent,
    userId: new mongoose.Types.ObjectId(),
  });
  const turn = await conversation.submit({content: "Delete it", requestId: "r1"});
  const done = await harness.waitForTask(turn._id, {timeout: {seconds: 10}});
  const stored = await ConversationModel.findById(conversation.id).lean();
  const messages = await MessageModel.find({conversationId: conversation.id}).sort({seq: 1});
  return {done, messages, stored};
};

describe("Predicate needsApproval", () => {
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

  it("keeps a call waiting for approval when the predicate throws", async () => {
    const ran: unknown[] = [];
    const {stored, done} = await runTurn({
      ran,
      rule: () => {
        throw new Error("cannot decide");
      },
      steps: [toolCallStep({input: {id: "a1"}, toolCallId: "call_1", toolName: "deleteRecord"})],
    });

    expect(done.status).toBe("completed");
    expect(ran).toEqual([]);
    expect(stored?.pendingToolCall?.toolCallId).toBe("call_1");
    expect(stored?.pendingToolCall?.kind).toBe("approval");
  });

  it("does not pause a call whose arguments fail the tool's parameters", async () => {
    const ran: unknown[] = [];
    let asked = 0;
    const {stored, messages} = await runTurn({
      ran,
      rule: () => {
        asked++;
        return true;
      },
      steps: [
        toolCallStep({input: {id: 7}, toolCallId: "call_1", toolName: "deleteRecord"}),
        textStep("That id was invalid."),
      ],
    });

    expect(asked).toBe(0);
    expect(ran).toEqual([]);
    expect(stored?.pendingToolCall?.toolCallId).toBeUndefined();
    const result = JSON.stringify(messages.find((message) => message.role === "tool")?.parts);
    expect(result).toContain('"isError":true');
  });

  it("hands the predicate the parsed arguments, a transcript loader, and the call id", async () => {
    const ran: unknown[] = [];
    const seen: Array<{args: unknown; callId: string; transcript: unknown}> = [];
    const {stored} = await runTurn({
      ran,
      rule: async (args, options) => {
        seen.push({
          args,
          callId: options.toolCallId,
          transcript: JSON.stringify(await options.loadMessages()),
        });
        return (args as {id: string}).id === "danger";
      },
      steps: [
        toolCallStep({input: {id: "danger"}, toolCallId: "call_9", toolName: "deleteRecord"}),
      ],
    });

    expect(seen).toHaveLength(1);
    expect(seen[0]?.args).toEqual({id: "danger"});
    expect(seen[0]?.callId).toBe("call_9");
    expect(seen[0]?.transcript).toContain("Delete it");
    expect(stored?.pendingToolCall?.kind).toBe("approval");
    expect(ran).toEqual([]);
  });
});
