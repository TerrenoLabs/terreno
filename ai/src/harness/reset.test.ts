import {afterEach, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout} from "bun:test";
import {z} from "@terreno/api";
import type {LanguageModel} from "ai";
import {DateTime} from "luxon";
import mongoose from "mongoose";
import {createLocalObservabilityPlugin} from "../observability/local/localPlugin";
import {registerObsSpan} from "../observability/local/models/obsSpan";
import {registerObsTrace} from "../observability/local/models/obsTrace";
import {withGenerateStreaming} from "../tests/generateStream";
import {harnessErrorMatching} from "../tests/harnessErrors";
import type {HarnessAgentDefinition, HarnessToolDefinition} from "../types/harness";
import type {ObsSpanModel, ObsTraceModel} from "../types/observability";
import {defineTool, toolControl} from "./defineTool";
import {
  AGENT_TURN_TASK_NAME,
  defineAgent,
  Harness,
  HarnessConversationBusyError,
  InProcessRunner,
} from "./harness";
import {registerHarnessConversation} from "./models/harnessConversation";
import {registerHarnessEvent} from "./models/harnessEvent";
import {registerHarnessMessage} from "./models/harnessMessage";
import {registerHarnessOwner} from "./models/harnessOwner";
import {registerHarnessTask} from "./models/harnessTask";

setDefaultTimeout(30_000);

// Long enough that no event-loop stall under suite load lapses a live process's lease: a lapsed
// lease interrupts a replay-never tool mid-phase, which drops its handoff note. The crash test
// lapses the dead process's leases with `lapseLeasesOf` instead of waiting them out.
const LEASE_MS = 5000;

const TaskModel = registerHarnessTask();
const OwnerModel = registerHarnessOwner();
const ConversationModel = registerHarnessConversation();
const MessageModel = registerHarnessMessage();
const EventModel = registerHarnessEvent();
let SpanModel: ObsSpanModel;
let TraceModel: ObsTraceModel;

interface Gate {
  promise: Promise<void>;
  release: () => void;
}

const gate = (): Gate => {
  let release: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {promise, release};
};

interface Step {
  hang?: Gate;
  started?: Gate;
  text?: string;
  toolCalls?: Array<{id: string; name: string}>;
}

interface Call {
  prompt: Array<{content: unknown; role: string}>;
}

/** Mock model answering each request with the next step; a `hang` gate blocks it first. */
const scriptedModel = (steps: Step[]) => {
  const calls: Call[] = [];
  const doGenerate = async (options: Call) => {
    calls.push(options);
    const step = steps.shift();
    if (!step) {
      throw new Error("script exhausted");
    }
    step.started?.release();
    if (step.hang) {
      await step.hang.promise;
    }
    const toolCalls = step.toolCalls ?? [];
    return {
      content: [
        ...(step.text ? [{text: step.text, type: "text" as const}] : []),
        ...toolCalls.map((call) => ({
          input: "{}",
          toolCallId: call.id,
          toolName: call.name,
          type: "tool-call" as const,
        })),
      ],
      finishReason: toolCalls.length > 0 ? ("tool-calls" as const) : ("stop" as const),
      usage: {inputTokens: 10, outputTokens: 5, totalTokens: 15},
      warnings: [],
    };
  };
  const model = withGenerateStreaming({
    doGenerate,
    modelId: "primary-model",
    provider: "mock",
    specificationVersion: "v2" as const,
    supportedUrls: {},
  });
  return {calls, model};
};

type Mock = ReturnType<typeof scriptedModel>;

const promptText = (call: Call | undefined): string => JSON.stringify(call?.prompt ?? []);

const handoffTool = ({
  name,
  note,
  result,
}: {
  name: string;
  note: string;
  result: string;
}): HarnessToolDefinition<Record<string, never>, unknown> =>
  defineTool({
    description: `Hand off with ${name}`,
    execute: async () => toolControl(result, {handoff: note}),
    name,
    parameters: z.object({}),
  }) as HarnessToolDefinition<Record<string, never>, unknown>;

const plainTool = defineTool({
  description: "A tool that does not hand off",
  execute: async () => "plain-result",
  name: "plain",
  parameters: z.object({}),
});

const openHarnesses: Harness[] = [];

const openHarness = async ({
  agent,
  beforeCommitEnd,
  mock,
  ownerId,
}: {
  agent: HarnessAgentDefinition;
  beforeCommitEnd?: (context: {die: () => void}) => Promise<void> | void;
  mock: Mock;
  ownerId?: string;
}): Promise<{die: () => void; harness: Harness}> => {
  let isDead = false;
  const die = (): void => {
    isDead = true;
  };
  const harness = await Harness.open({
    models: () => mock.model as unknown as LanguageModel,
    registry: [agent],
    runner: new InProcessRunner({
      heartbeatInterval: {milliseconds: 50},
      leaseDuration: {milliseconds: LEASE_MS},
      ...(ownerId ? {ownerId} : {}),
      pollInterval: {milliseconds: 20},
    }),
    testHooks: {
      beforeCommitEnd: beforeCommitEnd ? async () => beforeCommitEnd({die}) : undefined,
      isHeartbeatSuspended: () => isDead,
    },
  });
  openHarnesses.push(harness);
  await harness.start();
  return {die, harness};
};

const agentWith = (tools: unknown[]): HarnessAgentDefinition =>
  defineAgent({
    instructions: "Work the case.",
    model: {modelId: "primary-model", provider: "mock"},
    name: "test.reset",
    tools: tools as never,
  });

const boundaries = async (conversationId: string) =>
  MessageModel.find({conversationId, "parts.type": "boundary"}).sort({seq: 1});

const boundaryPart = (row: {parts: unknown[]} | undefined) =>
  row?.parts[0] as {coversToSeq: number; kind: string; text: string; type: string} | undefined;

const resetEvents = async (conversationId: string) =>
  EventModel.find({streamId: conversationId, type: "context.reset" as never}).sort({seq: 1});

const turnTasks = async () =>
  TaskModel.find({name: AGENT_TURN_TASK_NAME}).sort({_id: 1, created: 1});

/** Waits until `count` turn tasks exist and every one has finished; fails at once on a turn that did not complete. */
const waitForTurns = async ({count}: {count: number}) => {
  const deadline = DateTime.now().plus({seconds: 20});
  for (;;) {
    const tasks = await turnTasks();
    const ended = tasks.find((task) => ["aborted", "failed"].includes(task.status));
    if (ended) {
      throw new Error(`turn ${ended._id} ended ${ended.status}: ${ended.outcome?.error ?? ""}`);
    }
    if (tasks.length >= count && tasks.every((task) => task.status === "completed")) {
      return tasks;
    }
    if (DateTime.now() > deadline) {
      throw new Error(`timed out waiting for ${count} completed turns`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

/**
 * Lapses every lease `deadOwnerId` still holds, as if its lease had run out, until another
 * process owns them. Repeats because a renewal already in flight when the process died can
 * extend a lease again after it was lapsed.
 */
const lapseLeasesOf = async (deadOwnerId: string): Promise<void> => {
  const deadline = DateTime.now().plus({seconds: 10});
  for (;;) {
    const lapsed = DateTime.now().minus({seconds: 1}).toJSDate();
    await OwnerModel.updateMany({owner: deadOwnerId}, {$set: {expiresAt: lapsed}});
    await TaskModel.updateMany(
      {"lease.owner": deadOwnerId, status: "running"},
      {$set: {"lease.expiresAt": lapsed}}
    );
    const [heldOwners, heldTasks] = await Promise.all([
      OwnerModel.countDocuments({owner: deadOwnerId}),
      TaskModel.countDocuments({"lease.owner": deadOwnerId, status: "running"}),
    ]);
    if (heldOwners === 0 && heldTasks === 0) {
      return;
    }
    if (DateTime.now() > deadline) {
      throw new Error(`No process took over the leases of ${deadOwnerId}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

const userTexts = async (conversationId: string): Promise<string[]> => {
  const rows = await MessageModel.find({conversationId, role: "user"}).sort({seq: 1});
  return rows.map((row) => JSON.stringify(row.parts));
};

const seedHistory = async (conversationId: string): Promise<void> => {
  await MessageModel.insertMany(
    ["EARLIER-ONE", "EARLIER-TWO", "EARLIER-THREE", "EARLIER-FOUR"].map((text, index) => ({
      conversationId,
      parts: [{text, type: "text"}],
      role: index % 2 === 0 ? "user" : "assistant",
      seq: index + 1,
    }))
  );
  await ConversationModel.updateOne({_id: conversationId}, {$set: {seq: 4}});
};

describe("reset / handoff", () => {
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

  it("ends the turn with finishReason handoff, commits a reset boundary, and continues fresh", async () => {
    const mock = scriptedModel([
      {toolCalls: [{id: "c1", name: "handoff_a"}]},
      {text: "Fresh context answer."},
    ]);
    const agent = agentWith([handoffTool({name: "handoff_a", note: "NOTE-A", result: "RESULT-A"})]);
    const {harness} = await openHarness({agent, mock});
    const conversation = await harness.createConversation({
      agent,
      userId: new mongoose.Types.ObjectId(),
    });
    const turn = await conversation.submit({content: "FIRSTQUESTION", requestId: "r1"});

    const tasks = await waitForTurns({count: 2});

    expect(String(tasks[0]?._id)).toBe(String(turn._id));
    expect(tasks[0]?.outcome?.result).toMatchObject({finishReason: "handoff"});
    expect(tasks[1]?.outcome?.result).toMatchObject({
      finishReason: "stop",
      text: "Fresh context answer.",
    });

    const rows = await boundaries(conversation.id);
    expect(rows).toHaveLength(1);
    // Messages: 1 user, 2 assistant tool call, 3 tool result, 4 boundary, 5 "Continue.".
    expect(rows[0]?.seq).toBe(4);
    expect(boundaryPart(rows[0])).toMatchObject({
      coversToSeq: 3,
      kind: "reset",
      text: "NOTE-A",
      type: "boundary",
    });
    expect(rows[0]?.role).toBe("system");
    // The tool result of the handoff step is still recorded.
    const toolRows = await MessageModel.find({conversationId: conversation.id, role: "tool"});
    expect(JSON.stringify(toolRows.map((row) => row.parts))).toContain("RESULT-A");

    // The queued input that starts the next turn.
    expect((await userTexts(conversation.id)).at(-1)).toContain("Continue.");

    expect(mock.calls).toHaveLength(2);
    const second = promptText(mock.calls[1]);
    expect(second).toContain("Handoff note:\\nNOTE-A");
    expect(second).toContain("Continue.");
    expect(second).not.toContain("FIRSTQUESTION");
    expect(second).not.toContain("RESULT-A");

    const events = await resetEvents(conversation.id);
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toMatchObject({boundarySeq: 4});
  });

  it("carries finishReason handoff in the turn.finished event payload", async () => {
    const mock = scriptedModel([
      {toolCalls: [{id: "c1", name: "handoff_a"}]},
      {text: "Fresh context answer."},
    ]);
    const agent = agentWith([handoffTool({name: "handoff_a", note: "NOTE-A", result: "RESULT-A"})]);
    const {harness} = await openHarness({agent, mock});
    const conversation = await harness.createConversation({
      agent,
      userId: new mongoose.Types.ObjectId(),
    });
    await conversation.submit({content: "FIRSTQUESTION", requestId: "r1"});
    await waitForTurns({count: 2});

    const finished = await EventModel.find({
      streamId: conversation.id,
      type: "turn.finished" as never,
    }).sort({seq: 1});
    expect(finished).toHaveLength(2);
    expect(JSON.stringify(finished[0]?.payload)).toContain('"finishReason":"handoff"');
    expect(JSON.stringify(finished[1]?.payload)).toContain('"finishReason":"stop"');
  });

  it("writes one boundary with both notes when two tools hand off in one step", async () => {
    const mock = scriptedModel([
      {
        toolCalls: [
          {id: "c1", name: "handoff_a"},
          {id: "c2", name: "handoff_b"},
        ],
      },
      {text: "Fresh context answer."},
    ]);
    const agent = agentWith([
      handoffTool({name: "handoff_a", note: "NOTE-A", result: "RESULT-A"}),
      handoffTool({name: "handoff_b", note: "NOTE-B", result: "RESULT-B"}),
    ]);
    const {harness} = await openHarness({agent, mock});
    const conversation = await harness.createConversation({
      agent,
      userId: new mongoose.Types.ObjectId(),
    });
    await conversation.submit({content: "FIRSTQUESTION", requestId: "r1"});
    await waitForTurns({count: 2});

    const rows = await boundaries(conversation.id);
    expect(rows).toHaveLength(1);
    expect(boundaryPart(rows[0])).toMatchObject({kind: "reset", text: "NOTE-A\n\nNOTE-B"});
    expect(await resetEvents(conversation.id)).toHaveLength(1);
    expect(promptText(mock.calls[1])).toContain("Handoff note:\\nNOTE-A\\n\\nNOTE-B");
  });

  it("hands off when only one of several tools in the step does", async () => {
    const mock = scriptedModel([
      {
        toolCalls: [
          {id: "c1", name: "plain"},
          {id: "c2", name: "handoff_b"},
        ],
      },
      {text: "Fresh context answer."},
    ]);
    const agent = agentWith([
      plainTool,
      handoffTool({name: "handoff_b", note: "NOTE-B", result: "RESULT-B"}),
    ]);
    const {harness} = await openHarness({agent, mock});
    const conversation = await harness.createConversation({
      agent,
      userId: new mongoose.Types.ObjectId(),
    });
    await conversation.submit({content: "FIRSTQUESTION", requestId: "r1"});
    const tasks = await waitForTurns({count: 2});

    expect(tasks[0]?.outcome?.result).toMatchObject({finishReason: "handoff"});
    const rows = await boundaries(conversation.id);
    expect(rows).toHaveLength(1);
    expect(boundaryPart(rows[0])?.text).toBe("NOTE-B");
    const toolRows = await MessageModel.find({conversationId: conversation.id, role: "tool"});
    expect(JSON.stringify(toolRows.map((row) => row.parts))).toContain("plain-result");
  });

  it("does not hand off when no tool asks for it", async () => {
    const mock = scriptedModel([{toolCalls: [{id: "c1", name: "plain"}]}, {text: "All done."}]);
    const agent = agentWith([plainTool]);
    const {harness} = await openHarness({agent, mock});
    const conversation = await harness.createConversation({
      agent,
      userId: new mongoose.Types.ObjectId(),
    });
    const turn = await conversation.submit({content: "Go", requestId: "r1"});
    const done = await harness.waitForTask(turn._id, {timeout: {seconds: 20}});

    expect(done.outcome?.result).toMatchObject({finishReason: "stop"});
    expect(await boundaries(conversation.id)).toHaveLength(0);
    expect(await resetEvents(conversation.id)).toHaveLength(0);
  });

  it("reset() while idle commits a boundary and event, then continues in the fresh context", async () => {
    const mock = scriptedModel([{text: "Fresh context answer."}]);
    const agent = agentWith([plainTool]);
    const {harness} = await openHarness({agent, mock});
    const conversation = await harness.createConversation({
      agent,
      userId: new mongoose.Types.ObjectId(),
    });
    await seedHistory(conversation.id);

    const boundary = await conversation.reset({note: "HOST-NOTE", requestId: "reset-1"});

    expect(boundary.seq).toBe(5);
    expect(boundaryPart(boundary)).toMatchObject({
      coversToSeq: 4,
      kind: "reset",
      text: "HOST-NOTE",
      type: "boundary",
    });
    const events = await resetEvents(conversation.id);
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toMatchObject({boundarySeq: 5});

    await waitForTurns({count: 1});
    expect(mock.calls).toHaveLength(1);
    const prompt = promptText(mock.calls[0]);
    expect(prompt).toContain("Handoff note:\\nHOST-NOTE");
    expect(prompt).toContain("Continue.");
    expect(prompt).not.toContain("EARLIER-ONE");
    expect(prompt).not.toContain("EARLIER-FOUR");
  });

  it("reset() while a turn is running throws harness-conversation-busy and writes nothing", async () => {
    const hung = gate();
    const started = gate();
    const mock = scriptedModel([{hang: hung, started, text: "Slow answer."}]);
    const agent = agentWith([plainTool]);
    const {harness} = await openHarness({agent, mock});
    const conversation = await harness.createConversation({
      agent,
      userId: new mongoose.Types.ObjectId(),
    });
    const turn = await conversation.submit({content: "Go", requestId: "r1"});
    await started.promise;

    const attempt = conversation.reset({note: "TOO-EARLY", requestId: "reset-busy"});
    await expect(attempt).rejects.toBeInstanceOf(HarnessConversationBusyError);
    await expect(
      conversation.reset({note: "TOO-EARLY", requestId: "reset-busy"})
    ).rejects.toMatchObject({code: "harness-conversation-busy"});

    expect(await boundaries(conversation.id)).toHaveLength(0);
    expect(await resetEvents(conversation.id)).toHaveLength(0);
    hung.release();
    await harness.waitForTask(turn._id, {timeout: {seconds: 20}});
  });

  it("reset() twice with the same requestId yields one boundary and one event", async () => {
    const mock = scriptedModel([{text: "Fresh context answer."}]);
    const agent = agentWith([plainTool]);
    const {harness} = await openHarness({agent, mock});
    const conversation = await harness.createConversation({
      agent,
      userId: new mongoose.Types.ObjectId(),
    });
    await seedHistory(conversation.id);

    const first = await conversation.reset({note: "HOST-NOTE", requestId: "reset-1"});
    const second = await conversation.reset({note: "HOST-NOTE", requestId: "reset-1"});

    expect(String(second._id)).toBe(String(first._id));
    expect(await boundaries(conversation.id)).toHaveLength(1);
    expect(await resetEvents(conversation.id)).toHaveLength(1);
    await waitForTurns({count: 1});
    expect(mock.calls).toHaveLength(1);
  });

  it("rejects an empty note or requestId", async () => {
    const mock = scriptedModel([]);
    const agent = agentWith([plainTool]);
    const {harness} = await openHarness({agent, mock});
    const conversation = await harness.createConversation({
      agent,
      userId: new mongoose.Types.ObjectId(),
    });
    await seedHistory(conversation.id);

    await expect(conversation.reset({note: " ", requestId: "reset-1"})).rejects.toThrow(
      harnessErrorMatching("invalidRequest", /note/)
    );
    await expect(conversation.reset({note: "N", requestId: ""})).rejects.toThrow(
      harnessErrorMatching("invalidRequest", /requestId/)
    );
    expect(await boundaries(conversation.id)).toHaveLength(0);
  });

  it("after a crash past the boundary commit keeps one boundary and runs the continue once", async () => {
    const mock = scriptedModel([
      {toolCalls: [{id: "c1", name: "handoff_a"}]},
      {text: "Fresh context answer."},
    ]);
    const agent = agentWith([handoffTool({name: "handoff_a", note: "NOTE-A", result: "RESULT-A"})]);
    let hasDied = false;
    const first = await openHarness({
      agent,
      // The first commit after the boundary is durable: the process dies right there.
      beforeCommitEnd: async ({die}) => {
        if (hasDied) {
          return;
        }
        if ((await MessageModel.countDocuments({"parts.type": "boundary"})) === 0) {
          return;
        }
        hasDied = true;
        die();
        throw new Error("process died after the boundary commit");
      },
      mock,
      ownerId: "process-1",
    });
    const conversation = await first.harness.createConversation({
      agent,
      userId: new mongoose.Types.ObjectId(),
    });
    await conversation.submit({content: "FIRSTQUESTION", requestId: "r1"});
    for (let i = 0; i < 500 && !hasDied; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(hasDied).toBe(true);

    await openHarness({agent, mock, ownerId: "process-2"});
    await lapseLeasesOf("process-1");
    await waitForTurns({count: 2});

    expect(await boundaries(conversation.id)).toHaveLength(1);
    expect(await resetEvents(conversation.id)).toHaveLength(1);
    const continues = (await userTexts(conversation.id)).filter((text) =>
      text.includes("Continue.")
    );
    expect(continues).toHaveLength(1);
    expect(await turnTasks()).toHaveLength(2);
    expect(mock.calls).toHaveLength(2);
  }, 30_000);
});
