import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, it} from "bun:test";
import {readFileSync} from "node:fs";
import path from "node:path";
import {type FileStorageService, GptSkill} from "@terreno/ai";
import {createAuditEventModel} from "@terreno/api";
import {waitUntil} from "@terreno/test";
import type express from "express";
import mongoose from "mongoose";
import supertest from "supertest";
import {access} from "../access";
import {User} from "../models/user";
import {start} from "../server";
import {seedBetterAuthUserInProcess} from "../utils/betterAuthUserSeed";
import {resetVertexProviderForTests, resolveImageModel, setFileStorageService} from "./ai";

const auditEvents = () => createAuditEventModel(mongoose.connection);

const PASSWORD = "exampleAiWiringPass123";
const ADMIN_EMAIL = "ai-wiring-admin@example.com";
const USER_EMAIL = "ai-wiring-user@example.com";

interface GeminiCall {
  systemText: string;
  toolNames: string[];
  tools: {name: string; parameters?: {properties?: Record<string, unknown>}}[];
}

const originalFetch = globalThis.fetch;
let geminiCalls: GeminiCall[] = [];

const geminiChunk = {
  candidates: [{content: {parts: [{text: "ok"}], role: "model"}, finishReason: "STOP", index: 0}],
  usageMetadata: {candidatesTokenCount: 1, promptTokenCount: 1, totalTokenCount: 2},
};

/** Replaces the Google Generative AI endpoint with a scripted reply and records what the chat sent. */
const installGeminiStub = (): void => {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!url.includes("generativelanguage.googleapis.com")) {
      return originalFetch(input as never, init);
    }
    const body = JSON.parse(String(init?.body ?? "{}"));
    const tools = (body.tools ?? []).flatMap(
      (entry: {functionDeclarations?: GeminiCall["tools"]}) => entry.functionDeclarations ?? []
    );
    if (url.includes("streamGenerateContent")) {
      geminiCalls.push({
        systemText: (body.systemInstruction?.parts ?? [])
          .map((part: {text?: string}) => part.text ?? "")
          .join("\n"),
        toolNames: tools.map((tool: {name: string}) => tool.name),
        tools,
      });
      return new Response(`data: ${JSON.stringify(geminiChunk)}\n\n`, {
        headers: {"content-type": "text/event-stream"},
        status: 200,
      });
    }
    return new Response(JSON.stringify(geminiChunk), {
      headers: {"content-type": "application/json"},
      status: 200,
    });
  }) as typeof fetch;
};

const signIn = async (
  app: express.Application,
  email: string
): Promise<ReturnType<typeof supertest.agent>> => {
  const agent = supertest.agent(app);
  await agent.post("/api/auth/sign-in/email").send({email, password: PASSWORD}).expect(200);
  return agent;
};

const sendPrompt = async (
  agent: ReturnType<typeof supertest.agent>,
  headers: Record<string, string> = {}
): Promise<void> => {
  const res = await agent
    .post("/gpt/prompt")
    .set(headers)
    .send({prompt: "Hello"})
    .buffer(true)
    .parse((response, callback) => {
      let data = "";
      response.on("data", (chunk: Buffer) => {
        data += chunk.toString();
      });
      response.on("end", () => callback(null, data));
    });
  expect(res.status).toBe(200);
};

describe("example-backend AI wiring (default prompt, skills, image generation)", () => {
  let app: express.Application;
  let admin: ReturnType<typeof supertest.agent>;
  let user: ReturnType<typeof supertest.agent>;

  beforeAll(async () => {
    app = await start(true);
  });

  beforeEach(async () => {
    geminiCalls = [];
    Reflect.deleteProperty(process.env, "GEMINI_API_KEY");
    Reflect.deleteProperty(process.env, "GOOGLE_VERTEX_PROJECT");
    await access.roles.seedDefaults();
    await auditEvents().deleteMany({});
    for (const email of [ADMIN_EMAIL, USER_EMAIL]) {
      await seedBetterAuthUserInProcess({email, name: email, password: PASSWORD});
    }
    await User.updateOne({email: ADMIN_EMAIL}, {$set: {admin: true}});
    access.invalidateCache({userId: (await User.findExactlyOne({email: ADMIN_EMAIL})).id});
    admin = await signIn(app, ADMIN_EMAIL);
    user = await signIn(app, USER_EMAIL);
    installGeminiStub();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    Reflect.deleteProperty(process.env, "GOOGLE_VERTEX_PROJECT");
    Reflect.deleteProperty(process.env, "GOOGLE_VERTEX_ALLOWED_MODELS");
    Reflect.deleteProperty(process.env, "GEMINI_API_KEY");
    resetVertexProviderForTests();
  });

  afterAll(() => {
    globalThis.fetch = originalFetch;
  });

  it("puts the admin's default system prompt first in the next chat turn", async () => {
    await admin
      .patch("/configuration")
      .send({ai: {systemPrompt: "Answer as Terreno Bot"}})
      .expect(200);
    await sendPrompt(user, {"x-ai-api-key": "test-key"});

    expect(geminiCalls.length).toBeGreaterThan(0);
    expect(geminiCalls[0].systemText.startsWith("Answer as Terreno Bot")).toBe(true);
  });

  it("lets the seeded user list skills", async () => {
    await user.get("/gpt/skills").expect(200);
  });

  it("marks both ai prompt fields as markdown widgets in the configuration meta", async () => {
    const res = await admin.get("/configuration/meta").expect(200);
    const ai = res.body.sections.find((section: {name: string}) => section.name === "ai");
    expect(ai.fields.systemPrompt.widget).toBe("prompt");
    expect(ai.fields.imageStylePrompt.widget).toBe("prompt");
  });

  it("offers the new generate_image tool when the request sends x-ai-api-key", async () => {
    await sendPrompt(user, {"x-ai-api-key": "test-key"});

    const call = geminiCalls[0];
    expect(call.toolNames.filter((name) => name === "generate_image")).toHaveLength(1);
    const imageTool = call.tools.find((tool) => tool.name === "generate_image");
    // The library tool takes {prompt, references}; the removed host tool did not take references.
    expect(Object.keys(imageTool?.parameters?.properties ?? {})).toEqual(
      expect.arrayContaining(["prompt", "references"])
    );
  });

  it("adds load_skill to tool-capable chat turns because skills are on", async () => {
    // T5 offers load_skill only when the user can see at least one skill.
    await user
      .post("/gpt/skills")
      .send({description: "Brand tone", instructions: "Be friendly.", name: "brand-voice"})
      .expect(201);
    await sendPrompt(user, {"x-ai-api-key": "test-key"});
    expect(geminiCalls[0].toolNames).toContain("load_skill");
  });

  it("writes one AuditEvent naming ai.systemPrompt when an admin edits the default prompt", async () => {
    await admin
      .patch("/configuration")
      .send({ai: {systemPrompt: "x"}})
      .expect(200);

    const events = (await auditEvents().find({}).lean()).filter((event) =>
      JSON.stringify(event).includes("ai.systemPrompt")
    );
    expect(events).toHaveLength(1);
    expect(String(events[0].actorId)).toBe(
      String((await User.findExactlyOne({email: ADMIN_EMAIL})).id)
    );
  });

  it("still lists the curated chat models at /ai/models", async () => {
    const res = await user.get("/ai/models").expect(200);
    const models = res.body.data.models as {value: string}[];
    expect(models.map((model) => model.value)).toEqual([
      "gemini-3.8-flash",
      "gemini-4-neon",
      "gemini-4-argon",
      "gemini-3.5-flash-lite",
      "gemini-3.1-pro-preview",
      "gemini-nano-banana-3",
      "gemini-nano-banana-2.1",
    ]);
  });

  describe("image model resolution", () => {
    const requestWithKey = (apiKey?: string): express.Request =>
      ({
        header: (name: string) => (name === "x-ai-api-key" ? apiKey : undefined),
      }) as express.Request;

    it("leaves generate_image out with no Vertex project and no Gemini key", () => {
      expect(
        resolveImageModel({modelId: "gemini-3-pro-image", req: requestWithKey()})
      ).toBeUndefined();
    });

    it("leaves generate_image out when Vertex does not allow the image model", () => {
      process.env.GOOGLE_VERTEX_PROJECT = "test-project";
      process.env.GOOGLE_VERTEX_ALLOWED_MODELS = "gemini-3.8-flash";
      resetVertexProviderForTests();

      expect(
        resolveImageModel({modelId: "gemini-3-pro-image", req: requestWithKey()})
      ).toBeUndefined();
    });

    it("falls back to GEMINI_API_KEY when Vertex does not allow the image model", () => {
      process.env.GOOGLE_VERTEX_PROJECT = "test-project";
      process.env.GOOGLE_VERTEX_ALLOWED_MODELS = "gemini-3.8-flash";
      process.env.GEMINI_API_KEY = "server-key";
      resetVertexProviderForTests();

      const model = resolveImageModel({modelId: "gemini-3-pro-image", req: requestWithKey()});
      expect(typeof model === "object" ? model.modelId : model).toBe("gemini-3-pro-image");
    });

    it("uses the request key even when Vertex does not allow the image model", () => {
      process.env.GOOGLE_VERTEX_PROJECT = "test-project";
      process.env.GOOGLE_VERTEX_ALLOWED_MODELS = "gemini-3.8-flash";
      resetVertexProviderForTests();

      const model = resolveImageModel({
        modelId: "gemini-3-pro-image",
        req: requestWithKey("test-key"),
      });
      expect(typeof model === "object" ? model.modelId : model).toBe("gemini-3-pro-image");
    });
  });
});

/** In-memory stand-in for GCS: any storage method resolves, so no network call is made. */
const storageStub = new Proxy(
  {},
  {get: () => async () => ({gcsKey: "stub", url: "https://storage.test/stub"})}
) as unknown as FileStorageService;

/** Signs in the wiring user and stubs Gemini for each test; the app comes from the caller. */
const useArtifactTestUser = (getApp: () => express.Application) => {
  const state: {user?: ReturnType<typeof supertest.agent>} = {};

  beforeEach(async () => {
    geminiCalls = [];
    Reflect.deleteProperty(process.env, "GEMINI_API_KEY");
    Reflect.deleteProperty(process.env, "GOOGLE_VERTEX_PROJECT");
    await access.roles.seedDefaults();
    await seedBetterAuthUserInProcess({email: USER_EMAIL, name: USER_EMAIL, password: PASSWORD});
    state.user = await signIn(getApp(), USER_EMAIL);
    installGeminiStub();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    resetVertexProviderForTests();
  });

  return (): ReturnType<typeof supertest.agent> => {
    if (!state.user) {
      throw new Error("user not signed in");
    }
    return state.user;
  };
};

/** Sets GCS_BUCKET and the storage instance for one describe, then restores both. */
const useStorage = (storage: FileStorageService | undefined): void => {
  const previousBucket = process.env.GCS_BUCKET;

  beforeAll(() => {
    if (storage) {
      process.env.GCS_BUCKET = "test-bucket";
    } else {
      Reflect.deleteProperty(process.env, "GCS_BUCKET");
    }
    setFileStorageService(storage);
  });

  afterAll(() => {
    globalThis.fetch = originalFetch;
    setFileStorageService(undefined);
    if (previousBucket === undefined) {
      Reflect.deleteProperty(process.env, "GCS_BUCKET");
    } else {
      process.env.GCS_BUCKET = previousBucket;
    }
  });
};

describe("example-backend AI artifacts studio wiring (T14), default env without GCS", () => {
  let app: express.Application;
  useStorage(undefined);

  beforeAll(async () => {
    app = await start(true);
  });

  const user = useArtifactTestUser(() => app);

  it("lists gemini-nano-banana-3 in the chat model picker", async () => {
    const res = await user().get("/ai/models").expect(200);
    const models = res.body.data.models as {value: string}[];
    expect(models.map((model) => model.value)).toContain("gemini-nano-banana-3");
  });

  it("mounts POST /gpt/artifacts/generate (400 on an invalid body, not 404)", async () => {
    const res = await user().post("/gpt/artifacts/generate").send({});
    expect(res.status).toBe(400);
  });

  it("rejects an unauthenticated generate with 401, not 404", async () => {
    const res = await supertest(app).post("/gpt/artifacts/generate").send({});
    expect(res.status).toBe(401);
  });

  it("answers 503 File storage is not configured to a valid generate", async () => {
    const res = await user()
      .post("/gpt/artifacts/generate")
      .send({kind: "image", name: "Banana test", prompt: "a banana"});
    expect(res.status).toBe(503);
    expect(res.body.title).toBe("File storage is not configured");
  });

  it("documents the /gpt/artifacts routes in OpenAPI", async () => {
    // Outside development the example serves its spec to admins only.
    await User.collection.updateOne({email: USER_EMAIL}, {$set: {admin: true}});
    const res = await user().get("/openapi.json").expect(200);
    expect(Object.keys(res.body.paths)).toEqual(
      expect.arrayContaining(["/gpt/artifacts/generate", "/gpt/artifacts/{id}/versions"])
    );
  });

  it("exposes the artifact hooks in the generated SDK", () => {
    const sdk = readFileSync(
      path.join(import.meta.dir, "../../../example-frontend/store/apiSdk.ts"),
      "utf8"
    );
    // The generator names modelRouter actions after the model and action (useTodosBulkMutation).
    for (const hook of [
      "useArtifactsGenerateMutation",
      "useArtifactsShareMutation",
      "useArtifactsReviseMutation",
      "useArtifactsRenderMutation",
      "useArtifactsVersionsQuery",
    ]) {
      expect(sdk).toContain(hook);
    }
  });
});

describe("example-backend AI artifacts studio wiring (T14), storage configured", () => {
  let app: express.Application;
  useStorage(storageStub);

  beforeAll(async () => {
    app = await start(true);
  });

  const user = useArtifactTestUser(() => app);

  it("generates artifact images with gemini-nano-banana-3", async () => {
    const urls: string[] = [];
    const stub = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      urls.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      return stub(input as never, init);
    }) as typeof fetch;

    await user()
      .post("/gpt/artifacts/generate")
      .set("x-ai-api-key", "test-key")
      .send({kind: "image", name: "Banana test", prompt: "a banana"});

    expect(urls.some((url) => url.includes("gemini-nano-banana-3"))).toBe(true);
  });

  it("seeds the built-in artifact-studio skill as a global skill", async () => {
    // The preload wipes every collection after each test, so the seed from beforeAll's start is
    // gone by now; starting again re-runs the background seed this test observes.
    await start(true);
    await waitUntil(
      // Seeding creates the skills one by one, so wait for all three, not just the first.
      async () =>
        (await GptSkill.countDocuments({
          name: {$in: ["artifact-studio", "svg-templates", "characters"]},
          scope: "global",
        })) === 3,
      {label: "built-in artifact skills seeded", timeoutMs: 3000}
    );
    const names = (await GptSkill.find({scope: "global"}).lean()).map((skill) => skill.name);
    expect(names).toEqual(
      expect.arrayContaining(["artifact-studio", "svg-templates", "characters"])
    );
  });
});
