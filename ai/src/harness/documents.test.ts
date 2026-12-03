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
  fork: "asOf",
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
  fork: "asOf",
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
      expect(NotesDoc.fork).toBe("asOf");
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
