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
import {logger, SyncApp, TerrenoApp, z} from "@terreno/api";
import {jsonSchema, type LanguageModel, tool} from "ai";
import type express from "express";
import mongoose from "mongoose";

import {defineAgent, defineTool, Harness, InProcessRunner} from "../harness/harness";
import {registerHarnessConversation} from "../harness/models/harnessConversation";
import {registerHarnessMessage} from "../harness/models/harnessMessage";
import {registerHarnessTask} from "../harness/models/harnessTask";
import {FileAttachment} from "../models/fileAttachment";
import {GptHistory} from "../models/gptHistory";
import {createLocalObservabilityPlugin} from "../observability/local/localPlugin";
import {registerObsSpan} from "../observability/local/models/obsSpan";
import {registerObsTrace} from "../observability/local/models/obsTrace";
import {addGptRoutes} from "../routes/gpt";
import {addGptHistoryRoutes} from "../routes/gptHistories";
import {
  type Agent,
  createScriptedModel,
  modelCall,
  type ScriptedModel,
  textStep,
  toolCallStep,
} from "../tests/chatHarness";
import {
  type AiTestUserDoc,
  authAsUser,
  ensureTestUsers,
  historyRouterOptions,
  terrenoUserModel,
} from "../tests/helpers";
import type {GptRouteOptions} from "../types";
import {AIService} from "./aiService";
import {projectGptHistory} from "./gptProjection";

setDefaultTimeout(30_000);

const MODEL_REF = {modelId: "scripted-model", provider: "mock-provider"};
const LEASE_MS = 300;
// Single-process tests use a long lease so a loaded machine cannot expire it mid-turn.
const LONG_LEASE_MS = 5000;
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
    const first = await openProcess({leaseMs: LEASE_MS, model, ownerId: "process-1"});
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
    const second = await openProcess({leaseMs: LEASE_MS, model, ownerId: "process-2"});
    buildApp({harness: second.harness, model, tools: {writeChart}});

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

  it("gives a resumed turn's user-scoped tool the same userId on a new harness instance", async () => {
    const model = createScriptedModel({
      steps: [
        toolCallStep({input: {}, toolCallId: "call_1", toolName: "whoami"}),
        textStep("You are the owner"),
      ],
    });
    const first = await openProcess({leaseMs: LEASE_MS, model, ownerId: "process-1"});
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
    const second = await openProcess({leaseMs: LEASE_MS, model, ownerId: "process-2"});
    buildApp({createConversationTools, harness: second.harness, model} as never);

    const streamed = await pending;

    expect(runs).toBe(2);
    expect(asJson(frameWith(streamed, "toolResult").toolResult)).toContain(ownerId);
    expect(kinds(streamed).at(-1)).toBe("done");
    const rows = await promptsOf(frameWith(streamed, "started").historyId as string);
    expect(asJson(rows.find((row) => row.type === "tool-result")?.result)).toContain(ownerId);
  });
});
