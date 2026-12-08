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
import {logger, SyncApp, TerrenoApp} from "@terreno/api";
import type {LanguageModel} from "ai";
import type express from "express";
import mongoose from "mongoose";

import {defineAgent, Harness, InProcessRunner} from "../harness/harness";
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
  conversationOf,
  createScriptedModel,
  modelCall,
  type ScriptedModel,
  textStep,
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

/** Lets the scripted model take https URLs as they are, as most providers do. */
const acceptsUrls = (model: ScriptedModel): ScriptedModel => {
  (model as {supportedUrls: Record<string, RegExp[]>}).supportedUrls = {"*/*": [/^https:\/\//]};
  return model;
};

const PNG_DATA_URL = "data:image/png;base64,iVBORw0KGgo=";
const PDF_DATA_URL = "data:application/pdf;base64,JVBERi0xLjQK";

interface UploadCall {
  filename: string;
  mimeType: string;
  userId: unknown;
}

const buildStorage = (): {
  calls: UploadCall[];
  service: NonNullable<GptRouteOptions["fileStorageService"]>;
} => {
  const calls: UploadCall[] = [];
  const service = {
    delete: async (): Promise<void> => {},
    getSignedUrl: async (gcsKey: string): Promise<string> =>
      `https://storage.test/signed/${gcsKey}`,
    // Records the upload as `FileStorageService.upload` does, so ownership checks can find it.
    upload: async (
      input: UploadCall & {buffer: Buffer}
    ): Promise<{gcsKey: string; id: string; url: string}> => {
      calls.push({filename: input.filename, mimeType: input.mimeType, userId: input.userId});
      const gcsKey = `uploads/${input.filename}`;
      const url = `https://storage.test/${input.filename}`;
      const attachment = await FileAttachment.create({
        filename: input.filename,
        gcsKey,
        mimeType: input.mimeType,
        size: input.buffer.length,
        url,
        userId: input.userId as mongoose.Types.ObjectId,
      });
      return {gcsKey, id: String(attachment._id), url};
    },
  };
  return {calls, service: service as unknown as NonNullable<GptRouteOptions["fileStorageService"]>};
};

describe("/gpt/prompt on the harness engine (attachments)", () => {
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
      FileAttachment.deleteMany({}),
    ]);
  });

  afterEach(async () => {
    await Promise.all(processes.splice(0).map(({harness}) => harness.stop()));
  });

  it("sends an uploaded image to the model as an image part and projects url and gcsKey", async () => {
    const model = acceptsUrls(createScriptedModel({steps: [textStep("A small square")]}));
    const {harness} = await openProcess({model});
    const storage = buildStorage();
    const agent = await authAsUser(
      buildApp({fileStorageService: storage.service, harness, model}),
      "notAdmin"
    );

    const streamed = await post(agent, {
      attachments: [{filename: "pic.png", mimeType: "image/png", type: "image", url: PNG_DATA_URL}],
      prompt: "what is this?",
    });

    expect(streamed.status).toBe(200);
    expect(kinds(streamed).at(-1)).toBe("done");
    expect(storage.calls).toHaveLength(1);
    expect(storage.calls[0]).toMatchObject({filename: "pic.png", mimeType: "image/png"});
    expect(String(storage.calls[0].userId)).toBe(ownerId);
    const userMessage = conversationOf(modelCall(model, 0)).find(
      (message) => message.role === "user"
    );
    const content = asJson(userMessage?.content);
    expect(content).toContain("what is this?");
    expect(content).toContain("image/png");
    // The model reads the upload through a fresh signed URL; the bytes are not kept in Mongo.
    expect(content).toContain("https://storage.test/signed/uploads/pic.png");
    const parts = userMessage?.content as {mediaType?: string; type: string}[];
    expect(parts.some((part) => part.type === "file" && part.mediaType === "image/png")).toBe(true);
    expect(asJson(await MessageModel.find({}).lean())).not.toContain("data:");
    const rows = await promptsOf(frameWith(streamed, "started").historyId as string);
    expect(rows.map((row) => row.type)).toEqual(["user", "assistant"]);
    const projected = (rows[0] as unknown as {content: Record<string, unknown>[]}).content;
    expect(projected.find((part) => part.type === "image")).toMatchObject({
      gcsKey: "uploads/pic.png",
      mimeType: "image/png",
      type: "image",
      url: "https://storage.test/pic.png",
    });
    expect(projected.find((part) => part.type === "text")).toMatchObject({text: "what is this?"});
  });

  it("sends a file attachment as a file part and projects its filename", async () => {
    const model = acceptsUrls(createScriptedModel({steps: [textStep("It is a PDF")]}));
    const {harness} = await openProcess({model});
    const storage = buildStorage();
    const agent = await authAsUser(
      buildApp({fileStorageService: storage.service, harness, model}),
      "notAdmin"
    );

    const streamed = await post(agent, {
      attachments: [
        {filename: "doc.pdf", mimeType: "application/pdf", type: "file", url: PDF_DATA_URL},
      ],
      prompt: "summarize",
    });

    expect(streamed.status).toBe(200);
    const userMessage = conversationOf(modelCall(model, 0)).find(
      (message) => message.role === "user"
    );
    expect(asJson(userMessage?.content)).toContain("application/pdf");
    expect(asJson(userMessage?.content)).toContain("https://storage.test/signed/uploads/doc.pdf");
    expect(asJson(await MessageModel.find({}).lean())).not.toContain("data:");
    const rows = await promptsOf(frameWith(streamed, "started").historyId as string);
    const projected = (rows[0] as unknown as {content: Record<string, unknown>[]}).content;
    expect(projected.find((part) => part.type === "file")).toMatchObject({
      filename: "doc.pdf",
      gcsKey: "uploads/doc.pdf",
      mimeType: "application/pdf",
      type: "file",
    });
  });

  it("keeps an https attachment as sent without uploading it", async () => {
    const model = createScriptedModel({steps: [textStep("ok")]});
    const {harness} = await openProcess({model});
    const storage = buildStorage();
    const agent = await authAsUser(
      buildApp({fileStorageService: storage.service, harness, model}),
      "notAdmin"
    );

    const streamed = await post(agent, {
      attachments: [{mimeType: "image/png", type: "image", url: "https://images.test/remote.png"}],
      prompt: "look",
    });

    expect(streamed.status).toBe(200);
    expect(storage.calls).toHaveLength(0);
    const rows = await promptsOf(frameWith(streamed, "started").historyId as string);
    const projected = (rows[0] as unknown as {content: Record<string, unknown>[]}).content;
    expect(projected.find((part) => part.type === "image")).toMatchObject({
      type: "image",
      url: "https://images.test/remote.png",
    });
  });

  it("keeps a data: attachment as sent when no file storage is configured", async () => {
    const model = createScriptedModel({steps: [textStep("ok")]});
    const {harness} = await openProcess({model});
    const agent = await authAsUser(buildApp({harness, model}), "notAdmin");

    const streamed = await post(agent, {
      attachments: [{mimeType: "image/png", type: "image", url: PNG_DATA_URL}],
      prompt: "look",
    });

    expect(streamed.status).toBe(200);
    expect(asJson(conversationOf(modelCall(model, 0)))).toContain("image/png");
    const rows = await promptsOf(frameWith(streamed, "started").historyId as string);
    const projected = (rows[0] as unknown as {content: Record<string, unknown>[]}).content;
    expect(projected.find((part) => part.type === "image")).toMatchObject({
      type: "image",
      url: PNG_DATA_URL,
    });
  });

  it("sends an image with no declared type as an image, typed from its bytes", async () => {
    const model = createScriptedModel({steps: [textStep("ok")]});
    const {harness} = await openProcess({model});
    const agent = await authAsUser(buildApp({harness, model}), "notAdmin");

    const streamed = await post(agent, {
      attachments: [{type: "image", url: PNG_DATA_URL}],
      prompt: "look",
    });

    expect(streamed.status).toBe(200);
    const sent = asJson(conversationOf(modelCall(model, 0)));
    expect(sent).toContain("image/png");
    expect(sent).not.toContain("image/*");
  });

  it("loads a stored file's bytes when the service downloads but cannot sign", async () => {
    const model = createScriptedModel({steps: [textStep("ok")]});
    const {harness} = await openProcess({model});
    const storage = buildStorage();
    const downloads: string[] = [];
    const service = storage.service as unknown as Record<string, unknown>;
    delete service.getSignedUrl;
    service.download = async (gcsKey: string): Promise<Buffer> => {
      downloads.push(gcsKey);
      return Buffer.from("%PDF-1.4\n");
    };
    const agent = await authAsUser(
      buildApp({fileStorageService: storage.service, harness, model}),
      "notAdmin"
    );

    await post(agent, {
      attachments: [
        {filename: "doc.pdf", mimeType: "application/pdf", type: "file", url: PDF_DATA_URL},
      ],
      prompt: "summarize",
    });

    expect(downloads).toEqual(["uploads/doc.pdf"]);
    const sent = asJson(conversationOf(modelCall(model, 0)));
    expect(sent).toContain("application/pdf");
    expect(sent).not.toContain("https://storage.test/");
  });

  it("does not load a stored file the conversation's owner did not upload", async () => {
    const model = acceptsUrls(createScriptedModel({steps: [textStep("ok")]}));
    const {harness} = await openProcess({model});
    const storage = buildStorage();
    const agent = await authAsUser(
      buildApp({fileStorageService: storage.service, harness, model}),
      "notAdmin"
    );
    await FileAttachment.collection.deleteMany({});
    const original = storage.service as unknown as {upload: (input: unknown) => Promise<unknown>};
    const upload = original.upload;
    original.upload = async (input: unknown): Promise<unknown> => {
      const uploaded = (await upload(input)) as {gcsKey: string};
      // Another user's record for the same key: the owner check must refuse it.
      await FileAttachment.collection.updateOne(
        {gcsKey: uploaded.gcsKey},
        {$set: {userId: new mongoose.Types.ObjectId()}}
      );
      return uploaded;
    };

    await post(agent, {
      attachments: [{filename: "pic.png", mimeType: "image/png", type: "image", url: PNG_DATA_URL}],
      prompt: "look",
    });

    const sent = asJson(conversationOf(modelCall(model, 0)));
    expect(sent).not.toContain("https://storage.test/signed/");
    expect(sent).toContain("https://storage.test/pic.png");
  });

  it("logs neither the storage key nor the filename when a stored file is refused or fails to load", async () => {
    const warn = spyOn(logger, "warn");
    try {
      const model = createScriptedModel({steps: [textStep("ok"), textStep("ok")]});
      const {harness} = await openProcess({model});
      const storage = buildStorage();
      const service = storage.service as unknown as Record<string, unknown>;
      service.getSignedUrl = async (gcsKey: string): Promise<string> => {
        throw new Error(`No such object: ${gcsKey}`);
      };
      const agent = await authAsUser(
        buildApp({fileStorageService: storage.service, harness, model}),
        "notAdmin"
      );
      const first = await post(agent, {
        attachments: [
          {
            filename: "panic-attacks.pdf",
            mimeType: "application/pdf",
            type: "file",
            url: PDF_DATA_URL,
          },
        ],
        prompt: "summarize",
      });
      const historyId = frameWith(first, "started").historyId as string;
      // Refused on the next turn: the upload record no longer names the owner.
      await FileAttachment.collection.updateMany(
        {},
        {$set: {userId: new mongoose.Types.ObjectId()}}
      );
      await post(agent, {historyId, prompt: "again"});

      const logged = warn.mock.calls.filter(([message]) =>
        String(message).includes("stored attachment")
      );
      expect(logged.map(([message]) => message)).toEqual([
        "Could not load a stored attachment for the model",
        "Not loading a stored attachment the conversation owner did not upload",
      ]);
      const text = JSON.stringify(logged);
      expect(text).not.toContain("panic-attacks");
      expect(text).not.toContain("uploads/");
      expect(text).toContain("fileRef");
    } finally {
      warn.mockRestore();
    }
  });

  it("rejects a blob: attachment with 400 before any model call or upload", async () => {
    const model = createScriptedModel({steps: [textStep("never")]});
    const {harness} = await openProcess({model});
    const storage = buildStorage();
    const agent = await authAsUser(
      buildApp({fileStorageService: storage.service, harness, model}),
      "notAdmin"
    );

    const streamed = await post(agent, {
      attachments: [{mimeType: "image/png", type: "image", url: "blob:http://localhost/abc-123"}],
      prompt: "look",
    });

    expect(streamed.status).toBe(400);
    expect(streamed.body).toContain("Attachment URL must be an http(s) or data: URL");
    expect(model.doStream).not.toHaveBeenCalled();
    expect(storage.calls).toHaveLength(0);
    expect(await GptHistory.countDocuments({})).toBe(0);
  });

  it("returns 403 for attachments when fileUploadsEnabled is false", async () => {
    const model = createScriptedModel({steps: [textStep("never")]});
    const {harness} = await openProcess({model});
    const storage = buildStorage();
    const agent = await authAsUser(
      buildApp({fileStorageService: storage.service, fileUploadsEnabled: false, harness, model}),
      "notAdmin"
    );

    const streamed = await post(agent, {
      attachments: [{mimeType: "image/png", type: "image", url: PNG_DATA_URL}],
      prompt: "look",
    });

    expect(streamed.status).toBe(403);
    expect(streamed.body).toContain("File uploads are disabled");
    expect(model.doStream).not.toHaveBeenCalled();
    expect(storage.calls).toHaveLength(0);
  });

  it("rejects askResponse together with attachments with 400", async () => {
    const model = createScriptedModel({steps: [textStep("first"), textStep("never")]});
    const {harness} = await openProcess({model});
    const agent = await authAsUser(buildApp({harness, model}), "notAdmin");
    const first = await post(agent, {prompt: "hi"});
    const historyId = frameWith(first, "started").historyId as string;

    const streamed = await post(agent, {
      askResponse: {action: "accept", content: {selected: ["team"]}, toolCallId: "call_plan"},
      attachments: [{mimeType: "image/png", type: "image", url: PNG_DATA_URL}],
      historyId,
    });

    expect(streamed.status).toBe(400);
    expect(streamed.body).toContain("attachments cannot be sent with askResponse");
    expect(model.doStream).toHaveBeenCalledTimes(1);
  });
});
