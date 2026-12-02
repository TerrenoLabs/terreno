import {afterAll, beforeAll, beforeEach, describe, it} from "bun:test";
import type {AIService} from "@terreno/ai";
import {
  configureOpenApiValidator,
  generateTokens,
  resetOpenApiValidatorConfig,
  TerrenoApp,
} from "@terreno/api";
import {assert} from "chai";
import expressLib from "express";
import supertest from "supertest";
import {User as UserModel} from "../models/user";
import type {UserDocument} from "../types/models/userTypes";
import {
  addAiRoutes,
  aiModelsRouter,
  canUseServerModel,
  configureVertexAccess,
  resetAiRouteStateForTests,
  setAiService,
} from "./ai";

const SERVER_REPLY = "reply from the server model";
const CURATED_MODEL_COUNT = 5;

const serverService = {generateText: async () => SERVER_REPLY} as unknown as AIService;

describe("Vertex gate on AI routes", () => {
  let app: ReturnType<TerrenoApp["build"]>;
  let token: string;

  beforeAll(async () => {
    process.env.TOKEN_SECRET = process.env.TOKEN_SECRET || "test-secret";
    process.env.TOKEN_ISSUER = process.env.TOKEN_ISSUER || "example-backend-test";
    Reflect.deleteProperty(process.env, "GEMINI_API_KEY");
    configureOpenApiValidator();
    setAiService(serverService);
    app = new TerrenoApp({skipListen: true, userModel: UserModel as never})
      .register({
        register: (expressApp, openApi) => {
          const router = expressLib.Router();
          addAiRoutes(router, {openApi} as Parameters<typeof addAiRoutes>[1]);
          expressApp.use(router);
        },
      })
      .register(aiModelsRouter)
      .build();
  });

  beforeEach(async () => {
    process.env.GOOGLE_VERTEX_PROJECT = "vertex-gate-test-project";
    resetAiRouteStateForTests();
    setAiService(serverService);
    const email = `vertex-gate-${crypto.randomUUID()}@example.com`;
    const user = (await UserModel.register(
      {admin: false, email, name: email} as never,
      "password12345"
    )) as unknown as UserDocument;
    token = (await generateTokens(user)).token as string;
  });

  afterAll(() => {
    Reflect.deleteProperty(process.env, "GOOGLE_VERTEX_PROJECT");
    resetAiRouteStateForTests();
    resetOpenApiValidatorConfig();
  });

  const summarize = () =>
    supertest(app)
      .post("/ai/example-summarize")
      .set("Authorization", `Bearer ${token}`)
      .send({text: "Buy milk."});

  it("lets every user use the server model when Vertex is off", async () => {
    Reflect.deleteProperty(process.env, "GOOGLE_VERTEX_PROJECT");
    resetAiRouteStateForTests();
    configureVertexAccess(async () => false);

    const res = await summarize();

    assert.equal(res.status, 200);
    assert.equal(res.body.data.output, SERVER_REPLY);
  });

  it("refuses the server model when Vertex is on and no access check is installed", async () => {
    configureVertexAccess(undefined);

    const res = await summarize();

    assert.equal(res.status, 403);
    assert.isFalse(await canUseServerModel({user: {}} as never));
  });

  it("refuses the server model to a signed-in user the access check denies", async () => {
    configureVertexAccess(async () => false);

    const res = await summarize();

    assert.equal(res.status, 403);
    assert.include(res.body.title, "Send your own API key");
  });

  it("lets a signed-in user the access check allows use the server model", async () => {
    configureVertexAccess(async () => true);

    const res = await summarize();

    assert.equal(res.status, 200);
    assert.equal(res.body.data.output, SERVER_REPLY);
  });

  it("returns the curated model list to a user the access check denies", async () => {
    configureVertexAccess(async () => false);

    const res = await supertest(app).get("/ai/models").set("Authorization", `Bearer ${token}`);

    assert.equal(res.status, 200);
    const models = res.body.data?.models ?? res.body.models;
    assert.isArray(models);
    assert.lengthOf(models, CURATED_MODEL_COUNT);
  });
});
