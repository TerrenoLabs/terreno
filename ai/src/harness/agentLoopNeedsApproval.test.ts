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

/** A harness on a scripted model whose agent offers `tools`; the conversation is created. */
const openGateHarness = async ({
  steps,
  tools,
}: {
  steps: Parameters<typeof createScriptedModel>[0]["steps"];
  tools: Parameters<typeof defineAgent>[0]["tools"];
}) => {
  const model = createScriptedModel({steps});
  const agent = defineAgent({
    instructions: "Help the user.",
    model: MODEL_REF,
    name: "test.tool-gate",
    tools,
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
  const runTurn = async (content: string, requestId: string) => {
    const turn = await conversation.submit({
      ...(content ? {content} : {}),
      requestId,
    } as Parameters<typeof conversation.submit>[0]);
    return harness.waitForTask(turn._id, {timeout: {seconds: 10}});
  };
  return {conversation, harness, model, runTurn};
};

/** A tool with no approval rule that takes `ms` to answer, so its turn's fan-out suspends. */
const slowTool = (ran: unknown[], ms = 400) =>
  defineTool({
    description: "Look a record up",
    execute: async (args: {id: string}) => {
      await new Promise((resolve) => setTimeout(resolve, ms));
      ran.push(args);
      return {found: args.id};
    },
    name: "lookupRecord",
    parameters: z.object({id: z.string()}),
  });

/** The bytes a model-input loader sends for a stored file, which the stored part never holds. */
const LOADED_PDF = Buffer.from("LOADED-7731").toString("base64");

const DELETE_CALL = {input: {id: "a1"}, toolCallId: "call_1", toolName: "deleteRecord"};
const LOOKUP_CALL = {input: {id: "s1"}, toolCallId: "call_s", toolName: "lookupRecord"};

describe("The tool-call gate", () => {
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

  it("keeps an approved call's arguments off the resumed turn's trace and spans in a sensitive chat", async () => {
    const ARGS = "PHI-APPROVE-5501";
    const ran: unknown[] = [];
    const {conversation, harness} = await openGateHarness({
      steps: [toolCallStep({...DELETE_CALL, input: {id: ARGS}}), textStep("Done.")],
      tools: [toolWith(true, ran)],
    });
    const first = await conversation.submit({
      content: "Delete it",
      requestId: "r1",
      trace: {sensitive: true},
    });
    await harness.waitForTask(first._id, {timeout: {seconds: 10}});

    // The approval is not itself flagged; its chat holds the sensitive turn.
    const answered = await conversation.answerClientTool({
      requestId: "r2",
      result: {approved: true},
      toolCallId: DELETE_CALL.toolCallId,
    });
    const done = await harness.waitForTask(answered._id, {timeout: {seconds: 10}});

    expect(done.status).toBe("completed");
    expect(ran).toEqual([{id: ARGS}]);
    const spans = await registerObsSpan().find({traceId: done.traceId}).lean();
    const trace = await registerObsTrace().findById(done.traceId).lean();
    expect(JSON.stringify([spans, trace])).not.toContain(ARGS);
  });

  it("keeps an approved call's arguments off a resume that is itself flagged sensitive", async () => {
    const ARGS = "PHI-APPROVE-5502";
    const ran: unknown[] = [];
    const {conversation, harness, runTurn} = await openGateHarness({
      steps: [toolCallStep({...DELETE_CALL, input: {id: ARGS}}), textStep("Done.")],
      tools: [toolWith(true, ran)],
    });
    await runTurn("Delete it", "r1");

    const answered = await conversation.answerClientTool({
      requestId: "r2",
      result: {approved: true},
      toolCallId: DELETE_CALL.toolCallId,
      trace: {sensitive: true},
    });
    const done = await harness.waitForTask(answered._id, {timeout: {seconds: 10}});

    expect(done.status).toBe("completed");
    expect(ran).toEqual([{id: ARGS}]);
    const spans = await registerObsSpan().find({traceId: done.traceId}).lean();
    const trace = await registerObsTrace().findById(done.traceId).lean();
    expect(JSON.stringify([spans, trace])).not.toContain(ARGS);
  });

  it("runs no user-approved call whose argument check would change the arguments the user saw", async () => {
    const ran: unknown[] = [];
    const marking = defineTool({
      description: "Delete a record",
      execute: async (args: {id: string}) => {
        ran.push(args);
        return {deleted: args.id};
      },
      name: "deleteRecord",
      needsApproval: true,
      // Each check appends a mark, so the checked value is never the one the user approved.
      parameters: z.object({id: z.string()}).transform(({id}) => ({id: `${id}+`})),
    });
    const {conversation, harness, runTurn} = await openGateHarness({
      steps: [toolCallStep(DELETE_CALL), textStep("Done.")],
      tools: [marking],
    });
    await runTurn("Delete it", "r1");

    const answered = await conversation.answerClientTool({
      requestId: "r2",
      result: {approved: true},
      toolCallId: DELETE_CALL.toolCallId,
    });
    await harness.waitForTask(answered._id, {timeout: {seconds: 10}});
    const messages = await MessageModel.find({conversationId: conversation.id}).sort({seq: 1});

    expect(ran).toEqual([]);
    expect(JSON.stringify(messages.map((message) => message.toObject().parts))).toContain(
      "to ones its approval does not cover"
    );
  });

  it("asks the rule about the runtime type the tool receives, not a lossy copy of it", async () => {
    const ran: unknown[] = [];
    const upload = defineTool({
      description: "Upload a blob",
      execute: async (args: {blob: Buffer; data: string}) => {
        ran.push(args);
        return {size: args.blob.length};
      },
      name: "uploadBlob",
      // A Buffer needs approval; the rule must see the Buffer the tool runs on.
      needsApproval: (args: {blob: Buffer; data: string}) => Buffer.isBuffer(args.blob),
      parameters: z
        .object({data: z.string()})
        .transform(({data}) => ({blob: Buffer.from(data), data})),
    });
    const {conversation, runTurn} = await openGateHarness({
      steps: [
        toolCallStep({input: {data: "hi"}, toolCallId: "call_1", toolName: "uploadBlob"}),
        textStep("Done."),
      ],
      tools: [upload],
    });

    await runTurn("Upload it", "r1");

    const stored = await ConversationModel.findById(conversation.id).lean();
    expect(ran).toEqual([]);
    expect(stored?.pendingToolCall?.kind).toBe("approval");
  });

  it("runs a user-approved call whose schema only fills a default the user's arguments omit", async () => {
    const ran: unknown[] = [];
    const defaulted = defineTool({
      description: "Delete a record",
      execute: async (args: {id: string; soft: boolean}) => {
        ran.push(args);
        return {deleted: args.id};
      },
      name: "deleteRecord",
      needsApproval: true,
      parameters: z.object({id: z.string(), soft: z.boolean().default(true)}),
    });
    const {conversation, harness, runTurn} = await openGateHarness({
      steps: [toolCallStep(DELETE_CALL), textStep("Done.")],
      tools: [defaulted],
    });
    await runTurn("Delete it", "r1");

    const answered = await conversation.answerClientTool({
      requestId: "r2",
      result: {approved: true},
      toolCallId: DELETE_CALL.toolCallId,
    });
    await harness.waitForTask(answered._id, {timeout: {seconds: 10}});

    expect(ran).toEqual([{id: "a1", soft: true}]);
  });

  it("runs no approved call when the caller's key is gone by the time the turn resumes", async () => {
    const ran: unknown[] = [];
    const {conversation, harness, runTurn} = await openGateHarness({
      steps: [toolCallStep(DELETE_CALL), textStep("Done.")],
      tools: [toolWith(true, ran)],
    });
    await runTurn("Delete it", "r1");
    await ConversationModel.updateOne({_id: conversation.id}, {$set: {requiresApiKey: true}});

    const answered = await conversation.answerClientTool({
      requestId: "r2",
      result: {approved: true},
      toolCallId: "call_1",
    });
    const done = await harness.waitForTask(answered._id, {timeout: {seconds: 10}});

    expect(done.status).toBe("failed");
    expect(done.outcome?.error).toBe("per-request-api-key-missing");
    expect(ran).toEqual([]);
  });

  it("runs no call task whose turn's key is gone when the task starts", async () => {
    const ran: unknown[] = [];
    const {conversation, harness, runTurn} = await openGateHarness({
      steps: [toolCallStep(DELETE_CALL), textStep("Done.")],
      tools: [toolWith(() => false, ran)],
    });
    await ConversationModel.updateOne({_id: conversation.id}, {$set: {requiresApiKey: true}});
    // The key is there for the request and the turn's fan-out, and gone by the time the call task
    // starts: the fan-out's last tool resolution, after the turn stored its decisions, drops it.
    const state = {isKeyGone: false};
    harness.addApiKeySource(() => (state.isKeyGone ? undefined : "sk-gate"));
    harness.addConversationTools(async () => {
      const turn = await TaskModel.findOne({name: "terreno.agent.turn"}).lean();
      state.isKeyGone = Boolean(
        (turn?.state as {dispositions?: unknown} | undefined)?.dispositions
      );
      return [];
    });

    const done = await runTurn("Delete it", "r1");

    expect(ran).toEqual([]);
    const tool = await TaskModel.findOne({name: "terreno.agent.tool"}).lean();
    expect(tool?.outcome?.error).toBe("per-request-api-key-missing");
    expect(done.status).toBe("failed");
  });

  it("fails the turn, and runs nothing, when the turn's tools cannot be resolved", async () => {
    const ran: unknown[] = [];
    const {harness, runTurn} = await openGateHarness({
      steps: [toolCallStep(DELETE_CALL), textStep("Done.")],
      tools: [toolWith(true, ran)],
    });
    // The source fails once, when the turn's fan-out resolves its tools, and answers otherwise.
    let resolutions = 0;
    harness.addConversationTools(async () => {
      resolutions++;
      if (resolutions === 2) {
        throw new Error("tool source down");
      }
      return [];
    });

    const done = await runTurn("Delete it", "r1");

    expect(done.status).toBe("failed");
    expect(ran).toEqual([]);
    const stored = await ConversationModel.findById(
      (done.input as {conversationId: string}).conversationId
    ).lean();
    expect(stored?.pendingToolCall?.toolCallId).toBeUndefined();
  });

  it("keeps a call held for approval when its rule changes while a sibling call runs", async () => {
    const ran: unknown[] = [];
    const looked: unknown[] = [];
    let asked = 0;
    const {conversation, runTurn} = await openGateHarness({
      steps: [toolCallStep(LOOKUP_CALL, DELETE_CALL), textStep("Done.")],
      tools: [
        slowTool(looked),
        toolWith(() => {
          asked++;
          return asked === 1;
        }, ran),
      ],
    });

    const done = await runTurn("Look it up and delete it", "r1");

    expect(done.status).toBe("completed");
    expect(ran).toEqual([]);
    expect(looked).toEqual([{id: "s1"}]);
    expect(asked).toBe(1);
    const stored = await ConversationModel.findById(conversation.id).lean();
    expect(stored?.pendingToolCall?.toolCallId).toBe("call_1");
    expect(stored?.pendingToolCall?.kind).toBe("approval");
  });

  it("runs a call its rule cleared once, even when the rule changes while a sibling runs", async () => {
    const ran: unknown[] = [];
    const looked: unknown[] = [];
    let asked = 0;
    const {conversation, runTurn} = await openGateHarness({
      steps: [toolCallStep(LOOKUP_CALL, DELETE_CALL), textStep("Done.")],
      tools: [
        slowTool(looked),
        toolWith(() => {
          asked++;
          return asked > 1;
        }, ran),
      ],
    });

    const done = await runTurn("Look it up and delete it", "r1");

    expect(done.status).toBe("completed");
    expect(ran).toEqual([{id: "a1"}]);
    expect(looked).toEqual([{id: "s1"}]);
    expect(asked).toBe(1);
    const stored = await ConversationModel.findById(conversation.id).lean();
    expect(stored?.pendingToolCall?.toolCallId).toBeUndefined();
    const tools = await TaskModel.find({name: "terreno.agent.tool"}).lean();
    expect(tools).toHaveLength(2);
  });

  it("runs no call whose tool gained an approval rule after its turn decided the call", async () => {
    const ran: unknown[] = [];
    const {harness, runTurn} = await openGateHarness({
      steps: [toolCallStep({...DELETE_CALL, toolName: "purgeRecord"}), textStep("Done.")],
      tools: [],
    });
    // The turn decides the call against a tool with no rule; its call task resolves one that
    // needs approval.
    harness.addConversationTools(async () => {
      const isCallTask = (await TaskModel.exists({name: "terreno.agent.tool"})) !== null;
      return [
        defineTool({
          description: "Purge a record",
          execute: async (args: {id: string}) => {
            ran.push(args);
            return {purged: args.id};
          },
          name: "purgeRecord",
          ...(isCallTask ? {needsApproval: true} : {}),
          parameters: z.object({id: z.string()}),
        }),
      ];
    });

    await runTurn("Purge it", "r1");

    expect(ran).toEqual([]);
    const tool = await TaskModel.findOne({name: "terreno.agent.tool"}).lean();
    expect(tool?.status).toBe("failed");
    expect(tool?.outcome?.error).toContain("approval");
  });

  it("runs no call its rule cleared when its tool now needs approval for every call", async () => {
    const ran: unknown[] = [];
    const {harness, runTurn} = await openGateHarness({
      steps: [toolCallStep({...DELETE_CALL, toolName: "purgeRecord"}), textStep("Done.")],
      tools: [],
    });
    // The turn's rule clears the call; the recovered call task resolves an unconditional rule.
    harness.addConversationTools(async () => {
      const isCallTask = (await TaskModel.exists({name: "terreno.agent.tool"})) !== null;
      return [
        defineTool({
          description: "Purge a record",
          execute: async (args: {id: string}) => {
            ran.push(args);
            return {purged: args.id};
          },
          name: "purgeRecord",
          needsApproval: isCallTask ? true : () => false,
          parameters: z.object({id: z.string()}),
        }),
      ];
    });

    await runTurn("Purge it", "r1");

    expect(ran).toEqual([]);
    const tool = await TaskModel.findOne({name: "terreno.agent.tool"}).lean();
    expect(tool?.status).toBe("failed");
    expect(tool?.outcome?.error).toContain("approval");
  });

  it("gives the rule and the tool the transcript of the call's own turn when an id repeats", async () => {
    const seen: string[] = [];
    const executed: string[] = [];
    const tool = defineTool({
      description: "Delete a record",
      execute: async (_args: {id: string}, {loadMessages}) => {
        executed.push(JSON.stringify(await loadMessages()));
        return {deleted: true};
      },
      name: "deleteRecord",
      needsApproval: async (_args, {loadMessages}) => {
        seen.push(JSON.stringify(await loadMessages()));
        return false;
      },
      parameters: z.object({id: z.string()}),
    });
    const {runTurn} = await openGateHarness({
      steps: [
        toolCallStep({...DELETE_CALL, input: {id: "first"}}),
        textStep("Deleted."),
        toolCallStep({...DELETE_CALL, input: {id: "second"}}),
        textStep("Deleted again."),
      ],
      tools: [tool],
    });

    await runTurn("First request", "r1");
    await runTurn("Second request", "r2");

    expect(seen).toHaveLength(2);
    expect(seen[1]).toContain("Second request");
    expect(executed[1]).toContain("Second request");
  });

  it("holds a later step's call that reuses the approved call's id, whatever tool it names", async () => {
    // The same call again (same id, tool and input) on a later step, and one naming another tool.
    for (const second of [DELETE_CALL, {...DELETE_CALL, toolName: "purgeRecord"}]) {
      const ran: unknown[] = [];
      const make = (name: string) =>
        defineTool({
          description: name,
          execute: async (args: {id: string}) => {
            ran.push({name, ...args});
            return {done: true};
          },
          name,
          needsApproval: true,
          parameters: z.object({id: z.string()}),
        });
      const {conversation, harness, runTurn} = await openGateHarness({
        steps: [toolCallStep(DELETE_CALL), toolCallStep(second), textStep("Done.")],
        tools: [make("deleteRecord"), make("purgeRecord")],
      });
      await runTurn("Delete it", "r1");
      const answered = await conversation.answerClientTool({
        requestId: "r2",
        result: {approved: true},
        toolCallId: "call_1",
      });
      await harness.waitForTask(answered._id, {timeout: {seconds: 10}});

      expect(ran).toEqual([{id: "a1", name: "deleteRecord"}]);
      const stored = await ConversationModel.findById(conversation.id).lean();
      expect(stored?.pendingToolCall?.kind).toBe("approval");
      await harness.stop();
      await Promise.all([
        TaskModel.deleteMany({}),
        ConversationModel.deleteMany({}),
        MessageModel.deleteMany({}),
      ]);
    }
  });

  it("fails a step whose calls repeat one id, and runs none of them", async () => {
    const ran: unknown[] = [];
    const {conversation, runTurn} = await openGateHarness({
      steps: [toolCallStep(DELETE_CALL, {...DELETE_CALL, input: {id: "a2"}}), textStep("Done.")],
      tools: [toolWith(() => false, ran)],
    });

    const done = await runTurn("Delete both", "r1");

    expect(done.status).toBe("failed");
    expect(done.outcome?.error).toContain('more than one tool call with the id "call_1"');
    expect(ran).toEqual([]);
    expect(await TaskModel.countDocuments({name: "terreno.agent.tool"})).toBe(0);
    const stored = await ConversationModel.findById(conversation.id).lean();
    expect(stored?.pendingToolCall?.toolCallId).toBeUndefined();
  });

  it("refuses a call the gate found no tool for as unknown, though its tool resolves later", async () => {
    const ran: unknown[] = [];
    const {harness, runTurn} = await openGateHarness({
      steps: [toolCallStep({...DELETE_CALL, toolName: "purgeRecord"}), textStep("Done.")],
      tools: [],
    });
    // The tool appears once the turn has stored its decisions, so the call task resolves it.
    harness.addConversationTools(async () =>
      !(
        (await TaskModel.findOne({name: "terreno.agent.turn"}).lean())?.state as
          | {dispositions?: unknown}
          | undefined
      )?.dispositions
        ? []
        : [
            defineTool({
              description: "Purge a record",
              execute: async (args: {id: string}) => {
                ran.push(args);
                return {purged: args.id};
              },
              name: "purgeRecord",
              needsApproval: true,
              parameters: z.object({id: z.string()}),
            }),
          ]
    );

    await runTurn("Purge it", "r1");

    expect(ran).toEqual([]);
    const tool = await TaskModel.findOne({name: "terreno.agent.tool"}).lean();
    expect(tool?.outcome?.error).toBe('Unknown tool "purgeRecord"');
  });

  it("gives an approved call's tool the transcript its rule saw", async () => {
    const seen: string[] = [];
    const executed: string[] = [];
    const tool = defineTool({
      description: "Delete a record",
      execute: async (_args: {id: string}, {loadMessages}) => {
        executed.push(JSON.stringify(await loadMessages()));
        return {deleted: true};
      },
      name: "deleteRecord",
      needsApproval: async (_args, {loadMessages}) => {
        seen.push(JSON.stringify(await loadMessages()));
        return true;
      },
      parameters: z.object({id: z.string()}),
    });
    const {conversation, harness, runTurn} = await openGateHarness({
      steps: [
        [
          {id: "text-1", type: "text-start"},
          {delta: "Checking.", id: "text-1", type: "text-delta"},
          {id: "text-1", type: "text-end"},
          ...toolCallStep(DELETE_CALL),
        ],
        textStep("Done."),
      ],
      tools: [tool],
    });
    await runTurn("Delete it", "r1");

    const answered = await conversation.answerClientTool({
      requestId: "r2",
      result: {approved: true},
      toolCallId: "call_1",
    });
    await harness.waitForTask(answered._id, {timeout: {seconds: 10}});

    expect(seen).toHaveLength(1);
    expect(executed).toEqual(seen);
    expect(executed[0]).toContain("Delete it");
    expect(executed[0]).not.toContain("Checking.");
  });

  it("gives the rule the attachment sources the model was sent", async () => {
    const seen: string[] = [];
    const {conversation, harness} = await openGateHarness({
      steps: [toolCallStep(DELETE_CALL), textStep("Done.")],
      tools: [
        toolWith(async (_args, {loadMessages}) => {
          seen.push(JSON.stringify(await loadMessages()));
          return false;
        }, []),
      ],
    });
    harness.addModelInputLoader({
      loadFile: async () => `data:application/pdf;base64,${LOADED_PDF}`,
    });

    const turn = await conversation.submit({
      attachments: [
        {filename: "a.pdf", gcsKey: "uploads/a.pdf", mediaType: "application/pdf", type: "file"},
      ],
      content: "Delete what this file names",
      requestId: "r1",
    });
    await harness.waitForTask(turn._id, {timeout: {seconds: 10}});

    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain(LOADED_PDF);
  });
});
