import {beforeAll, beforeEach, describe, expect, it} from "bun:test";
import {Membership, Organization, TerrenoApp} from "@terreno/api";
import {expectAPIError, registerGcsMock} from "@terreno/test";
import type {LanguageModel} from "ai";
import type express from "express";
import mongoose from "mongoose";
import supertest from "supertest";

import {AiApp} from "../aiApp";
import {AIService} from "../service/aiService";
import {
  createImageOnlyModel,
  createScriptedModel,
  type ImageOnlyModel,
  textStep,
} from "../tests/chatHarness";
import {
  authAsUser,
  authAsUserWithCredentials,
  ensureTestUsers,
  terrenoUserModel,
  UserModel,
} from "../tests/helpers";

// In-memory @google-cloud/storage so the real FileStorageService runs. It must be registered
// before the service module loads.
const gcs = registerGcsMock();
const fileStorageModule = import("../service/fileStorage.js");
let FileStorageServiceClass: Awaited<typeof fileStorageModule>["FileStorageService"];

const BUCKET = "test-bucket";
const MODEL_ID = "gemini-nano-banana-3";
const OTHER_USER = {admin: false, email: "other@example.com", name: "Other", password: "password"};
const OTHER_CREDENTIALS = {email: OTHER_USER.email, password: OTHER_USER.password};
const SIGNED_URL_PREFIX = `https://storage.googleapis.com/${BUCKET}/artifacts/`;

const generateBody = (overrides: Record<string, unknown> = {}) => ({
  kind: "image",
  name: "Poster",
  prompt: "A bake sale poster",
  ...overrides,
});

describe("POST /gpt/artifacts/generate and GET /gpt/artifacts", () => {
  let imageModel: ImageOnlyModel;

  beforeAll(async () => {
    FileStorageServiceClass = (await fileStorageModule).FileStorageService;
    await ensureTestUsers();
    await ensureTestUsers([OTHER_USER]);
  });

  beforeEach(async () => {
    gcs.reset();
    imageModel = createImageOnlyModel();
    // Raw collections, so cleanup works whatever plugins the models carry.
    await mongoose.connection.collection("artifacts").deleteMany({});
    await mongoose.connection.collection("artifactversions").deleteMany({});
  });

  const buildApp = ({
    artifacts = {},
    model = imageModel,
  }: {
    artifacts?: Record<string, unknown> | null;
    model?: ImageOnlyModel;
  } = {}): express.Application => {
    const aiService = new AIService({
      model: createScriptedModel({steps: [textStep("unused")]}) as unknown as LanguageModel,
    });
    const plugin = new AiApp({
      aiService,
      ...(artifacts ? {artifacts} : {}),
      fileStorageService: new FileStorageServiceClass({bucketName: BUCKET}),
      gcsBucket: BUCKET,
      imageGeneration: {model: () => model as unknown as LanguageModel, modelId: MODEL_ID},
    } as never);
    return new TerrenoApp({
      configureApp: (router) => plugin.register(router as unknown as express.Application),
      skipListen: true,
      userModel: terrenoUserModel,
    }).build();
  };

  const ownerAgent = (app: express.Application) => authAsUser(app, "notAdmin");
  const otherAgent = (app: express.Application) =>
    authAsUserWithCredentials(app, OTHER_CREDENTIALS);

  const countArtifactDocs = async (): Promise<number> =>
    mongoose.connection.collection("artifacts").countDocuments({});

  describe("generate", () => {
    it("creates a named image artifact: 201, version 1, png, signed displayUrl, bytes in GCS", async () => {
      const app = buildApp();
      const agent = await ownerAgent(app);
      const res = await agent
        .post("/gpt/artifacts/generate")
        .send(generateBody({description: "For the fair"}));

      expect(res.status).toBe(201);
      const data = res.body.data;
      expect(data).toEqual({
        _id: expect.any(String),
        currentVersion: {
          _id: expect.any(String),
          displayUrl: expect.any(String),
          mimeType: "image/png",
          model: MODEL_ID,
          prompt: "A bake sale poster",
          version: 1,
        },
        description: "For the fair",
        kind: "image",
        name: "Poster",
        organizationId: null,
        ownerId: expect.any(String),
        visibility: "restricted",
      });
      expect(
        data.currentVersion.displayUrl.startsWith(`${SIGNED_URL_PREFIX}${data._id}/v1.png`)
      ).toBe(true);
      const stored = gcs.getObject({bucket: BUCKET, name: `artifacts/${data._id}/v1.png`});
      expect(stored?.contents.toString("base64")).toBe("aGVsbG8=");
      expect(imageModel.doGenerate).toHaveBeenCalledTimes(1);
    });

    it("works with no X-Organization-Id header and ignores one when orgs are not configured", async () => {
      const app = buildApp();
      const agent = await ownerAgent(app);
      const without = await agent.post("/gpt/artifacts/generate").send(generateBody());
      expect(without.status).toBe(201);
      expect(without.body.data.organizationId).toBeNull();

      const withHeader = await agent
        .post("/gpt/artifacts/generate")
        .set("X-Organization-Id", "6710c2a4f1c0de0000000001")
        .send(generateBody({name: "Poster two"}));
      expect(withHeader.status).toBe(201);
      expect(withHeader.body.data.organizationId).toBeNull();
    });

    it("409 when the same name is used twice in the same scope and kind", async () => {
      const app = buildApp();
      const agent = await ownerAgent(app);
      await agent.post("/gpt/artifacts/generate").send(generateBody()).expect(201);
      const res = await agent.post("/gpt/artifacts/generate").send(generateBody());
      expectAPIError(res, {status: 409, title: "That name is already taken"});
      expect(imageModel.doGenerate).toHaveBeenCalledTimes(1);
    });

    it("409 when only the case differs", async () => {
      const app = buildApp();
      const agent = await ownerAgent(app);
      await agent.post("/gpt/artifacts/generate").send(generateBody()).expect(201);
      const res = await agent.post("/gpt/artifacts/generate").send(generateBody({name: "poster"}));
      expectAPIError(res, {status: 409, title: "That name is already taken"});
    });

    it("names are scoped per owner: another user may reuse the name", async () => {
      const app = buildApp();
      await (await ownerAgent(app))
        .post("/gpt/artifacts/generate")
        .send(generateBody())
        .expect(201);
      const res = await (await otherAgent(app))
        .post("/gpt/artifacts/generate")
        .send(generateBody());
      expect(res.status).toBe(201);
    });

    it("201 when the same name is used with another kind", async () => {
      const app = buildApp();
      const agent = await ownerAgent(app);
      await agent.post("/gpt/artifacts/generate").send(generateBody()).expect(201);
      const res = await agent.post("/gpt/artifacts/generate").send(generateBody({kind: "design"}));
      expect(res.status).toBe(201);
      expect(res.body.data.kind).toBe("design");
    });

    it("201 when a deleted artifact's name is generated again", async () => {
      const app = buildApp();
      const agent = await ownerAgent(app);
      const first = await agent
        .post("/gpt/artifacts/generate")
        .send(generateBody({name: "Poster"}));
      expect(first.status).toBe(201);
      await agent.delete(`/gpt/artifacts/${first.body.data._id}`).expect(204);
      const second = await agent
        .post("/gpt/artifacts/generate")
        .send(generateBody({name: "Poster"}));
      expect(second.status).toBe(201);
      expect(second.body.data._id).not.toBe(first.body.data._id);
    });

    describe("organizations: true", () => {
      const orgApp = (): express.Application => buildApp({artifacts: {organizations: true}});
      const callerId = async (): Promise<string> => {
        const user = await UserModel.findOne({email: "notAdmin@example.com"});
        return String(user?._id);
      };
      const clearOrgs = async (): Promise<void> => {
        await mongoose.connection.collection("organizations").deleteMany({});
        await mongoose.connection.collection("memberships").deleteMany({});
      };

      it("scopes names to the active org: 201 with organizationId, 409 on case-insensitive repeat, personal scope separate", async () => {
        await clearOrgs();
        const userId = await callerId();
        const org = await Organization.create({name: "Org O", ownerId: userId});
        await Membership.create({organizationId: org._id, roleName: "member", userId});
        const agent = await ownerAgent(orgApp());

        const first = await agent
          .post("/gpt/artifacts/generate")
          .set("X-Organization-Id", String(org._id))
          .send(generateBody({name: "Poster"}));
        expect(first.status).toBe(201);
        expect(first.body.data.organizationId).toBe(String(org._id));

        const dup = await agent
          .post("/gpt/artifacts/generate")
          .set("X-Organization-Id", String(org._id))
          .send(generateBody({name: "poster"}));
        expectAPIError(dup, {status: 409, title: "That name is already taken"});

        const personal = await agent.post("/gpt/artifacts/generate").send(generateBody());
        expect(personal.status).toBe(201);
        expect(personal.body.data.organizationId).toBeNull();
      });

      it("403 when the header names an org the user is not a member of", async () => {
        await clearOrgs();
        const org = await Organization.create({name: "Closed", ownerId: await callerId()});
        const agent = await ownerAgent(orgApp());
        const res = await agent
          .post("/gpt/artifacts/generate")
          .set("X-Organization-Id", String(org._id))
          .send(generateBody());
        expectAPIError(res, {status: 403, title: "Not a member of this organization"});
        expect(imageModel.doGenerate).not.toHaveBeenCalled();
      });
    });

    it('returns description: "" when none was sent', async () => {
      const app = buildApp();
      const agent = await ownerAgent(app);
      const res = await agent.post("/gpt/artifacts/generate").send(generateBody());
      expect(res.status).toBe(201);
      expect(res.body.data.description).toBe("");
    });

    const badBodies: [string, Record<string, unknown>][] = [
      ["an empty prompt", {prompt: ""}],
      ["a 4001-character prompt", {prompt: "x".repeat(4001)}],
      ["an unknown body field", {extra: true}],
      ["an empty name", {name: ""}],
      ["a 121-character name", {name: "n".repeat(121)}],
      ["a missing prompt", {prompt: undefined}],
    ];
    for (const [label, overrides] of badBodies) {
      it(`400 for ${label}, with no model call and nothing created`, async () => {
        const app = buildApp();
        const agent = await ownerAgent(app);
        const res = await agent.post("/gpt/artifacts/generate").send(generateBody(overrides));
        expect(res.status).toBe(400);
        expect(imageModel.doGenerate).not.toHaveBeenCalled();
        expect(await countArtifactDocs()).toBe(0);
      });
    }

    it("accepts a 4000-character prompt and a 120-character name", async () => {
      const app = buildApp();
      const agent = await ownerAgent(app);
      const res = await agent
        .post("/gpt/artifacts/generate")
        .send(generateBody({name: "n".repeat(120), prompt: "x".repeat(4000)}));
      expect(res.status).toBe(201);
    });

    it("502 when the model returns no image, and no Artifact document remains", async () => {
      const app = buildApp({model: createImageOnlyModel({imageCount: 0})});
      const agent = await ownerAgent(app);
      const res = await agent.post("/gpt/artifacts/generate").send(generateBody());
      expectAPIError(res, {status: 502, title: "The image model returned no image"});
      expect(await countArtifactDocs()).toBe(0);
      const list = await agent.get("/gpt/artifacts").expect(200);
      expect(list.body.data).toEqual([]);
      expect(gcs.listObjects()).toEqual([]);
    });

    it("401 without a token", async () => {
      const app = buildApp();
      const res = await supertest(app).post("/gpt/artifacts/generate").send(generateBody());
      expect(res.status).toBe(401);
      expect(imageModel.doGenerate).not.toHaveBeenCalled();
    });

    it("404 when AiApp has no artifacts option, and the same call succeeds with it", async () => {
      const without = await (await ownerAgent(buildApp({artifacts: null})))
        .post("/gpt/artifacts/generate")
        .send(generateBody());
      expect(without.status).toBe(404);
      expect(imageModel.doGenerate).not.toHaveBeenCalled();

      const withOption = await (await ownerAgent(buildApp()))
        .post("/gpt/artifacts/generate")
        .send(generateBody());
      expect(withOption.status).toBe(201);
    });

    it("429 on the third generate with maxGenerationsPerHour: 2, without a third model call", async () => {
      const app = buildApp({artifacts: {maxGenerationsPerHour: 2}});
      const agent = await ownerAgent(app);
      await agent
        .post("/gpt/artifacts/generate")
        .send(generateBody({name: "One"}))
        .expect(201);
      await agent
        .post("/gpt/artifacts/generate")
        .send(generateBody({name: "Two"}))
        .expect(201);
      const res = await agent.post("/gpt/artifacts/generate").send(generateBody({name: "Three"}));
      expectAPIError(res, {status: 429, title: "Generation limit reached, try again later"});
      expect(imageModel.doGenerate).toHaveBeenCalledTimes(2);
      expect(await countArtifactDocs()).toBe(2);
    });

    it("the generation limit is per user", async () => {
      const app = buildApp({artifacts: {maxGenerationsPerHour: 1}});
      await (await ownerAgent(app))
        .post("/gpt/artifacts/generate")
        .send(generateBody({name: "One"}))
        .expect(201);
      const res = await (await otherAgent(app))
        .post("/gpt/artifacts/generate")
        .send(generateBody({name: "One"}));
      expect(res.status).toBe(201);
    });
  });

  describe("GET /gpt/artifacts/:id", () => {
    it("returns the same shape as generate, with a fresh signed displayUrl", async () => {
      const app = buildApp();
      const agent = await ownerAgent(app);
      const created = await agent.post("/gpt/artifacts/generate").send(generateBody());
      const id = created.body.data._id;
      const res = await agent.get(`/gpt/artifacts/${id}`);
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({
        ...created.body.data,
        currentVersion: {
          ...created.body.data.currentVersion,
          displayUrl: expect.stringMatching(
            new RegExp(`^${SIGNED_URL_PREFIX.replace(/[.]/g, "\\.")}${id}/v1\\.png`)
          ),
        },
      });
    });

    it("401 without a token", async () => {
      const app = buildApp();
      const created = await (await ownerAgent(app))
        .post("/gpt/artifacts/generate")
        .send(generateBody());
      const res = await supertest(app).get(`/gpt/artifacts/${created.body.data._id}`);
      expect(res.status).toBe(401);
    });

    it("403 for another user's artifact", async () => {
      const app = buildApp();
      const created = await (await ownerAgent(app))
        .post("/gpt/artifacts/generate")
        .send(generateBody());
      const res = await (await otherAgent(app)).get(`/gpt/artifacts/${created.body.data._id}`);
      expect(res.status).toBe(403);
    });

    it("404 for an unknown id", async () => {
      const app = buildApp();
      const agent = await ownerAgent(app);
      await agent.post("/gpt/artifacts/generate").send(generateBody()).expect(201);
      const res = await agent.get("/gpt/artifacts/6710c2a4f1c0de0000000001");
      expect(res.status).toBe(404);
    });

    it("404 for a deleted artifact", async () => {
      const app = buildApp();
      const agent = await ownerAgent(app);
      const created = await agent.post("/gpt/artifacts/generate").send(generateBody());
      await agent.delete(`/gpt/artifacts/${created.body.data._id}`).expect(204);
      const res = await agent.get(`/gpt/artifacts/${created.body.data._id}`);
      expect(res.status).toBe(404);
    });
  });

  describe("GET /gpt/artifacts", () => {
    it("lists only the caller's own artifacts, filtered by kind", async () => {
      const app = buildApp();
      const owner = await ownerAgent(app);
      const other = await otherAgent(app);
      await owner
        .post("/gpt/artifacts/generate")
        .send(generateBody({name: "Mine"}))
        .expect(201);
      await other
        .post("/gpt/artifacts/generate")
        .send(generateBody({name: "Theirs"}))
        .expect(201);

      const mine = await owner.get("/gpt/artifacts?kind=image");
      expect(mine.status).toBe(200);
      expect(mine.body.data.map((artifact: {name: string}) => artifact.name)).toEqual(["Mine"]);

      const theirs = await other.get("/gpt/artifacts?kind=image");
      expect(theirs.body.data.map((artifact: {name: string}) => artifact.name)).toEqual(["Theirs"]);
    });

    it("returns an empty list for a user with no artifacts and for a kind with none", async () => {
      const app = buildApp();
      const owner = await ownerAgent(app);
      await owner.post("/gpt/artifacts/generate").send(generateBody()).expect(201);
      const empty = await (await otherAgent(app)).get("/gpt/artifacts");
      expect(empty.status).toBe(200);
      expect(empty.body.data).toEqual([]);
      const noTemplates = await owner.get("/gpt/artifacts?kind=template");
      expect(noTemplates.body.data).toEqual([]);
    });

    it("401 without a token", async () => {
      const res = await supertest(buildApp()).get("/gpt/artifacts");
      expect(res.status).toBe(401);
    });
  });
});
