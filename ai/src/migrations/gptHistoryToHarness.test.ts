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
import {logger, SyncApp, TerrenoApp} from "@terreno/api";
import {expectAPIError} from "@terreno/test";
import {jsonSchema, type LanguageModel, tool} from "ai";
import type express from "express";
import mongoose from "mongoose";

import {defineAgent, Harness, InProcessRunner} from "../harness/harness";
import {registerHarnessConversation} from "../harness/models/harnessConversation";
import {registerHarnessMessage} from "../harness/models/harnessMessage";
import {registerHarnessTask} from "../harness/models/harnessTask";
import {AIDataset} from "../models/aiDataset";
import {GptHistory} from "../models/gptHistory";
import {createLocalObservabilityPlugin} from "../observability/local/localPlugin";
import {registerObsSpan} from "../observability/local/models/obsSpan";
import {registerObsTrace} from "../observability/local/models/obsTrace";
import {addGptRoutes} from "../routes/gpt";
import {addGptHistoryRoutes} from "../routes/gptHistories";
import {AIService} from "../service/aiService";
import {projectGptHistory} from "../service/gptProjection";
import {CHAT_VIEW_HEADER} from "../service/gptViewState";
import {
  conversationOf,
  createScriptedModel,
  modelCall,
  PLAN_ASK_INPUT,
  PLAN_ASK_ROW,
  PLAN_SIMPLE_CARD,
  type ScriptedModel,
  streamPrompt,
  TEAM_ANSWER,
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
import {
  migrateGptHistoriesToHarness,
  migrateGptHistory,
  revertGptHistoryMigration,
} from "./gptHistoryToHarness";

setDefaultTimeout(30_000);

const MODEL_REF = {modelId: "scripted-model", provider: "mock-provider"};

const CHAT_AGENT = defineAgent({
  context: {compactionModel: MODEL_REF},
  fallbackModels: [MODEL_REF],
  instructions: "You are a helpful chat agent.",
  model: MODEL_REF,
  name: "terreno.gpt.chat",
});

const userIdOf = (user: AiTestUserDoc): string =>
  String((user as AiTestUserDoc & {_id: mongoose.Types.ObjectId})._id);

interface Part {
  [key: string]: unknown;
  text?: string;
  type: string;
}

interface Msg {
  aborted: boolean;
  parts: Part[];
  role: string;
  seq: number;
}

interface Conv {
  agent: {model: {modelId: string}};
  migratedFrom: string;
  userId: string;
}

interface Hist {
  prompts: Array<{text: string; type: string}>;
}

const plain = <T>(value: unknown): T => JSON.parse(JSON.stringify(value)) as T;

const TEXT_PROMPTS = [
  {text: "What is 2+2?", type: "user"},
  {model: "old-model", status: "complete", text: "Four.", type: "assistant"},
  {text: "And 3+3?", type: "user"},
  {model: "old-model", status: "complete", text: "Six.", type: "assistant"},
];

const TOOL_PROMPTS = [
  {text: "Look up plans", type: "user"},
  {
    args: {region: "us"},
    text: "Tool call: lookupPlans",
    toolCallId: "call_1",
    toolName: "lookupPlans",
    type: "tool-call",
  },
  {
    result: {plans: ["team"]},
    text: "Tool result: lookupPlans",
    toolCallId: "call_1",
    toolName: "lookupPlans",
    type: "tool-result",
  },
  {model: "old-model", status: "complete", text: "There is one plan: team.", type: "assistant"},
];

const ATTACHMENT_PROMPTS = [
  {
    content: [
      {text: "What is in this?", type: "text"},
      {
        gcsKey: "uploads/cat.png",
        mimeType: "image/png",
        type: "image",
        url: "https://example.com/cat.png",
      },
    ],
    text: "What is in this?",
    type: "user",
  },
  {model: "old-model", status: "complete", text: "A cat.", type: "assistant"},
];

describe("GptHistory to harness migration", () => {
  const MessageModel = registerHarnessMessage();
  const ConversationModel = registerHarnessConversation();
  const TaskModel = registerHarnessTask();
  const openHarnesses: Harness[] = [];
  let ownerId: string;

  const openHarness = async (model: ScriptedModel): Promise<Harness> => {
    const harness = await Harness.open({
      commitWriters: [projectGptHistory],
      models: () => model as unknown as LanguageModel,
      registry: [CHAT_AGENT],
      runner: new InProcessRunner({pollInterval: {milliseconds: 20}}),
    } as unknown as Parameters<typeof Harness.open>[0]);
    openHarnesses.push(harness);
    await harness.start();
    return harness;
  };

  const buildApp = ({
    asks,
    harness,
    model,
    preUpdate,
    tools,
  }: {
    asks?: boolean;
    harness?: Harness;
    model: ScriptedModel;
    /** A host hook, the last step before the update is written. */
    preUpdate?: (body: unknown) => Promise<unknown>;
    tools?: GptRouteOptions["tools"];
  }): express.Application =>
    new TerrenoApp({
      configureApp: (router, options) => {
        const chat = {
          aiService: new AIService({model: model as unknown as LanguageModel}),
          ...(asks ? {asks} : {}),
          harness,
          ...(tools ? {tools} : {}),
          openApiOptions: options,
        } as GptRouteOptions;
        addGptHistoryRoutes(router, {
          ...historyRouterOptions(options),
          chat,
          ...(preUpdate ? {preUpdate: preUpdate as never} : {}),
        });
        addGptRoutes(router, chat);
      },
      skipListen: true,
      userModel: terrenoUserModel,
    })
      .register(new SyncApp())
      .build();

  const createHistory = async (prompts: unknown[]): Promise<string> => {
    const history = await GptHistory.create({prompts, userId: ownerId} as never);
    return history._id.toString();
  };

  const migrateInTransaction = async (historyId: string): Promise<void> => {
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        await migrateGptHistory({historyId, session});
      });
    } finally {
      await session.endSession();
    }
  };

  const conversationIdOf = async (historyId: string): Promise<mongoose.Types.ObjectId> => {
    const history = await GptHistory.findById(historyId);
    return history?.get("conversationId") as mongoose.Types.ObjectId;
  };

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
    await Promise.all(openHarnesses.splice(0).map((harness) => harness.stop()));
  });

  describe("migrateGptHistory", () => {
    it("copies a text history into a conversation whose messages keep the original order", async () => {
      const historyId = await createHistory(TEXT_PROMPTS);

      await migrateInTransaction(historyId);

      const conversationId = await conversationIdOf(historyId);
      expect(conversationId).toBeInstanceOf(mongoose.Types.ObjectId);
      const conversation = plain<Conv>(await ConversationModel.findById(conversationId));
      expect(conversation.userId).toBe(ownerId);
      expect(conversation.migratedFrom).toBe(historyId);
      expect(conversation.agent.model.modelId).toBe("old-model");
      const messages = plain<Msg[]>(await MessageModel.find({conversationId}).sort({seq: 1}));
      expect(messages.map((message) => message.role)).toEqual([
        "user",
        "assistant",
        "user",
        "assistant",
      ]);
      expect(messages.map((message) => message.parts[0].text)).toEqual([
        "What is 2+2?",
        "Four.",
        "And 3+3?",
        "Six.",
      ]);
      expect(messages.map((message) => message.seq)).toEqual([1, 2, 3, 4]);
    });

    it("a follow-up turn on a migrated history appends to the projected rows", async () => {
      const model = createScriptedModel({steps: [textStep("Nine.")]});
      const harness = await openHarness(model);
      const historyId = await createHistory(TEXT_PROMPTS);
      await migrateInTransaction(historyId);
      const agent = await authAsUser(buildApp({harness, model}), "notAdmin");

      // A follow-up turn goes through the projection writer on top of the migrated rows.
      const res = await agent
        .post("/gpt/prompt")
        .send({historyId, prompt: "And 4+5?"})
        .buffer(true)
        .parse(((
          r: {on: (e: string, h: (c: Buffer) => void) => void},
          cb: (e: null, b: string) => void
        ) => {
          let body = "";
          r.on("data", (chunk: Buffer) => {
            body += chunk.toString();
          });
          r.on("end", () => cb(null, body));
        }) as never);
      expect(res.status).toBe(200);

      const history = plain<Hist>(await GptHistory.findById(historyId));
      const rows = history.prompts.map((row) => ({
        text: row.text,
        type: row.type,
      }));
      expect(rows.slice(0, 4)).toEqual(TEXT_PROMPTS.map(({text, type}) => ({text, type})));
      expect(rows.slice(4)).toEqual([
        {text: "And 4+5?", type: "user"},
        {text: "Nine.", type: "assistant"},
      ]);
    });

    describe("round trip: projecting the migrated messages reproduces the original prompts", () => {
      const roundTrip = async (prompts: Array<Record<string, unknown>>): Promise<unknown[]> => {
        const historyId = await createHistory(prompts);
        await migrateInTransaction(historyId);
        const conversationId = await conversationIdOf(historyId);
        const messages = await MessageModel.find({conversationId}).sort({seq: 1});
        // Clear the original rows so the projected rows can only come from the migrated messages.
        await GptHistory.collection.updateOne(
          {_id: new mongoose.Types.ObjectId(historyId)},
          {$set: {prompts: []}}
        );
        await mongoose.connection.transaction(async (session) => {
          await projectGptHistory({conversationId, messages, session});
        });
        const projected = plain<Hist>(await GptHistory.findById(historyId));
        return projected.prompts;
      };

      // Fields the projection does not carry (the model name) are left out of the comparison.
      const withoutModel = (prompts: Array<Record<string, unknown>>): unknown[] =>
        prompts.map(({model: _model, ...rest}) => rest);

      it("reproduces a text history", async () => {
        const rows = await roundTrip(TEXT_PROMPTS);

        expect(rows).toHaveLength(TEXT_PROMPTS.length);
        expect(rows).toMatchObject(withoutModel(TEXT_PROMPTS) as never);
      });

      // Reads the migrated messages back as prompts rows (the projector only carries text rows).
      const messagesAsPrompts = async (
        prompts: Array<Record<string, unknown>>
      ): Promise<Array<Record<string, unknown>>> => {
        const historyId = await createHistory(prompts);
        await migrateInTransaction(historyId);
        const conversationId = await conversationIdOf(historyId);
        const messages = plain<Msg[]>(await MessageModel.find({conversationId}).sort({seq: 1}));
        const rows: Array<Record<string, unknown>> = [];
        for (const message of messages) {
          for (const part of message.parts) {
            if (part.type === "tool-call") {
              rows.push({
                args: part.input,
                toolCallId: part.toolCallId,
                toolName: part.toolName,
                type: "tool-call",
              });
            } else if (part.type === "tool-result") {
              rows.push({
                result: part.output,
                toolCallId: part.toolCallId,
                toolName: part.toolName,
                type: "tool-result",
              });
            } else if (part.type === "text") {
              rows.push({text: part.text, type: message.role});
            }
          }
        }
        return rows;
      };

      it("reproduces a history with a tool call and a tool result", async () => {
        const rows = await messagesAsPrompts(TOOL_PROMPTS);

        expect(rows).toEqual([
          {text: "Look up plans", type: "user"},
          {
            args: {region: "us"},
            toolCallId: "call_1",
            toolName: "lookupPlans",
            type: "tool-call",
          },
          {
            result: {plans: ["team"]},
            toolCallId: "call_1",
            toolName: "lookupPlans",
            type: "tool-result",
          },
          {text: "There is one plan: team.", type: "assistant"},
        ]);
      });

      it("reproduces a history with an attachment", async () => {
        const historyId = await createHistory(ATTACHMENT_PROMPTS);
        await migrateInTransaction(historyId);
        const conversationId = await conversationIdOf(historyId);
        const messages = plain<Msg[]>(await MessageModel.find({conversationId}).sort({seq: 1}));

        const [userMessage, assistantMessage] = messages;
        expect(userMessage.parts[0]).toEqual({text: "What is in this?", type: "text"});
        const attachment = userMessage.parts.find((part) => part.type !== "text");
        expect(attachment).toMatchObject({mediaType: "image/png"});
        expect(JSON.stringify(attachment)).toContain("https://example.com/cat.png");
        expect(assistantMessage.parts[0].text).toBe("A cat.");
      });

      it("keeps an assistant reply's text next to its generated image", async () => {
        const historyId = await createHistory([
          {text: "Draw a dog", type: "user"},
          {
            content: [
              {
                gcsKey: "generated/dog.png",
                mimeType: "image/png",
                type: "image",
                url: "https://example.com/dog.png",
              },
            ],
            model: "old-model",
            status: "complete",
            text: "Here is your dog.",
            type: "assistant",
          },
        ]);
        await migrateInTransaction(historyId);
        const conversationId = await conversationIdOf(historyId);
        const messages = plain<Msg[]>(await MessageModel.find({conversationId}).sort({seq: 1}));

        const assistantMessage = messages[1];
        expect(assistantMessage.parts[0]).toEqual({text: "Here is your dog.", type: "text"});
        const file = assistantMessage.parts.find((part) => part.type !== "text");
        expect(JSON.stringify(file)).toContain("https://example.com/dog.png");
      });
    });

    it("copies tool calls and results as tool-call and tool-result parts in order", async () => {
      const historyId = await createHistory(TOOL_PROMPTS);

      await migrateInTransaction(historyId);

      const conversationId = await conversationIdOf(historyId);
      const messages = plain<Msg[]>(await MessageModel.find({conversationId}).sort({seq: 1}));
      expect(messages.map((message) => message.role)).toEqual([
        "user",
        "assistant",
        "tool",
        "assistant",
      ]);
      expect(messages[1].parts).toContainEqual({
        input: {region: "us"},
        toolCallId: "call_1",
        toolName: "lookupPlans",
        type: "tool-call",
      });
      expect(messages[2].parts).toContainEqual({
        isError: false,
        output: {plans: ["team"]},
        toolCallId: "call_1",
        toolName: "lookupPlans",
        type: "tool-result",
      });
      expect(messages[3].parts[0].text).toBe("There is one plan: team.");
    });

    it("turns an attachment into a file part on the user message", async () => {
      const historyId = await createHistory(ATTACHMENT_PROMPTS);

      await migrateInTransaction(historyId);

      const conversationId = await conversationIdOf(historyId);
      const messages = plain<Msg[]>(await MessageModel.find({conversationId}).sort({seq: 1}));
      expect(messages).toHaveLength(2);
      const userParts = messages[0].parts as Array<{type: string; text?: string}>;
      expect(userParts[0]).toEqual({text: "What is in this?", type: "text"});
      expect(userParts.some((part) => part.type === "file" || part.type === "image")).toBe(true);
      expect(JSON.stringify(userParts)).toContain("https://example.com/cat.png");
    });

    it("migrates an image attachment saved with no mimeType as an image", async () => {
      const historyId = await createHistory([
        {
          content: [{type: "image", url: "https://example.com/untyped.png"}],
          text: "",
          type: "user",
        },
        {model: "old-model", status: "complete", text: "A picture.", type: "assistant"},
      ]);

      await migrateInTransaction(historyId);

      const conversationId = await conversationIdOf(historyId);
      const messages = plain<Msg[]>(await MessageModel.find({conversationId}).sort({seq: 1}));
      expect(messages[0].parts).toEqual([
        {mediaType: "image/*", type: "file", url: "https://example.com/untyped.png"},
      ]);
    });

    it("saves a streaming row as an aborted message", async () => {
      const historyId = await createHistory([
        {text: "Tell me a story", type: "user"},
        {status: "streaming", streamId: "s1", text: "Once upon", type: "assistant"},
      ]);

      await migrateInTransaction(historyId);

      const conversationId = await conversationIdOf(historyId);
      const messages = plain<Msg[]>(await MessageModel.find({conversationId}).sort({seq: 1}));
      expect(messages).toHaveLength(2);
      expect(messages[0].aborted).toBe(false);
      expect(messages[1].role).toBe("assistant");
      expect(messages[1].aborted).toBe(true);
      expect(messages[1].parts[0].text).toBe("Once upon");
    });

    it("stops a legacy reply still streaming, so its late completion never lands outside the transcript", async () => {
      const historyId = await createHistory([
        {text: "Tell me a story", type: "user"},
        {status: "streaming", streamId: "s1", text: "Once upon", type: "assistant"},
      ]);

      await migrateInTransaction(historyId);
      // The legacy turn's completion write, which filters on its reply still streaming.
      const completed = await GptHistory.updateOne(
        {
          _id: historyId,
          prompts: {
            $elemMatch: {interruptRequested: {$ne: true}, status: "streaming", streamId: "s1"},
          },
        },
        {$set: {"prompts.$.status": "complete", "prompts.$.text": "Once upon a late time"}}
      );

      expect(completed.modifiedCount).toBe(0);
      const reply = (await GptHistory.findById(historyId).lean())?.prompts[1];
      expect(reply).toMatchObject({
        interruptRequested: true,
        status: "interrupted",
        text: "Once upon",
      });
    });

    it("keeps a pending ask whose id an earlier, answered ask reused", async () => {
      const askCall = (prompt: string) => ({
        args: {prompt},
        ask: {kind: "confirm", status: "answered"},
        text: "Tool call: ask_confirm",
        toolCallId: "call_confirm",
        toolName: "ask_confirm",
        type: "tool-call",
      });
      const historyId = await createHistory([
        {text: "first", type: "user"},
        askCall("Delete the old one?"),
        {
          result: {action: "accept"},
          text: "Tool result: ask_confirm",
          toolCallId: "call_confirm",
          toolName: "ask_confirm",
          type: "tool-result",
        },
        {text: "second", type: "user"},
        {...askCall("Delete the new one?"), ask: {kind: "confirm", status: "pending"}},
      ]);
      await GptHistory.collection.updateOne(
        {_id: new mongoose.Types.ObjectId(historyId)},
        {$set: {pendingAsk: {kind: "confirm", toolCallId: "call_confirm"}}}
      );

      await migrateInTransaction(historyId);

      const conversation = await registerHarnessConversation()
        .findById(await conversationIdOf(historyId))
        .lean();
      expect(conversation?.pendingToolCall).toMatchObject({
        input: {prompt: "Delete the new one?"},
        toolCallId: "call_confirm",
      });
    });

    it("is idempotent: a second call adds no conversation or message", async () => {
      const historyId = await createHistory(TEXT_PROMPTS);
      await migrateInTransaction(historyId);
      const conversationId = await conversationIdOf(historyId);

      await migrateInTransaction(historyId);

      expect(await ConversationModel.countDocuments({})).toBe(1);
      expect(await MessageModel.countDocuments({})).toBe(4);
      expect(String(await conversationIdOf(historyId))).toBe(String(conversationId));
    });

    it("rolls back the conversation and messages when the transaction aborts", async () => {
      const historyId = await createHistory(TEXT_PROMPTS);
      const session = await mongoose.startSession();
      try {
        await expect(
          session.withTransaction(async () => {
            await migrateGptHistory({historyId, session});
            throw new Error("abort after migrate");
          })
        ).rejects.toThrow("abort after migrate");
      } finally {
        await session.endSession();
      }

      expect(await ConversationModel.countDocuments({})).toBe(0);
      expect(await MessageModel.countDocuments({})).toBe(0);
      expect((await GptHistory.findById(historyId))?.get("conversationId")).toBeUndefined();
    });
  });

  describe("migrateGptHistoriesToHarness", () => {
    it("migrates every unmigrated history: 3 histories give 3 conversations", async () => {
      const ids = [
        await createHistory(TEXT_PROMPTS),
        await createHistory(TOOL_PROMPTS),
        await createHistory(ATTACHMENT_PROMPTS),
      ];

      await migrateGptHistoriesToHarness({
        batchSize: 2,
        db: mongoose.connection.db as never,
        dryRun: false,
      });

      expect(await ConversationModel.countDocuments({})).toBe(3);
      const counts: number[] = [];
      for (const id of ids) {
        counts.push(
          await MessageModel.countDocuments({conversationId: await conversationIdOf(id)})
        );
      }
      expect(counts).toEqual([4, 4, 2]);
    });

    it("a rerun creates no new rows", async () => {
      await createHistory(TEXT_PROMPTS);
      await createHistory(TOOL_PROMPTS);
      const options = {batchSize: 10, db: mongoose.connection.db as never, dryRun: false};
      await migrateGptHistoriesToHarness(options);
      const conversations = await ConversationModel.countDocuments({});
      const messages = await MessageModel.countDocuments({});

      await migrateGptHistoriesToHarness(options);

      expect(await ConversationModel.countDocuments({})).toBe(conversations);
      expect(await MessageModel.countDocuments({})).toBe(messages);
      expect(conversations).toBe(2);
    });

    it("a dry run reports and writes nothing", async () => {
      const historyId = await createHistory(TEXT_PROMPTS);

      const result = await migrateGptHistoriesToHarness({
        batchSize: 10,
        db: mongoose.connection.db as never,
        dryRun: true,
      });

      expect(result).toBeDefined();
      expect(await ConversationModel.countDocuments({})).toBe(0);
      expect(await MessageModel.countDocuments({})).toBe(0);
      expect((await GptHistory.findById(historyId))?.get("conversationId")).toBeUndefined();
    });

    it("refuses a database other than the one the models use, before it reads or writes", async () => {
      await createHistory(TEXT_PROMPTS);
      const other = mongoose.connection.getClient().db("terreno-ai-test-other-db");
      const options = {batchSize: 10, db: other as never};

      await expect(migrateGptHistoriesToHarness({...options, dryRun: true})).rejects.toThrow(
        "needs the database the GptHistory model is connected to"
      );
      await expect(migrateGptHistoriesToHarness({...options, dryRun: false})).rejects.toThrow(
        "needs the database the GptHistory model is connected to"
      );
      expect(await ConversationModel.countDocuments({})).toBe(0);
    });

    it("a dry run counts only the live, unlinked histories the real run migrates", async () => {
      await createHistory(TEXT_PROMPTS);
      const deleted = await createHistory(TOOL_PROMPTS);
      await GptHistory.collection.updateOne(
        {_id: new mongoose.Types.ObjectId(deleted)},
        {$set: {deleted: true}}
      );
      const nullLinked = await createHistory(ATTACHMENT_PROMPTS);
      await GptHistory.collection.updateOne(
        {_id: new mongoose.Types.ObjectId(nullLinked)},
        {$set: {conversationId: null}}
      );
      // Nothing in a history of only system rows converts to a message, so neither run moves it.
      await createHistory([{text: "You are a helpful assistant.", type: "system"}]);
      const options = {batchSize: 10, db: mongoose.connection.db as never};

      const dry = await migrateGptHistoriesToHarness({...options, dryRun: true});
      const real = await migrateGptHistoriesToHarness({...options, dryRun: false});

      expect(dry.migrated).toBe(2);
      expect(real.migrated).toBe(2);
      expect(await conversationIdOf(nullLinked)).toBeDefined();
      expect(await ConversationModel.countDocuments({})).toBe(2);
    });

    it("leaves a history with no prompts alone", async () => {
      await createHistory([]);

      await migrateGptHistoriesToHarness({
        batchSize: 10,
        db: mongoose.connection.db as never,
        dryRun: false,
      });

      expect(await MessageModel.countDocuments({})).toBe(0);
    });
  });

  describe("engines", () => {
    it("keeps a migrated image-only reply in the next model request as a placeholder, never its bytes", async () => {
      const model = createScriptedModel({steps: [textStep("A bigger one, then.")]});
      const harness = await openHarness(model);
      const historyId = await createHistory([
        {text: "Draw a dog", type: "user"},
        {
          content: [{mimeType: "image/png", type: "image", url: "https://example.com/dog.png"}],
          model: "old-model",
          status: "complete",
          text: "",
          type: "assistant",
        },
      ]);
      const agent = await authAsUser(buildApp({harness, model}), "notAdmin");

      const res = await agent.post("/gpt/prompt").send({historyId, prompt: "Make it bigger"});

      expect(res.status).toBe(200);
      const messages = conversationOf(modelCall(model, 0)) as Array<{
        content: unknown;
        role: string;
      }>;
      const roles = messages.map((message) => message.role);
      expect(roles).toEqual(["user", "assistant", "user"]);
      expect(JSON.stringify(messages[1].content)).toContain("[Generated image]");
      expect(JSON.stringify(messages)).not.toContain("https://example.com/dog.png");
    });

    it("the harness engine migrates an unmigrated history on demand, then answers with prior context", async () => {
      const model = createScriptedModel({steps: [textStep("Nine.")]});
      const harness = await openHarness(model);
      const historyId = await createHistory(TEXT_PROMPTS);
      const agent = await authAsUser(buildApp({harness, model}), "notAdmin");

      const res = await agent.post("/gpt/prompt").send({historyId, prompt: "And 4+5?"});

      expect(res.status).toBe(200);
      expect(res.text).not.toContain("history-not-migrated");
      expect(await conversationIdOf(historyId)).toBeInstanceOf(mongoose.Types.ObjectId);
      expect(await ConversationModel.countDocuments({})).toBe(1);
      const seen = JSON.stringify(conversationOf(modelCall(model, 0)));
      expect(seen).toContain("What is 2+2?");
      expect(seen).toContain("Four.");
      expect(seen).toContain("And 3+3?");
      expect(seen).toContain("And 4+5?");
    });

    it("a bulk-migrated conversation takes the registry agent's prompt and provider on its first turn", async () => {
      const model = createScriptedModel({steps: [textStep("Nine.")]});
      const harness = await openHarness(model);
      const historyId = await createHistory(TEXT_PROMPTS);
      await migrateInTransaction(historyId);
      const agent = await authAsUser(buildApp({harness, model}), "notAdmin");

      const res = await agent.post("/gpt/prompt").send({historyId, prompt: "And 4+5?"});

      expect(res.status).toBe(200);
      const conversation = await ConversationModel.findById(await conversationIdOf(historyId));
      expect(conversation?.agent.instructions).toBe("You are a helpful chat agent.");
      expect(conversation?.agent.model.provider).toBe("mock-provider");
      expect(conversation?.agent.model.modelId).toBe("old-model");
    });

    it("the legacy engine answers 409 history-on-durable-engine for a migrated history", async () => {
      const model = createScriptedModel({steps: [textStep("never")]});
      const historyId = await createHistory(TEXT_PROMPTS);
      await migrateInTransaction(historyId);
      const agent = await authAsUser(buildApp({model}), "notAdmin");

      const res = await agent.post("/gpt/prompt").send({historyId, prompt: "hi"});

      expectAPIError(res, {status: 409});
      expect(JSON.stringify(res.body)).toContain("history-on-durable-engine");
      expect(model.doStream).not.toHaveBeenCalled();
      const history = await GptHistory.findById(historyId);
      expect(history?.prompts).toHaveLength(4);
    });

    it("the legacy headless turn answers 409 history-on-durable-engine for a migrated history", async () => {
      const model = createScriptedModel({steps: [textStep("never")]});
      const historyId = await createHistory(TEXT_PROMPTS);
      await migrateInTransaction(historyId);
      const agent = await authAsUser(buildApp({asks: true, model}), "notAdmin");

      const res = await agent.post(`/gpt/histories/${historyId}/turn`).send({prompt: "hi"});

      expectAPIError(res, {status: 409});
      expect(JSON.stringify(res.body)).toContain("history-on-durable-engine");
      expect(model.doStream).not.toHaveBeenCalled();
    });

    it("the legacy engine still answers an unmigrated history", async () => {
      const model = createScriptedModel({steps: [textStep("legacy reply")]});
      const historyId = await createHistory(TEXT_PROMPTS);
      const agent = await authAsUser(buildApp({model}), "notAdmin");

      const res = await agent.post("/gpt/prompt").send({historyId, prompt: "hi"});

      expect(res.status).toBe(200);
      expect(res.text).toContain("legacy reply");
    });
  });

  describe("a transcript edit racing the migration (D47)", () => {
    it("never saves an edit the legacy check admitted onto a history the migration then linked", async () => {
      const model = createScriptedModel({steps: []});
      const historyId = await createHistory(TEXT_PROMPTS);
      let reachedWrite: () => void = () => {};
      const atWrite = new Promise<void>((resolve) => {
        reachedWrite = resolve;
      });
      let releaseWrite: () => void = () => {};
      const released = new Promise<void>((resolve) => {
        releaseWrite = resolve;
      });
      const agent = await authAsUser(
        buildApp({
          model,
          preUpdate: async (body) => {
            reachedWrite();
            await released;
            return body;
          },
        }),
        "notAdmin"
      );
      const edited = TEXT_PROMPTS.map((row) =>
        row.type === "assistant" ? {...row, text: "EDITED-BY-CLIENT"} : row
      );

      // supertest sends on then(), so start the request now.
      const editing = agent
        .patch(`/gpt/histories/${historyId}`)
        .send({prompts: edited})
        .then((response) => response);
      await atWrite;
      // The edit passed the legacy check; the migration links the history before it is written.
      await migrateInTransaction(historyId);
      releaseWrite();
      const res = await editing;

      expect(res.status).not.toBe(200);
      const history = plain<Hist>(await GptHistory.findById(historyId).lean());
      expect(JSON.stringify(history.prompts)).not.toContain("EDITED-BY-CLIENT");
      const conversationId = await conversationIdOf(historyId);
      const messages = await MessageModel.find({conversationId}).lean();
      expect(JSON.stringify(messages)).not.toContain("EDITED-BY-CLIENT");
      expect(history.prompts.map((row) => row.text)).toEqual(TEXT_PROMPTS.map((row) => row.text));
    });
  });

  describe("a transcript edit racing the first durable send to an empty history (D47)", () => {
    it("never saves an edit the legacy check admitted onto the history the send then linked", async () => {
      const model = createScriptedModel({steps: [textStep("Hi.")]});
      const harness = await openHarness(model);
      const historyId = await createHistory([]);
      let reachedWrite: () => void = () => {};
      const atWrite = new Promise<void>((resolve) => {
        reachedWrite = resolve;
      });
      let releaseWrite: () => void = () => {};
      const released = new Promise<void>((resolve) => {
        releaseWrite = resolve;
      });
      const app = buildApp({
        harness,
        model,
        preUpdate: async (body) => {
          reachedWrite();
          await released;
          return body;
        },
      });
      const agent = await authAsUser(app, "notAdmin");

      // supertest sends on then(), so start the request now.
      const editing = agent
        .patch(`/gpt/histories/${historyId}`)
        .send({prompts: [{text: "EDITED-BY-CLIENT", type: "user"}]})
        .then((response) => response);
      await atWrite;
      const sent = await agent.post("/gpt/prompt").send({historyId, prompt: "Hello"});
      releaseWrite();
      const res = await editing;

      expect(sent.status).toBe(200);
      expect(await conversationIdOf(historyId)).toBeInstanceOf(mongoose.Types.ObjectId);
      expect(res.status).not.toBe(200);
      const history = plain<Hist>(await GptHistory.findById(historyId).lean());
      expect(JSON.stringify(history.prompts)).not.toContain("EDITED-BY-CLIENT");
    });
  });

  describe("a legacy history with a sensitive turn (D35)", () => {
    const MARKER = "PHI-MIGRATED-3381";

    /** A legacy chat whose first reply ran under a sensitive local trace. */
    const sensitiveHistory = async (): Promise<string> => {
      const traceId = new mongoose.Types.ObjectId();
      await registerObsTrace().create({
        _id: traceId,
        name: "gpt.chat",
        sensitive: true,
        startedAt: new Date(),
        status: "ok",
      });
      return createHistory([
        {text: `Patient note ${MARKER}`, type: "user"},
        {
          model: "old-model",
          status: "complete",
          text: "Noted.",
          traceId: traceId.toHexString(),
          type: "assistant",
        },
      ]);
    };

    const failingModel = (): ScriptedModel => {
      const model = createScriptedModel({steps: [textStep("unused")]});
      model.doStream.mockImplementation(async (options: unknown) => {
        throw new Error(`Rejected input: ${JSON.stringify(options).slice(0, 8000)}`);
      });
      return model;
    };

    /** Whether migrating a chat with these reply rows marks its conversation sensitive. */
    const migratesSensitive = async (
      replies: Array<{traceId?: string}>
    ): Promise<boolean | undefined> => {
      const historyId = await createHistory([
        {text: "Hello", type: "user"},
        ...replies.map((reply) => ({
          model: "old-model",
          status: "complete" as const,
          text: "Noted.",
          ...reply,
          type: "assistant" as const,
        })),
      ]);
      await migrateInTransaction(historyId);
      const conversation = await ConversationModel.findById(
        await conversationIdOf(historyId)
      ).lean();
      return conversation?.migratedSensitive;
    };

    const localTrace = async (sensitive: boolean): Promise<string> => {
      const traceId = new mongoose.Types.ObjectId();
      await registerObsTrace().create({
        _id: traceId,
        name: "gpt.chat",
        sensitive,
        startedAt: new Date(),
        status: "ok",
      });
      return traceId.toHexString();
    };

    it("marks a chat sensitive when a reply has no trace to tell (D56)", async () => {
      expect(await migratesSensitive([{traceId: await localTrace(false)}, {}])).toBe(true);
    });

    it("marks a chat sensitive when a reply's trace is not in the local store (D56)", async () => {
      expect(
        await migratesSensitive([{traceId: new mongoose.Types.ObjectId().toHexString()}])
      ).toBe(true);
    });

    it("marks a chat sensitive when a later turn saved only its ask, whatever an earlier reply's trace says", async () => {
      const historyId = await createHistory([
        {text: "Hello", type: "user"},
        {
          model: "old-model",
          status: "complete",
          text: "Hi.",
          traceId: await localTrace(false),
          type: "assistant",
        },
        {text: "Which plan?", type: "user"},
        {
          args: {question: "Pick one"},
          text: "Asked which plan",
          toolCallId: "call_plan",
          toolName: "ask_choice",
          type: "tool-call",
        },
      ]);
      await migrateInTransaction(historyId);
      const conversation = await ConversationModel.findById(
        await conversationIdOf(historyId)
      ).lean();
      expect(conversation?.migratedSensitive).toBe(true);
    });

    it("marks a chat sensitive when a chained ask answer ended in a later ask with no reply, though a non-sensitive reply shares its user row", async () => {
      // The first answer ran under a non-sensitive trace and replied; the second answer ran
      // sensitive (each answer chose its own `body.sensitive`) and only asked again.
      const historyId = await createHistory([
        {text: "Plan my week", type: "user"},
        {
          args: {question: "Which day?"},
          ask: {kind: "choice", status: "answered"},
          text: "Asked which day",
          toolCallId: "call_day",
          toolName: "ask_choice",
          type: "tool-call",
        },
        {result: {value: "monday"}, text: "monday", toolCallId: "call_day", type: "tool-result"},
        {
          model: "old-model",
          status: "complete",
          text: "Monday it is.",
          traceId: await localTrace(false),
          type: "assistant",
        },
        {
          args: {question: "Share my diagnosis?"},
          ask: {kind: "confirm", status: "answered"},
          text: "Asked to share",
          toolCallId: "call_share",
          toolName: "ask_confirm",
          type: "tool-call",
        },
        {result: {value: true}, text: "yes", toolCallId: "call_share", type: "tool-result"},
        {
          args: {question: "Which clinician?"},
          ask: {kind: "choice", status: "pending"},
          text: "Asked which clinician",
          toolCallId: "call_clinician",
          toolName: "ask_choice",
          type: "tool-call",
        },
      ]);
      await migrateInTransaction(historyId);
      const conversation = await ConversationModel.findById(
        await conversationIdOf(historyId)
      ).lean();
      expect(conversation?.migratedSensitive).toBe(true);
    });

    it("leaves a chat unflagged when every reply's local trace says it was not sensitive", async () => {
      expect(
        await migratesSensitive([
          {traceId: await localTrace(false)},
          {traceId: await localTrace(false)},
        ])
      ).toBeUndefined();
    });

    it("keeps the legacy turn's text out of a later unflagged turn's failure on the migrated chat", async () => {
      const model = failingModel();
      const harness = await openHarness(model);
      const historyId = await sensitiveHistory();
      const agent = await authAsUser(buildApp({harness, model}), "notAdmin");

      const res = await agent.post("/gpt/prompt").send({historyId, prompt: "Follow up"});

      expect(res.text).toContain("[sensitive] The model call failed");
      expect(res.text).not.toContain(MARKER);
      const tasks = await TaskModel.find({}).lean();
      expect(JSON.stringify(tasks.map((task) => task.outcome))).not.toContain(MARKER);
    });

    it("keeps the legacy turn's text out of a failure on a fork of the migrated chat", async () => {
      const model = failingModel();
      const harness = await openHarness(model);
      const historyId = await sensitiveHistory();
      await migrateInTransaction(historyId);
      const parent = await harness.conversation(await conversationIdOf(historyId));
      const child = await parent.fork({atSeq: 2});

      const turn = await child.submit({content: "Follow up", requestId: "fork-1"});
      const done = await harness.waitForTask(turn._id, {timeout: {seconds: 15}});

      expect(done.status).toBe("failed");
      expect(done.outcome?.error).toBe("[sensitive] The model call failed");
      expect(JSON.stringify(done.outcome)).not.toContain(MARKER);
    });
  });

  describe("a history paused on an ask", () => {
    const ASK_PROMPTS = [{text: "Set up my workspace", type: "user"}, PLAN_ASK_ROW];

    const createPausedHistory = async (
      pendingAsk: Record<string, unknown> = {}
    ): Promise<string> => {
      const inserted = await GptHistory.collection.insertOne({
        created: new Date(),
        deleted: false,
        pendingAsk: {
          created: new Date(),
          input: PLAN_ASK_INPUT,
          kind: "choice",
          promptIndex: 1,
          simple: PLAN_SIMPLE_CARD,
          toolCallId: PLAN_ASK_ROW.toolCallId,
          ...pendingAsk,
        },
        prompts: ASK_PROMPTS,
        updated: new Date(),
        userId: new mongoose.Types.ObjectId(ownerId),
      });
      return inserted.insertedId.toString();
    };

    const answerPlanAsk = async (
      historyId: string
    ): Promise<{model: ScriptedModel; status: number}> => {
      const model = createScriptedModel({steps: [textStep("Team it is.")]});
      const harness = await openHarness(model);
      const agent = await authAsUser(buildApp({asks: true, harness, model}), "notAdmin");
      const res = await agent
        .post("/gpt/prompt")
        .send({askResponse: {toolCallId: PLAN_ASK_ROW.toolCallId, ...TEAM_ANSWER}, historyId});
      return {model, status: res.status};
    };

    it("a bulk-migrated history answers its pending ask on the harness", async () => {
      const historyId = await createPausedHistory();
      await migrateGptHistoriesToHarness({db: mongoose.connection.db as never, dryRun: false});

      const conversation = await ConversationModel.findById(await conversationIdOf(historyId));
      expect(plain<unknown>(conversation?.pendingToolCall)).toEqual({
        input: PLAN_ASK_INPUT,
        kind: "client",
        toolCallId: PLAN_ASK_ROW.toolCallId,
        toolName: PLAN_ASK_ROW.toolName,
      });
      const {model, status} = await answerPlanAsk(historyId);

      expect(status).toBe(200);
      const seen = JSON.stringify(conversationOf(modelCall(model, 0)));
      expect(seen).toContain(PLAN_ASK_ROW.toolCallId);
      expect(seen).toContain("team");
      expect((await GptHistory.findById(historyId))?.pendingAsk?.toolCallId).toBeUndefined();
    });

    it("a first view of a bulk-migrated history shows its ask as pending", async () => {
      const historyId = await createPausedHistory();
      await migrateGptHistoriesToHarness({db: mongoose.connection.db as never, dryRun: false});
      const model = createScriptedModel({steps: []});
      const harness = await openHarness(model);
      const agent = await authAsUser(buildApp({asks: true, harness, model}), "notAdmin");

      const opened = async (
        headers: Record<string, string>
      ): Promise<Array<Record<string, unknown>>> => {
        const res = await agent
          .get(`/gpt/histories/${historyId}/stream`)
          .set(headers)
          .buffer(true)
          .parse(((stream: NodeJS.ReadableStream, done: (error: null, body: string) => void) => {
            let body = "";
            stream.on("data", (chunk: Buffer) => {
              body += chunk.toString();
            });
            stream.on("end", () => done(null, body));
          }) as never);
        return (res.body as string)
          .split("\n\n")
          .map((block) => block.split("\n").find((line) => line.startsWith("data: ")))
          .filter((line): line is string => line !== undefined)
          .map((line) => JSON.parse(line.slice("data: ".length)) as Record<string, unknown>);
      };
      const viewed = await opened({[CHAT_VIEW_HEADER]: "1"});
      const plainStream = await opened({});

      const view = viewed.find((event) => "view" in event)?.view as {
        pendingAsk?: {toolCallId: string};
        status: string;
      };
      expect(view.status).toBe("idle");
      expect(view.pendingAsk).toEqual({toolCallId: PLAN_ASK_ROW.toolCallId});
      for (const events of [viewed, plainStream]) {
        expect(events.at(-1)).toMatchObject({
          done: true,
          pendingAsk: {toolCallId: PLAN_ASK_ROW.toolCallId},
        });
      }
    });

    it("an on-demand migration answers the pending ask it finds", async () => {
      const historyId = await createPausedHistory();

      const {model, status} = await answerPlanAsk(historyId);

      expect(status).toBe(200);
      expect(await conversationIdOf(historyId)).toBeInstanceOf(mongoose.Types.ObjectId);
      expect(JSON.stringify(conversationOf(modelCall(model, 0)))).toContain(
        PLAN_ASK_ROW.toolCallId
      );
    });

    describe("a pending host-tool approval", () => {
      const DELETE_CALL = {
        input: {scope: "completed"},
        toolCallId: "call_delete",
        toolName: "deleteCompletedTodos",
      };
      const APPROVE = {action: "accept", content: {confirmed: true}};

      const hostTools = (): {execute: ReturnType<typeof mock>; tools: GptRouteOptions["tools"]} => {
        const execute = mock(async () => ({deleted: 2}));
        return {
          execute,
          tools: {
            deleteCompletedTodos: tool({
              description: "Delete the user's completed todos.",
              execute,
              inputSchema: jsonSchema<{scope: string}>({
                properties: {scope: {type: "string"}},
                type: "object",
              }),
              needsApproval: true,
            }),
          },
        };
      };

      /** A legacy chat paused on the approval, as the legacy engine leaves it. */
      const pauseOnLegacyApproval = async (): Promise<{approvalId: string; historyId: string}> => {
        const model = createScriptedModel({steps: [toolCallStep(DELETE_CALL)]});
        const agent = await authAsUser(
          buildApp({asks: true, model, tools: hostTools().tools}),
          "notAdmin"
        );
        const {events} = await streamPrompt(agent, {prompt: "Delete my completed todos"});
        const ask = events.find((event) => "ask" in event) as {ask: {toolCallId: string}};
        const historyId = (events.find((event) => "historyId" in event) as {historyId: string})
          .historyId;
        return {approvalId: ask.ask.toolCallId, historyId};
      };

      const answerApproval = async ({
        approvalId,
        harness,
        historyId,
      }: {
        approvalId: string;
        harness?: Harness;
        historyId: string;
      }): Promise<{execute: ReturnType<typeof mock>; status: number}> => {
        const model = createScriptedModel({steps: [textStep("Deleted 2 completed todos.")]});
        const host = hostTools();
        const agent = await authAsUser(
          buildApp({asks: true, harness, model, tools: host.tools}),
          "notAdmin"
        );
        const {status} = await streamPrompt(agent, {
          askResponse: {toolCallId: approvalId, ...APPROVE},
          historyId,
        });
        return {execute: host.execute, status};
      };

      it("is migrated as the conversation's pending approval and answered on the harness", async () => {
        const {approvalId, historyId} = await pauseOnLegacyApproval();

        await migrateGptHistoriesToHarness({db: mongoose.connection.db as never, dryRun: false});

        const conversation = await ConversationModel.findById(await conversationIdOf(historyId));
        expect(plain<unknown>(conversation?.pendingToolCall)).toEqual({
          askId: approvalId,
          input: DELETE_CALL.input,
          kind: "approval",
          toolCallId: DELETE_CALL.toolCallId,
          toolName: DELETE_CALL.toolName,
        });
        // The history keeps the ask its clients answer, so a rollback can still answer it.
        expect((await GptHistory.findById(historyId))?.pendingAsk?.toolCallId).toBe(approvalId);

        const model = createScriptedModel({steps: []});
        const {execute, status} = await answerApproval({
          approvalId,
          harness: await openHarness(model),
          historyId,
        });

        expect(status).toBe(200);
        expect(execute).toHaveBeenCalledTimes(1);
        expect(execute.mock.calls[0]?.[0]).toEqual(DELETE_CALL.input);
        const answered = await GptHistory.findById(historyId);
        expect(answered?.pendingAsk?.toolCallId).toBeUndefined();
        // The approval's display row is settled too, so no client shows it as waiting.
        const askRows = (answered?.prompts ?? []).filter((row) => row.ask);
        expect(askRows.map((row) => row.ask?.status)).toEqual(["answered"]);
      });

      it("keeps a pending approval whose host call, only in the paused turn's messages, reuses the id of an earlier completed call", async () => {
        const listTodos = tool({
          description: "List the user's todos.",
          execute: async () => ({todos: 2}),
          inputSchema: jsonSchema<Record<string, never>>({properties: {}, type: "object"}),
        });
        const model = createScriptedModel({
          steps: [
            toolCallStep({input: {}, toolCallId: DELETE_CALL.toolCallId, toolName: "listTodos"}),
            textStep("You have 2 todos."),
            toolCallStep(DELETE_CALL),
          ],
        });
        const agent = await authAsUser(
          buildApp({asks: true, model, tools: {...hostTools().tools, listTodos}}),
          "notAdmin"
        );
        const first = await streamPrompt(agent, {prompt: "List my todos"});
        const historyId = (
          first.events.find((event) => "historyId" in event) as {historyId: string}
        ).historyId;
        const {events} = await streamPrompt(agent, {
          historyId,
          prompt: "Delete my completed todos",
        });
        const approvalId = (events.find((event) => "ask" in event) as {ask: {toolCallId: string}})
          .ask.toolCallId;

        // The paused host call is only in the turn's response messages: the history keeps the
        // approval's display row, and the earlier turn's finished call with the same id.
        await GptHistory.collection.updateOne({_id: new mongoose.Types.ObjectId(historyId)}, {
          $pull: {
            prompts: {toolCallId: DELETE_CALL.toolCallId, toolName: DELETE_CALL.toolName},
          },
        } as never);
        await migrateGptHistoriesToHarness({db: mongoose.connection.db as never, dryRun: false});

        const conversation = await ConversationModel.findById(await conversationIdOf(historyId));
        expect(plain<unknown>(conversation?.pendingToolCall)).toEqual({
          askId: approvalId,
          input: DELETE_CALL.input,
          kind: "approval",
          toolCallId: DELETE_CALL.toolCallId,
          toolName: DELETE_CALL.toolName,
        });
        expect((await GptHistory.findById(historyId))?.pendingAsk?.toolCallId).toBe(approvalId);

        const {execute, status} = await answerApproval({
          approvalId,
          harness: await openHarness(createScriptedModel({steps: []})),
          historyId,
        });

        expect(status).toBe(200);
        expect(execute).toHaveBeenCalledTimes(1);
        expect(execute.mock.calls[0]?.[0]).toEqual(DELETE_CALL.input);
      });

      it("keeps a pending approval whose host call reuses the id of an earlier finished call in the same turn", async () => {
        const listTodos = tool({
          description: "List the user's todos.",
          execute: async () => ({todos: 2}),
          inputSchema: jsonSchema<Record<string, never>>({properties: {}, type: "object"}),
        });
        const model = createScriptedModel({
          steps: [
            toolCallStep({input: {}, toolCallId: DELETE_CALL.toolCallId, toolName: "listTodos"}),
            toolCallStep(DELETE_CALL),
          ],
        });
        const agent = await authAsUser(
          buildApp({asks: true, model, tools: {...hostTools().tools, listTodos}}),
          "notAdmin"
        );
        const {events} = await streamPrompt(agent, {prompt: "List and delete my completed todos"});
        const historyId = (events.find((event) => "historyId" in event) as {historyId: string})
          .historyId;
        const approvalId = (events.find((event) => "ask" in event) as {ask: {toolCallId: string}})
          .ask.toolCallId;

        // The paused host call is only in the turn's response messages; the turn's rows keep the
        // earlier step's finished call, which has the same provider id.
        await GptHistory.collection.updateOne({_id: new mongoose.Types.ObjectId(historyId)}, {
          $pull: {
            prompts: {toolCallId: DELETE_CALL.toolCallId, toolName: DELETE_CALL.toolName},
          },
        } as never);
        await migrateGptHistoriesToHarness({db: mongoose.connection.db as never, dryRun: false});

        const conversation = await ConversationModel.findById(await conversationIdOf(historyId));
        expect(plain<unknown>(conversation?.pendingToolCall)).toEqual({
          askId: approvalId,
          input: DELETE_CALL.input,
          kind: "approval",
          toolCallId: DELETE_CALL.toolCallId,
          toolName: DELETE_CALL.toolName,
        });
        expect((await GptHistory.findById(historyId))?.pendingAsk?.toolCallId).toBe(approvalId);
      });

      it("is answered on the legacy engine after a rollback", async () => {
        const {approvalId, historyId} = await pauseOnLegacyApproval();
        await migrateGptHistoriesToHarness({db: mongoose.connection.db as never, dryRun: false});
        expect(await conversationIdOf(historyId)).toBeInstanceOf(mongoose.Types.ObjectId);

        await revertGptHistoryMigration({dryRun: false});
        expect(await conversationIdOf(historyId)).toBeUndefined();

        const {execute, status} = await answerApproval({approvalId, historyId});

        expect(status).toBe(200);
        expect(execute).toHaveBeenCalledTimes(1);
      });
    });

    it("clears an ask whose tool call is not in the transcript", async () => {
      const historyId = await createPausedHistory({toolCallId: "call_missing"});

      await migrateInTransaction(historyId);

      const history = await GptHistory.collection.findOne({
        _id: new mongoose.Types.ObjectId(historyId),
      });
      expect(history?.pendingAsk).toBeUndefined();
    });
  });

  describe("blast radius", () => {
    it("AIDataset.historyId still points at the same GptHistory after migration", async () => {
      const historyId = await createHistory(TEXT_PROMPTS);
      const dataset = await AIDataset.create({
        columns: [{name: "n", type: "number"}],
        historyId,
        rowCount: 1,
        rows: [[1]],
        userId: ownerId,
      } as never);

      await migrateInTransaction(historyId);

      const reloaded = await AIDataset.findById(dataset._id);
      expect(String(reloaded?.get("historyId"))).toBe(historyId);
      expect(await GptHistory.findById(historyId)).not.toBeNull();
    });

    it("a sync client reading gpt/histories receives the conversationId field", async () => {
      const model = createScriptedModel({steps: []});
      const historyId = await createHistory(TEXT_PROMPTS);
      await migrateInTransaction(historyId);
      const conversationId = await conversationIdOf(historyId);
      const agent = await authAsUser(buildApp({model}), "notAdmin");

      const res = await agent.get(`/gpt/histories/${historyId}`);

      expect(res.status).toBe(200);
      expect(res.body.data.conversationId).toBe(String(conversationId));
    });
  });
  describe("edge cases and revert", () => {
    it("reports not migrated for a history id that does not exist", async () => {
      const session = await mongoose.startSession();
      try {
        const result = await migrateGptHistory({
          historyId: new mongoose.Types.ObjectId(),
          session,
        });
        expect(result).toEqual({isMigrated: false});
      } finally {
        await session.endSession();
      }
    });

    it("counts a history whose transaction fails and keeps going", async () => {
      await createHistory(TEXT_PROMPTS);
      // A database error can quote the document it rejected, so the log names a ref instead.
      const spy = spyOn(mongoose.connection, "transaction").mockRejectedValue(
        new Error("boom: Path `text` rejected value Patient note PHI-MIGRATION-5120")
      );
      const errorLog = spyOn(logger, "error");
      try {
        const result = await migrateGptHistoriesToHarness({
          db: mongoose.connection.db as never,
          dryRun: false,
        });
        expect(result).toEqual({dryRun: false, failed: 1, migrated: 0});
        const logged = JSON.stringify(errorLog.mock.calls);
        expect(logged).not.toContain("PHI-MIGRATION-5120");
        expect(logged).toContain("errorRef");
      } finally {
        spy.mockRestore();
        errorLog.mockRestore();
      }
    });

    it("revert dry run counts an untouched conversation and keeps it", async () => {
      const historyId = await createHistory(TEXT_PROMPTS);
      await migrateGptHistoriesToHarness({
        db: mongoose.connection.db as never,
        dryRun: false,
      });

      const result = await revertGptHistoryMigration({dryRun: true});

      expect(result).toEqual({dryRun: true, kept: 0, reverted: 1});
      expect(await ConversationModel.countDocuments({})).toBe(1);
      expect(await conversationIdOf(historyId)).toBeDefined();
    });

    it("revert deletes untouched conversations and keeps one with a later message", async () => {
      const untouched = await createHistory(TEXT_PROMPTS);
      const touched = await createHistory(TOOL_PROMPTS);
      await migrateGptHistoriesToHarness({
        db: mongoose.connection.db as never,
        dryRun: false,
      });
      const touchedConversation = await conversationIdOf(touched);
      await MessageModel.create({
        conversationId: touchedConversation,
        parts: [{text: "later", type: "text"}],
        role: "user",
        seq: 99,
      });

      const result = await revertGptHistoryMigration({dryRun: false});

      expect(result).toEqual({dryRun: false, kept: 1, reverted: 1});
      expect(await conversationIdOf(untouched)).toBeUndefined();
      expect(String(await conversationIdOf(touched))).toBe(String(touchedConversation));
    });

    it("revert keeps a conversation whose turn commits after the eligibility read", async () => {
      const historyId = await createHistory(TEXT_PROMPTS);
      await migrateGptHistoriesToHarness({
        db: mongoose.connection.db as never,
        dryRun: false,
      });
      const conversationId = await conversationIdOf(historyId);
      const realExists = MessageModel.exists.bind(MessageModel);
      let raced = false;
      const spy = spyOn(MessageModel, "exists").mockImplementation(((filter: never) => {
        const query = realExists(filter);
        if (!raced) {
          raced = true;
          return query.then(async (value) => {
            await ConversationModel.updateOne({_id: conversationId}, {$inc: {seq: 1}});
            await MessageModel.create({
              conversationId,
              parts: [{text: "racing", type: "text"}],
              role: "user",
              seq: 500,
            });
            return value;
          }) as never;
        }
        return realExists(filter);
      }) as never);

      const result = await revertGptHistoryMigration({dryRun: false});
      spy.mockRestore();

      expect(result).toEqual({dryRun: false, kept: 1, reverted: 0});
      expect(await MessageModel.countDocuments({conversationId})).toBeGreaterThan(1);
      expect(String(await conversationIdOf(historyId))).toBe(String(conversationId));
    });

    it("revert keeps a conversation whose approved turn committed its task before any message", async () => {
      const historyId = await createHistory(TEXT_PROMPTS);
      await migrateGptHistoriesToHarness({
        db: mongoose.connection.db as never,
        dryRun: false,
      });
      const conversationId = await conversationIdOf(historyId);
      // Approving a waiting call commits the turn's task and marks it active, then returns
      // before the turn allocates its first message seq.
      const turnTaskId = new mongoose.Types.ObjectId();
      await TaskModel.collection.insertOne({
        _id: turnTaskId,
        deleted: false,
        name: "harness.turn",
        ownership: {id: conversationId, kind: "conversation"},
        phase: "start",
        status: "pending",
        version: 1,
      });
      await ConversationModel.updateOne(
        {_id: conversationId},
        {$set: {activeTurnTaskId: turnTaskId}, $unset: {pendingToolCall: ""}}
      );

      expect(await revertGptHistoryMigration({dryRun: true})).toEqual({
        dryRun: true,
        kept: 1,
        reverted: 0,
      });
      expect(await revertGptHistoryMigration({dryRun: false})).toEqual({
        dryRun: false,
        kept: 1,
        reverted: 0,
      });
      expect(String(await conversationIdOf(historyId))).toBe(String(conversationId));
    });

    it("revert keeps a conversation with a queued prompt", async () => {
      const historyId = await createHistory(TEXT_PROMPTS);
      await migrateGptHistoriesToHarness({
        db: mongoose.connection.db as never,
        dryRun: false,
      });
      const conversationId = await conversationIdOf(historyId);
      await ConversationModel.collection.updateOne({_id: conversationId}, {
        $push: {queued: {content: "later", requestId: "r1"}},
      } as never);

      const result = await revertGptHistoryMigration({dryRun: false});

      expect(result).toEqual({dryRun: false, kept: 1, reverted: 0});
      expect(String(await conversationIdOf(historyId))).toBe(String(conversationId));
    });

    it("revert keeps a migrated chat a fork reads, with the messages the fork inherits (D58)", async () => {
      const model = createScriptedModel({steps: [textStep("unused")]});
      const harness = await openHarness(model);
      const historyId = await createHistory(TEXT_PROMPTS);
      await migrateInTransaction(historyId);
      const conversationId = await conversationIdOf(historyId);
      const parent = await harness.conversation(conversationId);
      const child = await parent.fork({atSeq: 2});

      const result = await revertGptHistoryMigration({dryRun: false});

      expect(result).toEqual({dryRun: false, kept: 1, reverted: 0});
      expect(String(await conversationIdOf(historyId))).toBe(String(conversationId));
      expect(await MessageModel.countDocuments({conversationId})).toBe(TEXT_PROMPTS.length);
      expect(
        String((await ConversationModel.findById(child.id).lean())?.parent?.conversationId)
      ).toBe(String(conversationId));
    });

    it("revert keeps a migrated chat forked after the eligibility read (D58)", async () => {
      const model = createScriptedModel({steps: [textStep("unused")]});
      const harness = await openHarness(model);
      const historyId = await createHistory(TEXT_PROMPTS);
      await migrateInTransaction(historyId);
      const conversationId = await conversationIdOf(historyId);
      const realExists = TaskModel.exists.bind(TaskModel);
      let raced = false;
      const spy = spyOn(TaskModel, "exists").mockImplementation(((filter: never) => {
        const query = realExists(filter);
        if (!raced) {
          raced = true;
          return query.then(async (value) => {
            await (await harness.conversation(conversationId)).fork({atSeq: 2});
            return value;
          }) as never;
        }
        return realExists(filter);
      }) as never);

      const result = await revertGptHistoryMigration({dryRun: false});
      spy.mockRestore();

      expect(result).toEqual({dryRun: false, kept: 1, reverted: 0});
      expect(await MessageModel.countDocuments({conversationId})).toBe(TEXT_PROMPTS.length);
    });

    it("revert keeps a conversation whose turn becomes active after the eligibility read", async () => {
      const historyId = await createHistory(TEXT_PROMPTS);
      await migrateGptHistoriesToHarness({
        db: mongoose.connection.db as never,
        dryRun: false,
      });
      const conversationId = await conversationIdOf(historyId);
      const realExists = TaskModel.exists.bind(TaskModel);
      let raced = false;
      const spy = spyOn(TaskModel, "exists").mockImplementation(((filter: never) => {
        const query = realExists(filter);
        if (!raced) {
          raced = true;
          return query.then(async (value) => {
            await ConversationModel.updateOne(
              {_id: conversationId},
              {$set: {activeTurnTaskId: new mongoose.Types.ObjectId()}}
            );
            return value;
          }) as never;
        }
        return realExists(filter);
      }) as never);

      const result = await revertGptHistoryMigration({dryRun: false});
      spy.mockRestore();

      expect(result).toEqual({dryRun: false, kept: 1, reverted: 0});
      expect(String(await conversationIdOf(historyId))).toBe(String(conversationId));
    });

    it("revert keeps a conversation whose task commits after the eligibility read", async () => {
      const historyId = await createHistory(TEXT_PROMPTS);
      await migrateGptHistoriesToHarness({
        db: mongoose.connection.db as never,
        dryRun: false,
      });
      const conversationId = await conversationIdOf(historyId);
      const realExists = TaskModel.exists.bind(TaskModel);
      let raced = false;
      const spy = spyOn(TaskModel, "exists").mockImplementation(((filter: never) => {
        const query = realExists(filter);
        if (!raced) {
          raced = true;
          return query.then(async (value) => {
            await TaskModel.collection.insertOne({
              deleted: false,
              name: "harness.turn",
              ownership: {id: conversationId, kind: "conversation"},
              phase: "start",
              status: "succeeded",
              version: 1,
            });
            return value;
          }) as never;
        }
        return realExists(filter);
      }) as never);

      const result = await revertGptHistoryMigration({dryRun: false});
      spy.mockRestore();

      expect(result).toEqual({dryRun: false, kept: 1, reverted: 0});
      expect(String(await conversationIdOf(historyId))).toBe(String(conversationId));
    });

    it("revert keeps a conversation whose seq moved past the migrated rows", async () => {
      const historyId = await createHistory(TEXT_PROMPTS);
      await migrateGptHistoriesToHarness({
        db: mongoose.connection.db as never,
        dryRun: false,
      });
      await ConversationModel.updateMany({}, {$inc: {seq: 5}});

      const result = await revertGptHistoryMigration({dryRun: false});

      expect(result.kept).toBe(1);
      expect(await conversationIdOf(historyId)).toBeDefined();
    });
  });
});
