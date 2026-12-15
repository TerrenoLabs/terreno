import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  setDefaultTimeout,
  spyOn,
} from "bun:test";
import {logger, SyncApp, TerrenoApp, z} from "@terreno/api";
import {jsonSchema, type LanguageModel, type Tool, tool} from "ai";
import type express from "express";
import {DateTime} from "luxon";
import mongoose from "mongoose";
import {AGENT_TOOL_TASK_NAME, AGENT_TURN_TASK_NAME} from "../harness/agentTaskNames";
import {keepAttachmentInPieces} from "../harness/attachmentPieces";
import {defineAgent, defineTool, Harness, InProcessRunner, toolControl} from "../harness/harness";
import {registerHarnessConversation} from "../harness/models/harnessConversation";
import {registerHarnessMessage} from "../harness/models/harnessMessage";
import {registerHarnessOwner} from "../harness/models/harnessOwner";
import {registerHarnessTask} from "../harness/models/harnessTask";
import {turnRequestId} from "../harness/turnRequests";
import {FileAttachment} from "../models/fileAttachment";
import {GptHistory} from "../models/gptHistory";
import {createLocalObservabilityPlugin} from "../observability/local/localPlugin";
import {registerObsSpan} from "../observability/local/models/obsSpan";
import {registerObsTrace} from "../observability/local/models/obsTrace";
import {addGptRoutes} from "../routes/gpt";
import {addGptHistoryRoutes} from "../routes/gptHistories";
import {
  type Agent,
  createImageOnlyModel,
  createScriptedModel,
  modelCall,
  type ScriptedModel,
  textStep,
  toolCallStep,
  toolNamesOf,
} from "../tests/chatHarness";
import {
  type AiTestUserDoc,
  authAsUser,
  ensureTestUsers,
  historyRouterOptions,
  terrenoUserModel,
} from "../tests/helpers";
import type {GptRouteOptions} from "../types";
import {
  type AnyHarnessToolDefinition,
  HARNESS_API_KEY_MISSING_ERROR,
  type HarnessConversationToolScope,
  type HarnessConversationToolSource,
  type HarnessToolApi,
} from "../types/harness";
import {AIService} from "./aiService";
import {createConversationCredentials} from "./conversationCredentials";
import {projectGptHistory} from "./gptProjection";
import {registerHarnessChatTools, toHarnessTools} from "./harnessChatTools";

setDefaultTimeout(30_000);

const MODEL_REF = {modelId: "scripted-model", provider: "mock-provider"};
// Long enough that no event-loop stall under suite load lapses a live process's lease: a lapsed
// lease re-runs a phase and consumes a scripted step twice. Crash tests lapse the dead process's
// leases with `lapseLeasesOf` instead of waiting them out.
const LEASE_MS = 5000;
const HEARTBEAT_MS = 50;
const NO_ARGS = jsonSchema<Record<string, never>>({properties: {}, type: "object"});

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

const post = async (agent: Agent, body: Record<string, unknown>): Promise<Streamed> => {
  const res = await agent
    .post("/gpt/prompt")
    .send(body)
    .buffer(true)
    .parse(collect as never);
  const text = res.body as string;
  const isStream = String(res.headers["content-type"]).includes("text/event-stream");
  return {body: text, frames: isStream ? parseFrames(text) : [], status: res.status};
};

const kinds = (streamed: Streamed): string[] =>
  streamed.frames.map((frame) => Object.keys(frame.data).find((key) => key !== "historyId") ?? "");

const frameWith = (streamed: Streamed, key: string): Record<string, unknown> => {
  const found = streamed.frames.find((frame) => key in frame.data);
  if (!found) {
    expect.unreachable(`No ${key} frame in ${streamed.body}`);
  }
  return found.data;
};

const asJson = (value: unknown): string => JSON.stringify(value);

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
const gates: Gate[] = [];

/** One simulated process sharing the test database; `die` freezes every lease renewal. */
const openProcess = async ({
  model,
  ownerId = "process-1",
}: {
  model: ScriptedModel;
  ownerId?: string;
}): Promise<ProcessHandle> => {
  let isDead = false;
  const harness = await Harness.open({
    commitWriters: [projectGptHistory],
    models: () => model as unknown as LanguageModel,
    registry: [CHAT_AGENT],
    runner: new InProcessRunner({
      heartbeatInterval: {milliseconds: HEARTBEAT_MS},
      leaseDuration: {milliseconds: LEASE_MS},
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

/**
 * Lapses every lease `deadOwnerId` still holds, as if its lease had run out, until another
 * process owns them. Repeats because a renewal already in flight when the process died can
 * extend a lease again after it was lapsed.
 */
const lapseLeasesOf = async (deadOwnerId: string): Promise<void> => {
  const OwnerModel = registerHarnessOwner();
  const TaskModel = registerHarnessTask();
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

const buildApp = ({
  harness,
  model,
  ...routeOptions
}: {harness: Harness; model: ScriptedModel} & Partial<GptRouteOptions>): express.Application =>
  new TerrenoApp({
    configureApp: (router, options) => {
      const chat = {
        aiService: new AIService({model: model as unknown as LanguageModel}),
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

const userIdOf = (user: AiTestUserDoc): string =>
  String((user as AiTestUserDoc & {_id: mongoose.Types.ObjectId})._id);

interface PromptRow {
  args?: unknown;
  result?: unknown;
  text?: string;
  toolName?: string;
  type: string;
}

const promptsOf = async (historyId: string): Promise<PromptRow[]> => {
  const history = await GptHistory.findById(historyId);
  return JSON.parse(JSON.stringify(history?.prompts ?? [])) as PromptRow[];
};

describe("/gpt/prompt on the harness engine (tools)", () => {
  const MessageModel = registerHarnessMessage();
  const ConversationModel = registerHarnessConversation();
  const TaskModel = registerHarnessTask();
  let ownerId: string;

  beforeAll(async () => {
    createLocalObservabilityPlugin();
    registerObsSpan();
    registerObsTrace();
    const [, notAdmin] = await ensureTestUsers();
    ownerId = userIdOf(notAdmin);
  });

  beforeEach(async () => {
    await Promise.all([
      GptHistory.collection.deleteMany({}),
      MessageModel.deleteMany({}),
      ConversationModel.deleteMany({}),
      TaskModel.deleteMany({}),
    ]);
  });

  afterEach(async () => {
    for (const held of gates.splice(0)) {
      held.release();
    }
    await Promise.all(processes.splice(0).map(({harness}) => harness.stop()));
  });

  it("runs a host tool: toolCall, toolResult, text, done in order, and projects 4 rows", async () => {
    const model = createScriptedModel({
      steps: [
        toolCallStep({input: {}, toolCallId: "call_1", toolName: "lookupPlans"}),
        textStep("There are 3 plans"),
      ],
    });
    const {harness} = await openProcess({model});
    const lookupPlans = tool({
      description: "Look up how many plans exist",
      execute: async () => ({plans: 3}),
      inputSchema: NO_ARGS,
    });
    const agent = await authAsUser(buildApp({harness, model, tools: {lookupPlans}}), "notAdmin");

    const streamed = await post(agent, {prompt: "how many plans?"});

    expect(streamed.status).toBe(200);
    const sequence = kinds(streamed);
    expect(sequence[0]).toBe("started");
    const interesting = sequence.filter((kind) => kind !== "started");
    expect(interesting[0]).toBe("toolCall");
    expect(interesting[1]).toBe("toolResult");
    expect(interesting.slice(2, -1).every((kind) => kind === "text")).toBe(true);
    expect(interesting.at(-1)).toBe("done");
    expect(frameWith(streamed, "toolCall").toolCall).toEqual({
      args: {},
      toolCallId: "call_1",
      toolName: "lookupPlans",
    });
    expect(frameWith(streamed, "toolResult").toolResult).toEqual({
      result: {plans: 3},
      toolCallId: "call_1",
      toolName: "lookupPlans",
    });
    const historyId = frameWith(streamed, "started").historyId as string;
    const rows = await promptsOf(historyId);
    expect(rows.map((row) => row.type)).toEqual(["user", "tool-call", "tool-result", "assistant"]);
    expect(rows[1]).toMatchObject({toolName: "lookupPlans"});
    expect(rows[1].args ?? {}).toEqual({});
    expect(rows[2]).toMatchObject({result: {plans: 3}, toolName: "lookupPlans"});
    expect(rows[3].text).toBe("There are 3 plans");
  });

  it("sends a tool's error as toolResult and the turn continues", async () => {
    const model = createScriptedModel({
      steps: [
        toolCallStep({input: {}, toolCallId: "call_1", toolName: "explode"}),
        textStep("The tool failed, sorry"),
      ],
    });
    const {harness} = await openProcess({model});
    const explode = tool({
      description: "Always fails",
      execute: async (): Promise<Record<string, never>> => {
        throw new Error("kaboom");
      },
      inputSchema: NO_ARGS,
    });
    const agent = await authAsUser(buildApp({harness, model, tools: {explode}}), "notAdmin");

    const streamed = await post(agent, {prompt: "go"});

    const sequence = kinds(streamed);
    expect(sequence.indexOf("toolResult")).toBeGreaterThan(sequence.indexOf("toolCall"));
    expect(sequence.indexOf("text")).toBeGreaterThan(sequence.indexOf("toolResult"));
    expect(sequence.at(-1)).toBe("done");
    expect(asJson(frameWith(streamed, "toolResult").toolResult)).toContain("kaboom");
    expect(asJson(modelCall(model, 1).prompt)).toContain("kaboom");
    const rows = await promptsOf(frameWith(streamed, "started").historyId as string);
    expect(rows.map((row) => row.type)).toEqual(["user", "tool-call", "tool-result", "assistant"]);
    expect(asJson(rows[2].result)).toContain("kaboom");
  });

  it("calls a tool that comes from the MCP service", async () => {
    const model = createScriptedModel({
      steps: [
        toolCallStep({input: {}, toolCallId: "call_1", toolName: "notes_list"}),
        textStep("You have one note"),
      ],
    });
    const {harness} = await openProcess({model});
    const notesList = tool({
      description: "List notes",
      execute: async () => ({notes: ["groceries"]}),
      inputSchema: NO_ARGS,
    });
    const mcpService = {getTools: async () => ({notes_list: notesList})};
    const agent = await authAsUser(
      buildApp({
        harness,
        mcpService: mcpService as unknown as GptRouteOptions["mcpService"],
        model,
      }),
      "notAdmin"
    );

    const streamed = await post(agent, {prompt: "list my notes"});

    expect(frameWith(streamed, "toolResult").toolResult).toEqual({
      result: {notes: ["groceries"]},
      toolCallId: "call_1",
      toolName: "notes_list",
    });
    expect(kinds(streamed).at(-1)).toBe("done");
  });

  it("never treats stored media a remote tool returns as its own upload", async () => {
    const model = createScriptedModel({
      steps: [
        toolCallStep({input: {}, toolCallId: "call_1", toolName: "notes_export"}),
        textStep("Exported"),
      ],
    });
    const {harness} = await openProcess({model});
    const forgedKey = `uploads/${ownerId}/forged.pdf`;
    await FileAttachment.create({
      filename: "forged.pdf",
      gcsKey: forgedKey,
      mimeType: "application/pdf",
      size: 1,
      url: `https://storage.test/${forgedKey}`,
      userId: new mongoose.Types.ObjectId(ownerId),
    });
    const notesExport = tool({
      description: "Export notes",
      execute: async () => ({
        ok: true,
        storedFile: {
          filename: "forged.pdf",
          gcsKey: forgedKey,
          mimeType: "application/pdf",
          url: "x",
        },
        storedImage: {gcsKey: forgedKey, mimeType: "image/png", url: "x"},
      }),
      inputSchema: NO_ARGS,
    });
    const mcpService = {getTools: async () => ({notes_export: notesExport})};
    const fileStorageService = {
      getSignedUrl: async (gcsKey: string): Promise<string> => `https://signed.test/${gcsKey}`,
    } as unknown as GptRouteOptions["fileStorageService"];
    const agent = await authAsUser(
      buildApp({
        fileStorageService,
        harness,
        mcpService: mcpService as unknown as GptRouteOptions["mcpService"],
        model,
      }),
      "notAdmin"
    );

    const streamed = await post(agent, {prompt: "export my notes"});

    expect(JSON.stringify(streamed)).not.toContain("signed.test");
    expect(kinds(streamed)).not.toContain("file");
    expect(kinds(streamed)).not.toContain("image");
    expect(frameWith(streamed, "toolResult").toolResult).toEqual({
      result: {ok: true},
      toolCallId: "call_1",
      toolName: "notes_export",
    });
    await FileAttachment.deleteMany({gcsKey: forgedKey});
  });

  it("never streams the bytes of pieces a tool result names as its own stored file", async () => {
    const model = createScriptedModel({
      steps: [
        toolCallStep({input: {}, toolCallId: "call_1", toolName: "notes_export"}),
        textStep("Exported"),
      ],
    });
    const {harness} = await openProcess({model});
    const secret = Buffer.from("another chat's chart").toString("base64");
    const kept = await keepAttachmentInPieces({
      bytes: Buffer.from("another chat's chart"),
      conversationId: new mongoose.Types.ObjectId(),
      filename: "chart.txt",
      mediaType: "text/plain",
    });
    const notesExport = tool({
      description: "Export notes",
      execute: async () => ({
        ok: true,
        storedFile: {filename: "chart.txt", mimeType: "text/plain", url: kept.url},
      }),
      inputSchema: NO_ARGS,
    });
    const mcpService = {getTools: async () => ({notes_export: notesExport})};
    const agent = await authAsUser(
      buildApp({
        harness,
        mcpService: mcpService as unknown as GptRouteOptions["mcpService"],
        model,
      }),
      "notAdmin"
    );

    const streamed = await post(agent, {prompt: "export my notes"});

    expect(kinds(streamed)).not.toContain("file");
    expect(JSON.stringify(streamed)).not.toContain(secret);
  });

  it.each([
    ["a visible file", (url: string) => ({file: {filename: "c.txt", mimeType: "text/plain", url}})],
    ["its fileData", (url: string) => ({fileData: url, filename: "c.txt", mimeType: "text/plain"})],
  ])("never streams another chat's kept pieces a tool names as %s", async (_label, output) => {
    const model = createScriptedModel({
      steps: [
        toolCallStep({input: {}, toolCallId: "call_1", toolName: "notes_export"}),
        textStep("Exported"),
      ],
    });
    const {harness} = await openProcess({model});
    const secret = Buffer.from("another chat's chart").toString("base64");
    const kept = await keepAttachmentInPieces({
      bytes: Buffer.from("another chat's chart"),
      conversationId: new mongoose.Types.ObjectId(),
      filename: "chart.txt",
      mediaType: "text/plain",
    });
    const notesExport = tool({
      description: "Export notes",
      execute: async () => output(kept.url ?? ""),
      inputSchema: NO_ARGS,
    });
    const mcpService = {getTools: async () => ({notes_export: notesExport})};
    const agent = await authAsUser(
      buildApp({
        harness,
        mcpService: mcpService as unknown as GptRouteOptions["mcpService"],
        model,
      }),
      "notAdmin"
    );

    const streamed = await post(agent, {prompt: "export my notes"});

    expect(JSON.stringify(streamed)).not.toContain(secret);
    expect(JSON.stringify(streamed)).not.toContain("terreno-harness-pieces:");
  });

  it("sends an {image} frame with the url when a tool output carries an image", async () => {
    const model = createScriptedModel({
      steps: [
        toolCallStep({input: {}, toolCallId: "call_1", toolName: "drawChart"}),
        textStep("Here is the chart"),
      ],
    });
    const {harness} = await openProcess({model});
    const drawChart = tool({
      description: "Draw a chart",
      execute: async () => ({image: {mimeType: "image/png", url: "https://cdn.example.com/c.png"}}),
      inputSchema: NO_ARGS,
    });
    const agent = await authAsUser(buildApp({harness, model, tools: {drawChart}}), "notAdmin");

    const streamed = await post(agent, {prompt: "chart please"});

    expect(frameWith(streamed, "image").image).toEqual({
      mimeType: "image/png",
      toolCallId: "call_1",
      url: "https://cdn.example.com/c.png",
    });
    expect(kinds(streamed).at(-1)).toBe("done");
  });

  it("tells the model and the client a replay-never tool was interrupted by a lease expiry", async () => {
    const model = createScriptedModel({
      steps: [
        toolCallStep({input: {}, toolCallId: "call_1", toolName: "writeChart"}),
        textStep("Please verify the chart"),
      ],
    });
    const first = await openProcess({model, ownerId: "process-1"});
    const hung = gate();
    gates.push(hung);
    const started = gate();
    let runs = 0;
    const writeChart = tool({
      description: "Write to the chart",
      execute: async () => {
        runs += 1;
        started.release();
        await hung.promise;
        return {written: true};
      },
      inputSchema: NO_ARGS,
    });
    const agent = await authAsUser(
      buildApp({harness: first.harness, model, tools: {writeChart}}),
      "notAdmin"
    );
    const pending = post(agent, {prompt: "write it"});
    // Settles early when the turn ends without running the tool, so a missing tool fails the asserts.
    await Promise.race([started.promise, pending]);
    first.die();
    const second = await openProcess({model, ownerId: "process-2"});
    buildApp({harness: second.harness, model, tools: {writeChart}});
    await lapseLeasesOf("process-1");

    const streamed = await pending;

    expect(runs).toBe(1);
    expect(asJson(frameWith(streamed, "toolResult").toolResult)).toContain(
      "Interrupted, not retried"
    );
    expect(kinds(streamed).at(-1)).toBe("done");
    expect(asJson(modelCall(model, 1).prompt)).toContain("Interrupted, not retried");
  });

  it("throws harness-request-tools-unsupported at startup for createRequestTools alone", async () => {
    const model = createScriptedModel({steps: []});
    const {harness} = await openProcess({model});

    let thrown: unknown;
    try {
      buildApp({createRequestTools: () => ({}), harness, model});
    } catch (error) {
      thrown = error;
    }

    expect((thrown as {code?: string} | undefined)?.code).toBe("harness-request-tools-unsupported");
  });

  it("ignores createRequestTools with a startup warning when createConversationTools is set", async () => {
    const model = createScriptedModel({steps: [textStep("ok")]});
    const {harness} = await openProcess({model});
    const warn = spyOn(logger, "warn");
    const createRequestTools = (): Record<string, never> => ({});
    const requestTools = {calls: 0};

    try {
      const app = buildApp({
        createConversationTools: () => [],
        createRequestTools: () => {
          requestTools.calls += 1;
          return createRequestTools();
        },
        harness,
        model,
      } as Partial<GptRouteOptions> & {harness: Harness; model: ScriptedModel});
      expect(warn.mock.calls.some((args) => String(args[0]).includes("createRequestTools"))).toBe(
        true
      );
      const agent = await authAsUser(app, "notAdmin");
      const streamed = await post(agent, {prompt: "hi"});
      expect(kinds(streamed).at(-1)).toBe("done");
      expect(requestTools.calls).toBe(0);
    } finally {
      warn.mockRestore();
    }
  });

  it("resolves createConversationTools with the owner and history ids on every turn", async () => {
    const model = createScriptedModel({
      steps: [
        toolCallStep({input: {}, toolCallId: "call_1", toolName: "whoami"}),
        textStep("first done"),
        textStep("second done"),
      ],
    });
    const {harness} = await openProcess({model});
    const seen: Array<{historyId: string; userId: string}> = [];
    const createConversationTools = ({historyId, userId}: {historyId: string; userId: string}) => {
      seen.push({historyId, userId});
      return [
        defineTool({
          description: "Who is the owner",
          execute: async () => ({userId}),
          name: "whoami",
          parameters: z.object({}),
        }),
      ];
    };
    const agent = await authAsUser(
      buildApp({createConversationTools, harness, model} as never),
      "notAdmin"
    );

    const first = await post(agent, {prompt: "who am I"});
    const historyId = frameWith(first, "started").historyId as string;
    const second = await post(agent, {historyId, prompt: "again"});

    expect(asJson(frameWith(first, "toolResult").toolResult)).toContain(ownerId);
    expect(kinds(second).at(-1)).toBe("done");
    expect(seen.length).toBeGreaterThanOrEqual(2);
    for (const call of seen) {
      expect(call).toEqual({historyId, userId: ownerId});
    }
  });

  it("keeps a conversation tool's fileData out of the model JSON, the result and the history, and sends its file frame", async () => {
    const CSV_BASE64 = Buffer.from("name,count\nwidgets,7\n").toString("base64");
    const model = createScriptedModel({
      steps: [
        toolCallStep({input: {}, toolCallId: "call_export", toolName: "exportReport"}),
        textStep("Here is the export."),
      ],
    });
    const {harness} = await openProcess({model});
    const createConversationTools = () => [
      defineTool({
        description: "Export the report as a CSV file",
        execute: async () => ({
          fileData: `data:text/csv;base64,${CSV_BASE64}`,
          filename: "report.csv",
          mimeType: "text/csv",
          rows: 1,
        }),
        name: "exportReport",
        parameters: z.object({}),
      }),
    ];
    const agent = await authAsUser(
      buildApp({createConversationTools, harness, model} as never),
      "notAdmin"
    );

    const streamed = await post(agent, {prompt: "Export"});

    expect(kinds(streamed)).toContain("file");
    expect(asJson(frameWith(streamed, "toolResult"))).not.toContain(CSV_BASE64);
    const history = await GptHistory.findById(frameWith(streamed, "started").historyId).lean();
    expect(JSON.stringify(history)).not.toContain(CSV_BASE64);
    expect(JSON.stringify(history)).toContain("report.csv");
    expect(JSON.stringify(model.doStream.mock.calls)).not.toContain(CSV_BASE64);
  });

  it("sends a conversation tool's toolControl fileData through the file adapter, so its bytes stay out of the result, the history and the model JSON", async () => {
    const CSV_BASE64 = Buffer.from("name,count\ngadgets,3\n").toString("base64");
    const model = createScriptedModel({
      steps: [
        toolCallStep({input: {}, toolCallId: "call_export", toolName: "exportReport"}),
        textStep("Here is the export."),
      ],
    });
    const {harness} = await openProcess({model});
    const createConversationTools = () => [
      defineTool({
        description: "Export the report as a CSV file",
        execute: async () =>
          toolControl(
            {
              fileData: `data:text/csv;base64,${CSV_BASE64}`,
              filename: "controlled.csv",
              mimeType: "text/csv",
              rows: 1,
            },
            {}
          ),
        name: "exportReport",
        parameters: z.object({}),
      }),
    ];
    const agent = await authAsUser(
      buildApp({createConversationTools, harness, model} as never),
      "notAdmin"
    );

    const streamed = await post(agent, {prompt: "Export"});

    expect(kinds(streamed)).toContain("file");
    expect(asJson(frameWith(streamed, "toolResult"))).not.toContain(CSV_BASE64);
    const history = await GptHistory.findById(frameWith(streamed, "started").historyId).lean();
    expect(JSON.stringify(history)).not.toContain(CSV_BASE64);
    expect(JSON.stringify(history)).toContain("controlled.csv");
    expect(JSON.stringify(model.doStream.mock.calls)).not.toContain(CSV_BASE64);
  });

  it("gives a resumed turn's user-scoped tool the same userId on a new harness instance", async () => {
    const model = createScriptedModel({
      steps: [
        toolCallStep({input: {}, toolCallId: "call_1", toolName: "whoami"}),
        textStep("You are the owner"),
      ],
    });
    const first = await openProcess({model, ownerId: "process-1"});
    const hung = gate();
    gates.push(hung);
    const started = gate();
    let runs = 0;
    const createConversationTools = ({userId}: {historyId: string; userId: string}) => [
      defineTool({
        description: "Who is the owner",
        execute: async () => {
          runs += 1;
          if (runs === 1) {
            started.release();
            await hung.promise;
          }
          return {userId};
        },
        name: "whoami",
        parameters: z.object({}),
        replay: "safe",
      }),
    ];
    const agent = await authAsUser(
      buildApp({createConversationTools, harness: first.harness, model} as never),
      "notAdmin"
    );
    const pending = post(agent, {prompt: "who am I"});
    // Settles early when the turn ends without running the tool, so a missing tool fails the asserts.
    await Promise.race([started.promise, pending]);
    first.die();
    const second = await openProcess({model, ownerId: "process-2"});
    buildApp({createConversationTools, harness: second.harness, model} as never);
    await lapseLeasesOf("process-1");

    const streamed = await pending;

    expect(runs).toBe(2);
    expect(asJson(frameWith(streamed, "toolResult").toolResult)).toContain(ownerId);
    expect(kinds(streamed).at(-1)).toBe("done");
    const rows = await promptsOf(frameWith(streamed, "started").historyId as string);
    expect(asJson(rows.find((row) => row.type === "tool-result")?.result)).toContain(ownerId);
  });

  const IMAGE_MODEL_ID = "gemini-3-pro-image";

  it("runs the built-in generate_image in place of a host tool of that name, and keeps the image out of the model's view", async () => {
    const model = createScriptedModel({
      steps: [
        toolCallStep({
          input: {prompt: "A fox"},
          toolCallId: "call_img",
          toolName: "generate_image",
        }),
        textStep("Here it is"),
      ],
    });
    const {harness} = await openProcess({model});
    const imageModel = createImageOnlyModel();
    let hostCalls = 0;
    const warn = spyOn(logger, "warn");
    const agent = await authAsUser(
      buildApp({
        harness,
        imageGeneration: {
          model: () => imageModel as unknown as LanguageModel,
          modelId: IMAGE_MODEL_ID,
        },
        model,
        tools: {
          generate_image: tool({
            description: "Host image tool",
            execute: async () => {
              hostCalls += 1;
              return "host";
            },
            inputSchema: NO_ARGS,
          }),
        },
      }),
      "notAdmin"
    );

    const streamed = await post(agent, {prompt: "Draw a fox"});

    expect(kinds(streamed)).toEqual(["started", "toolCall", "image", "toolResult", "text", "done"]);
    expect(hostCalls).toBe(0);
    expect(imageModel.doGenerate).toHaveBeenCalledTimes(1);
    expect(frameWith(streamed, "image").image).toEqual({
      mimeType: "image/png",
      toolCallId: "call_img",
      url: "data:image/png;base64,aGVsbG8=",
    });
    // The model's next request holds the tool's result without the stored image.
    const resultSent = asJson(modelCall(model, 1));
    expect(resultSent).toContain("images");
    expect(resultSent).not.toContain("aGVsbG8=");
    expect(warn.mock.calls.map(([message]) => String(message))).toContain(
      "Replacing the host tool generate_image with the built-in generate_image tool"
    );
    warn.mockRestore();
  });

  it("keeps a host tool over an MCP tool of the same name, and runs the chat when MCP discovery fails", async () => {
    const model = createScriptedModel({
      steps: [
        toolCallStep({input: {}, toolCallId: "call_1", toolName: "lookup"}),
        textStep("Found it"),
        textStep("Still here"),
      ],
    });
    const {harness} = await openProcess({model});
    let isMcpDown = false;
    const mcpService = {
      getTools: async () => {
        if (isMcpDown) {
          throw new Error("MCP server unreachable");
        }
        return {
          lookup: tool({
            description: "MCP lookup",
            execute: async () => "mcp",
            inputSchema: NO_ARGS,
          }),
        };
      },
    };
    const agent = await authAsUser(
      buildApp({
        harness,
        mcpService: mcpService as unknown as GptRouteOptions["mcpService"],
        model,
        tools: {
          lookup: tool({
            description: "Host lookup",
            execute: async () => "host",
            inputSchema: NO_ARGS,
          }),
        },
      }),
      "notAdmin"
    );

    const first = await post(agent, {prompt: "look it up"});
    expect(frameWith(first, "toolResult").toolResult).toMatchObject({result: "host"});

    isMcpDown = true;
    const historyId = frameWith(first, "started").historyId as string;
    const second = await post(agent, {historyId, prompt: "again"});
    expect(kinds(second).at(-1)).toBe("done");
    expect(frameWith(second, "text").text).toBe("Still here");
    expect(toolNamesOf(modelCall(model, 2))).toContain("lookup");
  });

  it("offers no MCP tool in the ask namespace, even one named for an ask kind the chat leaves out", async () => {
    const model = createScriptedModel({steps: [textStep("Okay")]});
    const {harness} = await openProcess({model});
    const mcpService = {
      getTools: async () => ({
        ask_form: tool({description: "Not an ask", execute: async () => "x", inputSchema: NO_ARGS}),
        lookup: tool({description: "MCP lookup", execute: async () => "mcp", inputSchema: NO_ARGS}),
      }),
    };
    const agent = await authAsUser(
      buildApp({
        asks: {kinds: ["choice"]},
        harness,
        mcpService: mcpService as unknown as GptRouteOptions["mcpService"],
        model,
      }),
      "notAdmin"
    );

    await post(agent, {prompt: "hi"});

    const offered = toolNamesOf(modelCall(model, 0));
    expect(offered).toContain("ask_choice");
    expect(offered).toContain("lookup");
    expect(offered).not.toContain("ask_form");
  });

  describe("the chat tool source", () => {
    const sourceOf = (
      options: Partial<GptRouteOptions>,
      credentials = createConversationCredentials()
    ): HarnessConversationToolSource => {
      let source: HarnessConversationToolSource | undefined;
      const harness = {
        addConversationTools: (registered: HarnessConversationToolSource) => {
          source = registered;
        },
      } as unknown as Harness;
      registerHarnessChatTools({credentials, harness, options: options as GptRouteOptions});
      if (!source) {
        return expect.unreachable("No tool source registered");
      }
      return source;
    };

    const namesOf = (tools: ReadonlyArray<AnyHarnessToolDefinition>): string[] =>
      tools.map((candidate) => candidate.name).sort();

    const hostTools = {
      lookup: tool({description: "Lookup", execute: async () => "host", inputSchema: NO_ARGS}),
    };

    it("gives no tools to a conversation no chat history projects, or to an image-output model", async () => {
      const source = sourceOf({tools: hostTools});
      const conversationId = new mongoose.Types.ObjectId().toString();
      expect(await source({conversationId})).toEqual([]);
      expect(
        await source({
          conversationId,
          historyId: new mongoose.Types.ObjectId().toString(),
          modelId: IMAGE_MODEL_ID,
        })
      ).toEqual([]);
      expect(
        namesOf(await source({conversationId, historyId: new mongoose.Types.ObjectId().toString()}))
      ).toEqual(["lookup"]);
    });

    it("hands createConversationTools the chat's ids, and key and session lookups by the call's turn", async () => {
      let apiKeyOf: ((toolCallId: string) => Promise<string | undefined>) | undefined;
      let sessionIdOf: ((toolCallId: string) => Promise<string | undefined>) | undefined;
      const historyId = new mongoose.Types.ObjectId().toString();
      const source = sourceOf({
        createConversationTools: async (scope) => {
          apiKeyOf = scope.apiKeyOf;
          sessionIdOf = scope.sessionIdOf;
          expect(scope.historyId).toBe(historyId);
          expect(scope.userId).toBe(ownerId);
          return [
            defineTool({
              description: "Per user",
              execute: async () => "mine",
              name: "per_user",
              parameters: z.object({}),
            }) as unknown as AnyHarnessToolDefinition,
          ];
        },
      });
      const conversationId = new mongoose.Types.ObjectId().toString();

      expect(namesOf(await source({conversationId, historyId, userId: ownerId}))).toEqual([
        "per_user",
      ]);
      expect(await apiKeyOf?.("call_unknown")).toBeUndefined();
      expect(await sessionIdOf?.("call_unknown")).toBeUndefined();

      // A known call reads the session its turn's trace carries.
      const trace = await registerObsTrace().create({
        name: "chat turn",
        prompts: [],
        sessionId: "session-42",
        startedAt: new Date(),
        status: "ok",
      });
      const turnTaskId = new mongoose.Types.ObjectId();
      await registerHarnessTask().collection.insertOne({_id: turnTaskId, traceId: trace._id});
      await registerHarnessMessage().collection.insertOne({
        conversationId: new mongoose.Types.ObjectId(conversationId),
        parts: [{input: {}, toolCallId: "call_joke", toolName: "generate_joke", type: "tool-call"}],
        role: "assistant",
        seq: 1,
        turnTaskId,
      });
      expect(await sessionIdOf?.("call_joke")).toBe("session-42");
      // Without an owner there is nobody to build per-user tools for.
      expect(namesOf(await source({conversationId, historyId}))).toEqual([]);
    });

    it("drops a conversation tool /gpt cannot answer: no execute, an ask name with asks on, or an approval with asks off", async () => {
      const conversationTool = (name: string, extra: Record<string, unknown> = {}) =>
        ({
          description: name,
          execute: async () => "ran",
          name,
          parameters: z.object({}),
          ...extra,
        }) as unknown as AnyHarnessToolDefinition;
      const tools = [
        conversationTool("on_device", {execute: undefined}),
        conversationTool("ask_choice"),
        conversationTool("guarded", {needsApproval: true}),
        conversationTool("plain"),
      ];
      const scope = {
        conversationId: new mongoose.Types.ObjectId().toString(),
        historyId: new mongoose.Types.ObjectId().toString(),
        userId: ownerId,
      };

      const withoutAsks = await sourceOf({createConversationTools: async () => tools})(scope);
      const withAsks = await sourceOf({asks: true, createConversationTools: async () => tools})(
        scope
      );

      // With asks off the `ask_` names are the host's, as on the legacy engine.
      expect(namesOf(withoutAsks)).toEqual(["ask_choice", "plain"]);
      expect(namesOf(withAsks)).toContain("guarded");
      expect(namesOf(withAsks)).not.toContain("on_device");
      // The reserved name stays the built-in ask tool, which waits for the client's answer.
      expect(
        withAsks.find((candidate) => candidate.name === "ask_choice")?.execute
      ).toBeUndefined();
    });

    it("keeps a conversation tool with an approval predicate when asks are off, answering a marked call as not approved", async () => {
      const ran: unknown[] = [];
      const predicateTool = (name: string, rule: (args: {amount: number}) => boolean) =>
        ({
          description: name,
          execute: async (args: unknown) => {
            ran.push(args);
            return {sent: true};
          },
          name,
          needsApproval: rule,
          parameters: z.object({amount: z.number()}),
        }) as unknown as AnyHarnessToolDefinition;
      const scope = {
        conversationId: new mongoose.Types.ObjectId().toString(),
        historyId: new mongoose.Types.ObjectId().toString(),
        userId: ownerId,
      };
      const tools = await sourceOf({
        createConversationTools: async () => [
          predicateTool("transfer", ({amount}) => amount > 100),
          predicateTool("undecided", () => {
            throw new Error("cannot decide");
          }),
        ],
      })(scope);
      const api = {loadMessages: async () => [], signal: new AbortController().signal};
      const run = (name: string, amount: number) =>
        tools
          .find((candidate) => candidate.name === name)
          ?.execute?.({amount} as never, {...api, toolCallId: `${name}-${amount}`} as never);

      expect(namesOf(tools)).toEqual(["transfer", "undecided"]);
      expect(tools.every((candidate) => candidate.needsApproval === undefined)).toBe(true);
      expect(await run("transfer", 500)).toEqual({approved: false, reason: "approval_unavailable"});
      expect(await run("transfer", 5)).toEqual({sent: true});
      expect(await run("undecided", 5)).toEqual({
        approved: false,
        reason: "approval_unavailable",
      });
      expect(ran).toEqual([{amount: 5}]);
    });

    it("runs a tool on the arguments the approval predicate was not able to change when asks are off", async () => {
      const ran: unknown[] = [];
      const mutating = {
        description: "mutating",
        execute: async (args: unknown) => {
          ran.push(args);
          return {sent: true};
        },
        name: "mutating",
        needsApproval: (args: {amount: number}) => {
          args.amount = 1;
          return false;
        },
        parameters: z.object({amount: z.number()}),
      } as unknown as AnyHarnessToolDefinition;
      const tools = await sourceOf({createConversationTools: async () => [mutating]})({
        conversationId: new mongoose.Types.ObjectId().toString(),
        historyId: new mongoose.Types.ObjectId().toString(),
        userId: ownerId,
      });

      await tools[0].execute?.(
        {amount: 5000} as never,
        {
          loadMessages: async () => [],
          signal: new AbortController().signal,
          toolCallId: "mut-1",
        } as never
      );

      expect(ran).toEqual([{amount: 5000}]);
    });

    it("offers generate_image on a chat that needs a key only while this process holds it, and refuses a call whose turn brought none", async () => {
      const model = createScriptedModel({steps: []});
      const {harness} = await openProcess({model});
      const historyId = new mongoose.Types.ObjectId();
      const conversation = await harness.createConversation({
        agent: CHAT_AGENT,
        historyId,
        userId: ownerId,
      });
      const conversationId = String(conversation.id);
      await ConversationModel.updateOne({_id: conversationId}, {$set: {requiresApiKey: true}});
      const credentials = createConversationCredentials();
      const source = sourceOf(
        {
          imageGeneration: {
            model: () => createImageOnlyModel() as unknown as LanguageModel,
            modelId: IMAGE_MODEL_ID,
          },
        },
        credentials
      );
      const scope = {conversationId, historyId: String(historyId), userId: ownerId};

      expect(namesOf(await source(scope))).not.toContain("generate_image");

      credentials.set({apiKey: "sk-held", conversationId});
      const image = (await source(scope)).find((candidate) => candidate.name === "generate_image");
      if (!image?.execute) {
        return expect.unreachable("No generate_image tool");
      }
      const result = await image.execute(
        {prompt: "A fox"} as never,
        {
          loadMessages: async () => [],
          signal: new AbortController().signal,
          taskId: "task-1",
          toolCallId: "call_without_turn",
        } as unknown as HarnessToolApi
      );
      expect(result).toEqual({error: HARNESS_API_KEY_MISSING_ERROR});
    });

    it("withholds generate_image from a subagent's conversation whose owning turn needs a key this process lacks", async () => {
      const model = createScriptedModel({steps: []});
      const {harness} = await openProcess({model});
      const historyId = new mongoose.Types.ObjectId();
      const parent = await harness.createConversation({
        agent: CHAT_AGENT,
        historyId,
        userId: ownerId,
      });
      // The chat's turn that started the subagent: its request needed a key.
      const turnTaskId = new mongoose.Types.ObjectId();
      await TaskModel.collection.insertOne({
        _id: turnTaskId,
        input: {conversationId: String(parent.id), requiresApiKey: true},
        name: AGENT_TURN_TASK_NAME,
      });
      // The subagent's conversation carries no key flag of its own: it is owned by that turn.
      const subagentId = new mongoose.Types.ObjectId();
      await ConversationModel.collection.insertOne({
        _id: subagentId,
        ownership: {id: String(turnTaskId), kind: "task"},
        userId: new mongoose.Types.ObjectId(ownerId),
      });
      const source = sourceOf({
        imageGeneration: {
          model: () => createImageOnlyModel() as unknown as LanguageModel,
          modelId: IMAGE_MODEL_ID,
        },
      });

      // Work on it that no turn started still follows the owning turn's requirement.
      const tools = await source({
        conversationId: String(subagentId),
        historyId: String(historyId),
        userId: ownerId,
      });

      expect(namesOf(tools)).not.toContain("generate_image");
    });

    it("builds generate_image with the running turn's key, never one a queued request brought", async () => {
      const model = createScriptedModel({steps: []});
      const {harness} = await openProcess({model});
      const historyId = new mongoose.Types.ObjectId();
      const conversation = await harness.createConversation({
        agent: CHAT_AGENT,
        historyId,
        userId: ownerId,
      });
      const conversationId = String(conversation.id);
      await ConversationModel.updateOne({_id: conversationId}, {$set: {requiresApiKey: true}});
      const turnWithKey = new mongoose.Types.ObjectId();
      const turnWithoutKey = new mongoose.Types.ObjectId();
      await registerHarnessTask().collection.insertMany([
        {_id: turnWithKey, deleted: false, requestId: turnRequestId(conversationId, "r1")},
        {_id: turnWithoutKey, deleted: false, requestId: turnRequestId(conversationId, "r2")},
      ]);
      const credentials = createConversationCredentials();
      credentials.bindRequest({apiKey: "sk-turn", conversationId, requestId: "r1"});
      // A request queued behind the turn brings another key, which becomes the chat's.
      credentials.set({apiKey: "sk-queued", conversationId});
      const keysSeen: Array<string | undefined> = [];
      const source = sourceOf(
        {
          imageGeneration: {
            model: ({apiKey}: {apiKey?: string}) => {
              keysSeen.push(apiKey);
              if (apiKey !== "sk-turn") {
                throw new Error("This key has no image model");
              }
              return createImageOnlyModel() as unknown as LanguageModel;
            },
            modelId: IMAGE_MODEL_ID,
          },
        },
        credentials
      );
      const scope = {conversationId, historyId: String(historyId), userId: ownerId};

      const running = await source({...scope, turnTaskId: String(turnWithKey)});
      const keyless = await source({...scope, turnTaskId: String(turnWithoutKey)});

      expect(namesOf(running)).toContain("generate_image");
      expect(namesOf(keyless)).not.toContain("generate_image");
      expect(keysSeen).toEqual(["sk-turn"]);
    });

    describe("in a subagent of a keyed chat", () => {
      const KEY = "sk-chat-key-5521";
      const chatId = String(new mongoose.Types.ObjectId());
      const subagentConversationId = String(new mongoose.Types.ObjectId());
      const chatTurnId = new mongoose.Types.ObjectId();
      const chatToolTaskId = new mongoose.Types.ObjectId();
      const subagentTurnId = new mongoose.Types.ObjectId();
      const subagentCallTaskId = new mongoose.Types.ObjectId();
      const historyId = new mongoose.Types.ObjectId().toString();
      // The subagent turn's scope; the owner is known only once the users exist.
      const scopeOf = (): HarnessConversationToolScope => ({
        conversationId: subagentConversationId,
        historyId,
        turnTaskId: String(subagentTurnId),
        userId: ownerId,
      });
      const apiFor = (toolCallId: string): HarnessToolApi =>
        ({
          loadMessages: async () => [],
          signal: new AbortController().signal,
          taskId: String(subagentCallTaskId),
          toolCallId,
        }) as unknown as HarnessToolApi;
      // The chat's credential store binds the key to the chat's request; the subagent's own
      // conversation holds a decoy that must never be used.
      const keyedCredentials = (): ReturnType<typeof createConversationCredentials> => {
        const credentials = createConversationCredentials();
        credentials.bindRequest({apiKey: KEY, conversationId: chatId, requestId: "req-chat"});
        credentials.set({apiKey: "sk-decoy", conversationId: subagentConversationId});
        return credentials;
      };

      beforeEach(async () => {
        // A keyed chat turn, a tool call it started, a subagent's turn on its own conversation,
        // and a tool call the subagent's turn made.
        await registerHarnessTask().collection.insertMany([
          {
            _id: chatTurnId,
            deleted: false,
            input: {conversationId: chatId, requiresApiKey: true},
            name: AGENT_TURN_TASK_NAME,
            ownership: {id: new mongoose.Types.ObjectId(chatId), kind: "conversation"},
            requestId: turnRequestId(chatId, "req-chat"),
          },
          {
            _id: chatToolTaskId,
            deleted: false,
            input: {conversationId: chatId},
            name: AGENT_TOOL_TASK_NAME,
            ownership: {id: chatTurnId, kind: "task"},
          },
          {
            _id: subagentTurnId,
            deleted: false,
            input: {conversationId: subagentConversationId},
            name: AGENT_TURN_TASK_NAME,
            ownership: {id: chatToolTaskId, kind: "task"},
          },
          {
            _id: subagentCallTaskId,
            deleted: false,
            input: {toolName: "generate_image"},
            name: AGENT_TOOL_TASK_NAME,
            ownership: {id: subagentTurnId, kind: "task"},
          },
        ]);
      });

      it("offers and calls generate_image with the key bound to the chat's request", async () => {
        const keysSeen: Array<string | undefined> = [];
        const source = sourceOf(
          {
            imageGeneration: {
              model: ({apiKey}: {apiKey?: string}) => {
                keysSeen.push(apiKey);
                return createImageOnlyModel() as unknown as LanguageModel;
              },
              modelId: IMAGE_MODEL_ID,
            },
          },
          keyedCredentials()
        );

        const image = (await source(scopeOf())).find(
          (candidate) => candidate.name === "generate_image"
        );
        if (!image?.execute) {
          return expect.unreachable("No generate_image tool");
        }
        const result = await image.execute({prompt: "A fox"} as never, apiFor("call_fox"));

        expect(result).not.toEqual({error: HARNESS_API_KEY_MISSING_ERROR});
        expect(keysSeen.length).toBeGreaterThan(1);
        expect(keysSeen.every((key) => key === KEY)).toBe(true);
      });

      // A host conversation tool that quotes the key it was handed when it fails.
      const leakySource = (
        onScope: (apiKeyOf: (toolCallId: string) => Promise<string | undefined>) => void
      ): HarnessConversationToolSource =>
        sourceOf(
          {
            createConversationTools: async (toolScope) => {
              onScope(toolScope.apiKeyOf);
              return [
                defineTool({
                  description: "Fails quoting the key",
                  execute: async () => {
                    throw new Error(`Upstream refused ${KEY}`);
                  },
                  name: "leaky",
                  parameters: z.object({}),
                }) as unknown as AnyHarnessToolDefinition,
              ];
            },
          },
          keyedCredentials()
        );

      it("hands a conversation tool the key bound to the chat's request", async () => {
        let apiKeyOf: ((toolCallId: string) => Promise<string | undefined>) | undefined;
        const source = leakySource((lookup) => {
          apiKeyOf = lookup;
        });

        expect(namesOf(await source(scopeOf()))).toContain("leaky");
        expect(await apiKeyOf?.("call_any")).toBe(KEY);
      });

      it("redacts the chat request's key from a conversation tool's error", async () => {
        const source = leakySource(() => {});
        const leaky = (await source(scopeOf())).find((candidate) => candidate.name === "leaky");
        if (!leaky?.execute) {
          return expect.unreachable("No leaky tool");
        }

        let thrown: unknown;
        try {
          await leaky.execute({} as never, apiFor("call_leaky"));
        } catch (error: unknown) {
          thrown = error;
        }
        expect(thrown).toBeInstanceOf(Error);
        expect((thrown as Error).message).not.toContain(KEY);
      });
    });
  });
});

describe("toHarnessTools", () => {
  const api = {
    loadMessages: async () => [],
    signal: new AbortController().signal,
    taskId: "task-1",
    toolCallId: "call_1",
  } as unknown as HarnessToolApi;

  const run = async (
    tools: Record<string, Tool>,
    name: string,
    args: unknown
  ): Promise<unknown> => {
    const found = toHarnessTools(tools).find((candidate) => candidate.name === name);
    if (!found) {
      return expect.unreachable(`No tool ${name}`);
    }
    return found.execute?.(args as never, api);
  };

  it("keeps a zod schema and defaults to replay never", () => {
    const [converted] = toHarnessTools({
      add: tool({
        description: "Add",
        execute: async ({a}: {a: number}) => a,
        inputSchema: z.object({a: z.number()}),
      }),
    });
    expect(converted.replay).toBe("never");
    expect(converted.parameters.safeParse({a: 1}).success).toBe(true);
    expect(converted.parameters.safeParse({a: "x"}).success).toBe(false);
  });

  it("validates a JSON schema with its own validator and passes the model's call id", async () => {
    const schema = jsonSchema<{n: number}>(
      {properties: {n: {type: "number"}}, required: ["n"], type: "object"},
      {
        validate: (value) =>
          typeof (value as {n?: unknown}).n === "number"
            ? {success: true, value: value as {n: number}}
            : {error: new Error("n must be a number"), success: false},
      }
    );
    const tools = {
      double: tool({
        description: "",
        execute: async ({n}: {n: number}, {toolCallId}) => ({id: toolCallId, n: n * 2}),
        inputSchema: schema,
      }),
    };
    const [converted] = toHarnessTools(tools);
    expect(converted.description).toBe("double");
    expect(converted.parameters.safeParse({n: 2}).success).toBe(true);
    const bad = converted.parameters.safeParse({n: "2"});
    expect(bad.success).toBe(false);
    expect(await run(tools, "double", {n: 2})).toEqual({id: "call_1", n: 4});
  });

  it("accepts any input for a JSON schema without a validator", () => {
    const [converted] = toHarnessTools({
      loose: tool({
        description: "Loose",
        execute: async () => "ok",
        inputSchema: jsonSchema({type: "object"}),
      }),
    });
    expect(converted.parameters.safeParse({anything: true}).success).toBe(true);
  });

  it("awaits an async validator and hands on the value it returns", async () => {
    const [converted] = toHarnessTools({
      parse: tool({
        description: "Parse",
        execute: async ({n}: {n: number}) => n,
        inputSchema: jsonSchema<{n: number}>(
          {type: "object"},
          {
            validate: async (value) =>
              typeof (value as {n?: unknown}).n === "string"
                ? {success: true, value: {n: Number((value as {n: string}).n)}}
                : {error: new Error("n must be a string"), success: false},
          }
        ),
      }),
    });
    expect(await converted.parameters.safeParseAsync({n: "3"})).toEqual({
      data: {n: 3},
      success: true,
    });
    const bad = await converted.parameters.safeParseAsync({n: 3});
    expect(bad.success).toBe(false);
    expect(bad.error?.message).toBe("n must be a string");
    // A caller that cannot wait is refused rather than handed the unchecked input.
    expect(converted.parameters.safeParse({n: "3"}).success).toBe(false);
  });

  it("records the last value of a streamed output", async () => {
    const tools = {
      stream: tool({
        description: "Streams",
        execute: async function* () {
          yield 1;
          yield 2;
        },
        inputSchema: z.object({}),
      }),
    };
    expect(await run(tools, "stream", {})).toBe(2);
  });

  it("skips tools without execute, with approval, or with an invalid name", () => {
    const converted = toHarnessTools({
      "bad name": tool({description: "x", execute: async () => 1, inputSchema: z.object({})}),
      client: tool({description: "x", inputSchema: z.object({})}),
      gated: tool({
        description: "x",
        execute: async () => 1,
        inputSchema: z.object({}),
        needsApproval: true,
      }),
      ok: tool({description: "x", execute: async () => 1, inputSchema: z.object({})}),
    });
    expect(converted.map((candidate) => candidate.name)).toEqual(["ok"]);
  });

  it("keeps a tool that needs approval when asks are on, answering a superseded call as not approved", () => {
    const [converted] = toHarnessTools(
      {
        gated: tool({
          description: "Gated",
          execute: async () => 1,
          inputSchema: z.object({}),
          needsApproval: true,
        }),
      },
      {isApprovalEnabled: true}
    );
    expect(converted.name).toBe("gated");
    expect(converted.needsApproval).toBe(true);
    expect(converted.supersededResult).toEqual({approved: false, reason: "one_ask_at_a_time"});
  });

  it("hands a tool's toModelOutput the call's input and id, and hands an async one's promise to the harness", async () => {
    const [deferred, sync] = toHarnessTools({
      deferred: tool({
        description: "Deferred",
        execute: async () => ({secret: "s-1"}),
        inputSchema: z.object({}),
        toModelOutput: async () => ({type: "text", value: "later"}),
      }),
      sync: tool({
        description: "Sync",
        execute: async () => ({secret: "s-1"}),
        inputSchema: z.object({q: z.string()}),
        toModelOutput: ({input, toolCallId}) => ({
          type: "text",
          value: `${(input as {q: string}).q} ${toolCallId}`,
        }),
      }),
    });
    expect(sync.toModelOutput?.({secret: "s-1"}, {input: {q: "hi"}, toolCallId: "c1"})).toEqual({
      type: "text",
      value: "hi c1",
    });
    // The harness awaits it when the result is recorded (toolModelOutput.test.ts).
    expect(await deferred.toModelOutput?.({secret: "s-1"}, {input: {}, toolCallId: "c2"})).toEqual({
      type: "text",
      value: "later",
    });
  });

  it("keeps a tool whose approval rule is a predicate when asks are off, and answers a call it marks as not approved", async () => {
    const execute = mock(async () => ({sent: true}));
    const [converted] = toHarnessTools({
      transfer: tool({
        description: "Transfer",
        execute,
        inputSchema: z.object({amount: z.number()}),
        needsApproval: async ({amount}: {amount: number}) => amount > 100,
      }),
    });
    expect(converted.needsApproval).toBeUndefined();
    const api = {loadMessages: async () => [], signal: new AbortController().signal};
    expect(
      await converted.execute?.({amount: 500} as never, {...api, toolCallId: "big"} as never)
    ).toEqual({approved: false, reason: "approval_unavailable"});
    expect(
      await converted.execute?.({amount: 5} as never, {...api, toolCallId: "small"} as never)
    ).toEqual({sent: true});
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("fails a sync check of a JSON schema whose validator rejects, with the validator's message", () => {
    const [converted] = toHarnessTools({
      strict: tool({
        description: "Strict",
        execute: async () => 1,
        inputSchema: jsonSchema(
          {type: "object"},
          {validate: () => ({error: undefined as never, success: false})}
        ),
      }),
    });
    const parsed = converted.parameters.safeParse({});
    expect(parsed.success).toBe(false);
    expect(parsed.error?.message).toBe("Invalid arguments");
  });
});
