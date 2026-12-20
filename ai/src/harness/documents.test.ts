import {afterEach, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout} from "bun:test";
import {z} from "@terreno/api";
import type {LanguageModel} from "ai";
import mongoose from "mongoose";
import {createLocalObservabilityPlugin} from "../observability/local/localPlugin";
import {registerObsSpan} from "../observability/local/models/obsSpan";
import {registerObsTrace} from "../observability/local/models/obsTrace";
import {withGenerateStreaming} from "../tests/generateStream";
import type {HarnessAgentDefinition, HarnessToolDefinition} from "../types/harness";
import type {ObsSpanModel, ObsTraceModel} from "../types/observability";
import {defineTool} from "./defineTool";
import {defineDoc} from "./documents";
import {defineExtension, section} from "./extensions";
import {AGENT_TURN_TASK_NAME, defineAgent, defineTask, Harness, InProcessRunner} from "./harness";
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

const NotesDoc = defineDoc<Notes>({
  fork: "current",
  history: "latest",
  initial: () => ({text: "empty"}),
  kind: "test.notes",
  schema: z.object({text: z.string()}),
  scope: "conversation",
  version: 1,
});

const TaskNotesDoc = defineDoc<Notes>({
  fork: "fresh",
  history: "latest",
  initial: () => ({text: "task-empty"}),
  kind: "test.taskNotes",
  schema: z.object({text: z.string()}),
  scope: "task",
  version: 1,
});

/** Never listed in a registry. */
const UnregisteredDoc = defineDoc<Notes>({
  fork: "current",
  history: "latest",
  initial: () => ({text: "nope"}),
  kind: "test.unregistered",
  schema: z.object({text: z.string()}),
  scope: "conversation",
  version: 1,
});

interface Step {
  text?: string;
  toolCalls?: Array<{id: string; name: string}>;
}

interface Call {
  prompt: Array<{content: unknown; role: string}>;
}

const scriptedModel = (steps: Step[]) => {
  const calls: Call[] = [];
  const doGenerate = async (options: Call) => {
    calls.push(options);
    const step = steps.shift();
    if (!step) {
      throw new Error("script exhausted");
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

const openHarnesses: Harness[] = [];

const openHarness = async ({
  agent,
  mock,
  registry,
  testHooks,
}: {
  agent?: HarnessAgentDefinition;
  mock?: Mock;
  registry: unknown[];
  testHooks?: Parameters<typeof Harness.open>[0]["testHooks"];
}): Promise<Harness> => {
  const harness = await Harness.open({
    models: mock ? () => mock.model as unknown as LanguageModel : undefined,
    registry: [...(agent ? [agent] : []), ...registry] as never,
    runner: new InProcessRunner({pollInterval: {milliseconds: 20}}),
    testHooks,
  });
  openHarnesses.push(harness);
  await harness.start();
  return harness;
};

const toolSettingNotes = ({
  name,
  text,
  throwAfter,
}: {
  name: string;
  text: string;
  throwAfter?: boolean;
}): HarnessToolDefinition<Record<string, never>, unknown> =>
  defineTool({
    description: `Set the notes to ${text}`,
    execute: async (_args, api) => {
      const notes = (api as unknown as {doc: typeof docApi}).doc(NotesDoc, api.conversationId);
      notes.set({text});
      if (throwAfter) {
        throw new Error("tool blew up after set");
      }
      return "tool-done";
    },
    name,
    parameters: z.object({}),
  }) as HarnessToolDefinition<Record<string, never>, unknown>;

// Shape of `api.doc(...)` only, to type the tool helper above.
declare const docApi: <T>(
  definition: unknown,
  scopeId: string
) => {get: () => T; set: (value: T) => void; update: (fn: (value: T) => T) => void};

const notesSection = defineExtension({
  name: "notesSection",
  sections: [
    section("notes", async (_input, api) => {
      const value = await (
        api as unknown as {
          readDoc: (definition: unknown, scopeId: string) => Promise<Notes> | Notes;
        }
      ).readDoc(NotesDoc, api.conversationId);
      return `NOTES:${value.text}`;
    }),
  ],
});

const agentWith = ({
  extensions = [],
  tools = [],
}: {
  extensions?: unknown[];
  tools?: unknown[];
}): HarnessAgentDefinition =>
  defineAgent({
    extensions: extensions as never,
    instructions: "Work the case.",
    model: {modelId: "primary-model", provider: "mock"},
    name: "test.documents",
    tools: tools as never,
  });

const waitForTurn = async (): Promise<void> => {
  for (let i = 0; i < 1000; i++) {
    const tasks = await TaskModel.find({name: AGENT_TURN_TASK_NAME});
    if (tasks.length > 0 && tasks.every((task) => task.status === "completed")) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("timed out waiting for the turn");
};

const docEvents = async () => EventModel.find({type: "doc.updated" as never}).sort({seq: 1});

describe("defineDoc documents", () => {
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

  describe("defineDoc", () => {
    it("returns a frozen definition keeping its declared options", () => {
      expect(NotesDoc.kind).toBe("test.notes");
      expect(NotesDoc.version).toBe(1);
      expect(NotesDoc.scope).toBe("conversation");
      expect(NotesDoc.history).toBe("latest");
      expect(NotesDoc.fork).toBe("current");
      expect(NotesDoc.initial()).toEqual({text: "empty"});
      expect(Object.isFrozen(NotesDoc)).toBe(true);
    });
  });

  describe("task phases", () => {
    const writerTask = (text: string, options: {failAfterSet?: boolean; invalid?: boolean} = {}) =>
      defineTask<Record<string, never>, {step?: string}, {first: string}>({
        initial: () => ({phase: "write", state: {}}),
        name: "test.docWriter",
        phases: {
          finish: {
            run: async (_task, rt) => {
              const first = (
                (await (
                  rt as unknown as {readDoc: (d: unknown, s: string) => Promise<Notes>}
                ).readDoc(NotesDoc, "conv-1")) as Notes
              ).text;
              await rt.commit({terminal: {result: {first}, status: "completed"}});
            },
          },
          write: {
            run: async (_task, rt) => {
              await rt.commit({
                docs: async (tx: {
                  load: (
                    definition: unknown,
                    scopeId: string
                  ) => Promise<{get: () => Notes; set: (value: unknown) => void}>;
                }) => {
                  // `get` is synchronous, so the value is loaded first.
                  const notes = await tx.load(NotesDoc, "conv-1");
                  const first = notes.get().text;
                  notes.set(options.invalid ? {text: 42} : {text});
                  void first;
                },
                phase: "finish",
                state: {step: "written"},
              } as never);
            },
          },
        },
        retry: {maxAttempts: 1},
        version: 1,
      });

    it("returns initial() on the first read", async () => {
      const harness = await openHarness({registry: [NotesDoc]});
      const state = await harness.docState(NotesDoc, "conv-never-written");
      expect(state).toEqual({text: "empty"});
    });

    it("commits a doc written by a phase and reads it back through rt.readDoc and docState", async () => {
      const task = writerTask("written-by-phase");
      const harness = await openHarness({registry: [NotesDoc, task]});
      const created = await harness.createTask(task, {});
      const done = await harness.waitForTask(created._id);

      expect(done.status).toBe("completed");
      expect(done.outcome?.result).toEqual({first: "written-by-phase"});
      expect(await harness.docState(NotesDoc, "conv-1")).toEqual({text: "written-by-phase"});
      const rows = await DocModel.find({kind: "test.notes", scopeId: "conv-1"});
      expect(rows).toHaveLength(1);
      expect(rows[0]?.value).toEqual({text: "written-by-phase"});
      expect(rows[0]?.version).toBe(1);
    });

    it("emits one doc.updated event with kind, scopeId and seq", async () => {
      const task = writerTask("evented");
      const harness = await openHarness({registry: [NotesDoc, task]});
      await harness.waitForTask((await harness.createTask(task, {}))._id);

      const events = await docEvents();
      expect(events).toHaveLength(1);
      expect(events[0]?.payload).toMatchObject({kind: "test.notes", scopeId: "conv-1"});
      expect(events[0]?.payload).toEqual({
        kind: "test.notes",
        scopeId: "conv-1",
        seq: expect.any(Number),
      });
    });

    it("rejects an unregistered definition with harness-doc-not-registered and commits nothing", async () => {
      const task = defineTask<Record<string, never>, Record<string, never>, unknown>({
        initial: () => ({phase: "write", state: {}}),
        name: "test.docUnregistered",
        phases: {
          write: {
            run: async (_task, rt) => {
              await rt.commit({
                docs: async (tx: {doc: (d: unknown, s: string) => {set: (v: unknown) => void}}) => {
                  tx.doc(UnregisteredDoc, "conv-1").set({text: "x"});
                },
                state: {touched: true},
                terminal: {result: "ok", status: "completed"},
              } as never);
            },
          },
        },
        retry: {maxAttempts: 1},
        version: 1,
      });
      const harness = await openHarness({registry: [task]});
      const done = await harness.waitForTask((await harness.createTask(task, {}))._id);

      expect(done.status).toBe("failed");
      expect(JSON.stringify(done.outcome)).toContain("harness-doc-not-registered");
      expect(await DocModel.countDocuments({})).toBe(0);
      expect(await docEvents()).toHaveLength(0);
    });

    it("rolls back the doc and the task update when a later step of the commit throws", async () => {
      const task = writerTask("never-lands");
      let hasThrown = false;
      const harness = await openHarness({
        registry: [NotesDoc, task],
        testHooks: {
          beforeCommitEnd: async ({phase}) => {
            if (phase === "write" && !hasThrown) {
              hasThrown = true;
              throw new Error("commit tail failed");
            }
          },
        },
      });
      const created = await harness.createTask(task, {});
      for (let i = 0; i < 500 && !hasThrown; i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(hasThrown).toBe(true);

      // A commit that fails leaves the task at its checkpoint until its lease expires.
      const row = await TaskModel.findExactlyOne({_id: created._id});
      expect(row.phase).toBe("write");
      expect(row.state).toEqual({});
      expect(await DocModel.countDocuments({})).toBe(0);
      expect(await docEvents()).toHaveLength(0);
    });

    it("rejects a schema-invalid set, naming the zod issues, and commits nothing", async () => {
      const task = writerTask("ignored", {invalid: true});
      const harness = await openHarness({registry: [NotesDoc, task]});
      const done = await harness.waitForTask((await harness.createTask(task, {}))._id);

      expect(done.status).toBe("failed");
      expect(JSON.stringify(done.outcome)).toMatch(/text/);
      expect(done.phase).toBe("write");
      expect(await DocModel.countDocuments({})).toBe(0);
    });

    it("keys a task-scoped doc by the task id", async () => {
      const task = defineTask<Record<string, never>, Record<string, never>, {read: string}>({
        initial: () => ({phase: "write", state: {}}),
        name: "test.docTaskScope",
        phases: {
          read: {
            run: async (task, rt) => {
              const value = await (
                rt as unknown as {readDoc: (d: unknown, s: string) => Promise<Notes>}
              ).readDoc(TaskNotesDoc, task.id);
              await rt.commit({terminal: {result: {read: value.text}, status: "completed"}});
            },
          },
          write: {
            run: async (task, rt) => {
              await rt.commit({
                docs: async (tx: {doc: (d: unknown, s: string) => {set: (v: Notes) => void}}) => {
                  tx.doc(TaskNotesDoc, task.id).set({text: "mine"});
                },
                phase: "read",
              } as never);
            },
          },
        },
        version: 1,
      });
      const harness = await openHarness({registry: [TaskNotesDoc, task]});
      const created = await harness.createTask(task, {});
      const done = await harness.waitForTask(created._id);

      expect(done.outcome?.result).toEqual({read: "mine"});
      const rows = await DocModel.find({kind: "test.taskNotes"});
      expect(rows).toHaveLength(1);
      expect(rows[0]?.scopeId).toBe(String(created._id));
      expect(await harness.docState(TaskNotesDoc, "some-other-task")).toEqual({
        text: "task-empty",
      });
    });
  });

  describe("tools", () => {
    it("lands a tool's doc write with its tool-result message and emits one doc.updated", async () => {
      const mock = scriptedModel([
        {toolCalls: [{id: "c1", name: "set_notes"}]},
        {text: "All done."},
      ]);
      const agent = agentWith({tools: [toolSettingNotes({name: "set_notes", text: "from-tool"})]});
      const harness = await openHarness({agent, mock, registry: [NotesDoc]});
      const conversation = await harness.createConversation({
        agent,
        userId: new mongoose.Types.ObjectId(),
      });
      await conversation.submit({content: "go", requestId: "r1"});
      await waitForTurn();

      expect(await harness.docState(NotesDoc, conversation.id)).toEqual({text: "from-tool"});
      const toolRows = await MessageModel.find({conversationId: conversation.id, role: "tool"});
      expect(JSON.stringify(toolRows.map((row) => row.parts))).toContain("tool-done");
      const events = await docEvents();
      expect(events).toHaveLength(1);
      expect(events[0]?.payload).toMatchObject({kind: "test.notes", scopeId: conversation.id});
      // Conversation-scoped docs are stamped with the message seq at commit: the tool result is seq 3.
      const row = await DocModel.findOne({kind: "test.notes", scopeId: conversation.id});
      expect(row?.seq).toBe(toolRows[0]?.seq);
    });

    it("leaves the doc unchanged when the tool throws after set", async () => {
      const mock = scriptedModel([
        {toolCalls: [{id: "c1", name: "set_then_throw"}]},
        {text: "Recovered."},
      ]);
      const agent = agentWith({
        tools: [toolSettingNotes({name: "set_then_throw", text: "staged", throwAfter: true})],
      });
      const harness = await openHarness({agent, mock, registry: [NotesDoc]});
      const conversation = await harness.createConversation({
        agent,
        userId: new mongoose.Types.ObjectId(),
      });
      await conversation.submit({content: "go", requestId: "r1"});
      await waitForTurn();

      expect(await harness.docState(NotesDoc, conversation.id)).toEqual({text: "empty"});
      expect(await DocModel.countDocuments({})).toBe(0);
      expect(await docEvents()).toHaveLength(0);
    });

    it("rejects api.doc with an unregistered definition and commits no doc", async () => {
      const mock = scriptedModel([
        {toolCalls: [{id: "c1", name: "bad_doc"}]},
        {text: "Recovered."},
      ]);
      const bad = defineTool({
        description: "Writes an unregistered doc",
        execute: async (_args, api) => {
          (api as unknown as {doc: typeof docApi}).doc<Notes>(UnregisteredDoc, api.conversationId);
          return "unreachable";
        },
        name: "bad_doc",
        parameters: z.object({}),
      });
      const agent = agentWith({tools: [bad]});
      const harness = await openHarness({agent, mock, registry: [NotesDoc]});
      const conversation = await harness.createConversation({
        agent,
        userId: new mongoose.Types.ObjectId(),
      });
      await conversation.submit({content: "go", requestId: "r1"});
      await waitForTurn();

      const toolRows = await MessageModel.find({conversationId: conversation.id, role: "tool"});
      expect(JSON.stringify(toolRows.map((row) => row.parts))).toContain(
        "harness-doc-not-registered"
      );
      expect(await DocModel.countDocuments({})).toBe(0);
    });
  });

  describe("sections", () => {
    it("reads the latest document value on each model request", async () => {
      const mock = scriptedModel([
        {toolCalls: [{id: "c1", name: "set_notes"}]},
        {text: "All done."},
      ]);
      const agent = agentWith({
        extensions: [notesSection],
        tools: [toolSettingNotes({name: "set_notes", text: "v1"})],
      });
      const harness = await openHarness({agent, mock, registry: [NotesDoc, notesSection]});
      const conversation = await harness.createConversation({
        agent,
        userId: new mongoose.Types.ObjectId(),
      });
      await conversation.submit({content: "go", requestId: "r1"});
      await waitForTurn();

      expect(mock.calls).toHaveLength(2);
      expect(promptText(mock.calls[0])).toContain("NOTES:empty");
      expect(promptText(mock.calls[1])).toContain("NOTES:v1");
      expect(promptText(mock.calls[1])).not.toContain("NOTES:empty");
    });
  });
});

interface HistoryRow {
  seq: number;
  value: Notes;
}

const RewindableDoc = defineDoc<Notes>({
  fork: "asOf",
  history: "rewindable",
  initial: () => ({text: "empty"}),
  kind: "test.rewindable",
  schema: z.object({text: z.string()}),
  scope: "conversation",
  version: 1,
});

interface RewindApi {
  docHistory: (
    definition: unknown,
    scopeId: string,
    options: {limit: number}
  ) => Promise<HistoryRow[]>;
  docState: (definition: unknown, scopeId: string) => Promise<Notes>;
  rewindDoc: (
    definition: unknown,
    scopeId: string,
    options: {reason: string; toSeq: number; userId: string}
  ) => Promise<unknown>;
}

const rewindTool = (
  name: string,
  text: string
): HarnessToolDefinition<Record<string, never>, unknown> =>
  defineTool({
    description: `Set the rewindable notes to ${text}`,
    execute: async (_args, api) => {
      (api as unknown as {doc: typeof docApi}).doc<Notes>(RewindableDoc, api.conversationId).set({
        text,
      });
      return `done-${text}`;
    },
    name,
    parameters: z.object({}),
  }) as HarnessToolDefinition<Record<string, never>, unknown>;

const waitForTurns = async (count: number): Promise<void> => {
  for (let i = 0; i < 1000; i++) {
    const tasks = await TaskModel.find({name: AGENT_TURN_TASK_NAME});
    if (tasks.length >= count && tasks.every((task) => task.status === "completed")) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("timed out waiting for the turns");
};

describe("rewindable document history", () => {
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

  /** Three turns, each writing one value; returns the seq of each write's tool result. */
  const writeThree = async (): Promise<{
    conversationId: string;
    harness: Harness;
    seqs: number[];
  }> => {
    const mock = scriptedModel([
      {toolCalls: [{id: "c1", name: "set_a"}]},
      {text: "one"},
      {toolCalls: [{id: "c2", name: "set_b"}]},
      {text: "two"},
      {toolCalls: [{id: "c3", name: "set_c"}]},
      {text: "three"},
    ]);
    const agent = agentWith({
      tools: [rewindTool("set_a", "A"), rewindTool("set_b", "B"), rewindTool("set_c", "C")],
    });
    const harness = await openHarness({agent, mock, registry: [RewindableDoc]});
    const conversation = await harness.createConversation({
      agent,
      userId: new mongoose.Types.ObjectId(),
    });
    for (let turn = 1; turn <= 3; turn++) {
      await conversation.submit({content: `go ${turn}`, requestId: `r${turn}`});
      await waitForTurns(turn);
    }
    const toolRows = await MessageModel.find({conversationId: conversation.id, role: "tool"}).sort({
      seq: 1,
    });
    return {conversationId: conversation.id, harness, seqs: toolRows.map((row) => row.seq)};
  };

  const api = (harness: Harness): RewindApi => harness as unknown as RewindApi;

  it("records a version per write, stamped with the message seq at commit", async () => {
    const {conversationId, harness, seqs} = await writeThree();
    expect(seqs).toHaveLength(3);

    const history = await api(harness).docHistory(RewindableDoc, conversationId, {limit: 10});
    const sorted = [...history].sort((a, b) => a.seq - b.seq);
    expect(sorted.map((row) => row.value)).toEqual([{text: "A"}, {text: "B"}, {text: "C"}]);
    expect(sorted.map((row) => row.seq)).toEqual(seqs);
  });

  it("limits docHistory", async () => {
    const {conversationId, harness} = await writeThree();
    const history = await api(harness).docHistory(RewindableDoc, conversationId, {limit: 2});
    expect(history).toHaveLength(2);
  });

  it("rewinds to the latest version at or before toSeq and records a new version", async () => {
    const {conversationId, harness, seqs} = await writeThree();
    const userId = String(new mongoose.Types.ObjectId());

    // Between the second and third write.
    await api(harness).rewindDoc(RewindableDoc, conversationId, {
      reason: "bad edit",
      toSeq: (seqs[1] as number) + 1,
      userId,
    });

    expect(await harness.docState(RewindableDoc, conversationId)).toEqual({text: "B"});
    const history = await api(harness).docHistory(RewindableDoc, conversationId, {limit: 10});
    expect(history).toHaveLength(4);
  });

  it("rewinds to initial() when toSeq is before the first write", async () => {
    const {conversationId, harness, seqs} = await writeThree();
    await api(harness).rewindDoc(RewindableDoc, conversationId, {
      reason: "start over",
      toSeq: (seqs[0] as number) - 1,
      userId: String(new mongoose.Types.ObjectId()),
    });

    expect(await harness.docState(RewindableDoc, conversationId)).toEqual({text: "empty"});
    const history = await api(harness).docHistory(RewindableDoc, conversationId, {limit: 10});
    expect(history).toHaveLength(4);
  });

  it("records a doc.rewind CHAIN span with toSeq, reason and decidedBy", async () => {
    const {conversationId, harness, seqs} = await writeThree();
    const userId = String(new mongoose.Types.ObjectId());
    const toSeq = (seqs[1] as number) + 1;
    await api(harness).rewindDoc(RewindableDoc, conversationId, {
      reason: "bad edit",
      toSeq,
      userId,
    });

    const span = await SpanModel.findExactlyOne({kind: "CHAIN", name: "doc.rewind"});
    const fields = {
      ...JSON.parse(JSON.stringify(span.input ?? {})),
      ...JSON.parse(JSON.stringify(span.output ?? {})),
    };
    expect(fields).toMatchObject({decidedBy: userId, reason: "bad edit", toSeq});
  });

  it("throws harness-doc-not-rewindable for a history: latest doc and changes nothing", async () => {
    const mock = scriptedModel([{toolCalls: [{id: "c1", name: "set_notes"}]}, {text: "All done."}]);
    const agent = agentWith({tools: [toolSettingNotes({name: "set_notes", text: "kept"})]});
    const harness = await openHarness({agent, mock, registry: [NotesDoc]});
    const conversation = await harness.createConversation({
      agent,
      userId: new mongoose.Types.ObjectId(),
    });
    await conversation.submit({content: "go", requestId: "r1"});
    await waitForTurn();

    let thrown: unknown;
    try {
      await api(harness).rewindDoc(NotesDoc, conversation.id, {
        reason: "nope",
        toSeq: 1,
        userId: String(new mongoose.Types.ObjectId()),
      });
    } catch (error) {
      thrown = error;
    }
    expect(JSON.stringify(thrown) + String(thrown)).toContain("harness-doc-not-rewindable");
    expect(await harness.docState(NotesDoc, conversation.id)).toEqual({text: "kept"});
    expect(await SpanModel.countDocuments({name: "doc.rewind"})).toBe(0);
  });
  describe("task scope", () => {
    const TaskRewindableDoc = defineDoc<Notes>({
      fork: "fresh",
      history: "rewindable",
      initial: () => ({text: "task-empty"}),
      kind: "test.taskRewindable",
      schema: z.object({text: z.string()}),
      scope: "task",
      version: 1,
    });

    const writeTask = defineTask<Record<string, never>, Record<string, never>, unknown>({
      initial: () => ({phase: "one", state: {}}),
      name: "test.docTaskRewindable",
      phases: {
        done: {
          run: async (_task, rt) => {
            // The terminal commit carries no doc write, so every version has its own step.
            await rt.commit({terminal: {result: {}, status: "completed"}});
          },
        },
        one: {
          run: async (task, rt) => {
            await rt.commit({
              docs: async (tx: {doc: (d: unknown, s: string) => {set: (v: Notes) => void}}) => {
                tx.doc(TaskRewindableDoc, task.id).set({text: "A"});
              },
              phase: "two",
            } as never);
          },
        },
        three: {
          run: async (task, rt) => {
            await rt.commit({
              docs: async (tx: {doc: (d: unknown, s: string) => {set: (v: Notes) => void}}) => {
                tx.doc(TaskRewindableDoc, task.id).set({text: "C"});
              },
              phase: "done",
            } as never);
          },
        },
        two: {
          run: async (task, rt) => {
            await rt.commit({
              docs: async (tx: {doc: (d: unknown, s: string) => {set: (v: Notes) => void}}) => {
                tx.doc(TaskRewindableDoc, task.id).set({text: "B"});
              },
              phase: "three",
            } as never);
          },
        },
      },
      version: 1,
    });

    const runWriter = async (): Promise<{
      finalStep: number;
      harness: Harness;
      sorted: HistoryRow[];
      taskId: string;
    }> => {
      const harness = await openHarness({registry: [TaskRewindableDoc, writeTask]});
      const created = await harness.createTask(writeTask, {});
      const done = await harness.waitForTask(created._id);
      expect(done.status).toBe("completed");
      const taskId = String(created._id);
      const history = await api(harness).docHistory(TaskRewindableDoc, taskId, {limit: 10});
      const sorted = [...history].sort((a, b) => a.seq - b.seq);
      const row = await TaskModel.findById(created._id);
      return {finalStep: (row?.step as number) ?? 0, harness, sorted, taskId};
    };

    it("records a version per phase write with seq taken from the task step", async () => {
      const {finalStep, sorted} = await runWriter();
      expect(sorted.map((row) => row.value)).toEqual([{text: "A"}, {text: "B"}, {text: "C"}]);
      const seqs = sorted.map((row) => row.seq);
      expect(new Set(seqs).size).toBe(3);
      expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
      for (const seq of seqs) {
        expect(seq).toBeLessThanOrEqual(finalStep);
      }
    });

    it("rewinds a task-scoped doc to the version at toSeq and records a new version", async () => {
      const {harness, sorted, taskId} = await runWriter();
      await api(harness).rewindDoc(TaskRewindableDoc, taskId, {
        reason: "undo C",
        toSeq: (sorted[1] as HistoryRow).seq,
        userId: String(new mongoose.Types.ObjectId()),
      });

      expect(await harness.docState(TaskRewindableDoc, taskId)).toEqual({text: "B"});
      const history = await api(harness).docHistory(TaskRewindableDoc, taskId, {limit: 10});
      expect(history).toHaveLength(4);
      expect(history.filter((row) => row.value.text === "B")).toHaveLength(2);
    });

    it("rewinds a task-scoped doc to initial() before the first write", async () => {
      const {harness, sorted, taskId} = await runWriter();
      await api(harness).rewindDoc(TaskRewindableDoc, taskId, {
        reason: "start over",
        toSeq: (sorted[0] as HistoryRow).seq - 1,
        userId: String(new mongoose.Types.ObjectId()),
      });
      expect(await harness.docState(TaskRewindableDoc, taskId)).toEqual({text: "task-empty"});
    });
  });
});

describe("document write fence", () => {
  interface Counter {
    count: number;
  }

  const CounterDoc = defineDoc<Counter>({
    fork: "current",
    history: "latest",
    initial: () => ({count: 0}),
    kind: "test.counter",
    schema: z.object({count: z.number()}),
    scope: "conversation",
    version: 1,
  });

  const TaskStampDoc = defineDoc<Notes>({
    fork: "fresh",
    history: "rewindable",
    initial: () => ({text: "none"}),
    kind: "test.taskStamp",
    schema: z.object({text: z.string()}),
    scope: "task",
    version: 1,
  });

  /** Resolves once `parties` callers arrived, or after a safety timeout. */
  const meeting = (parties: number): (() => Promise<void>) => {
    let arrived = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    return async () => {
      arrived++;
      if (arrived >= parties) {
        release();
      }
      await Promise.race([gate, new Promise((resolve) => setTimeout(resolve, 3000))]);
    };
  };

  type LoadingApi = {
    conversationId: string;
    loadDoc: (
      definition: unknown,
      scopeId: string
    ) => Promise<{get: () => Counter; update: (fn: (value: Counter) => Counter) => void}>;
  };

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

  it("never loses a write when two tools of one step update the same document", async () => {
    const meet = meeting(2);
    const incrementTool = (name: string) =>
      defineTool({
        description: "Add one to the counter",
        execute: async (_args, api) => {
          const counter = await (api as unknown as LoadingApi).loadDoc(
            CounterDoc,
            api.conversationId
          );
          // Both tools read the counter before either one commits.
          await meet();
          counter.update((value) => ({count: value.count + 1}));
          return "incremented";
        },
        name,
        parameters: z.object({}),
      }) as HarnessToolDefinition<Record<string, never>, unknown>;
    const mock = scriptedModel([
      {
        toolCalls: [
          {id: "c1", name: "inc_a"},
          {id: "c2", name: "inc_b"},
        ],
      },
      {text: "Done."},
    ]);
    const agent = agentWith({tools: [incrementTool("inc_a"), incrementTool("inc_b")]});
    const harness = await openHarness({agent, mock, registry: [CounterDoc]});
    const conversation = await harness.createConversation({
      agent,
      userId: new mongoose.Types.ObjectId(),
    });
    await conversation.submit({content: "go", requestId: "r1"});
    await waitForTurn();

    const toolRows = await MessageModel.find({conversationId: conversation.id, role: "tool"});
    const parts = toolRows.flatMap((row) => row.parts as Array<{isError: boolean; output: string}>);
    const failed = parts.filter((part) => part.isError);
    const succeeded = parts.filter((part) => !part.isError);
    expect(parts).toHaveLength(2);
    // The write that lost the race is reported, not dropped: the counter equals the
    // number of increments the model was told succeeded.
    expect(failed).toHaveLength(1);
    expect(String(failed[0]?.output)).toContain("harness-doc-conflict");
    expect(await harness.docState(CounterDoc, conversation.id)).toEqual({
      count: succeeded.length,
    });
  });

  it("runs a phase's docs callback again when its document changed before the commit", async () => {
    const meet = meeting(2);
    const callbackRuns: string[] = [];
    const incrementTask = defineTask<{who: string}, Record<string, never>, unknown>({
      initial: () => ({phase: "bump", state: {}}),
      name: "test.docIncrement",
      phases: {
        bump: {
          run: async (task, rt) => {
            let isFirstRun = true;
            await rt.commit({
              docs: async (tx: {
                load: (
                  definition: unknown,
                  scopeId: string
                ) => Promise<{get: () => Counter; update: (fn: (v: Counter) => Counter) => void}>;
              }) => {
                callbackRuns.push(task.input.who);
                const counter = await tx.load(CounterDoc, "shared");
                if (isFirstRun) {
                  isFirstRun = false;
                  // Both tasks have read 0 before either commits.
                  await meet();
                }
                counter.update((value) => ({count: value.count + 1}));
              },
              terminal: {result: {}, status: "completed"},
            } as never);
          },
        },
      },
      retry: {maxAttempts: 1},
      version: 1,
    });
    const harness = await openHarness({registry: [CounterDoc, incrementTask]});
    const [first, second] = await Promise.all([
      harness.createTask(incrementTask, {who: "a"}),
      harness.createTask(incrementTask, {who: "b"}),
    ]);
    const done = await Promise.all([
      harness.waitForTask(first._id),
      harness.waitForTask(second._id),
    ]);

    expect(done.map((task) => task.status)).toEqual(["completed", "completed"]);
    expect(await harness.docState(CounterDoc, "shared")).toEqual({count: 2});
    // The loser's callback ran a second time against the committed value.
    expect(callbackRuns).toHaveLength(3);
  });

  it("keeps values a tool staged out of the trace", async () => {
    const marker = "SECRET-DOC-MARKER-7f3a";
    const writeSecret = defineTool({
      description: "Store a note",
      execute: async (_args, api) => {
        (api as unknown as {doc: (d: unknown, s: string) => {set: (v: Notes) => void}})
          .doc(NotesDoc, api.conversationId)
          .set({text: marker});
        return "stored";
      },
      name: "write_secret",
      parameters: z.object({}),
    }) as HarnessToolDefinition<Record<string, never>, unknown>;
    const mock = scriptedModel([{toolCalls: [{id: "c1", name: "write_secret"}]}, {text: "Done."}]);
    const agent = agentWith({tools: [writeSecret]});
    const harness = await openHarness({agent, mock, registry: [NotesDoc]});
    const conversation = await harness.createConversation({
      agent,
      userId: new mongoose.Types.ObjectId(),
    });
    await conversation.submit({content: "go", requestId: "r1"});
    await waitForTurn();

    expect(await harness.docState(NotesDoc, conversation.id)).toEqual({text: marker});
    const observed = JSON.stringify([
      ...(await SpanModel.find({}).lean()),
      ...(await TraceModel.find({}).lean()),
    ]);
    expect(observed).not.toContain(marker);
    expect(observed).toContain("stored");
  });

  it("stamps a tool's task-scoped document on that task's step, not on a message seq", async () => {
    const writeStamp = defineTool({
      description: "Write the task document",
      execute: async (_args, api) => {
        (api as unknown as {doc: (d: unknown, s: string) => {set: (v: Notes) => void}})
          .doc(TaskStampDoc, api.taskId)
          .set({text: "by-tool"});
        return "stamped";
      },
      name: "write_stamp",
      parameters: z.object({}),
    }) as HarnessToolDefinition<Record<string, never>, unknown>;
    const mock = scriptedModel([{toolCalls: [{id: "c1", name: "write_stamp"}]}, {text: "Done."}]);
    const agent = agentWith({tools: [writeStamp]});
    const harness = await openHarness({agent, mock, registry: [TaskStampDoc]});
    const conversation = await harness.createConversation({
      agent,
      userId: new mongoose.Types.ObjectId(),
    });
    // Push the transcript seq far from any task step.
    await ConversationModel.updateOne({_id: conversation.id}, {$set: {seq: 500}});
    await conversation.submit({content: "go", requestId: "r1"});
    await waitForTurn();

    const toolTask = await TaskModel.findOne({name: "terreno.agent.tool"}).lean();
    const taskId = String(toolTask?._id);
    const history = await (
      harness as unknown as {
        docHistory: (d: unknown, s: string, o: {limit: number}) => Promise<HistoryRow[]>;
      }
    ).docHistory(TaskStampDoc, taskId, {limit: 5});
    expect(history).toHaveLength(1);
    expect(history[0]?.seq).toBe(toolTask?.step ?? 0);
    expect(history[0]?.seq).toBeLessThan(500);
  });
});
