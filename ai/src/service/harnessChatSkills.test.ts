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
import type {LanguageModel} from "ai";
import type express from "express";
import mongoose from "mongoose";

import {defineAgent, Harness, InProcessRunner} from "../harness/harness";
import {registerHarnessConversation} from "../harness/models/harnessConversation";
import {registerHarnessEvent} from "../harness/models/harnessEvent";
import {registerHarnessMessage} from "../harness/models/harnessMessage";
import {registerHarnessTask} from "../harness/models/harnessTask";
import {FileAttachment} from "../models/fileAttachment";
import {GptHistory} from "../models/gptHistory";
import {GptSkill} from "../models/gptSkill";
import {createLocalObservabilityPlugin} from "../observability/local/localPlugin";
import {registerObsSpan} from "../observability/local/models/obsSpan";
import {registerObsTrace} from "../observability/local/models/obsTrace";
import {ObservabilityApp} from "../observability/observabilityApp";
import {resetObservabilityApp} from "../observability/observabilityAppRegistry";
import {addGptRoutes} from "../routes/gpt";
import {addGptHistoryRoutes} from "../routes/gptHistories";
import {
  type Agent,
  conversationOf,
  createImageOnlyModel,
  createScriptedModel,
  failingTextStep,
  type ImageOnlyModel,
  lookupPlans,
  type ModelStreamPart,
  modelCall,
  type ScriptedModel,
  systemPromptOf,
  textStep,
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
import type {UploadFileParams} from "./fileStorage";
import {projectGptHistory} from "./gptProjection";

setDefaultTimeout(30_000);

const MODEL_REF = {modelId: "scripted-model", provider: "mock-provider"};
const IMAGE_MODEL_ID = "gemini-3-pro-image";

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

const kindsOf = (streamed: Streamed): string[] =>
  streamed.frames
    .map((frame) => Object.keys(frame.data).find((key) => key !== "historyId") ?? "")
    .filter((kind) => kind !== "started");

const historyIdOf = (streamed: Streamed): string => {
  const found = streamed.frames.find((frame) => typeof frame.data.historyId === "string");
  if (!found) {
    expect.unreachable(`No historyId in ${streamed.body}`);
  }
  return found.data.historyId as string;
};

const CHAT_AGENT = defineAgent({
  context: {compactionModel: MODEL_REF},
  instructions: "You are a helpful chat agent.",
  model: MODEL_REF,
  name: "terreno.gpt.chat",
});

const harnesses: Harness[] = [];

const openHarness = async (model: ScriptedModel): Promise<Harness> => {
  const harness = await Harness.open({
    commitWriters: [projectGptHistory],
    models: () => model as unknown as LanguageModel,
    registry: [CHAT_AGENT],
    runner: new InProcessRunner({
      heartbeatInterval: {milliseconds: 50},
      leaseDuration: {milliseconds: 5000},
      ownerId: "skills-process",
      pollInterval: {milliseconds: 20},
    }),
  } as unknown as Parameters<typeof Harness.open>[0]);
  harnesses.push(harness);
  await harness.start();
  return harness;
};

const buildHarnessApp = ({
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

/** A harness app and its signed-in user, with the chat model fed `steps`. */
const harnessChat = async ({
  modelId,
  options = {},
  steps,
}: {
  modelId?: string;
  options?: Partial<GptRouteOptions>;
  steps: Parameters<typeof createScriptedModel>[0]["steps"];
}): Promise<{agent: Agent; model: ScriptedModel}> => {
  const model = createScriptedModel({modelId, steps});
  const harness = await openHarness(model);
  const agent = await authAsUser(buildHarnessApp({harness, model, ...options}), "notAdmin");
  return {agent, model};
};

/** Every tool result the chat model saw on its last call. */
const toolOutputsOf = (model: ScriptedModel): unknown[] => {
  const lastIndex = model.doStream.mock.calls.length - 1;
  return conversationOf(modelCall(model, lastIndex))
    .filter((message) => message.role === "tool")
    .flatMap((message) =>
      (message.content as {output: {value: unknown}}[]).map((part) => part.output.value)
    );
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

const imageCall = (prompt: string, id = "call_img") =>
  toolCallStep({input: {prompt}, toolCallId: id, toolName: "generate_image"});

/** A storage service that records uploads as attachments and signs keys on a separate host. */
const createStorage = (): {
  service: GptRouteOptions["fileStorageService"];
  upload: ReturnType<typeof mock>;
} => {
  const upload = mock(async (params: UploadFileParams) => {
    const gcsKey = `${params.keyPrefix ?? "uploads"}/${params.userId.toString()}/1-${params.filename}`;
    const attachment = await FileAttachment.create({
      filename: params.filename,
      gcsKey,
      mimeType: params.mimeType,
      size: params.buffer.length,
      url: `https://storage.example/${gcsKey}`,
      userId: params.userId,
    });
    return {
      filename: params.filename,
      gcsKey,
      id: attachment._id.toString(),
      mimeType: params.mimeType,
      size: params.buffer.length,
      url: `https://storage.example/${gcsKey}`,
    };
  });
  const getSignedUrl = mock(async (gcsKey: string) => `https://signed.example/${gcsKey}`);
  return {service: {download: mock(), getSignedUrl, upload} as never, upload};
};

/** A step that answers `text` with an image the model returns inline. */
const inlineImageStep = (text: string, base64: string): ModelStreamPart[] => [
  {id: "text-1", type: "text-start"},
  {delta: text, id: "text-1", type: "text-delta"},
  {id: "text-1", type: "text-end"},
  {data: base64, mediaType: "image/png", type: "file"},
  {finishReason: "stop", type: "finish", usage: {inputTokens: 1, outputTokens: 1, totalTokens: 2}},
];

describe("durable /gpt/prompt: skills, generate_image and image models", () => {
  let userId: mongoose.Types.ObjectId;

  beforeAll(async () => {
    registerObsSpan();
    registerObsTrace();
    const users = await ensureTestUsers();
    userId = (users[1] as unknown as {_id: mongoose.Types.ObjectId})._id;
  });

  beforeEach(async () => {
    resetObservabilityApp();
    new ObservabilityApp({plugins: [createLocalObservabilityPlugin()]});
    await Promise.all([
      GptHistory.collection.deleteMany({}),
      GptSkill.deleteMany({}),
      FileAttachment.deleteMany({}),
      registerHarnessMessage().deleteMany({}),
      registerHarnessConversation().deleteMany({}),
      registerHarnessTask().deleteMany({}),
      registerHarnessEvent().deleteMany({}),
    ]);
  });

  afterEach(async () => {
    resetObservabilityApp();
    await Promise.all(harnesses.splice(0).map((harness) => harness.stop()));
  });

  const seedSkill = async (name: string, extra: Record<string, unknown> = {}) =>
    GptSkill.create({
      description: `${name} description`,
      instructions: `${name} instructions`,
      name,
      scope: "user",
      userId,
      ...extra,
    });

  describe("skills", () => {
    it("adds the catalog after the request systemPrompt and offers a working load_skill", async () => {
      await seedSkill("brand-voice");
      const {agent, model} = await harnessChat({
        options: {skills: true},
        steps: [
          toolCallStep({input: {name: "brand-voice"}, toolCallId: "c1", toolName: "load_skill"}),
          textStep("done"),
        ],
      });
      const streamed = await post(agent, {prompt: "Hi", systemPrompt: "Req prompt"});
      expect(streamed.status).toBe(200);
      const system = String(systemPromptOf(modelCall(model, 0)));
      expect(system).toContain("- brand-voice: brand-voice description");
      expect(system.indexOf("## Skills")).toBeGreaterThan(system.indexOf("Req prompt"));
      expect(toolNamesOf(modelCall(model, 0))).toContain("load_skill");
      expect(toolOutputsOf(model)[0]).toEqual({
        description: "brand-voice description",
        files: [],
        instructions: "brand-voice instructions",
        name: "brand-voice",
      });
    });

    it("adds an active skill section for a leading /name", async () => {
      await seedSkill("brand-voice");
      const {agent, model} = await harnessChat({
        options: {skills: true},
        steps: [textStep("ok")],
      });
      expect((await post(agent, {prompt: "/brand-voice write a tagline"})).status).toBe(200);
      const system = String(systemPromptOf(modelCall(model, 0)));
      expect(system).toContain("## Active skill: brand-voice");
      expect(system).toContain("brand-voice instructions");
    });

    it("answers an unknown /name with 400 and saves no history or conversation", async () => {
      const {agent, model} = await harnessChat({options: {skills: true}, steps: [textStep("ok")]});
      const minted = new mongoose.Types.ObjectId().toString();
      const streamed = await post(agent, {historyId: minted, prompt: "/nope hi"});
      expect(streamed.status).toBe(400);
      expect(streamed.body).toContain("Unknown skill: nope");
      expect(await GptHistory.countDocuments({})).toBe(0);
      expect(await registerHarnessConversation().countDocuments({})).toBe(0);
      expect(model.doStream).not.toHaveBeenCalled();
    });

    it("offers no catalog or load_skill when skills are off", async () => {
      await seedSkill("brand-voice");
      const {agent, model} = await harnessChat({steps: [textStep("ok")]});
      expect((await post(agent, {prompt: "/brand-voice hi"})).status).toBe(200);
      expect(String(systemPromptOf(modelCall(model, 0)))).not.toContain("## Skills");
      expect(toolNamesOf(modelCall(model, 0))).not.toContain("load_skill");
    });
  });

  describe("generate_image", () => {
    let imageModel: ImageOnlyModel;
    let upload: ReturnType<typeof mock>;
    let getSignedUrl: ReturnType<typeof mock>;

    beforeEach(() => {
      imageModel = createImageOnlyModel();
      upload = mock(async (params: UploadFileParams) => {
        const gcsKey = `${params.keyPrefix ?? "uploads"}/${params.userId.toString()}/1-${params.filename}`;
        const attachment = await FileAttachment.create({
          filename: params.filename,
          gcsKey,
          mimeType: params.mimeType,
          size: params.buffer.length,
          url: `https://storage.example/${gcsKey}`,
          userId: params.userId,
        });
        return {
          filename: params.filename,
          gcsKey,
          id: attachment._id.toString(),
          mimeType: params.mimeType,
          size: params.buffer.length,
          url: `https://storage.example/${gcsKey}`,
        };
      });
      getSignedUrl = mock(async (gcsKey: string) => `https://signed.example/${gcsKey}`);
    });

    const imageOptions = (extra: Record<string, unknown> = {}): Partial<GptRouteOptions> => ({
      imageGeneration: {
        model: () => imageModel as unknown as LanguageModel,
        modelId: IMAGE_MODEL_ID,
        ...extra,
      },
    });

    it("sends the image frame, stores the image on the reply row, and keeps bytes from the model", async () => {
      const {agent, model} = await harnessChat({
        options: imageOptions({stylePrompt: "Flat pastel"}),
        steps: [imageCall("A fox"), textStep("Here it is")],
      });
      const streamed = await post(agent, {prompt: "Draw a fox"});
      expect(streamed.status).toBe(200);
      expect(toolNamesOf(modelCall(model, 0))).toContain("generate_image");
      expect(kindsOf(streamed)).toEqual(["toolCall", "image", "toolResult", "text", "done"]);
      const image = streamed.frames.find((frame) => "image" in frame.data)?.data;
      expect(image).toEqual({
        image: {
          mimeType: "image/png",
          toolCallId: "call_img",
          url: "data:image/png;base64,aGVsbG8=",
        },
      });
      const toolResult = streamed.frames.find((frame) => "toolResult" in frame.data)?.data
        .toolResult as {result: {images: {id: string; mimeType: string}[]}};
      expect(Object.keys(toolResult.result)).toEqual(["images"]);
      expect(toolResult.result.images[0].mimeType).toBe("image/png");

      const prompt = imageModel.doGenerate.mock.calls[0][0].prompt;
      const userContent = (prompt.find((message) => message.role === "user")?.content ?? []) as {
        text?: string;
        type: string;
      }[];
      const text = userContent[0]?.text;
      expect(text).toBe("Flat pastel\n\nA fox");

      const serialized = JSON.stringify(toolOutputsOf(model));
      expect(serialized).toContain("images");
      expect(serialized).not.toContain("aGVsbG8=");

      const history = await GptHistory.findById(historyIdOf(streamed)).lean();
      const rows = history?.prompts ?? [];
      const reply = rows.find((row) => row.type === "assistant");
      expect(reply?.text).toBe("Here it is");
      expect(reply?.content).toEqual([
        {mimeType: "image/png", type: "image", url: "data:image/png;base64,aGVsbG8="},
      ]);
      const resultRow = rows.find((row) => row.type === "tool-result");
      expect(Object.keys(resultRow?.result as Record<string, unknown>)).toEqual(["images"]);
    });

    it("stores under generated/, signs only the frame, and keeps signed urls out of Mongo", async () => {
      const {agent} = await harnessChat({
        options: {
          ...imageOptions(),
          fileStorageService: {download: mock(), getSignedUrl, upload} as never,
        },
        steps: [imageCall("A fox"), textStep("done")],
      });
      const streamed = await post(agent, {prompt: "Draw a fox"});
      expect(upload).toHaveBeenCalledTimes(1);
      expect((upload.mock.calls[0][0] as UploadFileParams).keyPrefix).toBe("generated");
      const image = streamed.frames.find((frame) => "image" in frame.data)?.data.image as {
        url: string;
      };
      expect(image.url.startsWith(`https://signed.example/generated/${userId}/`)).toBe(true);
      expect(Object.keys(image).sort()).toEqual(["mimeType", "toolCallId", "url"]);

      const history = await GptHistory.findById(historyIdOf(streamed)).lean();
      const reply = history?.prompts.find((row) => row.type === "assistant");
      const part = reply?.content?.[0] as {gcsKey?: string; url?: string};
      expect(part.gcsKey?.startsWith(`generated/${userId}/`)).toBe(true);
      expect(part.url).toBe(`https://storage.example/${part.gcsKey}`);
      expect(await allDocumentsJson()).not.toContain("signed.example");
    });

    it("holds the per-turn limit across steps and resets it on the next turn", async () => {
      const {agent, model} = await harnessChat({
        options: imageOptions({maxCallsPerTurn: 1}),
        steps: [
          imageCall("One", "c1"),
          imageCall("Two", "c2"),
          textStep("done"),
          imageCall("Three", "c3"),
          textStep("again"),
        ],
      });
      const first = await post(agent, {prompt: "Draw two"});
      expect(toolOutputsOf(model)[1]).toEqual({error: "Image limit reached for this turn"});
      await post(agent, {historyId: historyIdOf(first), prompt: "One more"});
      const outputs = toolOutputsOf(model);
      expect((outputs.at(-1) as {images?: unknown[]}).images).toHaveLength(1);
      expect(imageModel.doGenerate).toHaveBeenCalledTimes(2);
    });

    it("holds the per-turn limit when a later step reuses the first call's id (D45)", async () => {
      const {agent, model} = await harnessChat({
        options: imageOptions({maxCallsPerTurn: 1}),
        steps: [imageCall("One", "c1"), imageCall("Two", "c1"), textStep("done")],
      });
      await post(agent, {prompt: "Draw two"});
      expect(toolOutputsOf(model)[1]).toEqual({error: "Image limit reached for this turn"});
      expect(imageModel.doGenerate).toHaveBeenCalledTimes(1);
    });

    it("lets the built-in win over a host tool of the same name and warns", async () => {
      const warn = spyOn(logger, "warn").mockImplementation((() => {}) as never);
      try {
        const {agent, model} = await harnessChat({
          options: {...imageOptions(), tools: {generate_image: lookupPlans}},
          steps: [imageCall("A fox"), textStep("done")],
        });
        await post(agent, {prompt: "Draw"});
        expect((toolOutputsOf(model)[0] as {images?: unknown[]}).images).toHaveLength(1);
        expect(
          warn.mock.calls.some((call) =>
            String(call[0]).includes("Replacing the host tool generate_image")
          )
        ).toBe(true);
      } finally {
        warn.mockRestore();
      }
    });

    it("keeps a generated image on the history when a later request of the turn fails", async () => {
      const {agent} = await harnessChat({
        options: imageOptions(),
        steps: [imageCall("A fox"), failingTextStep("", "model exploded")],
      });
      const streamed = await post(agent, {prompt: "Draw a fox"});
      expect(kindsOf(streamed)).toContain("image");
      expect(kindsOf(streamed)).toContain("error");

      const history = await GptHistory.findById(historyIdOf(streamed)).lean();
      const images = (history?.prompts ?? [])
        .filter((row) => row.type === "assistant")
        .flatMap((row) => row.content ?? []);
      expect(images).toEqual([
        {mimeType: "image/png", type: "image", url: "data:image/png;base64,aGVsbG8="},
      ]);
    });

    it("sends a later turn an earlier image result as a reference when the tool is not offered", async () => {
      // The host stops offering an image model after the first turn, so the tool goes away.
      let isImageModelOffered = true;
      const {agent, model} = await harnessChat({
        options: imageOptions({
          model: () => (isImageModelOffered ? (imageModel as unknown as LanguageModel) : undefined),
        }),
        steps: [imageCall("A fox"), textStep("Here it is"), textStep("A cat now")],
      });
      const first = await post(agent, {prompt: "Draw a fox"});
      isImageModelOffered = false;
      await post(agent, {historyId: historyIdOf(first), prompt: "Now a cat"});

      const later = modelCall(model, model.doStream.mock.calls.length - 1);
      expect(toolNamesOf(later)).not.toContain("generate_image");
      const seen = JSON.stringify(toolOutputsOf(model));
      expect(seen).toContain("images");
      expect(seen).not.toContain("aGVsbG8=");
      expect(seen).not.toContain("storedImage");
    });

    it("passes the image model function the model id and the chat's user, without a request", async () => {
      const modelFn = mock((_args: Record<string, unknown>) => undefined);
      const {agent, model} = await harnessChat({
        options: imageOptions({model: modelFn}),
        steps: [textStep("ok")],
      });
      await post(agent, {prompt: "Hi"});
      expect(toolNamesOf(modelCall(model, 0))).not.toContain("generate_image");
      const args = modelFn.mock.calls[0][0];
      expect(args.modelId).toBe(IMAGE_MODEL_ID);
      expect(String(args.userId)).toBe(String(userId));
    });
  });

  describe("image-output chat models", () => {
    it("stores the images an image model returns inline and keeps their bytes out of the transcript", async () => {
      const storage = createStorage();
      const {agent} = await harnessChat({
        modelId: "gemini-nano-banana-2.1",
        options: {fileStorageService: storage.service},
        steps: [inlineImageStep("Here", "aW5saW5lLWltYWdl")],
      });
      const streamed = await post(agent, {model: "gemini-nano-banana-2.1", prompt: "Draw a cat"});
      expect(streamed.status).toBe(200);
      const image = streamed.frames.find((frame) => "image" in frame.data)?.data.image as {
        mimeType: string;
        url: string;
      };
      expect(image.mimeType).toBe("image/png");
      expect(image.url.startsWith(`https://signed.example/generated/${userId}/`)).toBe(true);
      expect((storage.upload.mock.calls[0][0] as UploadFileParams).keyPrefix).toBe("generated");

      const history = await GptHistory.findById(historyIdOf(streamed)).lean();
      const reply = history?.prompts.find((row) => row.type === "assistant");
      expect(reply?.text).toBe("Here");
      const part = reply?.content?.[0] as {gcsKey?: string; mimeType?: string; url?: string};
      expect(part.mimeType).toBe("image/png");
      expect(part.gcsKey?.startsWith(`generated/${userId}/`)).toBe(true);
      expect(part.url).toBe(`https://storage.example/${part.gcsKey}`);
      expect(JSON.stringify(await registerHarnessMessage().find({}).lean())).not.toContain(
        "aW5saW5lLWltYWdl"
      );
      expect(await allDocumentsJson()).not.toContain("aW5saW5lLWltYWdl");
    });

    it("keeps an inline image as a data URL when nothing can store it", async () => {
      const {agent} = await harnessChat({
        modelId: "gemini-nano-banana-2.1",
        steps: [inlineImageStep("Here", "aGVsbG8=")],
      });
      const streamed = await post(agent, {model: "gemini-nano-banana-2.1", prompt: "Draw a cat"});
      const image = streamed.frames.find((frame) => "image" in frame.data)?.data;
      expect(image).toEqual({
        image: {mimeType: "image/png", url: "data:image/png;base64,aGVsbG8="},
      });
      const history = await GptHistory.findById(historyIdOf(streamed)).lean();
      const reply = history?.prompts.find((row) => row.type === "assistant");
      expect(reply?.content).toEqual([
        {mimeType: "image/png", type: "image", url: "data:image/png;base64,aGVsbG8="},
      ]);
    });

    it("sends a Nano Banana model no tools and asks it for image output", async () => {
      await seedSkill("brand-voice");
      const {agent, model} = await harnessChat({
        modelId: "gemini-nano-banana-2.1",
        options: {
          asks: true,
          imageGeneration: {model: () => createImageOnlyModel() as never, modelId: IMAGE_MODEL_ID},
          skills: true,
          tools: {lookupPlans},
        },
        steps: [textStep("here")],
      });
      const streamed = await post(agent, {model: "gemini-nano-banana-2.1", prompt: "Draw a cat"});
      expect(streamed.status).toBe(200);
      const call = modelCall(model, 0) as unknown as {
        providerOptions?: unknown;
        tools?: unknown[];
      };
      expect(call.tools ?? []).toHaveLength(0);
      expect(call.providerOptions).toMatchObject({
        google: {responseModalities: ["TEXT", "IMAGE"]},
      });
      expect(String(systemPromptOf(modelCall(model, 0)))).not.toContain("## Skills");
    });
  });
});
