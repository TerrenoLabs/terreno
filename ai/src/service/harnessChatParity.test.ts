import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  setDefaultTimeout,
  setSystemTime,
  spyOn,
} from "bun:test";
import {logger, SyncApp, TerrenoApp, z} from "@terreno/api";
import {APICallError, jsonSchema, type LanguageModel, type Tool, tool} from "ai";
import type express from "express";
import mongoose from "mongoose";

import {defineAgent, Harness, InProcessRunner} from "../harness/harness";
import {registerHarnessConversation} from "../harness/models/harnessConversation";
import {registerHarnessMessage} from "../harness/models/harnessMessage";
import {registerHarnessTask} from "../harness/models/harnessTask";
import {AIRequest} from "../models/aiRequest";
import {GptHistory} from "../models/gptHistory";
import {GptRequestClaim} from "../models/gptRequestClaim";
import {Project} from "../models/project";
import {createLocalObservabilityPlugin} from "../observability/local/localPlugin";
import {registerObsSpan} from "../observability/local/models/obsSpan";
import {registerObsTrace} from "../observability/local/models/obsTrace";
import {ObservabilityApp} from "../observability/observabilityApp";
import {resetObservabilityApp} from "../observability/observabilityAppRegistry";
import {addGptRoutes} from "../routes/gpt";
import {addGptHistoryRoutes} from "../routes/gptHistories";
import {
  type Agent,
  buildApp as buildLegacyApp,
  createScriptedModel,
  modelCall,
  PLAN_ASK_CALL,
  type ScriptedModel,
  systemPromptOf,
  TEAM_ANSWER,
  textStep,
  textThenFailureStep,
  toolCallStep,
  toolNamesOf,
} from "../tests/chatHarness";
import {
  authAsUser,
  ensureTestUsers,
  historyRouterOptions,
  terrenoUserModel,
} from "../tests/helpers";
import type {GptRouteOptions} from "../types";
import {AIService} from "./aiService";
import {DEMO_RESPONSE} from "./chatTurn";
import {projectGptHistory} from "./gptProjection";
import {toHarnessTools} from "./harnessChatTools";
import {TERRENO_UI_BLOCKS_SYSTEM_PROMPT} from "./prompts";

setDefaultTimeout(30_000);

const MODEL_REF = {modelId: "scripted-model", provider: "mock-provider"};
const LEASE_MS = 300;
const LONG_LEASE_MS = 5000;
const HEARTBEAT_MS = 50;
const HOUR_MS = 3_600_000;
const API_KEY = "k1-secret-key-value";
/** What the request log stores for a sensitive call's prompt and response. */
const SENSITIVE_PLACEHOLDER = "[sensitive]";
const OTHER_API_KEY = "k2-secret-key-value";

const VALID_BLOCKS = `v: 1
blocks:
  - type: heading
    text: Hello
`;

const UNKNOWN_CALLBACK = `v: 1
blocks:
  - type: actions
    id: row
    elements:
      - type: button
        id: run_btn
        text: Export
        action:
          kind: callback
          name: export_csv
`;

interface Frame {
  data: Record<string, unknown>;
}

interface Streamed {
  body: string;
  frames: Frame[];
  status: number;
}

const parseFrames = (body: string): Frame[] =>
  body
    .split("\n\n")
    .filter((block) => block.includes("data: "))
    .map((block) => {
      const data = block.split("\n").find((line) => line.startsWith("data: "));
      return {data: JSON.parse((data as string).slice("data: ".length)) as Record<string, unknown>};
    });

const collect = (
  res: {on: (event: string, handler: (chunk: Buffer) => void) => void},
  callback: (error: Error | null, body: string) => void
): void => {
  let body = "";
  res.on("data", (chunk: Buffer) => {
    body += chunk.toString();
  });
  res.on("end", () => callback(null, body));
};

const post = async (
  agent: Agent,
  body: Record<string, unknown>,
  headers: Record<string, string> = {}
): Promise<Streamed> => {
  let request = agent.post("/gpt/prompt");
  for (const [name, value] of Object.entries(headers)) {
    request = request.set(name, value);
  }
  const res = await request
    .send(body)
    .buffer(true)
    .parse(collect as never);
  const text = res.body as string;
  const isStream = String(res.headers["content-type"]).includes("text/event-stream");
  return {body: text, frames: isStream ? parseFrames(text) : [], status: res.status};
};

/** Frame kinds without `started`, which only the harness engine is required to send. */
const kindsOf = (streamed: Streamed): string[] =>
  streamed.frames
    .map((frame) => Object.keys(frame.data).find((key) => key !== "historyId") ?? "")
    .filter((kind) => kind !== "started");

const frameWith = (streamed: Streamed, key: string): Record<string, unknown> => {
  const found = streamed.frames.find((frame) => key in frame.data);
  if (!found) {
    expect.unreachable(`No ${key} frame in ${streamed.body}`);
  }
  return found.data;
};

const historyIdOf = (streamed: Streamed): string => {
  const found = streamed.frames.find((frame) => typeof frame.data.historyId === "string");
  if (!found) {
    expect.unreachable(`No historyId in ${streamed.body}`);
  }
  return found.data.historyId as string;
};

interface ProjectedRow {
  status?: string;
  text?: string;
  traceId?: string;
  type: string;
}

const rowsOfHistory = async (historyId: string): Promise<ProjectedRow[]> => {
  const history = await GptHistory.findById(historyId).lean();
  return ((history?.prompts ?? []) as unknown as ProjectedRow[]).map((row) => row);
};

/** The projected fields both engines must agree on; ids and timestamps are engine specific. */
const comparableRows = (rows: ProjectedRow[]): Omit<ProjectedRow, "traceId">[] =>
  rows.map(({status, text, type}) => ({status, text, type}));

const CHAT_AGENT = defineAgent({
  context: {compactionModel: MODEL_REF},
  instructions: "You are a helpful chat agent.",
  model: MODEL_REF,
  name: "terreno.gpt.chat",
});

interface ProcessHandle {
  die: () => void;
  harness: Harness;
}

const processes: ProcessHandle[] = [];

const openProcess = async ({
  model,
  ownerId = "process-1",
  leaseMs = LONG_LEASE_MS,
}: {
  model: ScriptedModel;
  ownerId?: string;
  leaseMs?: number;
}): Promise<ProcessHandle> => {
  let isDead = false;
  const harness = await Harness.open({
    commitWriters: [projectGptHistory],
    models: () => model as unknown as LanguageModel,
    registry: [CHAT_AGENT],
    runner: new InProcessRunner({
      heartbeatInterval: {milliseconds: HEARTBEAT_MS},
      leaseDuration: {milliseconds: leaseMs},
      ownerId,
      pollInterval: {milliseconds: 20},
    }),
    testHooks: {isHeartbeatSuspended: () => isDead},
  } as unknown as Parameters<typeof Harness.open>[0]);
  const handle = {
    die: () => {
      isDead = true;
    },
    harness,
  };
  processes.push(handle);
  await harness.start();
  return handle;
};

const buildHarnessApp = ({
  harness,
  model,
  withService = true,
  ...routeOptions
}: {
  harness: Harness;
  model: ScriptedModel;
  withService?: boolean;
} & Partial<GptRouteOptions>): express.Application =>
  new TerrenoApp({
    configureApp: (router, options) => {
      const chat = {
        aiService: withService
          ? new AIService({model: model as unknown as LanguageModel})
          : undefined,
        harness,
        openApiOptions: options,
        ...routeOptions,
      } as GptRouteOptions;
      addGptHistoryRoutes(router, {...historyRouterOptions(options), chat});
      addGptRoutes(router, chat);
    },
    skipListen: true,
    userModel: terrenoUserModel,
  })
    .register(new SyncApp())
    .build();

interface EngineRun {
  agent: Agent;
  model: ScriptedModel;
}

/** One app per engine, each with its own scripted model fed the same steps. */
const engines = async ({
  options = {},
  role = "notAdmin",
  steps,
}: {
  options?: Partial<GptRouteOptions>;
  role?: "admin" | "notAdmin";
  steps: () => Parameters<typeof createScriptedModel>[0]["steps"];
}): Promise<{harness: EngineRun; legacy: EngineRun}> => {
  const legacyModel = createScriptedModel({steps: steps()});
  const legacyAgent = await authAsUser(buildLegacyApp({model: legacyModel, ...options}), role);
  const harnessModel = createScriptedModel({steps: steps()});
  const {harness} = await openProcess({model: harnessModel});
  const harnessAgent = await authAsUser(
    buildHarnessApp({harness, model: harnessModel, ...options}),
    role
  );
  return {
    harness: {agent: harnessAgent, model: harnessModel},
    legacy: {agent: legacyAgent, model: legacyModel},
  };
};

const allDocumentsJson = async (): Promise<string> => {
  const db = mongoose.connection.db;
  if (!db) {
    return expect.unreachable("No database connection");
  }
  const collections = await db.listCollections().toArray();
  const chunks: string[] = [];
  for (const {name} of collections) {
    chunks.push(JSON.stringify(await db.collection(name).find({}).toArray()));
  }
  return chunks.join("\n");
};

/** A durable `{file}` frame without the replay `id` a kept file carries (checked for its shape). */
const withoutKeptId = (frame: unknown): unknown => {
  const file = (frame as {file?: Record<string, unknown>} | undefined)?.file;
  if (!file || file.id === undefined) {
    return frame;
  }
  expect(String(file.id)).toMatch(/^kept-[0-9a-f]{24}$/);
  // The durable engine also names the call whose result sent the file.
  expect(typeof file.toolCallId).toBe("string");
  const {id: _id, toolCallId: _toolCallId, ...rest} = file;
  return {...(frame as Record<string, unknown>), file: rest};
};

describe("/gpt/prompt harness engine parity with the legacy engine", () => {
  const MessageModel = registerHarnessMessage();
  const ConversationModel = registerHarnessConversation();
  const TaskModel = registerHarnessTask();
  let ownerId: string;

  const startObservability = (): void => {
    resetObservabilityApp();
    new ObservabilityApp({plugins: [createLocalObservabilityPlugin()]});
  };

  beforeAll(async () => {
    registerObsSpan();
    registerObsTrace();
    const users = await ensureTestUsers();
    ownerId = String((users[1] as unknown as {_id: mongoose.Types.ObjectId})._id);
  });

  beforeEach(async () => {
    startObservability();
    await Promise.all([
      GptHistory.collection.deleteMany({}),
      MessageModel.deleteMany({}),
      ConversationModel.deleteMany({}),
      TaskModel.deleteMany({}),
      registerObsTrace().deleteMany({}),
      registerObsSpan().deleteMany({}),
    ]);
  });

  afterEach(async () => {
    setSystemTime();
    resetObservabilityApp();
    await Promise.all(processes.splice(0).map(({harness}) => harness.stop()));
  });

  describe("host tools", () => {
    const CSV_BASE64 = Buffer.from("name,count\nwidgets,7\n").toString("base64");
    const exportTool = (seen: string[]): ReturnType<typeof tool> =>
      tool({
        description: "Export the report as a CSV file",
        execute: async (_input: unknown, {toolCallId}: {toolCallId: string}) => {
          seen.push(toolCallId);
          return {
            fileData: `data:text/csv;base64,${CSV_BASE64}`,
            filename: "report.csv",
            mimeType: "text/csv",
            rows: 1,
          };
        },
        inputSchema: z.object({}),
      } as never);
    const steps = (): Parameters<typeof createScriptedModel>[0]["steps"] => [
      toolCallStep({input: {}, toolCallId: "call_export", toolName: "exportReport"}),
      textStep("Here is the export."),
    ];

    it("sends a fileData result's {file} frame before its result, and keeps the bytes out of the result and the history", async () => {
      const legacySeen: string[] = [];
      const harnessSeen: string[] = [];
      const legacyModel = createScriptedModel({steps: steps()});
      const legacyAgent = await authAsUser(
        buildLegacyApp({model: legacyModel, tools: {exportReport: exportTool(legacySeen)}}),
        "notAdmin"
      );
      const harnessModel = createScriptedModel({steps: steps()});
      const {harness} = await openProcess({model: harnessModel});
      const harnessAgent = await authAsUser(
        buildHarnessApp({
          harness,
          model: harnessModel,
          tools: {exportReport: exportTool(harnessSeen)},
        }),
        "notAdmin"
      );

      const fromLegacy = await post(legacyAgent, {prompt: "Export"});
      const fromHarness = await post(harnessAgent, {prompt: "Export"});

      expect(kindsOf(fromHarness)).toEqual(kindsOf(fromLegacy));
      // The durable engine adds the kept file's replay id, which clients key the frame by, and
      // the call that sent it.
      expect(withoutKeptId(frameWith(fromHarness, "file"))).toEqual(frameWith(fromLegacy, "file"));
      expect(frameWith(fromHarness, "toolResult")).toEqual(frameWith(fromLegacy, "toolResult"));
      expect(JSON.stringify(frameWith(fromHarness, "toolResult"))).not.toContain(CSV_BASE64);
      const history = await GptHistory.findById(historyIdOf(fromHarness)).lean();
      expect(JSON.stringify(history)).not.toContain(CSV_BASE64);
      expect(JSON.stringify(history)).toContain("report.csv");
      // A host tool gets the model's call id, as on the legacy engine.
      expect(harnessSeen).toEqual(["call_export"]);
      expect(harnessSeen).toEqual(legacySeen);
    });

    it("streams a file over Mongo's document limit without file storage, as the legacy engine does", async () => {
      // About 17 MB as base64: past the 16 MiB a single document (the tool's result) can hold.
      const largeBase64 = Buffer.alloc(13 * 1024 * 1024, "patient-export;").toString("base64");
      const largeExport = (): ReturnType<typeof tool> =>
        tool({
          description: "Export the report as a CSV file",
          execute: async () => ({
            fileData: `data:text/csv;base64,${largeBase64}`,
            filename: "export.csv",
            mimeType: "text/csv",
          }),
          inputSchema: z.object({}),
        } as never);
      const legacyModel = createScriptedModel({steps: steps()});
      const legacyAgent = await authAsUser(
        buildLegacyApp({model: legacyModel, tools: {exportReport: largeExport()}}),
        "notAdmin"
      );
      const harnessModel = createScriptedModel({steps: steps()});
      const {harness} = await openProcess({model: harnessModel});
      const harnessAgent = await authAsUser(
        buildHarnessApp({harness, model: harnessModel, tools: {exportReport: largeExport()}}),
        "notAdmin"
      );

      const fromLegacy = await post(legacyAgent, {prompt: "Export"});
      const fromHarness = await post(harnessAgent, {prompt: "Export"});

      expect(kindsOf(fromHarness)).toEqual(kindsOf(fromLegacy));
      const legacyFile = frameWith(fromLegacy, "file") as {file?: {url?: string}};
      expect(legacyFile.file?.url?.length).toBeGreaterThan(16 * 1024 * 1024);
      expect(withoutKeptId(frameWith(fromHarness, "file"))).toEqual(legacyFile);
      expect(frameWith(fromHarness, "toolResult")).toEqual(frameWith(fromLegacy, "toolResult"));
      const history = await GptHistory.findById(historyIdOf(fromHarness)).lean();
      expect(JSON.stringify(history)).not.toContain(largeBase64.slice(0, 64));
    });

    it("hands a host tool the model messages that led to its call, as the legacy engine does", async () => {
      const seen: {harness: unknown[]; legacy: unknown[]} = {harness: [], legacy: []};
      const echoTool = (into: unknown[]): ReturnType<typeof tool> =>
        tool({
          description: "Repeat what the user asked",
          execute: async (_input: unknown, {messages}: {messages: unknown[]}) => {
            into.push(messages);
            const asked = (messages as Array<{content: unknown; role: string}>)
              .filter((message) => message.role === "user")
              .map((message) =>
                typeof message.content === "string"
                  ? message.content
                  : (message.content as Array<{text?: string}>).map((part) => part.text).join("")
              );
            return {asked};
          },
          inputSchema: z.object({}),
        } as never);
      const echoSteps = (): Parameters<typeof createScriptedModel>[0]["steps"] => [
        toolCallStep({input: {}, toolCallId: "call_echo", toolName: "echo"}),
        textStep("Echoed."),
      ];
      const legacyModel = createScriptedModel({steps: echoSteps()});
      const legacyAgent = await authAsUser(
        buildLegacyApp({model: legacyModel, tools: {echo: echoTool(seen.legacy)}}),
        "notAdmin"
      );
      const harnessModel = createScriptedModel({steps: echoSteps()});
      const {harness} = await openProcess({model: harnessModel});
      const harnessAgent = await authAsUser(
        buildHarnessApp({harness, model: harnessModel, tools: {echo: echoTool(seen.harness)}}),
        "notAdmin"
      );

      const fromLegacy = await post(legacyAgent, {prompt: "Say what I asked"});
      const fromHarness = await post(harnessAgent, {prompt: "Say what I asked"});

      expect(frameWith(fromLegacy, "toolResult")).toMatchObject({
        toolResult: {result: {asked: ["Say what I asked"]}},
      });
      expect(frameWith(fromHarness, "toolResult")).toEqual(frameWith(fromLegacy, "toolResult"));
      // Neither engine includes the assistant message that made the call.
      for (const messages of [...seen.legacy, ...seen.harness]) {
        expect((messages as Array<{role: string}>).map((message) => message.role)).not.toContain(
          "assistant"
        );
      }
    });
  });

  describe("a host tool's toModelOutput", () => {
    const SECRET = "internal-ledger-9911";
    const ledgerTool = (): ReturnType<typeof tool> =>
      tool({
        description: "Read the ledger",
        execute: async () => ({balance: 42, internalNote: SECRET}),
        inputSchema: z.object({}),
        // The model sees only the balance; the result keeps the note for the client.
        toModelOutput: ({output}: {output: {balance: number}}) => ({
          type: "text",
          value: `Balance: ${output.balance}`,
        }),
      } as never);

    it("sends the model what the tool's serializer returns, never the raw result, as the legacy engine does", async () => {
      const {harness, legacy} = await engines({
        options: {tools: {ledger: ledgerTool()}},
        steps: () => [
          toolCallStep({input: {}, toolCallId: "call_ledger", toolName: "ledger"}),
          textStep("Your balance is 42."),
        ],
      });

      const fromLegacy = await post(legacy.agent, {prompt: "What is my balance?"});
      const fromHarness = await post(harness.agent, {prompt: "What is my balance?"});

      expect(frameWith(fromHarness, "toolResult")).toEqual(frameWith(fromLegacy, "toolResult"));
      for (const model of [legacy.model, harness.model]) {
        const sent = JSON.stringify(modelCall(model, 1).prompt);
        expect(sent).toContain("Balance: 42");
        expect(sent).not.toContain(SECRET);
      }
    });
  });

  describe("a host tool whose approval rule is a predicate", () => {
    const transferTool = (execute: (input: {amount: number}) => Promise<unknown>) =>
      tool({
        description: "Transfer money",
        execute,
        inputSchema: z.object({amount: z.number()}),
        // Only a large transfer needs the user's approval.
        needsApproval: async ({amount}: {amount: number}) => amount > 100,
      } as never);
    const transferSteps =
      (amount: number) => (): Parameters<typeof createScriptedModel>[0]["steps"] => [
        toolCallStep({input: {amount}, toolCallId: "call_transfer", toolName: "transfer"}),
        textStep("Done."),
      ];

    it("asks before a call the predicate marks, on both engines", async () => {
      const execute = mock(async () => ({sent: true}));
      const {harness, legacy} = await engines({
        options: {asks: true, tools: {transfer: transferTool(execute)}},
        steps: transferSteps(500),
      });

      const fromLegacy = await post(legacy.agent, {prompt: "Send 500"});
      const fromHarness = await post(harness.agent, {prompt: "Send 500"});

      expect(execute).not.toHaveBeenCalled();
      expect(frameWith(fromLegacy, "ask").ask).toMatchObject({origin: "approval"});
      expect(frameWith(fromHarness, "ask").ask).toMatchObject({
        origin: "approval",
        toolName: "transfer",
      });
    });

    it("runs a call the predicate passes without asking, on both engines", async () => {
      const execute = mock(async () => ({sent: true}));
      const {harness, legacy} = await engines({
        options: {asks: true, tools: {transfer: transferTool(execute)}},
        steps: transferSteps(5),
      });

      const fromLegacy = await post(legacy.agent, {prompt: "Send 5"});
      const fromHarness = await post(harness.agent, {prompt: "Send 5"});

      expect(execute).toHaveBeenCalledTimes(2);
      expect(kindsOf(fromHarness)).toEqual(kindsOf(fromLegacy));
      expect(kindsOf(fromHarness)).not.toContain("ask");
      expect(frameWith(fromHarness, "toolResult")).toEqual(frameWith(fromLegacy, "toolResult"));
    });

    it("keeps offering the tool with asks off, and does not run a call that needs approval", async () => {
      const execute = mock(async () => ({sent: true}));
      const {harness} = await engines({
        options: {tools: {transfer: transferTool(execute)}},
        steps: transferSteps(500),
      });

      const fromHarness = await post(harness.agent, {prompt: "Send 500"});

      expect(toolNamesOf(modelCall(harness.model, 0))).toContain("transfer");
      expect(execute).not.toHaveBeenCalled();
      expect(kindsOf(fromHarness)).not.toContain("ask");
      expect(kindsOf(fromHarness).at(-1)).toBe("done");
    });
  });

  describe("the route's toolChoice (D1)", () => {
    for (const toolChoice of ["none", "required"] as const) {
      it(`sends toolChoice ${toolChoice} on both engines`, async () => {
        const lookup = tool({
          description: "Look up the weather",
          execute: async () => ({weather: "sunny"}),
          inputSchema: z.object({}),
        } as never);
        const {harness, legacy} = await engines({
          options: {toolChoice, tools: {lookup}},
          steps: () => [textStep("No tools needed.")],
        });

        await post(legacy.agent, {prompt: "Hello"});
        await post(harness.agent, {prompt: "Hello"});

        expect(modelCall(legacy.model, 0).toolChoice).toEqual({type: toolChoice});
        expect(modelCall(harness.model, 0).toolChoice).toEqual({type: toolChoice});
      });
    }
  });

  describe("a project first named on a later prompt or answer (D1)", () => {
    const CONTEXT = "PROJECT-CONTEXT-4417";

    it("keeps a project a later prompt names for the turns after it, on both engines", async () => {
      const project = await Project.create({name: "Late", systemContext: CONTEXT, userId: ownerId});
      const {harness, legacy} = await engines({
        steps: () => [textStep("One."), textStep("Two."), textStep("Three.")],
      });

      for (const run of [legacy, harness]) {
        const first = await post(run.agent, {prompt: "Hello"});
        const historyId = historyIdOf(first);
        await post(run.agent, {historyId, projectId: String(project._id), prompt: "Use it"});
        await post(run.agent, {historyId, prompt: "And now?"});

        expect((await GptHistory.findById(historyId).lean())?.projectId?.toString()).toBe(
          String(project._id)
        );
        expect(String(systemPromptOf(modelCall(run.model, 2)))).toContain(CONTEXT);
      }
    });

    it("keeps a project an ask's answer names for the turns after it, on both engines", async () => {
      const project = await Project.create({name: "Late", systemContext: CONTEXT, userId: ownerId});
      const {harness, legacy} = await engines({
        options: {asks: true},
        steps: () => [toolCallStep(PLAN_ASK_CALL), textStep("Team."), textStep("Next.")],
      });

      for (const run of [legacy, harness]) {
        const paused = await post(run.agent, {prompt: "Set up"});
        const historyId = historyIdOf(paused);
        await post(run.agent, {
          askResponse: {toolCallId: "call_plan", ...TEAM_ANSWER},
          historyId,
          projectId: String(project._id),
        });
        await post(run.agent, {historyId, prompt: "And now?"});

        expect((await GptHistory.findById(historyId).lean())?.projectId?.toString()).toBe(
          String(project._id)
        );
        expect(String(systemPromptOf(modelCall(run.model, 2)))).toContain(CONTEXT);
      }
    });
  });

  describe("the route's maxSteps (D1)", () => {
    it("caps the model requests of a turn on both engines", async () => {
      const lookup = tool({
        description: "Look up the weather",
        execute: async () => ({weather: "sunny"}),
        inputSchema: z.object({}),
      } as never);
      const call = (n: number): Parameters<typeof createScriptedModel>[0]["steps"][number] =>
        toolCallStep({input: {}, toolCallId: `call_${n}`, toolName: "lookup"});
      const {harness, legacy} = await engines({
        options: {maxSteps: 2, tools: {lookup}},
        steps: () => [call(1), call(2), call(3), textStep("Sunny.")],
      });

      await post(legacy.agent, {prompt: "Weather?"});
      await post(harness.agent, {prompt: "Weather?"});

      expect(legacy.model.doStream).toHaveBeenCalledTimes(2);
      expect(harness.model.doStream).toHaveBeenCalledTimes(2);
    });
  });

  describe("text beside a tool call", () => {
    const lookup = (): ReturnType<typeof tool> =>
      tool({
        description: "Look up the weather",
        execute: async () => ({weather: "sunny"}),
        inputSchema: z.object({}),
      } as never);
    const besideCall = (
      text: string
    ): Parameters<typeof createScriptedModel>[0]["steps"][number] => [
      ...textStep(text).slice(0, -1),
      ...toolCallStep({input: {}, toolCallId: "call_lookup", toolName: "lookup"}),
    ];
    const DOCUMENT = "v: 1\nblocks:\n  - type: heading\n    text: It is sunny.\n";

    const run = async ({
      options = {},
      steps,
    }: {
      options?: Partial<GptRouteOptions>;
      steps: () => Parameters<typeof createScriptedModel>[0]["steps"];
    }): Promise<{
      harness: Streamed;
      harnessRows: ProjectedRow[];
      legacy: Streamed;
      legacyRows: ProjectedRow[];
    }> => {
      const {harness, legacy} = await engines({
        options: {tools: {lookup: lookup()}, ...options},
        steps,
      });
      const fromLegacy = await post(legacy.agent, {prompt: "Weather?"});
      const fromHarness = await post(harness.agent, {prompt: "Weather?"});
      const result = {
        harness: fromHarness,
        harnessRows: await rowsOfHistory(historyIdOf(fromHarness)),
        legacy: fromLegacy,
        legacyRows: await rowsOfHistory(historyIdOf(fromLegacy)),
      };
      // A test can run twice; a second process left running with the same owner id would race
      // this one's runner for the next turn.
      await Promise.all(processes.splice(0).map(({harness: process}) => process.stop()));
      return result;
    };

    /** The reply text a client ends up showing: appended text, reset by each replace. */
    const shownText = (streamed: Streamed): string =>
      streamed.frames.reduce((shown, {data}) => {
        if (typeof data.text !== "string") {
          return shown;
        }
        return data.replace === undefined ? shown + data.text : data.text;
      }, "");

    it("keeps the text a failed request streamed as an error reply, as the legacy engine does", async () => {
      const {harness, harnessRows, legacy, legacyRows} = await run({
        steps: () => [textThenFailureStep("Setting up", "Connection reset")],
      });

      // The durable engine also keeps the text on screen; the legacy stream drops its unflushed
      // text when the error ends it, and shows it again only from the history.
      expect(shownText(harness)).toBe("Setting up");
      expect(legacy.frames.some(({data}) => "error" in data)).toBe(true);
      expect(comparableRows(harnessRows)).toEqual(comparableRows(legacyRows));
      expect(harnessRows.at(-1)).toMatchObject({status: "error", text: "Setting up"});
      expect(harness.frames.some(({data}) => "error" in data)).toBe(true);
    });

    it("awaits a tool's async validator and runs the tool on the value it returns, as the legacy engine does", async () => {
      const ran: unknown[] = [];
      const doubler = (): ReturnType<typeof tool> =>
        tool({
          description: "Double a number",
          execute: async ({n}: {n: number}) => {
            ran.push(n);
            return {doubled: n * 2};
          },
          inputSchema: jsonSchema<{n: number}>(
            {properties: {n: {type: "string"}}, required: ["n"], type: "object"},
            {
              validate: async (value) => {
                const n = Number((value as {n?: unknown}).n);
                return Number.isFinite(n)
                  ? {success: true, value: {n}}
                  : {error: new Error("n is not a number"), success: false};
              },
            }
          ),
        } as never);
      const steps = (): Parameters<typeof createScriptedModel>[0]["steps"] => [
        toolCallStep(
          {input: {n: "2"}, toolCallId: "call_ok", toolName: "double"},
          {input: {n: "x"}, toolCallId: "call_bad", toolName: "double"}
        ),
        textStep("Done."),
      ];
      const {harness, harnessRows, legacyRows} = await run({
        options: {tools: {double: doubler()}},
        steps,
      });

      const resultsOf = (rows: ProjectedRow[]): Record<string, unknown> =>
        Object.fromEntries(
          (rows as Array<ProjectedRow & {result?: unknown; toolCallId?: string}>)
            .filter((row) => row.type === "tool-result")
            .map((row) => [row.toolCallId, row.result])
        );
      // Each engine ran the tool once, with the validator's number, never with the bad call.
      expect(ran).toEqual([2, 2]);
      expect(resultsOf(harnessRows).call_ok).toEqual({doubled: 4});
      expect(resultsOf(legacyRows).call_ok).toEqual({doubled: 4});
      expect(JSON.stringify(resultsOf(harnessRows).call_bad)).toContain("n is not a number");
      expect(shownText(harness)).toBe("Done.");
    });

    it("keeps a tool step's text out of the reply, as the legacy engine does", async () => {
      const {harness, harnessRows, legacy, legacyRows} = await run({
        steps: () => [besideCall("Let me check."), textStep("It's sunny.")],
      });

      expect(shownText(harness)).toBe("It's sunny.");
      expect(shownText(harness)).toBe(shownText(legacy));
      expect(comparableRows(harnessRows)).toEqual(comparableRows(legacyRows));
      expect(harnessRows.map((row) => row.type)).toEqual([
        "user",
        "tool-call",
        "tool-result",
        "assistant",
      ]);
    });

    it("validates only the reply document with uiBlocks, and falls back to a tool step's document", async () => {
      const options = {uiBlocks: {}} as Partial<GptRouteOptions>;
      const replied = await run({
        options,
        steps: () => [besideCall("Let me check."), textStep(DOCUMENT)],
      });
      expect(frameWith(replied.harness, "blocks")).toEqual(frameWith(replied.legacy, "blocks"));
      expect((frameWith(replied.harness, "blocks").blocks as {ok: boolean}).ok).toBe(true);
      expect(comparableRows(replied.harnessRows)).toEqual(comparableRows(replied.legacyRows));

      const fallback = await run({
        options,
        steps: () => [besideCall(DOCUMENT), textStep("")],
      });
      expect(shownText(fallback.harness)).toBe(shownText(fallback.legacy));
      expect(comparableRows(fallback.harnessRows)).toEqual(comparableRows(fallback.legacyRows));
    });
  });

  describe("uiBlocks", () => {
    it("adds the blocks prompt, a {blocks} frame before {done}, and stores the document", async () => {
      const {harness, legacy} = await engines({
        options: {uiBlocks: true},
        steps: () => [textStep(VALID_BLOCKS)],
      });

      const fromLegacy = await post(legacy.agent, {prompt: "Plan"});
      const fromHarness = await post(harness.agent, {prompt: "Plan"});

      expect(kindsOf(fromLegacy)).toEqual(["text", "blocks", "done"]);
      expect(kindsOf(fromHarness)).toEqual(kindsOf(fromLegacy));
      expect(frameWith(fromHarness, "blocks").blocks).toEqual({errors: [], ok: true, warnings: []});
      expect(String(systemPromptOf(modelCall(harness.model, 0)))).toContain(
        TERRENO_UI_BLOCKS_SYSTEM_PROMPT
      );
      expect(comparableRows(await rowsOfHistory(historyIdOf(fromHarness)))).toEqual(
        comparableRows(await rowsOfHistory(historyIdOf(fromLegacy)))
      );
    });

    it("leaves the frames and the system prompt alone when uiBlocks is off", async () => {
      const {harness} = await engines({steps: () => [textStep("Hello")]});

      const streamed = await post(harness.agent, {prompt: "Plan"});

      expect(kindsOf(streamed)).toEqual(["text", "done"]);
      expect(String(systemPromptOf(modelCall(harness.model, 0)))).not.toContain(
        TERRENO_UI_BLOCKS_SYSTEM_PROMPT
      );
    });

    it("rejects an unregistered callback with the same frames and stored error as the legacy engine", async () => {
      const {harness, legacy} = await engines({
        options: {uiBlocks: {hostActions: {approve: {}}}},
        steps: () => [textStep(UNKNOWN_CALLBACK)],
      });

      const fromLegacy = await post(legacy.agent, {prompt: "Export"});
      const fromHarness = await post(harness.agent, {prompt: "Export"});

      expect(kindsOf(fromHarness)).toEqual(kindsOf(fromLegacy));
      const report = frameWith(fromHarness, "blocks").blocks as {
        errors: {code: string}[];
        ok: boolean;
      };
      expect(report.ok).toBe(false);
      expect(report.errors.map((error) => error.code)).toContain("UNKNOWN_HOST_ACTION");
      expect(comparableRows(await rowsOfHistory(historyIdOf(fromHarness)))).toEqual(
        comparableRows(await rowsOfHistory(historyIdOf(fromLegacy)))
      );
    });

    it("repairs an invalid document once and replaces the text, as the legacy engine does", async () => {
      const repairing = (model: ScriptedModel): void => {
        model.doGenerate.mockImplementation(async (options: unknown) => {
          const text = JSON.stringify(options).includes("UNKNOWN_HOST_ACTION")
            ? VALID_BLOCKS
            : "Workspace setup";
          return {
            content: [{text, type: "text" as const}],
            finishReason: "stop" as const,
            usage: {inputTokens: 1, outputTokens: 1, totalTokens: 2},
          };
        });
      };
      const {harness, legacy} = await engines({
        options: {uiBlocks: {hostActions: {approve: {}}, repair: true}},
        steps: () => [textStep(UNKNOWN_CALLBACK)],
      });
      repairing(legacy.model);
      repairing(harness.model);

      const fromLegacy = await post(legacy.agent, {prompt: "Export"});
      const fromHarness = await post(harness.agent, {prompt: "Export"});

      expect(kindsOf(fromHarness)).toEqual(kindsOf(fromLegacy));
      expect(frameWith(fromHarness, "blocks").blocks).toMatchObject({ok: true});
      expect(JSON.stringify(fromHarness.frames)).not.toContain("export_csv");
      expect(comparableRows(await rowsOfHistory(historyIdOf(fromHarness)))).toEqual(
        comparableRows(await rowsOfHistory(historyIdOf(fromLegacy)))
      );
      expect(harness.model.doGenerate).toHaveBeenCalledTimes(
        legacy.model.doGenerate.mock.calls.length
      );
    });

    it("repairs a sensitive chat's document on a sensitive trace with the chat's session, on both engines", async () => {
      const repairing = (model: ScriptedModel): void => {
        model.doGenerate.mockImplementation(async (options: unknown) => {
          const text = JSON.stringify(options).includes("UNKNOWN_HOST_ACTION")
            ? VALID_BLOCKS
            : "Workspace setup";
          return {
            content: [{text, type: "text" as const}],
            finishReason: "stop" as const,
            usage: {inputTokens: 1, outputTokens: 1, totalTokens: 2},
          };
        });
      };
      const {harness, legacy} = await engines({
        options: {uiBlocks: {hostActions: {approve: {}}, repair: true}},
        steps: () => [textStep(UNKNOWN_CALLBACK)],
      });
      repairing(legacy.model);
      repairing(harness.model);
      const body = {prompt: "Export", sensitive: true, sessionId: "session-repair"};

      await post(legacy.agent, body);
      await post(harness.agent, body);

      const repairTraces = (
        await registerObsTrace().find({}).lean<Array<Record<string, unknown>>>()
      ).filter((trace) => JSON.stringify(trace.input ?? "").includes("UNKNOWN_HOST_ACTION"));
      expect(repairTraces).toHaveLength(2);
      for (const trace of repairTraces) {
        expect(trace.sensitive).toBe(true);
        expect(trace.sessionId).toBe("session-repair");
      }
    });
  });

  describe("sensitive follow-up calls", () => {
    it.each([
      {hasObservability: true, label: "with"},
      {hasObservability: false, label: "without"},
    ])(
      "keeps a sensitive chat's reply out of the request log of its repair and title calls, on both engines, $label observability",
      async ({hasObservability}) => {
        if (!hasObservability) {
          resetObservabilityApp();
        }
        const MARKER = "PHI-MARKER-4417";
        const markedCallback = UNKNOWN_CALLBACK.replace("Export", `Export ${MARKER}`);
        const repairing = (model: ScriptedModel): void => {
          model.doGenerate.mockImplementation(async (options: unknown) => {
            const text = JSON.stringify(options).includes("UNKNOWN_HOST_ACTION")
              ? VALID_BLOCKS
              : "Workspace setup";
            return {
              content: [{text, type: "text" as const}],
              finishReason: "stop" as const,
              usage: {inputTokens: 1, outputTokens: 1, totalTokens: 2},
            };
          });
        };
        const {harness, legacy} = await engines({
          options: {uiBlocks: {hostActions: {approve: {}}, repair: true}},
          steps: () => [textStep(markedCallback)],
        });
        repairing(legacy.model);
        repairing(harness.model);
        const body = {prompt: `Export ${MARKER}`, sensitive: true};
        await AIRequest.deleteMany({});

        await post(legacy.agent, body);
        await post(harness.agent, body);

        const rows = await AIRequest.find({}).lean();
        const followUps = rows.filter((row) => row.prompt === SENSITIVE_PLACEHOLDER);
        // One repair and one title call per engine.
        expect(followUps).toHaveLength(4);
        for (const row of followUps) {
          expect(JSON.stringify(row)).not.toContain(MARKER);
        }
        const leaked = rows.filter(
          (row) => row.prompt.startsWith("Document:") || row.prompt.startsWith("User: ")
        );
        expect(leaked).toHaveLength(0);
      }
    );
  });

  describe("a sensitive chat's failed primary model call", () => {
    it("keeps text a provider echoes in its error out of the stream, traces and spans", async () => {
      const MARKER = "PHI-PRIMARY-5530";
      const {harness} = await engines({steps: () => [textStep("unused")]});
      harness.model.doStream.mockImplementation(async (options: unknown) => {
        throw new Error(`Rejected input: ${JSON.stringify(options).slice(0, 4000)}`);
      });

      const streamed = await post(harness.agent, {prompt: `Hello ${MARKER}`, sensitive: true});

      expect(streamed.body).not.toContain(MARKER);
      expect(frameWith(streamed, "error").error).toBeTruthy();
      const traces = await registerObsTrace().find({}).lean<Array<{errorSummary?: string}>>();
      expect(JSON.stringify(traces.map((trace) => trace.errorSummary))).not.toContain(MARKER);
      const spans = await registerObsSpan().find({}).lean();
      expect(JSON.stringify(spans.map((span) => [span.error, span.output]))).not.toContain(MARKER);
      // The span keeps the opaque reference the log names, so the failure can still be found.
      const refs = spans.map((span) => (span.output as {errorRef?: string} | undefined)?.errorRef);
      expect(refs.some((ref) => typeof ref === "string" && ref.length > 0)).toBe(true);
      const tasks = await TaskModel.find({}).lean();
      expect(JSON.stringify(tasks.map((task) => (task as {error?: string}).error))).not.toContain(
        MARKER
      );
    });
  });

  describe("a sensitive chat's failed model call on the legacy engine", () => {
    it("keeps text a provider echoes in its error out of the stream, the request log and the logs", async () => {
      const MARKER = "PHI-LEGACY-6214";
      const {legacy} = await engines({steps: () => [textStep("unused")]});
      legacy.model.doStream.mockImplementation(async (options: unknown) => {
        throw new Error(`Rejected input: ${JSON.stringify(options).slice(0, 4000)}`);
      });
      const errorLog = spyOn(logger, "error");
      // The AI SDK's default stream onError writes the provider's error to console.error.
      const consoleError = spyOn(console, "error");
      await AIRequest.deleteMany({});

      try {
        const streamed = await post(legacy.agent, {prompt: `Hello ${MARKER}`, sensitive: true});
        expect(
          JSON.stringify(consoleError.mock.calls.map((call) => call.map(String)))
        ).not.toContain(MARKER);

        const errorFrames = streamed.body.split("\n").filter((line) => line.includes('"error"'));
        expect(errorFrames.length).toBeGreaterThan(0);
        expect(errorFrames.join("\n")).not.toContain(MARKER);
        const rows = await AIRequest.find({}).lean();
        expect(rows.length).toBeGreaterThan(0);
        expect(JSON.stringify(rows.map((row) => [row.error, row.metadata]))).not.toContain(MARKER);
        const logged = JSON.stringify(errorLog.mock.calls);
        expect(logged).not.toContain(MARKER);
        expect(logged).toContain("errorRef");
      } finally {
        errorLog.mockRestore();
        consoleError.mockRestore();
      }
    });
  });

  describe("a failed attachment upload (D43)", () => {
    for (const engine of ["legacy", "harness"] as const) {
      it(`answers fixed text and an errorRef, never the storage's text, on the ${engine} engine`, async () => {
        const failingStorage = {
          getSignedUrl: async (): Promise<string> => "",
          upload: async (): Promise<never> => {
            throw new Error("Access denied for gs://phi-bucket/uploads/Jane-Doe-chart.pdf");
          },
        } as unknown as GptRouteOptions["fileStorageService"];
        const runs = await engines({
          options: {fileStorageService: failingStorage},
          steps: () => [textStep("unused")],
        });
        const errorLog = spyOn(logger, "error");

        try {
          const res = await runs[engine].agent.post("/gpt/prompt").send({
            attachments: [
              {mimeType: "image/png", type: "image", url: "data:image/png;base64,aGk="},
            ],
            prompt: "Read this",
          });

          const sent = JSON.stringify({body: res.body, text: res.text});
          expect(sent).not.toContain("phi-bucket");
          expect(sent).toContain("upload-failed");
          expect(sent).toContain("errorRef");
          expect(JSON.stringify(errorLog.mock.calls)).not.toContain("phi-bucket");
        } finally {
          errorLog.mockRestore();
        }
      });
    }
  });

  describe("a sensitive chat's failed block repair", () => {
    it("logs the failure under an opaque ref with no provider text, on both engines", async () => {
      const MARKER = "PHI-REPAIR-8810";
      const markedCallback = UNKNOWN_CALLBACK.replace("Export", `Export ${MARKER}`);
      const {harness, legacy} = await engines({
        options: {uiBlocks: {hostActions: {approve: {}}, repair: true}},
        steps: () => [textStep(markedCallback)],
      });
      const failingRepair = async (options: unknown) => {
        if (JSON.stringify(options).includes("UNKNOWN_HOST_ACTION")) {
          throw new Error(`Rejected: ${JSON.stringify(options).slice(0, 4000)}`);
        }
        return {
          content: [{text: "Workspace setup", type: "text" as const}],
          finishReason: "stop" as const,
          usage: {inputTokens: 1, outputTokens: 1, totalTokens: 2},
        };
      };
      legacy.model.doGenerate.mockImplementation(failingRepair);
      harness.model.doGenerate.mockImplementation(failingRepair);
      const errorLog = spyOn(logger, "error");
      const warnLog = spyOn(logger, "warn");

      try {
        await post(legacy.agent, {prompt: "Export", sensitive: true});
        await post(harness.agent, {prompt: "Export", sensitive: true});

        const logged = JSON.stringify([errorLog.mock.calls, warnLog.mock.calls]);
        expect(logged).not.toContain(MARKER);
        const repairLines = errorLog.mock.calls.filter((call) =>
          String(call[0]).includes("block repair")
        );
        expect(repairLines).toHaveLength(2);
        for (const [, fields] of repairLines) {
          expect(typeof (fields as {errorRef?: string}).errorRef).toBe("string");
        }
      } finally {
        errorLog.mockRestore();
        warnLog.mockRestore();
      }
    });
  });

  describe("an unflagged turn after a sensitive turn (D35)", () => {
    it("keeps the earlier turn's text out of the failure its model call stores", async () => {
      const MARKER = "PHI-HISTORY-6602";
      const {harness} = await engines({steps: () => [textStep("First answer")]});
      const first = await post(harness.agent, {prompt: `Hello ${MARKER}`, sensitive: true});
      const historyId = historyIdOf(first);
      harness.model.doStream.mockImplementation(async (options: unknown) => {
        throw new Error(`Rejected input: ${JSON.stringify(options).slice(0, 8000)}`);
      });

      const second = await post(harness.agent, {historyId, prompt: "Follow up"});

      expect(frameWith(second, "error").error).toBe("[sensitive] The model call failed");
      expect(second.body).not.toContain(MARKER);
      const tasks = await registerHarnessTask().find({}).lean();
      expect(JSON.stringify(tasks.map((task) => task.outcome))).not.toContain(MARKER);
      const spans = await registerObsSpan().find({}).lean();
      expect(JSON.stringify(spans.map((span) => [span.error, span.output]))).not.toContain(MARKER);
    });

    it("keeps the earlier turn's text out of a failed attempt a fallback answered after", async () => {
      const MARKER = "PHI-HISTORY-7713";
      const {harness} = await engines({
        steps: () => [textStep("First answer"), textStep("Recovered.")],
      });
      const first = await post(harness.agent, {prompt: `Hello ${MARKER}`, sensitive: true});
      const answer = harness.model.doStream.getMockImplementation();
      let calls = 0;
      harness.model.doStream.mockImplementation((async (...args: unknown[]) => {
        calls += 1;
        if (calls === 1) {
          throw new APICallError({
            isRetryable: true,
            message: `Overloaded while reading ${JSON.stringify(args[0]).slice(0, 8000)}`,
            requestBodyValues: {},
            statusCode: 503,
            url: "https://mock.invalid",
          });
        }
        return (answer as (...callArgs: unknown[]) => unknown)(...args);
      }) as never);

      const second = await post(harness.agent, {historyId: historyIdOf(first), prompt: "Again"});

      expect(frameWith(second, "text").text).toBe("Recovered.");
      const spans = await registerObsSpan().find({kind: "LLM"}).lean();
      expect(JSON.stringify(spans.map((span) => span.output))).not.toContain(MARKER);
    });

    it("keeps the earlier turn's text out of its failed repair and title calls", async () => {
      const MARKER = "PHI-HISTORY-8824";
      const markedCallback = UNKNOWN_CALLBACK.replace("Export", `Export ${MARKER}`);
      const {harness} = await engines({
        options: {uiBlocks: {hostActions: {approve: {}}, repair: true}},
        steps: () => [textStep("First answer"), textStep(markedCallback)],
      });
      // A provider whose rejection quotes the input it was sent; the first turn gets no title.
      harness.model.doGenerate.mockImplementation(async (options: unknown) => {
        throw new Error(`Rejected input: ${JSON.stringify(options).slice(0, 4000)}`);
      });
      const first = await post(harness.agent, {prompt: `Hello ${MARKER}`, sensitive: true});
      await AIRequest.deleteMany({});
      const logged: unknown[] = [];
      const spies = (["debug", "error", "info", "warn"] as const).map((level) =>
        spyOn(logger, level).mockImplementation(((...args: unknown[]) => {
          logged.push(args);
          return logger;
        }) as never)
      );

      try {
        await post(harness.agent, {historyId: historyIdOf(first), prompt: "Export it"});
      } finally {
        for (const spy of spies) {
          spy.mockRestore();
        }
      }

      const rows = await AIRequest.find({}).lean();
      // One repair and one title call, each failed and each stored as a sensitive call.
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row.prompt).toBe(SENSITIVE_PLACEHOLDER);
        expect(JSON.stringify(row)).not.toContain(MARKER);
      }
      expect(JSON.stringify(logged)).not.toContain(MARKER);
    });
  });

  describe("a sensitive chat whose model call succeeds after a failed attempt", () => {
    it("keeps the failed attempt's provider text out of the LLM span", async () => {
      const MARKER = "PHI-RETRY-4417";
      const {harness} = await engines({steps: () => [textStep("Recovered.")]});
      const answer = harness.model.doStream.getMockImplementation();
      let calls = 0;
      harness.model.doStream.mockImplementation((async (...args: unknown[]) => {
        calls += 1;
        if (calls === 1) {
          throw new APICallError({
            isRetryable: true,
            message: `Overloaded while reading ${MARKER}`,
            requestBodyValues: {},
            statusCode: 503,
            url: "https://mock.invalid",
          });
        }
        return (answer as (...callArgs: unknown[]) => unknown)(...args);
      }) as never);

      const streamed = await post(harness.agent, {prompt: "Hello", sensitive: true});

      expect(frameWith(streamed, "text").text).toBe("Recovered.");
      const spans = await registerObsSpan().find({kind: "LLM"}).lean();
      const attempts = spans.flatMap(
        (span) => ((span.output as {attempts?: unknown[]} | undefined)?.attempts ?? []) as unknown[]
      );
      expect(attempts.length).toBeGreaterThan(1);
      expect(JSON.stringify(spans)).not.toContain(MARKER);
    });
  });

  describe("sensitive follow-up calls that fail", () => {
    it("keeps text a provider echoes in its error out of the request log, traces and app logs, on both engines", async () => {
      const MARKER = "PHI-ECHO-8821";
      const markedCallback = UNKNOWN_CALLBACK.replace("Export", `Export ${MARKER}`);
      // A provider whose rejection quotes the input it was sent.
      const echoing = (model: ScriptedModel): void => {
        model.doGenerate.mockImplementation(async (options: unknown) => {
          throw new Error(`Rejected input: ${JSON.stringify(options).slice(0, 4000)}`);
        });
      };
      const {harness, legacy} = await engines({
        options: {uiBlocks: {hostActions: {approve: {}}, repair: true}},
        steps: () => [textStep(markedCallback)],
      });
      echoing(legacy.model);
      echoing(harness.model);
      const body = {prompt: `Export ${MARKER}`, sensitive: true};
      await AIRequest.deleteMany({});
      const logged: unknown[] = [];
      const spies = (["debug", "error", "info", "warn"] as const).map((level) =>
        spyOn(logger, level).mockImplementation(((...args: unknown[]) => {
          logged.push(args);
          return logger;
        }) as never)
      );

      try {
        await post(legacy.agent, body);
        await post(harness.agent, body);
      } finally {
        for (const spy of spies) {
          spy.mockRestore();
        }
      }

      const rows = await AIRequest.find({}).lean();
      const failed = rows.filter((row) => row.prompt === SENSITIVE_PLACEHOLDER);
      // One repair and one title call per engine, each failed.
      expect(failed).toHaveLength(4);
      for (const row of failed) {
        expect(row.error).toBeTruthy();
        expect(JSON.stringify(row)).not.toContain(MARKER);
      }
      // A sensitive trace keeps its input for the observability views; its error text is the
      // stable placeholder, never the provider's message.
      const traces = await registerObsTrace().find({}).lean<Array<{errorSummary?: string}>>();
      expect(JSON.stringify(traces.map((trace) => trace.errorSummary))).not.toContain(MARKER);
      const spans = await registerObsSpan().find({}).lean<Array<{error?: string}>>();
      expect(JSON.stringify(spans.map((span) => span.error))).not.toContain(MARKER);
      expect(
        JSON.stringify(logged.filter((args) => JSON.stringify(args).includes("Rejected input")))
      ).toBe("[]");
    });
  });

  describe("prompt registry, sessions and sensitive", () => {
    it.each(["promptName", "promptLabel"])(
      "rejects %s from a non-admin with 403 on both engines",
      async (field) => {
        const {harness, legacy} = await engines({steps: () => [textStep("Hi")]});

        const fromLegacy = await post(legacy.agent, {[field]: "greeter", prompt: "Hi"});
        const fromHarness = await post(harness.agent, {[field]: "greeter", prompt: "Hi"});

        expect(fromLegacy.status).toBe(403);
        expect(fromHarness.status).toBe(403);
        expect(harness.model.doStream).not.toHaveBeenCalled();
        expect(await GptHistory.countDocuments({})).toBe(0);
      }
    );

    it("records the body sessionId and the x-ai-session-id header on the turn's trace", async () => {
      const {harness} = await engines({
        steps: () => [textStep("One"), textStep("Two")],
      });

      const viaBody = await post(harness.agent, {prompt: "Hi", sessionId: "session-body"});
      const viaHeader = await post(
        harness.agent,
        {prompt: "Hi again"},
        {"x-ai-session-id": "session-header"}
      );

      const traceOf = async (streamed: Streamed): Promise<{sessionId?: string}> => {
        const rows = await rowsOfHistory(historyIdOf(streamed));
        const traceId = rows.find((row) => row.type === "assistant")?.traceId;
        expect(traceId).toBeString();
        return (await registerObsTrace().findById(traceId)) as unknown as {sessionId?: string};
      };
      expect((await traceOf(viaBody)).sessionId).toBe("session-body");
      expect((await traceOf(viaHeader)).sessionId).toBe("session-header");
    });

    it("marks the trace sensitive only when the body says sensitive: true", async () => {
      const {harness} = await engines({steps: () => [textStep("One"), textStep("Two")]});

      const sensitive = await post(harness.agent, {prompt: "Hi", sensitive: true});
      const ordinary = await post(harness.agent, {prompt: "Hi"});

      const flagOf = async (streamed: Streamed): Promise<boolean | undefined> => {
        const rows = await rowsOfHistory(historyIdOf(streamed));
        const traceId = rows.find((row) => row.type === "assistant")?.traceId;
        const trace = await registerObsTrace().findById(traceId);
        return trace?.get("sensitive") as boolean | undefined;
      };
      expect(await flagOf(sensitive)).toBe(true);
      expect(await flagOf(ordinary)).toBeFalsy();
    });

    it("lets an admin select a prompt by name without a 403", async () => {
      const {harness} = await engines({role: "admin", steps: () => [textStep("Hi")]});

      const streamed = await post(harness.agent, {prompt: "Hi", promptName: "greeter"});

      expect(streamed.status).not.toBe(403);
    });
  });

  describe("GET /gpt/tools", () => {
    const ownedTool = (userId: string): Tool =>
      tool({
        description: `Todos of ${userId}`,
        execute: async () => ({ok: true}),
        inputSchema: z.object({}),
      } as never);

    it("lists each engine's per-user tools for the signed-in user only", async () => {
      const seen: string[] = [];
      const options: Partial<GptRouteOptions> = {
        createConversationTools: ({apiKeyOf, userId}) => {
          seen.push(userId);
          // Discovery hands no key: nothing a listing builds can reach a turn's key.
          void apiKeyOf;
          return toHarnessTools({[`todos_${userId}`]: ownedTool(userId)});
        },
        createRequestTools: (req) => {
          const userId = String((req.user as {_id: unknown})._id);
          return {[`todos_${userId}`]: ownedTool(userId)};
        },
      };
      const {harness, legacy} = await engines({options, steps: () => [textStep("unused")]});
      const admin = await engines({options, role: "admin", steps: () => [textStep("unused")]});

      const fromLegacy = await legacy.agent.get("/gpt/tools");
      const fromHarness = await harness.agent.get("/gpt/tools");
      const fromAdmin = await admin.harness.agent.get("/gpt/tools");

      expect(fromLegacy.status).toBe(200);
      expect(fromHarness.status).toBe(200);
      expect(fromLegacy.body.data).toEqual([
        {description: `Todos of ${ownerId}`, name: `todos_${ownerId}`, source: "builtin"},
      ]);
      expect(fromHarness.body.data).toEqual(fromLegacy.body.data);
      const adminId = String(seen.find((userId) => userId !== ownerId));
      expect(adminId).not.toBe("undefined");
      expect(seen).toEqual([ownerId, adminId]);
      expect(fromAdmin.body.data.map((listed: {name: string}) => listed.name)).toEqual([
        `todos_${adminId}`,
      ]);
    });

    it("lists on each engine only the tools its chat would offer", async () => {
      const needsApproval = (name: string): Tool =>
        tool({
          description: name,
          execute: async () => ({ok: true}),
          inputSchema: z.object({}),
          needsApproval: true,
        } as never);
      const mcpService = {
        getTools: async () => ({ask_form: ownedTool("mcp"), lookup: ownedTool("mcp")}),
      } as unknown as GptRouteOptions["mcpService"];
      const options: Partial<GptRouteOptions> = {
        // Asks are off, so `ask_` names are the host's own.
        createConversationTools: () =>
          toHarnessTools({wipe: needsApproval("wipe")}, {isApprovalEnabled: true}),
        createRequestTools: () => ({wipe: needsApproval("wipe")}),
        mcpService,
        tools: {echo: ownedTool("route"), purge: needsApproval("purge")},
      };
      const {harness, legacy} = await engines({options, steps: () => [textStep("unused")]});

      const fromLegacy = await legacy.agent.get("/gpt/tools");
      const fromHarness = await harness.agent.get("/gpt/tools");

      const names = (res: {body: {data: Array<{name: string}>}}): string[] =>
        res.body.data.map((listed) => listed.name);
      // The legacy engine streams a call that needs approval and never runs it; the durable
      // engine does not offer the tool. Each listing shows what its own engine offers.
      expect(names(fromLegacy)).toEqual(["echo", "purge", "wipe", "ask_form", "lookup"]);
      expect(names(fromHarness)).toEqual(["echo", "ask_form", "lookup"]);
    });

    it("keeps listing the other tools when the conversation tool factory throws", async () => {
      const {harness} = await engines({
        options: {
          createConversationTools: () => {
            throw new Error("factory down PHI-TOOLS-1180");
          },
          tools: {echo: ownedTool("route")},
        },
        steps: () => [textStep("unused")],
      });
      const warn = spyOn(logger, "warn");
      try {
        const res = await harness.agent.get("/gpt/tools");

        expect(res.status).toBe(200);
        expect(res.body.data).toEqual([
          {description: "Todos of route", name: "echo", source: "builtin"},
        ]);
        expect(JSON.stringify(warn.mock.calls)).not.toContain("PHI-TOOLS-1180");
      } finally {
        warn.mockRestore();
      }
    });
  });

  describe("compact surface", () => {
    it("offers the same tools and system prompt as the legacy engine", async () => {
      const {harness, legacy} = await engines({
        options: {asks: {kinds: ["choice", "confirm"]}},
        steps: () => [textStep("Okay")],
      });
      const body = {prompt: "Hi", surface: "compact", systemPrompt: "Be brief."};

      await post(legacy.agent, body);
      await post(harness.agent, body);

      expect(toolNamesOf(modelCall(harness.model, 0))).toEqual(["ask_choice", "ask_confirm"]);
      expect(toolNamesOf(modelCall(harness.model, 0))).toEqual(
        toolNamesOf(modelCall(legacy.model, 0))
      );
      expect(systemPromptOf(modelCall(harness.model, 0))).toEqual(
        systemPromptOf(modelCall(legacy.model, 0))
      );
      expect(JSON.stringify(modelCall(harness.model, 0).tools)).toEqual(
        JSON.stringify(modelCall(legacy.model, 0).tools)
      );
    });

    it("builds a host approval for the asking turn's surface, and keeps that surface on the pending call", async () => {
      const transfer = tool({
        description: "Transfer money",
        execute: async () => ({sent: true}),
        inputSchema: z.object({amount: z.number()}),
        needsApproval: true,
      } as never);
      const {harness, legacy} = await engines({
        options: {
          asks: {
            approvals: {
              transfer: (input: unknown) => ({
                confirmLabel: "Send",
                denyLabel: "Keep",
                prompt: `Send ${(input as {amount: number}).amount} dollars?`,
              }),
            },
            kinds: ["confirm"],
          },
          tools: {transfer},
        },
        steps: () => [
          toolCallStep({input: {amount: 500}, toolCallId: "call_transfer", toolName: "transfer"}),
          textStep("Done."),
        ],
      });
      const body = {prompt: "Send 500", surface: "compact"};

      const fromLegacy = await post(legacy.agent, body);
      const fromHarness = await post(harness.agent, body);

      const {turnTaskId: _turn, ...harnessAsk} = frameWith(fromHarness, "ask").ask as Record<
        string,
        unknown
      >;
      expect(harnessAsk.input).toEqual(
        (frameWith(fromLegacy, "ask").ask as {input: unknown}).input
      );
      expect(harnessAsk.input).toMatchObject({prompt: "Send 500 dollars?"});
      const conversation = await ConversationModel.findOne({}).lean();
      expect(conversation?.pendingToolCall).toMatchObject({
        surface: "compact",
        toolCallId: "call_transfer",
      });
    });

    it("rejects an unknown surface with the legacy status", async () => {
      const {harness, legacy} = await engines({steps: () => [textStep("Hi")]});

      const fromLegacy = await post(legacy.agent, {prompt: "Hi", surface: "tiny"});
      const fromHarness = await post(harness.agent, {prompt: "Hi", surface: "tiny"});

      expect(fromLegacy.status).toBe(400);
      expect(fromHarness.status).toBe(400);
    });
  });

  describe("demo mode", () => {
    it("answers with the demo text and done when no model is configured, like the legacy engine", async () => {
      const legacyModel = createScriptedModel({steps: []});
      const legacyAgent = await authAsUser(
        buildLegacyApp({aiService: undefined, model: legacyModel}),
        "notAdmin"
      );
      const harnessModel = createScriptedModel({steps: []});
      const {harness} = await openProcess({model: harnessModel});
      const harnessAgent = await authAsUser(
        buildHarnessApp({harness, model: harnessModel, withService: false}),
        "notAdmin"
      );

      const fromLegacy = await post(legacyAgent, {prompt: "Hi"});
      const fromHarness = await post(harnessAgent, {prompt: "Hi"});

      expect(fromLegacy.status).toBe(200);
      expect(fromHarness.status).toBe(200);
      expect(kindsOf(fromHarness)).toEqual(["text", "done"]);
      expect(frameWith(fromHarness, "text").text).toBe(DEMO_RESPONSE);
      expect(frameWith(fromHarness, "text").text).toBe(frameWith(fromLegacy, "text").text);
      expect(harnessModel.doStream).not.toHaveBeenCalled();
    });
  });

  describe("demo mode history access", () => {
    /** One demo-mode app per engine (no AI service, no model factory). */
    const demoAgents = async (): Promise<{harness: Agent; legacy: Agent}> => {
      const legacyModel = createScriptedModel({steps: []});
      const harnessModel = createScriptedModel({steps: []});
      const {harness} = await openProcess({model: harnessModel});
      return {
        harness: await authAsUser(
          buildHarnessApp({harness, model: harnessModel, withService: false}),
          "notAdmin"
        ),
        legacy: await authAsUser(
          buildLegacyApp({aiService: undefined, model: legacyModel}),
          "notAdmin"
        ),
      };
    };

    it("refuses another user's history with 403 and a deleted one with 404 on both engines", async () => {
      const agents = await demoAgents();
      const foreign = await GptHistory.create({prompts: [], userId: new mongoose.Types.ObjectId()});
      const deleted = await GptHistory.create({
        deleted: true,
        prompts: [],
        userId: new mongoose.Types.ObjectId(),
      });

      for (const agent of [agents.legacy, agents.harness]) {
        expect((await post(agent, {historyId: String(foreign._id), prompt: "Hi"})).status).toBe(
          403
        );
        expect((await post(agent, {historyId: String(deleted._id), prompt: "Hi"})).status).toBe(
          404
        );
        const minted = await post(agent, {
          historyId: String(new mongoose.Types.ObjectId()),
          prompt: "Hi",
        });
        expect(minted.status).toBe(200);
        expect(frameWith(minted, "text").text).toBe(DEMO_RESPONSE);
      }
    });

    it("refuses a durable chat on the legacy engine in demo mode, as with a model", async () => {
      const agents = await demoAgents();
      const linked = await GptHistory.create({
        conversationId: new mongoose.Types.ObjectId(),
        prompts: [],
        userId: ownerId,
      });

      const res = await post(agents.legacy, {historyId: String(linked._id), prompt: "Hi"});

      expect(res.status).toBe(409);
    });
  });

  describe("trace parity", () => {
    it("writes a traceId on the assistant row only, and the trace belongs to the user", async () => {
      const {harness, legacy} = await engines({steps: () => [textStep("Hello!")]});

      const fromLegacy = await post(legacy.agent, {prompt: "Hi"});
      const fromHarness = await post(harness.agent, {prompt: "Hi"});

      const legacyRows = await rowsOfHistory(historyIdOf(fromLegacy));
      const harnessRows = await rowsOfHistory(historyIdOf(fromHarness));
      expect(harnessRows.map((row) => Boolean(row.traceId))).toEqual(
        legacyRows.map((row) => Boolean(row.traceId))
      );
      const traceId = harnessRows.find((row) => row.type === "assistant")?.traceId;
      expect(String(traceId)).toMatch(/^[0-9a-f]{24}$/);
      expect(harnessRows[0]?.traceId).toBeUndefined();
      const trace = await registerObsTrace().findById(traceId);
      expect(String(trace?.userId)).toBe(ownerId);
    });

    it("nests the harness spans under the turn's trace", async () => {
      const {harness} = await engines({steps: () => [textStep("Hello!")]});

      const streamed = await post(harness.agent, {prompt: "Hi"});

      const rows = await rowsOfHistory(historyIdOf(streamed));
      const traceId = rows.find((row) => row.type === "assistant")?.traceId;
      expect(await registerObsSpan().countDocuments({traceId})).toBeGreaterThan(0);
      expect(await registerObsTrace().countDocuments({})).toBe(1);
    });

    it("gives two turns of one chat two different trace ids", async () => {
      const {harness} = await engines({steps: () => [textStep("One"), textStep("Two")]});

      const first = await post(harness.agent, {prompt: "Hi"});
      await post(harness.agent, {historyId: historyIdOf(first), prompt: "Again"});

      const ids = (await rowsOfHistory(historyIdOf(first)))
        .filter((row) => row.type === "assistant")
        .map((row) => row.traceId);
      expect(ids).toHaveLength(2);
      expect(ids[0]).not.toBe(ids[1]);
    });
  });
});

describe("/gpt/prompt per-request API key on the harness engine", () => {
  const MessageModel = registerHarnessMessage();
  const ConversationModel = registerHarnessConversation();
  const TaskModel = registerHarnessTask();

  const keyOnlyApp = ({
    createModelFn,
    harness,
    model,
  }: {
    createModelFn: (apiKey: string, modelId?: string) => LanguageModel;
    harness: Harness;
    model: ScriptedModel;
  }): express.Application =>
    buildHarnessApp({asks: true, createModelFn, harness, model, withService: false});

  const modelFactory = (
    model: ScriptedModel
  ): ((apiKey: string, modelId?: string) => LanguageModel) & {
    mock: {calls: unknown[][]};
  } => mock((_apiKey: string, _modelId?: string) => model as unknown as LanguageModel) as never;

  beforeAll(async () => {
    createLocalObservabilityPlugin();
    registerObsSpan();
    registerObsTrace();
    await ensureTestUsers();
  });

  beforeEach(async () => {
    resetObservabilityApp();
    new ObservabilityApp({plugins: [createLocalObservabilityPlugin()]});
    await Promise.all([
      GptHistory.collection.deleteMany({}),
      MessageModel.deleteMany({}),
      ConversationModel.deleteMany({}),
      TaskModel.deleteMany({}),
      registerObsTrace().deleteMany({}),
      registerObsSpan().deleteMany({}),
    ]);
  });

  afterEach(async () => {
    setSystemTime();
    resetObservabilityApp();
    await Promise.all(processes.splice(0).map(({harness}) => harness.stop()));
  });

  describe("an answer for a history that does not exist", () => {
    const answerBody = (): Record<string, unknown> => ({
      askResponse: {action: "accept", content: {confirmed: true}, toolCallId: "call_missing"},
      historyId: new mongoose.Types.ObjectId().toHexString(),
    });
    const expectNothingWritten = async (): Promise<void> => {
      expect(await GptHistory.countDocuments({})).toBe(0);
      expect(await ConversationModel.countDocuments({})).toBe(0);
      expect(await GptRequestClaim.countDocuments({})).toBe(0);
    };

    beforeEach(async () => {
      await GptRequestClaim.deleteMany({});
    });

    it("is a 404 that writes nothing without a model factory", async () => {
      const model = createScriptedModel({steps: [textStep("unused")]});
      const {harness} = await openProcess({model});
      const agent = await authAsUser(buildHarnessApp({asks: true, harness, model}), "notAdmin");

      expect((await post(agent, answerBody())).status).toBe(404);
      expect((await post(agent, answerBody(), {"x-request-id": "answer-1"})).status).toBe(404);
      await expectNothingWritten();
      expect(model.doStream).not.toHaveBeenCalled();
    });

    it("is a 404 that writes nothing with a model factory, with or without a key", async () => {
      const model = createScriptedModel({steps: [textStep("unused")]});
      const {harness} = await openProcess({model});
      const agent = await authAsUser(
        keyOnlyApp({createModelFn: modelFactory(model), harness, model}),
        "notAdmin"
      );

      expect((await post(agent, answerBody())).status).toBe(404);
      expect((await post(agent, answerBody(), {"x-ai-api-key": API_KEY})).status).toBe(404);
      expect(
        (await post(agent, answerBody(), {"x-ai-api-key": API_KEY, "x-request-id": "answer-2"}))
          .status
      ).toBe(404);
      await expectNothingWritten();
    });
  });

  it("hands the header key to the model factory and answers", async () => {
    const model = createScriptedModel({steps: [textStep("Keyed reply")]});
    const {harness} = await openProcess({model});
    const createModelFn = modelFactory(model);
    const agent = await authAsUser(keyOnlyApp({createModelFn, harness, model}), "notAdmin");

    const streamed = await post(agent, {prompt: "Hi"}, {"x-ai-api-key": API_KEY});

    expect(streamed.status).toBe(200);
    expect(frameWith(streamed, "text").text).toBe("Keyed reply");
    expect(createModelFn.mock.calls.map((call) => call[0])).toContain(API_KEY);
  });

  it("marks the conversation as needing a key without storing the key", async () => {
    const model = createScriptedModel({steps: [textStep("Keyed reply")]});
    const {harness} = await openProcess({model});
    const agent = await authAsUser(
      keyOnlyApp({createModelFn: modelFactory(model), harness, model}),
      "notAdmin"
    );

    await post(agent, {prompt: "Hi"}, {"x-ai-api-key": API_KEY});

    const stored = await registerHarnessConversation().findOneOrNone({});
    expect(stored?.requiresApiKey).toBe(true);
    expect(JSON.stringify(stored)).not.toContain(API_KEY);
  });

  it("never writes the key to Mongo, logs or spans", async () => {
    const model = createScriptedModel({
      steps: [toolCallStep(PLAN_ASK_CALL), textStep("Thanks.")],
    });
    const {harness} = await openProcess({model});
    const agent = await authAsUser(
      keyOnlyApp({createModelFn: modelFactory(model), harness, model}),
      "notAdmin"
    );
    const logged: unknown[] = [];
    const spies = (["debug", "error", "info", "warn"] as const).map((level) =>
      spyOn(logger, level).mockImplementation(((...args: unknown[]) => {
        logged.push(args);
        return logger;
      }) as never)
    );

    try {
      const paused = await post(agent, {prompt: "Set up"}, {"x-ai-api-key": API_KEY});
      await post(
        agent,
        {
          askResponse: {toolCallId: "call_plan", ...TEAM_ANSWER},
          historyId: historyIdOf(paused),
        },
        {"x-ai-api-key": API_KEY}
      );
    } finally {
      for (const spy of spies) {
        spy.mockRestore();
      }
    }

    expect(await allDocumentsJson()).not.toContain(API_KEY);
    expect(JSON.stringify(logged)).not.toContain(API_KEY);
    expect(await registerObsSpan().countDocuments({})).toBeGreaterThan(0);
  });

  it("uses a newer header key for the next turn", async () => {
    const model = createScriptedModel({steps: [textStep("One"), textStep("Two")]});
    const {harness} = await openProcess({model});
    const createModelFn = modelFactory(model);
    const agent = await authAsUser(keyOnlyApp({createModelFn, harness, model}), "notAdmin");

    const first = await post(agent, {prompt: "Hi"}, {"x-ai-api-key": API_KEY});
    await post(
      agent,
      {historyId: historyIdOf(first), prompt: "Again"},
      {"x-ai-api-key": OTHER_API_KEY}
    );

    const keys = createModelFn.mock.calls.map((call) => call[0]);
    expect(keys[0]).toBe(API_KEY);
    expect(keys.at(-1)).toBe(OTHER_API_KEY);
  });

  it("ends a resumed turn with per-request-api-key-missing on an instance without the key, and the next prompt with the key works", async () => {
    const first = createScriptedModel({steps: [toolCallStep(PLAN_ASK_CALL)]});
    const processOne = await openProcess({leaseMs: LEASE_MS, model: first, ownerId: "process-1"});
    const owner = await authAsUser(
      keyOnlyApp({createModelFn: modelFactory(first), harness: processOne.harness, model: first}),
      "notAdmin"
    );
    const paused = await post(owner, {prompt: "Set up"}, {"x-ai-api-key": API_KEY});
    const historyId = historyIdOf(paused);
    processOne.die();
    await processOne.harness.stop();
    processes.splice(processes.indexOf(processOne), 1);

    const second = createScriptedModel({
      steps: [textStep("Setting up."), textStep("Fresh reply.")],
    });
    const processTwo = await openProcess({leaseMs: LEASE_MS, model: second, ownerId: "process-2"});
    const createModelFn = modelFactory(second);
    const restarted = await authAsUser(
      keyOnlyApp({createModelFn, harness: processTwo.harness, model: second}),
      "notAdmin"
    );

    const resumed = await post(restarted, {
      askResponse: {toolCallId: "call_plan", ...TEAM_ANSWER},
      historyId,
    });

    expect(resumed.status).toBe(200);
    const kinds = kindsOf(resumed);
    expect(frameWith(resumed, "error").error).toBe("per-request-api-key-missing");
    // Nothing of the answer was accepted or recorded, so its error says it was refused, even
    // though `{done}` follows it.
    expect(frameWith(resumed, "error").refused).toBe(true);
    expect(kinds.at(-1)).toBe("done");
    expect(kinds.indexOf("error")).toBeLessThan(kinds.indexOf("done"));
    expect(second.doStream).not.toHaveBeenCalled();
    expect(createModelFn).not.toHaveBeenCalled();
    // The failed turn made no output, so the answered ask is pending again and the same answer
    // is not refused with 409.
    const stored = await GptHistory.findById(historyId).lean();
    expect(stored?.pendingAsk?.toolCallId).toBe("call_plan");
    const retriedAnswer = await post(
      restarted,
      {askResponse: {toolCallId: "call_plan", ...TEAM_ANSWER}, historyId},
      {"x-ai-api-key": API_KEY}
    );
    expect(retriedAnswer.status).toBe(200);
    expect(kindsOf(retriedAnswer)).not.toContain("error");

    const next = await post(restarted, {historyId, prompt: "Try again"}, {"x-ai-api-key": API_KEY});

    expect(next.status).toBe(200);
    expect(kindsOf(next).at(-1)).toBe("done");
    expect(kindsOf(next)).not.toContain("error");
    expect(createModelFn.mock.calls.map((call) => call[0])).toContain(API_KEY);
  });

  it("forgets the key 24 hours after its last use", async () => {
    const model = createScriptedModel({
      steps: [toolCallStep(PLAN_ASK_CALL), textStep("Never reached.")],
    });
    const {harness} = await openProcess({model});
    const app = keyOnlyApp({createModelFn: modelFactory(model), harness, model});
    const agent = await authAsUser(app, "notAdmin");
    const paused = await post(agent, {prompt: "Set up"}, {"x-ai-api-key": API_KEY});
    const historyId = historyIdOf(paused);

    setSystemTime(new Date(Date.now() + 24 * HOUR_MS + 60_000));
    // The access token expires with the clock, so sign in again on the same instance.
    const laterAgent = await authAsUser(app, "notAdmin");
    const expired = await post(laterAgent, {
      askResponse: {toolCallId: "call_plan", ...TEAM_ANSWER},
      historyId,
    });

    expect(frameWith(expired, "error").error).toBe("per-request-api-key-missing");
    expect(kindsOf(expired).at(-1)).toBe("done");
  });

  it("keeps the key while it is used within 24 hours", async () => {
    const model = createScriptedModel({
      steps: [toolCallStep(PLAN_ASK_CALL), textStep("Resumed.")],
    });
    const {harness} = await openProcess({model});
    const createModelFn = modelFactory(model);
    const app = keyOnlyApp({createModelFn, harness, model});
    const agent = await authAsUser(app, "notAdmin");
    const paused = await post(agent, {prompt: "Set up"}, {"x-ai-api-key": API_KEY});
    const historyId = historyIdOf(paused);
    const callsBefore = createModelFn.mock.calls.length;

    setSystemTime(new Date(Date.now() + 23 * HOUR_MS));
    // The access token expires with the clock, so sign in again on the same instance.
    const laterAgent = await authAsUser(app, "notAdmin");
    const resumed = await post(laterAgent, {
      askResponse: {toolCallId: "call_plan", ...TEAM_ANSWER},
      historyId,
    });

    expect(kindsOf(resumed)).not.toContain("error");
    expect(frameWith(resumed, "text").text).toBe("Resumed.");
    expect(createModelFn.mock.calls.length).toBeGreaterThan(callsBefore);
    expect(createModelFn.mock.calls.at(-1)?.[0]).toBe(API_KEY);
  });
});
