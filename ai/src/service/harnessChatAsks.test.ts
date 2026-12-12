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
import {SyncApp, TerrenoApp} from "@terreno/api";
import {jsonSchema, type LanguageModel, type Tool, tool} from "ai";
import type express from "express";
import mongoose from "mongoose";
import supertest from "supertest";

import {defineAgent, Harness, HarnessConversationHandle, InProcessRunner} from "../harness/harness";
import {registerHarnessConversation} from "../harness/models/harnessConversation";
import {registerHarnessEvent} from "../harness/models/harnessEvent";
import {registerHarnessMessage} from "../harness/models/harnessMessage";
import {registerHarnessTask} from "../harness/models/harnessTask";
import {FileAttachment} from "../models/fileAttachment";
import {GptHistory} from "../models/gptHistory";
import {GptRequestClaim} from "../models/gptRequestClaim";
import {createLocalObservabilityPlugin} from "../observability/local/localPlugin";
import {registerObsSpan} from "../observability/local/models/obsSpan";
import {registerObsTrace} from "../observability/local/models/obsTrace";
import {addGptRoutes} from "../routes/gpt";
import {addGptHistoryRoutes} from "../routes/gptHistories";
import {
  type Agent,
  createScriptedModel,
  type Deferred,
  deferred,
  modelCall,
  PLAN_ASK_CALL,
  REGION_ASK_CALL,
  type ScriptedModel,
  TEAM_ANSWER,
  textStep,
  textThenFailureStep,
  toolCallStep,
} from "../tests/chatHarness";
import {
  authAsUser,
  ensureTestUsers,
  historyRouterOptions,
  terrenoUserModel,
} from "../tests/helpers";
import type {GptRouteOptions} from "../types";
import {AIService} from "./aiService";
import {projectGptHistory} from "./gptProjection";
import {askOfPendingCall, cancelResultOf} from "./harnessChatAsks";
import {finalizeInterruptedTurn} from "./harnessChatControl";

setDefaultTimeout(30_000);

const MODEL_REF = {modelId: "scripted-model", provider: "mock-provider"};
const LEASE_MS = 300;
// Single-process tests use a long lease so a loaded machine cannot expire it mid-turn.
const LONG_LEASE_MS = 5000;
const HEARTBEAT_MS = 50;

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
  const res = await agent
    .post("/gpt/prompt")
    .set(headers)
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
/** Model calls a test holds open; released before the processes stop. */
const heldCalls: Deferred[] = [];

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

const ASK_CASES = [
  {
    answer: {action: "accept", content: {confirmed: true}},
    call: {
      input: {prompt: "Send the weekly report to the team now?"},
      toolCallId: "call_confirm",
      toolName: "ask_confirm",
    },
    kind: "confirm",
  },
  {
    answer: {action: "accept", content: {changed: true, markdown: "# We're live (edited)"}},
    call: {
      input: {initial: "# We're live", prompt: "Edit the draft, then send it back."},
      toolCallId: "call_markdown",
      toolName: "ask_markdown",
    },
    kind: "markdown",
  },
  {
    answer: {action: "accept", content: {values: {name: "Launch plan"}}},
    call: {
      input: {
        fields: [{id: "name", label: "Project name", required: true, type: "text"}],
        prompt: "What should I call the project?",
      },
      toolCallId: "call_form",
      toolName: "ask_form",
    },
    kind: "form",
  },
  {
    answer: {action: "decline"},
    call: {
      input: {accept: ["csv"], maxFiles: 1, prompt: "Send the export as a CSV file."},
      toolCallId: "call_files",
      toolName: "ask_files",
    },
    kind: "files",
  },
  {
    answer: TEAM_ANSWER,
    call: PLAN_ASK_CALL,
    kind: "choice",
  },
];

const DELETE_CALL = {
  input: {scope: "completed"},
  toolCallId: "call_delete",
  toolName: "deleteCompletedTodos",
};
const APPROVE = {action: "accept", content: {confirmed: true}};
const DENY = {action: "accept", content: {confirmed: false}};

const hostTool = (execute: () => Promise<unknown>): Record<string, Tool> => ({
  deleteCompletedTodos: tool({
    description: "Delete the user's completed todos.",
    execute,
    inputSchema: jsonSchema<{scope: string}>({
      properties: {scope: {type: "string"}},
      type: "object",
    }),
    needsApproval: true,
  }) as unknown as Tool,
});

const pendingAskOfHistory = async (
  historyId: string
): Promise<{toolCallId?: string; turnTaskId?: string} | undefined> => {
  const history = await GptHistory.findById(historyId).lean();
  return (history as unknown as {pendingAsk?: {toolCallId?: string; turnTaskId?: string}} | null)
    ?.pendingAsk;
};

describe("/gpt/prompt on the harness engine (asks and approvals)", () => {
  const MessageModel = registerHarnessMessage();
  const ConversationModel = registerHarnessConversation();
  const TaskModel = registerHarnessTask();

  beforeAll(async () => {
    createLocalObservabilityPlugin();
    registerObsSpan();
    registerObsTrace();
    await ensureTestUsers();
  });

  beforeEach(async () => {
    await Promise.all([
      GptHistory.collection.deleteMany({}),
      MessageModel.deleteMany({}),
      ConversationModel.deleteMany({}),
      TaskModel.deleteMany({}),
      registerHarnessEvent().deleteMany({}),
    ]);
  });

  afterEach(async () => {
    for (const held of heldCalls.splice(0)) {
      held.resolve();
    }
    await Promise.all(processes.splice(0).map(({harness}) => harness.stop()));
  });

  it.each(ASK_CASES)(
    "round-trips an ask_$kind: {ask} then {done, pendingAsk}, then the answer resumes the turn",
    async ({answer, call, kind}) => {
      const model = createScriptedModel({steps: [toolCallStep(call), textStep("Thanks, got it.")]});
      const {harness} = await openProcess({model});
      const agent = await authAsUser(buildApp({asks: true, harness, model}), "notAdmin");

      const paused = await post(agent, {prompt: "Set up my workspace"});

      expect(paused.status).toBe(200);
      const sequence = kinds(paused);
      expect(sequence.at(-2)).toBe("ask");
      expect(sequence.at(-1)).toBe("done");
      expect(sequence).not.toContain("toolCall");
      expect(sequence).not.toContain("toolResult");
      const historyId = frameWith(paused, "started").historyId as string;
      const ask = frameWith(paused, "ask").ask as Record<string, unknown>;
      expect(ask).toMatchObject({input: call.input, kind, toolCallId: call.toolCallId});
      expect(ask.simple).toBeDefined();
      expect(frameWith(paused, "done")).toMatchObject({pendingAsk: {toolCallId: call.toolCallId}});
      expect((await pendingAskOfHistory(historyId))?.toolCallId).toBe(call.toolCallId);

      const resumed = await post(agent, {
        askResponse: {toolCallId: call.toolCallId, ...answer},
        historyId,
      });

      expect(resumed.status).toBe(200);
      expect(kinds(resumed)[0]).toBe("askResolved");
      // The resolution names the turn that asked, so a client settles only that ask.
      expect(frameWith(resumed, "askResolved").askResolved).toEqual({
        action: answer.action,
        toolCallId: call.toolCallId,
        turnTaskId: frameWith(paused, "started").streamId,
      });
      expect(kinds(resumed)).toContain("text");
      expect(kinds(resumed).at(-1)).toBe("done");
      expect(frameWith(resumed, "done").pendingAsk).toBeUndefined();
      expect(await pendingAskOfHistory(historyId)).toBeUndefined();
      expect(asJson(modelCall(model, 1).prompt)).toContain(call.toolCallId);
      expect(asJson(modelCall(model, 1).prompt)).toContain(asJson(answer.action));
    }
  );

  it("returns 409 for a toolCallId that is not the pending ask, and for an ask already answered", async () => {
    const model = createScriptedModel({steps: [toolCallStep(PLAN_ASK_CALL), textStep("Done.")]});
    const {harness} = await openProcess({model});
    const agent = await authAsUser(buildApp({asks: true, harness, model}), "notAdmin");
    const paused = await post(agent, {prompt: "Set up my workspace"});
    const historyId = frameWith(paused, "started").historyId as string;

    const wrongId = await post(agent, {
      askResponse: {toolCallId: "call_old", ...TEAM_ANSWER},
      historyId,
    });
    expect(wrongId.status).toBe(409);
    expect((await pendingAskOfHistory(historyId))?.toolCallId).toBe("call_plan");

    const answer = {askResponse: {toolCallId: "call_plan", ...TEAM_ANSWER}, historyId};
    expect((await post(agent, answer)).status).toBe(200);
    expect((await post(agent, answer)).status).toBe(409);
    expect(model.doStream).toHaveBeenCalledTimes(2);
  });

  it("names the turn that asked in the view's pending ask", async () => {
    const model = createScriptedModel({steps: [toolCallStep(PLAN_ASK_CALL), textStep("Done.")]});
    const {harness} = await openProcess({model});
    const agent = await authAsUser(buildApp({asks: true, harness, model}), "notAdmin");
    const paused = await post(agent, {prompt: "Set up my workspace"}, {"x-terreno-chat-view": "1"});
    const turnTaskId = frameWith(paused, "started").streamId as string;
    const views = paused.frames
      .filter((frame) => "view" in frame.data)
      .map((frame) => frame.data.view as {pendingAsk?: unknown});
    expect(views.at(-1)?.pendingAsk).toEqual({toolCallId: "call_plan", turnTaskId});
  });

  it("rejects a delayed answer that names an earlier turn's ask when a later ask reuses the call id", async () => {
    const model = createScriptedModel({
      steps: [toolCallStep(PLAN_ASK_CALL), toolCallStep(PLAN_ASK_CALL), textStep("Done.")],
    });
    const {harness} = await openProcess({model});
    const agent = await authAsUser(buildApp({asks: true, harness, model}), "notAdmin");
    const paused = await post(agent, {prompt: "Set up my workspace"});
    const historyId = frameWith(paused, "started").historyId as string;
    const firstTurn = frameWith(paused, "started").streamId as string;
    const body = {
      askResponse: {toolCallId: "call_plan", turnTaskId: firstTurn, ...TEAM_ANSWER},
      historyId,
    };
    expect((await post(agent, body)).status).toBe(200);
    // The same call id is pending again, asked by the next turn.
    expect((await pendingAskOfHistory(historyId))?.toolCallId).toBe("call_plan");

    const delayed = await post(agent, body);
    expect(delayed.status).toBe(409);
    expect((await pendingAskOfHistory(historyId))?.toolCallId).toBe("call_plan");
    expect(model.doStream).toHaveBeenCalledTimes(2);
  });

  it("records the asking turn on the history's pending ask and in the pending-ask list", async () => {
    const model = createScriptedModel({steps: [toolCallStep(PLAN_ASK_CALL), textStep("Done.")]});
    const {harness} = await openProcess({model});
    const agent = await authAsUser(buildApp({asks: true, harness, model}), "notAdmin");
    const paused = await post(agent, {prompt: "Set up my workspace"});
    const historyId = frameWith(paused, "started").historyId as string;
    const turnTaskId = frameWith(paused, "started").streamId as string;

    expect(await pendingAskOfHistory(historyId)).toMatchObject({
      toolCallId: "call_plan",
      turnTaskId,
    });
    const listed = await agent.get("/gpt/histories/pendingAsks").expect(200);
    expect(listed.body.data).toEqual([
      expect.objectContaining({historyId, toolCallId: "call_plan", turnTaskId}),
    ]);
  });

  describe("a headless answer when a later ask reuses the call id", () => {
    const pauseTwice = async (): Promise<{
      agent: Agent;
      firstTurn: string;
      historyId: string;
      model: ScriptedModel;
    }> => {
      const model = createScriptedModel({
        steps: [toolCallStep(PLAN_ASK_CALL), toolCallStep(PLAN_ASK_CALL), textStep("Done.")],
      });
      const {harness} = await openProcess({model});
      const agent = await authAsUser(buildApp({asks: true, harness, model}), "notAdmin");
      const paused = await post(agent, {prompt: "Set up my workspace"});
      const historyId = frameWith(paused, "started").historyId as string;
      const firstTurn = frameWith(paused, "started").streamId as string;
      await agent
        .post(`/gpt/histories/${historyId}/turn`)
        .send({askResponse: {toolCallId: "call_plan", turnTaskId: firstTurn, ...TEAM_ANSWER}})
        .expect(200);
      // The same call id is pending again, asked by the next turn.
      const pending = (await pendingAskOfHistory(historyId)) as {turnTaskId?: string};
      expect(pending.turnTaskId).toBeDefined();
      expect(pending.turnTaskId).not.toBe(firstTurn);
      return {agent, firstTurn, historyId, model};
    };

    it("refuses an answer and a button press that name the earlier turn's ask", async () => {
      const {agent, firstTurn, historyId, model} = await pauseTwice();

      const answered = await agent
        .post(`/gpt/histories/${historyId}/turn`)
        .send({askResponse: {toolCallId: "call_plan", turnTaskId: firstTurn, ...TEAM_ANSWER}});
      const pressed = await agent
        .post(`/gpt/histories/${historyId}/turn`)
        .send({buttonId: "option:team", toolCallId: "call_plan", turnTaskId: firstTurn});

      expect(answered.status).toBe(409);
      expect(pressed.status).toBe(409);
      expect((await pendingAskOfHistory(historyId))?.toolCallId).toBe("call_plan");
      expect(model.doStream).toHaveBeenCalledTimes(2);
    });

    it("binds a press that names no turn to the ask the history shows", async () => {
      const {agent, firstTurn, historyId, model} = await pauseTwice();
      // The history still shows the earlier turn's ask, as a read before the next turn asked did.
      await GptHistory.collection.updateOne(
        {_id: new mongoose.Types.ObjectId(historyId)},
        {$set: {"pendingAsk.turnTaskId": firstTurn}}
      );

      const pressed = await agent
        .post(`/gpt/histories/${historyId}/turn`)
        .send({buttonId: "option:team", toolCallId: "call_plan"});

      expect(pressed.status).toBe(409);
      expect(model.doStream).toHaveBeenCalledTimes(2);
    });

    it("answers the ask pending now when the press names no turn", async () => {
      const {agent, historyId, model} = await pauseTwice();

      const pressed = await agent
        .post(`/gpt/histories/${historyId}/turn`)
        .send({buttonId: "option:team", toolCallId: "call_plan"});

      expect(pressed.status).toBe(200);
      expect(pressed.body.data).toMatchObject({historyId, text: "Done."});
      expect(model.doStream).toHaveBeenCalledTimes(3);
    });
  });

  describe("an answer whose turn fails", () => {
    /** A scripted model that throws on every call while `isDown` is set. */
    const flakyModel = (steps: ReturnType<typeof textStep>[]) => {
      const model = createScriptedModel({steps});
      const scripted = model.doStream.getMockImplementation();
      const state = {isDown: false};
      model.doStream.mockImplementation((async (options: never) => {
        if (state.isDown) {
          throw new Error("provider down");
        }
        return scripted?.(options);
      }) as never);
      return {model, state};
    };

    const resultsFor = (call: unknown, toolCallId: string): number =>
      (call as {prompt: {content: unknown}[]}).prompt
        .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
        .filter(
          (part: {toolCallId?: string; type?: string}) =>
            part.type === "tool-result" && part.toolCallId === toolCallId
        ).length;

    it("keeps the ask answerable when the model fails before any output, and the same answer then runs", async () => {
      const {model, state} = flakyModel([toolCallStep(PLAN_ASK_CALL), textStep("Done.")]);
      const {harness} = await openProcess({model});
      const agent = await authAsUser(buildApp({asks: true, harness, model}), "notAdmin");
      const paused = await post(agent, {prompt: "Set up my workspace"});
      const historyId = frameWith(paused, "started").historyId as string;
      const answer = {askResponse: {toolCallId: "call_plan", ...TEAM_ANSWER}, historyId};

      state.isDown = true;
      const failed = await post(agent, answer);
      state.isDown = false;

      expect(failed.status).toBe(200);
      expect(kinds(failed)).toContain("error");
      expect(frameWith(failed, "ask").ask).toMatchObject({toolCallId: "call_plan"});
      // The ask put back still names the turn that asked it, not the failed answer's turn.
      expect(await pendingAskOfHistory(historyId)).toMatchObject({
        toolCallId: "call_plan",
        turnTaskId: frameWith(paused, "started").streamId as string,
      });
      const rows = (await GptHistory.findById(historyId).lean())?.prompts ?? [];
      expect(rows.filter((row) => row.type === "tool-result")).toHaveLength(0);
      expect(rows.find((row) => row.toolCallId === "call_plan")?.ask?.status).toBe("pending");

      const retried = await post(agent, answer);

      expect(retried.status).toBe(200);
      expect(kinds(retried)).not.toContain("error");
      expect(retried.frames.map((frame) => frame.data.text).join("")).toBe("Done.");
      expect(resultsFor(model.doStream.mock.calls.at(-1)?.[0], "call_plan")).toBe(1);
      expect(await pendingAskOfHistory(historyId)).toBeUndefined();
      const settled = (await GptHistory.findById(historyId).lean())?.prompts ?? [];
      expect(settled.filter((row) => row.type === "tool-result")).toHaveLength(1);
      expect(settled.find((row) => row.toolCallId === "call_plan")?.ask?.status).toBe("answered");
    });

    it("names the asking turn on a restored ask's frame, and an answer naming that turn runs", async () => {
      const {model, state} = flakyModel([toolCallStep(PLAN_ASK_CALL), textStep("Done.")]);
      const {harness} = await openProcess({model});
      const agent = await authAsUser(buildApp({asks: true, harness, model}), "notAdmin");
      const paused = await post(agent, {prompt: "Set up my workspace"});
      const historyId = frameWith(paused, "started").historyId as string;
      const askingTurn = frameWith(paused, "started").streamId as string;
      const answer = {askResponse: {toolCallId: "call_plan", ...TEAM_ANSWER}, historyId};

      state.isDown = true;
      const failed = await post(agent, answer);
      state.isDown = false;

      expect(frameWith(failed, "started").streamId).not.toBe(askingTurn);
      expect(frameWith(failed, "ask").ask).toMatchObject({
        toolCallId: "call_plan",
        turnTaskId: askingTurn,
      });
      expect(frameWith(failed, "done").pendingAsk).toEqual({
        toolCallId: "call_plan",
        turnTaskId: askingTurn,
      });
      // A client that reconnects to the failed turn gets the same identity on its `{done}`.
      const resumed = await agent
        .get(`/gpt/histories/${historyId}/stream?streamId=${frameWith(failed, "started").streamId}`)
        .buffer(true)
        .parse(collect as never);
      const resumedFrames = parseFrames(resumed.body as string).map((frame) => frame.data);
      expect(resumedFrames.at(-1)).toEqual({
        done: true,
        historyId,
        pendingAsk: {toolCallId: "call_plan", turnTaskId: askingTurn},
      });
      const fromCard = await post(agent, {
        askResponse: {toolCallId: "call_plan", turnTaskId: askingTurn, ...TEAM_ANSWER},
        historyId,
      });
      expect(fromCard.status).toBe(200);
      expect(kinds(fromCard)).not.toContain("error");
    });

    it("names the asking turn on a headless turn's pending ask, also after a failed answer", async () => {
      const {model, state} = flakyModel([toolCallStep(PLAN_ASK_CALL), textStep("Done.")]);
      const {harness} = await openProcess({model});
      const agent = await authAsUser(buildApp({asks: true, harness, model}), "notAdmin");
      const paused = await post(agent, {prompt: "Set up my workspace"});
      const historyId = frameWith(paused, "started").historyId as string;
      const askingTurn = frameWith(paused, "started").streamId as string;

      state.isDown = true;
      const failed = await agent
        .post(`/gpt/histories/${historyId}/turn`)
        .send({askResponse: {toolCallId: "call_plan", ...TEAM_ANSWER}});
      state.isDown = false;

      expect(failed.status).toBe(200);
      expect(failed.body.data.error).toBeString();
      expect(failed.body.data.pendingAsk).toMatchObject({
        toolCallId: "call_plan",
        turnTaskId: askingTurn,
      });
      expect(await pendingAskOfHistory(historyId)).toMatchObject({turnTaskId: askingTurn});
      const pressed = await agent.post(`/gpt/histories/${historyId}/turn`).send({
        askResponse: {
          toolCallId: "call_plan",
          turnTaskId: failed.body.data.pendingAsk.turnTaskId,
          ...TEAM_ANSWER,
        },
      });
      expect(pressed.status).toBe(200);
      expect(pressed.body.data).toMatchObject({historyId, text: "Done."});
    });

    it("replays a failed turn with the ask it put back, after a later turn asks something else", async () => {
      const {model, state} = flakyModel([
        toolCallStep(PLAN_ASK_CALL),
        toolCallStep(REGION_ASK_CALL),
      ]);
      const {harness} = await openProcess({model});
      const agent = await authAsUser(buildApp({asks: true, harness, model}), "notAdmin");
      const paused = await post(agent, {prompt: "Set up my workspace"});
      const historyId = frameWith(paused, "started").historyId as string;
      const answer = {askResponse: {toolCallId: "call_plan", ...TEAM_ANSWER}, historyId};
      state.isDown = true;
      const failed = await post(agent, answer);
      state.isDown = false;
      const failedTurn = frameWith(failed, "started").streamId as string;
      // The same answer runs now, and the next turn waits on a different ask.
      await post(agent, answer);
      expect((await pendingAskOfHistory(historyId))?.toolCallId).toBe(REGION_ASK_CALL.toolCallId);

      const replayed = await agent
        .get(`/gpt/histories/${historyId}/stream?streamId=${failedTurn}`)
        .buffer(true)
        .parse(collect as never);
      const frames = parseFrames(replayed.body as string).map((frame) => frame.data);

      const asks = frames.filter((frame) => "ask" in frame);
      expect(asks.map((frame) => (frame.ask as {toolCallId: string}).toolCallId)).toEqual([
        "call_plan",
      ]);
      expect(frames.at(-1)).toMatchObject({done: true, pendingAsk: {toolCallId: "call_plan"}});
      // The replay ends as the failed turn's own stream ended.
      expect(frames.slice(-3).map((frame) => Object.keys(frame)[0])).toEqual(
        failed.frames.slice(-3).map((frame) => Object.keys(frame.data)[0])
      );
    });

    it("keeps the answer settled when the model fails after it started its reply", async () => {
      const model = createScriptedModel({
        steps: [toolCallStep(PLAN_ASK_CALL), textThenFailureStep("Setting up", "model exploded")],
      });
      const {harness} = await openProcess({model});
      const agent = await authAsUser(buildApp({asks: true, harness, model}), "notAdmin");
      const paused = await post(agent, {prompt: "Set up my workspace"});
      const historyId = frameWith(paused, "started").historyId as string;
      const answer = {askResponse: {toolCallId: "call_plan", ...TEAM_ANSWER}, historyId};

      const failed = await post(agent, answer);

      expect(kinds(failed)).toContain("error");
      expect(kinds(failed)).not.toContain("ask");
      expect(await pendingAskOfHistory(historyId)).toBeUndefined();
      expect((await post(agent, answer)).status).toBe(409);
    });
  });

  it("joins the answer's turn when the answer is retried with the same x-request-id", async () => {
    const model = createScriptedModel({steps: [toolCallStep(PLAN_ASK_CALL), textStep("Done.")]});
    const {harness} = await openProcess({model});
    const agent = await authAsUser(buildApp({asks: true, harness, model}), "notAdmin");
    const paused = await post(agent, {prompt: "Set up my workspace"});
    const historyId = frameWith(paused, "started").historyId as string;
    const answer = {askResponse: {toolCallId: "call_plan", ...TEAM_ANSWER}, historyId};
    const headers = {"x-request-id": "answer-1"};

    const first = await post(agent, answer, headers);
    const retried = await post(agent, answer, headers);
    const headless = await agent
      .post(`/gpt/histories/${historyId}/turn`)
      .set(headers)
      .send({askResponse: answer.askResponse});

    expect(first.status).toBe(200);
    expect(retried.status).toBe(200);
    expect(kinds(retried)).not.toContain("error");
    expect(frameWith(retried, "started").streamId).toBe(frameWith(first, "started").streamId);
    expect(frameWith(retried, "done").done).toBe(true);
    expect(retried.frames.map((frame) => frame.data.text).join("")).toBe("Done.");
    expect(headless.status).toBe(200);
    expect(headless.body.data).toMatchObject({historyId, text: "Done."});
    expect(model.doStream).toHaveBeenCalledTimes(2);
  });

  it("leaves no unanswerable ask when the turn is aborted while its finalizer waits on the title", async () => {
    // The ask step's text is a block document, so it is the reply and the finalizer titles the
    // chat; the title call is held until the abort has landed.
    const askWithDocument = [
      {id: "text-1", type: "text-start"},
      {
        delta: "v: 1\nblocks:\n  - type: text\n    text: Pick a plan.",
        id: "text-1",
        type: "text-delta",
      },
      {id: "text-1", type: "text-end"},
      ...toolCallStep(PLAN_ASK_CALL),
    ];
    const model = createScriptedModel({steps: [askWithDocument as never, textStep("Done.")]});
    const titleArrived = deferred();
    const titleRelease = deferred();
    heldCalls.push(titleRelease);
    model.doGenerate.mockImplementation((async () => {
      titleArrived.resolve();
      await titleRelease.promise;
      return {
        content: [{text: "Plan choice", type: "text" as const}],
        finishReason: "stop" as const,
        usage: {inputTokens: 1, outputTokens: 1, totalTokens: 2},
      };
    }) as never);
    const {harness} = await openProcess({model});
    const agent = await authAsUser(buildApp({asks: true, harness, model}), "notAdmin");
    const paused = post(agent, {prompt: "Set up my workspace"});
    await titleArrived.promise;
    const [history] = await GptHistory.find({}).lean();
    const historyId = String(history?._id);
    // The ask is written only after the title, so nothing an abort leaves behind is pending yet.
    expect(await pendingAskOfHistory(historyId)).toBeUndefined();

    const aborted = await agent
      .post(`/gpt/histories/${historyId}/abort`)
      .send({reason: "user pressed stop", scope: "foreground"});
    titleRelease.resolve();
    const streamed = await paused;

    expect(aborted.status).toBe(200);
    expect(aborted.body.data.aborted.foreground).toBe(true);
    expect(kinds(streamed)).toContain("interrupted");
    expect(kinds(streamed)).not.toContain("ask");
    expect(kinds(streamed).at(-1)).toBe("done");
    const conversationId = history?.conversationId as mongoose.Types.ObjectId;
    for (let i = 0; i < 100; i++) {
      const conversation = await ConversationModel.findById(conversationId).lean();
      if (conversation?.status === "idle") {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect((await ConversationModel.findById(conversationId).lean())?.pendingToolCall).toBeFalsy();
    expect(await pendingAskOfHistory(historyId)).toBeUndefined();
    const listed = await agent.get("/gpt/histories/pendingAsks");
    expect(listed.status).toBe(200);
    expect(listed.body.data).toEqual([]);
    const answer = await post(agent, {
      askResponse: {toolCallId: PLAN_ASK_CALL.toolCallId, ...TEAM_ANSWER},
      historyId,
    });
    expect(answer.status).toBe(409);
  });

  it("cancels a pending ask with user_sent_message when the user sends a prompt", async () => {
    const model = createScriptedModel({
      steps: [toolCallStep(PLAN_ASK_CALL), textStep("Okay, I will wait.")],
    });
    const {harness} = await openProcess({model});
    const agent = await authAsUser(buildApp({asks: true, harness, model}), "notAdmin");
    const paused = await post(agent, {prompt: "Set up my workspace"});
    const historyId = frameWith(paused, "started").historyId as string;

    const followUp = await post(agent, {historyId, prompt: "Actually, wait"});

    expect(followUp.status).toBe(200);
    expect(kinds(followUp).at(-1)).toBe("done");
    expect(frameWith(followUp, "done").pendingAsk).toBeUndefined();
    expect(asJson(modelCall(model, 1).prompt)).toContain("user_sent_message");
    expect(asJson(modelCall(model, 1).prompt)).toContain("Actually, wait");
    expect(await pendingAskOfHistory(historyId)).toBeUndefined();
  });

  it("keeps the claim of a prompt whose cancel of the pending ask committed before the call failed, so a retry joins its turn (D84)", async () => {
    const model = createScriptedModel({
      steps: [toolCallStep(PLAN_ASK_CALL), textStep("Okay, I will wait.")],
    });
    const {harness} = await openProcess({model});
    const agent = await authAsUser(buildApp({asks: true, harness, model}), "notAdmin");
    const paused = await post(agent, {prompt: "Set up my workspace"});
    const historyId = frameWith(paused, "started").historyId as string;
    const headers = {"x-request-id": "cancel-then-failed"};
    await GptRequestClaim.deleteMany({key: {$regex: ":cancel-then-failed$"}});
    // The prompt and its user_sent_message cancel commit and start the turn, then the next step
    // of the call (a Mongo failover) throws before the request hears that its turn started.
    const prototype = HarnessConversationHandle.prototype as unknown as {
      answerClientTool: (...args: unknown[]) => Promise<unknown>;
    };
    const realAnswer = prototype.answerClientTool;
    const spy = spyOn(prototype, "answerClientTool").mockImplementationOnce(async function (
      this: unknown,
      ...args: unknown[]
    ) {
      await realAnswer.apply(this, args);
      throw new Error("primary stepped down");
    });
    let failed: Streamed;
    try {
      failed = await post(agent, {historyId, prompt: "Actually, wait"}, headers);
    } finally {
      spy.mockRestore();
    }
    expect(failed.status).toBe(500);
    // The prompt was accepted, so its claim stands: a retry repeats none of its effects.
    expect(await GptRequestClaim.countDocuments({key: {$regex: ":cancel-then-failed$"}})).toBe(1);

    // The retry the client makes for a 500 joins the turn the prompt started.
    const retried = await post(agent, {historyId, prompt: "Actually, wait"}, headers);

    expect(retried.status).toBe(200);
    expect(kinds(retried)).not.toContain("error");
    expect(retried.frames.map((frame) => frame.data.text).join("")).toBe("Okay, I will wait.");
    const turns = await registerHarnessTask()
      .find({requestId: {$regex: "cancel-then-failed"}})
      .lean();
    expect(turns).toHaveLength(1);
    expect(model.doStream).toHaveBeenCalledTimes(2);
  });

  it("pauses on the first ask and cancels a second ask in the same step with one_ask_at_a_time", async () => {
    const model = createScriptedModel({
      steps: [toolCallStep(PLAN_ASK_CALL, REGION_ASK_CALL), textStep("Done.")],
    });
    const {harness} = await openProcess({model});
    const agent = await authAsUser(buildApp({asks: true, harness, model}), "notAdmin");

    const paused = await post(agent, {prompt: "Set up my workspace"});

    expect(paused.frames.filter((frame) => "ask" in frame.data)).toHaveLength(1);
    expect(frameWith(paused, "ask").ask).toMatchObject({toolCallId: "call_plan"});
    const historyId = frameWith(paused, "started").historyId as string;
    await post(agent, {askResponse: {toolCallId: "call_plan", ...TEAM_ANSWER}, historyId});
    expect(asJson(modelCall(model, 1).prompt)).toContain("one_ask_at_a_time");
  });

  it("returns 403 when another user answers the ask, and 401 without a token", async () => {
    const model = createScriptedModel({steps: [toolCallStep(PLAN_ASK_CALL)]});
    const {harness} = await openProcess({model});
    const app = buildApp({asks: true, harness, model});
    const owner = await authAsUser(app, "notAdmin");
    const paused = await post(owner, {prompt: "Set up my workspace"});
    const historyId = frameWith(paused, "started").historyId as string;
    const body = {askResponse: {toolCallId: "call_plan", ...TEAM_ANSWER}, historyId};

    const other = await authAsUser(app, "admin");
    expect((await post(other, body)).status).toBe(403);
    const anonymous = await supertest(app).post("/gpt/prompt").send(body);
    expect(anonymous.status).toBe(401);

    expect(model.doStream).toHaveBeenCalledTimes(1);
    expect((await pendingAskOfHistory(historyId))?.toolCallId).toBe("call_plan");
  });

  it("pauses a needsApproval host tool on a server-made confirm, and runs it once approved", async () => {
    const execute = mock(async () => ({deleted: 2}));
    const model = createScriptedModel({
      steps: [toolCallStep(DELETE_CALL), textStep("Deleted 2 completed todos.")],
    });
    const {harness} = await openProcess({model});
    const agent = await authAsUser(
      buildApp({asks: true, harness, model, tools: hostTool(execute)}),
      "notAdmin"
    );

    const paused = await post(agent, {prompt: "Delete my completed todos"});

    expect(execute).not.toHaveBeenCalled();
    const ask = frameWith(paused, "ask").ask as Record<string, unknown>;
    expect(ask).toMatchObject({
      kind: "confirm",
      origin: "approval",
      toolName: "deleteCompletedTodos",
    });
    expect(kinds(paused).at(-1)).toBe("done");
    const historyId = frameWith(paused, "started").historyId as string;

    const approved = await post(agent, {
      askResponse: {toolCallId: ask.toolCallId, ...APPROVE},
      historyId,
    });

    expect(execute).toHaveBeenCalledTimes(1);
    expect(frameWith(approved, "toolResult").toolResult).toEqual({
      result: {deleted: 2},
      toolCallId: "call_delete",
      toolName: "deleteCompletedTodos",
    });
    expect(kinds(approved).at(-1)).toBe("done");
  });

  it("returns {approved: false, reason} to the model and never runs the tool when approval is denied", async () => {
    const execute = mock(async () => ({deleted: 2}));
    const model = createScriptedModel({
      steps: [toolCallStep(DELETE_CALL), textStep("Okay, I left them.")],
    });
    const {harness} = await openProcess({model});
    const agent = await authAsUser(
      buildApp({asks: true, harness, model, tools: hostTool(execute)}),
      "notAdmin"
    );
    const paused = await post(agent, {prompt: "Delete my completed todos"});
    const ask = frameWith(paused, "ask").ask as Record<string, unknown>;
    const historyId = frameWith(paused, "started").historyId as string;

    const denied = await post(agent, {
      askResponse: {toolCallId: ask.toolCallId, ...DENY},
      historyId,
    });

    expect(execute).not.toHaveBeenCalled();
    expect(frameWith(denied, "toolResult").toolResult).toEqual({
      result: {approved: false, reason: "user_denied"},
      toolCallId: "call_delete",
      toolName: "deleteCompletedTodos",
    });
    expect(asJson(modelCall(model, 1).prompt)).toContain("user_denied");
    expect(kinds(denied).at(-1)).toBe("done");
  });

  it("resumes the turn when the answer arrives after the serving process is gone", async () => {
    const first = createScriptedModel({steps: [toolCallStep(PLAN_ASK_CALL)]});
    const processOne = await openProcess({leaseMs: LEASE_MS, model: first, ownerId: "process-1"});
    const owner = await authAsUser(
      buildApp({asks: true, harness: processOne.harness, model: first}),
      "notAdmin"
    );
    const paused = await post(owner, {prompt: "Set up my workspace"});
    const historyId = frameWith(paused, "started").historyId as string;
    processOne.die();
    await processOne.harness.stop();
    processes.splice(processes.indexOf(processOne), 1);

    const second = createScriptedModel({steps: [textStep("Setting up the Team plan.")]});
    const processTwo = await openProcess({leaseMs: LEASE_MS, model: second, ownerId: "process-2"});
    const restarted = await authAsUser(
      buildApp({asks: true, harness: processTwo.harness, model: second}),
      "notAdmin"
    );

    const resumed = await post(restarted, {
      askResponse: {toolCallId: "call_plan", ...TEAM_ANSWER},
      historyId,
    });

    expect(resumed.status).toBe(200);
    expect(kinds(resumed)[0]).toBe("askResolved");
    expect(asJson(frameWith(resumed, "text"))).toContain("Setting up the Team plan.");
    expect(kinds(resumed).at(-1)).toBe("done");
    expect(asJson(modelCall(second, 0).prompt)).toContain("call_plan");
    expect(await pendingAskOfHistory(historyId)).toBeUndefined();
  });

  it("returns 400 and keeps the ask pending when the answer does not fit it", async () => {
    const model = createScriptedModel({steps: [toolCallStep(PLAN_ASK_CALL), textStep("Done.")]});
    const {harness} = await openProcess({model});
    const agent = await authAsUser(buildApp({asks: true, harness, model}), "notAdmin");
    const paused = await post(agent, {prompt: "Set up my workspace"});
    const historyId = frameWith(paused, "started").historyId as string;

    const invalid = await post(agent, {
      askResponse: {
        action: "accept",
        content: {selected: ["not-an-option"]},
        toolCallId: "call_plan",
      },
      historyId,
    });

    expect(invalid.status).toBe(400);
    expect(model.doStream).toHaveBeenCalledTimes(1);
    expect((await pendingAskOfHistory(historyId))?.toolCallId).toBe("call_plan");
  });

  describe("a files answer", () => {
    const FILES_CALL = {
      input: {accept: ["csv"], maxFiles: 1, prompt: "Send the export as a CSV file."},
      toolCallId: "call_files",
      toolName: "ask_files",
    };
    const CSV_TEXT = "name,count\nwidgets,7\n";
    const csvFile = {
      filename: "export.csv",
      mimeType: "text/csv",
      size: CSV_TEXT.length,
      url: `data:text/csv;base64,${Buffer.from(CSV_TEXT).toString("base64")}`,
    };

    const pause = async (): Promise<{
      agent: Agent;
      historyId: string;
      model: ScriptedModel;
    }> => {
      const model = createScriptedModel({steps: [toolCallStep(FILES_CALL), textStep("Read it.")]});
      const {harness} = await openProcess({model});
      const agent = await authAsUser(buildApp({asks: true, harness, model}), "notAdmin");
      const paused = await post(agent, {prompt: "Here is my export"});
      return {agent, historyId: frameWith(paused, "started").historyId as string, model};
    };

    it("shows the model the checked file content", async () => {
      const {agent, historyId, model} = await pause();

      const answered = await post(agent, {
        askResponse: {
          action: "accept",
          content: {files: [csvFile]},
          toolCallId: "call_files",
        },
        historyId,
      });

      expect(answered.status).toBe(200);
      expect(asJson(modelCall(model, 1).prompt)).toContain("widgets,7");
    });

    it("stores no file bytes in the conversation or the history", async () => {
      const {agent, historyId} = await pause();
      const base64 = Buffer.from(CSV_TEXT).toString("base64");

      await post(agent, {
        askResponse: {action: "accept", content: {files: [csvFile]}, toolCallId: "call_files"},
        historyId,
      });

      const messages = await registerHarnessMessage().find({}).lean();
      expect(JSON.stringify(messages)).not.toContain(base64);
      expect(JSON.stringify(messages)).not.toContain("widgets,7");
      // The durable event log outlives the transcript cleanup, so it never holds the bytes either.
      const events = await registerHarnessEvent().find({}).lean();
      expect(JSON.stringify(events)).not.toContain(base64);
      const tasks = await registerHarnessTask().find({}).lean();
      expect(JSON.stringify(tasks)).not.toContain(base64);
      const conversations = await registerHarnessConversation().find({}).lean();
      expect(JSON.stringify(conversations)).not.toContain(base64);
      const history = await GptHistory.findById(historyId).lean();
      expect(JSON.stringify(history)).not.toContain(base64);
      expect(JSON.stringify(history)).toContain("export.csv");
    });

    it("loads the files on the runner that recovers the answering turn, and not on later turns", async () => {
      const release = deferred();
      heldCalls.push(release);
      const arrived = deferred();
      const modelA = createScriptedModel({
        holds: {1: {arrived, release: release.promise}},
        steps: [toolCallStep(FILES_CALL)],
      });
      const processA = await openProcess({leaseMs: 300, model: modelA});
      const agentA = await authAsUser(
        buildApp({asks: true, harness: processA.harness, model: modelA}),
        "notAdmin"
      );
      const paused = await post(agentA, {prompt: "Here is my export"});
      const historyId = frameWith(paused, "started").historyId as string;
      const answering = post(agentA, {
        askResponse: {action: "accept", content: {files: [csvFile]}, toolCallId: "call_files"},
        historyId,
      });
      await arrived.promise;
      processA.die();
      // A spare step: under load the 300ms lease can lapse mid-step, and the recovering runner
      // re-runs that step, so the "Thanks" turn is found by its prompt rather than its index.
      const modelB = createScriptedModel({
        steps: [textStep("Read it."), textStep("Welcome."), textStep("Welcome.")],
      });
      const processB = await openProcess({leaseMs: 300, model: modelB, ownerId: "process-2"});
      const agentB = await authAsUser(
        buildApp({asks: true, harness: processB.harness, model: modelB}),
        "notAdmin"
      );

      await answering;
      expect(asJson(modelCall(modelB, 0).prompt)).toContain("widgets,7");

      await post(agentB, {historyId, prompt: "Thanks"});
      const later = modelB.doStream.mock.calls
        .map(([call]) => asJson(call.prompt))
        .find((prompt) => prompt.includes('"Thanks"'));
      expect(later).toBeDefined();
      expect(later).toContain("export.csv");
      expect(later).not.toContain("widgets,7");
      const stored = asJson(await registerHarnessMessage().find({}).lean());
      expect(stored).not.toContain("loadKey");
      expect(stored).not.toContain(Buffer.from(CSV_TEXT).toString("base64"));
    });

    it("uploads a data URL file when storage can, and loads it back by its id", async () => {
      const downloads: string[] = [];
      const fileStorageService = {
        download: async (gcsKey: string): Promise<Buffer> => {
          downloads.push(gcsKey);
          return Buffer.from(CSV_TEXT);
        },
        getSignedUrl: async (gcsKey: string): Promise<string> => `https://storage.test/${gcsKey}`,
        upload: async (input: {
          buffer: Buffer;
          filename: string;
          mimeType: string;
          userId: unknown;
        }) => {
          const gcsKey = `uploads/${input.filename}`;
          const attachment = await FileAttachment.create({
            filename: input.filename,
            gcsKey,
            mimeType: input.mimeType,
            size: input.buffer.length,
            url: `https://storage.test/${gcsKey}`,
            userId: input.userId as mongoose.Types.ObjectId,
          });
          return {gcsKey, id: String(attachment._id), url: `https://storage.test/${gcsKey}`};
        },
      } as unknown as GptRouteOptions["fileStorageService"];
      const model = createScriptedModel({steps: [toolCallStep(FILES_CALL), textStep("Read it.")]});
      const {harness} = await openProcess({model});
      const agent = await authAsUser(
        buildApp({asks: true, fileStorageService, harness, model}),
        "notAdmin"
      );
      const paused = await post(agent, {prompt: "Here is my export"});
      const historyId = frameWith(paused, "started").historyId as string;

      await post(agent, {
        askResponse: {action: "accept", content: {files: [csvFile]}, toolCallId: "call_files"},
        historyId,
      });

      expect(downloads).toEqual(["uploads/export.csv"]);
      expect(asJson(modelCall(model, 1).prompt)).toContain("widgets,7");
      const [upload] = await FileAttachment.find({gcsKey: "uploads/export.csv"}).lean();
      const stored = asJson(await registerHarnessMessage().find({}).lean());
      expect(stored).toContain(String(upload?._id));
      expect(stored).not.toContain("data:");
      await FileAttachment.deleteMany({});
    });

    it("keeps a data URL file in pieces, never in storage, when the host turned uploads off", async () => {
      const uploads: string[] = [];
      const fileStorageService = {
        download: async (): Promise<Buffer> => Buffer.from(CSV_TEXT),
        getSignedUrl: async (gcsKey: string): Promise<string> => `https://storage.test/${gcsKey}`,
        upload: async (input: {filename: string}) => {
          uploads.push(input.filename);
          return {gcsKey: `uploads/${input.filename}`, url: "https://storage.test/x"};
        },
      } as unknown as GptRouteOptions["fileStorageService"];
      const model = createScriptedModel({steps: [toolCallStep(FILES_CALL), textStep("Read it.")]});
      const {harness} = await openProcess({model});
      const agent = await authAsUser(
        buildApp({
          asks: true,
          fileStorageService,
          fileUploadsEnabled: async () => false,
          harness,
          model,
        }),
        "notAdmin"
      );
      const paused = await post(agent, {prompt: "Here is my export"});
      const historyId = frameWith(paused, "started").historyId as string;

      await post(agent, {
        askResponse: {action: "accept", content: {files: [csvFile]}, toolCallId: "call_files"},
        historyId,
      });

      expect(uploads).toEqual([]);
      expect(asJson(modelCall(model, 1).prompt)).toContain("widgets,7");
    });

    it("refuses an upload id the caller does not own and keeps the ask pending", async () => {
      const {agent, historyId, model} = await pause();

      const refused = await post(agent, {
        askResponse: {
          action: "accept",
          content: {
            files: [
              {
                fileId: "64b64b64b64b64b64b64b64b",
                filename: "theirs.csv",
                mimeType: "text/csv",
                size: 10,
              },
            ],
          },
          toolCallId: "call_files",
        },
        historyId,
      });

      expect(refused.status).toBe(400);
      expect(model.doStream).toHaveBeenCalledTimes(1);
      expect((await pendingAskOfHistory(historyId))?.toolCallId).toBe("call_files");
    });

    it("refuses a file whose bytes do not match its declared type", async () => {
      const {agent, historyId, model} = await pause();

      const refused = await post(agent, {
        askResponse: {
          action: "accept",
          content: {
            files: [
              {
                filename: "fake.png",
                mimeType: "image/png",
                size: 9,
                url: `data:image/png;base64,${Buffer.from("not a png").toString("base64")}`,
              },
            ],
          },
          toolCallId: "call_files",
        },
        historyId,
      });

      expect(refused.status).toBe(400);
      expect(model.doStream).toHaveBeenCalledTimes(1);
    });
  });

  describe("an answer whose next turn asks again with the same provider id (D45)", () => {
    /**
     * Holds every history ask clear made outside a transaction until the history holds the next
     * ask (kind `choice`), so a clear that is not fenced to the ask it consumed lands late.
     */
    const holdUnfencedAskClears = (historyId: () => string | undefined): {restore: () => void} => {
      const original = GptHistory.updateOne.bind(GptHistory);
      const spy = spyOn(GptHistory, "updateOne").mockImplementation(((
        filter: Record<string, unknown>,
        update: unknown,
        options?: {session?: unknown}
      ) => {
        if (!("pendingAsk.toolCallId" in (filter ?? {})) || options?.session) {
          return original(filter as never, update as never, options as never);
        }
        return (async () => {
          for (let tries = 0; tries < 200; tries++) {
            const id = historyId();
            const pending = id ? await pendingAskOfHistory(id) : undefined;
            if ((pending as {kind?: string} | undefined)?.kind === "choice") {
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
          return original(filter as never, update as never, options as never);
        })();
      }) as never);
      return {restore: () => spy.mockRestore()};
    };

    it("keeps the next ask when an approval's answer starts a turn that asks with the reused id", async () => {
      const execute = mock(async () => ({deleted: 2}));
      const model = createScriptedModel({
        steps: [
          toolCallStep(DELETE_CALL),
          toolCallStep({...PLAN_ASK_CALL, toolCallId: DELETE_CALL.toolCallId}),
        ],
      });
      const {harness} = await openProcess({model});
      const agent = await authAsUser(
        buildApp({asks: true, harness, model, tools: hostTool(execute)}),
        "notAdmin"
      );
      const paused = await post(agent, {prompt: "Delete my completed todos"});
      const historyId = frameWith(paused, "started").historyId as string;
      const ask = frameWith(paused, "ask").ask as Record<string, unknown>;
      const held = holdUnfencedAskClears(() => historyId);

      try {
        await post(agent, {askResponse: {toolCallId: ask.toolCallId, ...APPROVE}, historyId});
      } finally {
        held.restore();
      }

      expect(execute).toHaveBeenCalledTimes(1);
      expect(await pendingAskOfHistory(historyId)).toMatchObject({
        kind: "choice",
        toolCallId: DELETE_CALL.toolCallId,
      });
    });

    it("keeps a later ask with the reused id when a stop clears the ask it found unanswerable", async () => {
      const model = createScriptedModel({steps: [toolCallStep(PLAN_ASK_CALL)]});
      const {harness} = await openProcess({model});
      const agent = await authAsUser(buildApp({asks: true, harness, model}), "notAdmin");
      const paused = await post(agent, {prompt: "Set up my workspace"});
      const historyId = frameWith(paused, "started").historyId as string;
      const turnTaskId = frameWith(paused, "started").streamId as string;
      const history = await GptHistory.findById(historyId).lean();
      const conversationId = history?.conversationId as mongoose.Types.ObjectId;
      // The conversation no longer waits on the call, so the stop finds the ask unanswerable.
      await ConversationModel.updateOne({_id: conversationId}, {$unset: {pendingToolCall: 1}});
      const later = new Date(Date.now() + 60_000);
      const original = GptHistory.updateOne.bind(GptHistory);
      let isInjected = false;
      const spy = spyOn(GptHistory, "updateOne").mockImplementation(((
        filter: Record<string, unknown>,
        update: unknown,
        options?: unknown
      ) => {
        if (isInjected || !("pendingAsk.toolCallId" in (filter ?? {}))) {
          return original(filter as never, update as never, options as never);
        }
        isInjected = true;
        // A later turn asks again with the same provider id before the clear lands.
        return (async () => {
          await original(
            {_id: historyId} as never,
            {
              $set: {"pendingAsk.created": later, "pendingAsk.kind": "choice"},
            } as never
          );
          return original(filter as never, update as never, options as never);
        })();
      }) as never);

      try {
        await finalizeInterruptedTurn({
          conversationId,
          historyId: new mongoose.Types.ObjectId(historyId),
          turnTaskId,
        });
      } finally {
        spy.mockRestore();
      }

      expect(isInjected).toBe(true);
      const kept = (await GptHistory.findById(historyId).lean())?.pendingAsk;
      expect(kept?.toolCallId).toBe(PLAN_ASK_CALL.toolCallId);
      expect(kept?.created?.getTime()).toBe(later.getTime());
    });

    it("keeps the next ask when a prompt cancels an ask and its turn asks with the reused id", async () => {
      const model = createScriptedModel({
        steps: [
          toolCallStep(REGION_ASK_CALL),
          toolCallStep({...PLAN_ASK_CALL, toolCallId: REGION_ASK_CALL.toolCallId}),
        ],
      });
      const {harness} = await openProcess({model});
      const agent = await authAsUser(buildApp({asks: true, harness, model}), "notAdmin");
      const paused = await post(agent, {prompt: "Set up my workspace"});
      const historyId = frameWith(paused, "started").historyId as string;
      const held = holdUnfencedAskClears(() => historyId);

      try {
        await post(agent, {historyId, prompt: "Actually, wait"});
      } finally {
        held.restore();
      }

      expect(await pendingAskOfHistory(historyId)).toMatchObject({
        kind: "choice",
        toolCallId: REGION_ASK_CALL.toolCallId,
      });
    });
  });

  it("denies a pending approval with user_sent_message when the user sends a prompt", async () => {
    const execute = mock(async () => ({deleted: 2}));
    const model = createScriptedModel({
      steps: [toolCallStep(DELETE_CALL), textStep("Okay, not deleting.")],
    });
    const {harness} = await openProcess({model});
    const agent = await authAsUser(
      buildApp({asks: true, harness, model, tools: hostTool(execute)}),
      "notAdmin"
    );
    const paused = await post(agent, {prompt: "Delete my completed todos"});
    const historyId = frameWith(paused, "started").historyId as string;

    const followUp = await post(agent, {historyId, prompt: "Never mind"});

    expect(execute).not.toHaveBeenCalled();
    expect(kinds(followUp)[0]).toBe("askResolved");
    expect(asJson(modelCall(model, 1).prompt)).toContain("user_sent_message");
    expect(await pendingAskOfHistory(historyId)).toBeUndefined();
  });
});

describe("harnessChatAsks helpers", () => {
  it("has no ask for a pending call that is not one this chat offers", () => {
    const pending = {input: {}, kind: "client" as const, toolCallId: "c1", toolName: "pickPlan"};

    expect(
      askOfPendingCall({
        askingTurn: undefined,
        historyId: "h1",
        options: {asks: true} as GptRouteOptions,
        pending,
      })
    ).toBeUndefined();
    expect(
      askOfPendingCall({
        askingTurn: undefined,
        historyId: "h1",
        options: {asks: true} as GptRouteOptions,
        pending: {...pending, input: {}, toolName: "ask_choice"},
      })
    ).toBeUndefined();
  });

  it("cancels an approval with a denial and any other ask with a cancel answer", () => {
    expect(cancelResultOf({input: {}, kind: "approval", toolCallId: "c1", toolName: "x"})).toEqual({
      approved: false,
      reason: "user_sent_message",
    });
    expect(
      cancelResultOf({input: {}, kind: "client", toolCallId: "c1", toolName: "ask_confirm"})
    ).toEqual({
      action: "cancel",
      reason: "user_sent_message",
    });
  });
});
