import {beforeAll, beforeEach, describe, expect, it, mock} from "bun:test";
import {Membership, Organization, TerrenoApp} from "@terreno/api";
import {expectAPIError, registerGcsMock} from "@terreno/test";
import type {LanguageModel} from "ai";
import type express from "express";
import mongoose from "mongoose";
import supertest from "supertest";

import {AiApp} from "../aiApp";
import {Artifact} from "../models/artifact";
import {ArtifactVersion} from "../models/artifactVersion";
import {AIService} from "../service/aiService";
import {toStandaloneSvg} from "../service/normalizeModelSvg";
import {
  createImageOnlyModel,
  createScriptedModel,
  type ImageOnlyModel,
  type ModelCallOptions,
  textStep,
} from "../tests/chatHarness";
import {
  authAsUser,
  authAsUserWithCredentials,
  ensureTestUsers,
  terrenoUserModel,
  UserModel,
} from "../tests/helpers";
import {addArtifactRoutes} from "./artifacts";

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
    organizations = false,
  }: {
    artifacts?: Record<string, unknown> | null;
    model?: ImageOnlyModel;
    organizations?: boolean;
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
      organizations,
      skipListen: true,
      userModel: terrenoUserModel,
    }).build();
  };

  const ownerAgent = (app: express.Application) => authAsUser(app, "notAdmin");
  const otherAgent = (app: express.Application) =>
    authAsUserWithCredentials(app, OTHER_CREDENTIALS);

  const countArtifactDocs = async (): Promise<number> =>
    mongoose.connection.collection("artifacts").countDocuments({});

  describe("create", () => {
    it("rejects a raw POST to /gpt/artifacts with 405 and stores nothing", async () => {
      const app = buildApp();
      const agent = await ownerAgent(app);
      const res = await agent.post("/gpt/artifacts").send({
        kind: "image",
        name: "Raw insert",
        ownerId: "64b7f0c2a1d3e4f5a6b7c8d9",
        visibility: "workspace",
      });
      expect(res.status).toBe(405);
      expect(await Artifact.countDocuments({name: "Raw insert"})).toBe(0);
    });
  });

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
        access: [], // T2: every artifact response carries its access list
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

    describe("when signing URLs fails", () => {
      const MB = 1024 * 1024;

      const setup = async (sizes: number[]) => {
        const app = buildApp();
        const agent = await ownerAgent(app);
        const created = await agent.post("/gpt/artifacts/generate").send(generateBody());
        const {_id, ownerId} = created.body.data;
        for (const [index, size] of sizes.entries()) {
          const version = index + 1;
          const name = `artifacts/${_id}/v${version}.png`;
          gcs.putObject({bucket: BUCKET, contents: Buffer.alloc(size, version), name});
          if (version > 1) {
            await ArtifactVersion.create({
              aiModel: MODEL_ID,
              artifactId: _id,
              createdBy: ownerId,
              gcsKey: name,
              mimeType: "image/png",
              prompt: "Again",
              version,
            });
          }
        }
        gcs.fileMocks.getSignedUrl.mockImplementation(async () => {
          throw new Error("signing unavailable");
        });
        gcs.fileMocks.download.mockClear();
        return {agent, id: _id as string};
      };

      it("inlines a small file as a data URL", async () => {
        const {agent, id} = await setup([3]);
        const res = await agent.get(`/gpt/artifacts/${id}`);
        expect(res.body.data.currentVersion.displayUrl).toBe("data:image/png;base64,AQEB");
      });

      it("inlines the newest versions up to the limit, then stops downloading", async () => {
        const {agent, id} = await setup([3, 3, 5 * MB, 4 * MB]);
        const res = await agent.get(`/gpt/artifacts/${id}/versions`);
        expect(res.status).toBe(200);
        const inlined = res.body.data.map((entry: {displayUrl?: string; version: number}) => [
          entry.version,
          Boolean(entry.displayUrl),
        ]);
        expect(inlined).toEqual([
          [4, true],
          [3, false],
          [2, false],
          [1, false],
        ]);
        expect(gcs.fileMocks.download).toHaveBeenCalledTimes(2);
      });

      it("leaves out the link when the file cannot be downloaded either", async () => {
        const {agent, id} = await setup([3]);
        gcs.fileMocks.download.mockImplementation(async () => {
          throw new Error("storage unavailable");
        });
        const res = await agent.get(`/gpt/artifacts/${id}`);
        expect(res.status).toBe(200);
        expect(res.body.data.currentVersion.displayUrl).toBeUndefined();
      });

      it("does not download an SVG version, which already carries its markup", async () => {
        const {agent, id} = await setup([3]);
        await ArtifactVersion.collection.updateOne(
          {artifactId: new mongoose.Types.ObjectId(id)},
          {$set: {mimeType: "image/svg+xml", svg: "<svg/>"}}
        );
        const res = await agent.get(`/gpt/artifacts/${id}`);
        expect(res.body.data.currentVersion.svg).toBe("<svg/>");
        expect(res.body.data.currentVersion.displayUrl).toBeUndefined();
        expect(gcs.fileMocks.download).not.toHaveBeenCalled();
      });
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
      const orgApp = (): express.Application => buildApp({organizations: true});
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

describe("artifact access: workspace scope, access list, share", () => {
  const people = {
    admin: {admin: false, email: "orgadmin@example.com", name: "A", password: "password"},
    m1: {admin: false, email: "m1@example.com", name: "M1", password: "password"},
    m2: {admin: false, email: "m2@example.com", name: "M2", password: "password"},
    m3: {admin: false, email: "m3@example.com", name: "M3", password: "password"},
    x: {admin: false, email: "outsider@example.com", name: "X", password: "password"},
  };
  const creds = (key: keyof typeof people) => ({
    email: people[key].email,
    password: people[key].password,
  });
  const SHARE_ERROR = {status: 400, title: "Couldn't share with that email"} as const;
  let orgId: string;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    FileStorageServiceClass = (await fileStorageModule).FileStorageService;
    await ensureTestUsers();
    await ensureTestUsers([OTHER_USER, ...Object.values(people)]);
  });

  beforeEach(async () => {
    gcs.reset();
    await mongoose.connection.collection("artifacts").deleteMany({});
    await mongoose.connection.collection("artifactversions").deleteMany({});
    await mongoose.connection.collection("organizations").deleteMany({});
    await mongoose.connection.collection("memberships").deleteMany({});
    for (const key of Object.keys(people) as (keyof typeof people)[]) {
      const user = await UserModel.findOne({email: people[key].email});
      ids[key] = String(user?._id);
    }
    const org = await Organization.create({name: "Org O", ownerId: ids.admin});
    orgId = String(org._id);
    await Membership.create({organizationId: org._id, roleName: "org-admin", userId: ids.admin});
    for (const key of ["m1", "m2", "m3"]) {
      await Membership.create({organizationId: org._id, roleName: "member", userId: ids[key]});
    }
  });

  const buildApp = (): express.Application => {
    const aiService = new AIService({
      model: createScriptedModel({steps: [textStep("unused")]}) as unknown as LanguageModel,
    });
    const plugin = new AiApp({
      aiService,
      artifacts: {},
      fileStorageService: new FileStorageServiceClass({bucketName: BUCKET}),
      gcsBucket: BUCKET,
      imageGeneration: {
        model: () => createImageOnlyModel() as unknown as LanguageModel,
        modelId: MODEL_ID,
      },
    } as never);
    return new TerrenoApp({
      configureApp: (router) => plugin.register(router as unknown as express.Application),
      organizations: true,
      skipListen: true,
      userModel: terrenoUserModel,
    }).build();
  };

  const as = (app: express.Application, key: keyof typeof people) =>
    authAsUserWithCredentials(app, creds(key));

  const createPoster = async (
    app: express.Application,
    key: keyof typeof people = "m1",
    name = "Poster"
  ): Promise<string> => {
    const res = await (await as(app, key))
      .post("/gpt/artifacts/generate")
      .set("X-Organization-Id", orgId)
      .send(generateBody({name}));
    expect(res.status).toBe(201);
    return res.body.data._id;
  };

  const share = async (
    app: express.Application,
    key: keyof typeof people,
    id: string,
    body: Record<string, unknown>
  ) =>
    (await as(app, key))
      .post(`/gpt/artifacts/${id}/share`)
      .set("X-Organization-Id", orgId)
      .send(body);

  const restrictToM2Editor = {
    access: [{email: people.m2.email, role: "editor"}],
    visibility: "restricted",
  };

  it("new org artifact is stamped with the org and defaults to workspace; members read, only editors write, outsiders are denied, org admin can edit", async () => {
    const app = buildApp();
    const id = await createPoster(app);
    const created = await (await as(app, "m1"))
      .get(`/gpt/artifacts/${id}`)
      .set("X-Organization-Id", orgId);
    expect(created.body.data.organizationId).toBe(orgId);
    expect(created.body.data.visibility).toBe("workspace");

    const m2Get = await (await as(app, "m2"))
      .get(`/gpt/artifacts/${id}`)
      .set("X-Organization-Id", orgId);
    expect(m2Get.status).toBe(200);

    const m2Patch = await (await as(app, "m2"))
      .patch(`/gpt/artifacts/${id}`)
      .set("X-Organization-Id", orgId)
      .send({name: "Renamed"});
    expect(m2Patch.status).toBe(403);

    const xGet = await (await as(app, "x"))
      .get(`/gpt/artifacts/${id}`)
      .set("X-Organization-Id", orgId);
    expectAPIError(xGet, {status: 403, title: "Not a member of this organization"});

    const adminPatch = await (await as(app, "admin"))
      .patch(`/gpt/artifacts/${id}`)
      .set("X-Organization-Id", orgId)
      .send({name: "Poster v2"});
    expect(adminPatch.status).toBe(200);
    expect(adminPatch.body.data.name).toBe("Poster v2");
  });

  it("owner shares restricted + editor: 200 with access [{userId, email, role}]; editor can PATCH name; M3 is denied and does not list it", async () => {
    const app = buildApp();
    const id = await createPoster(app);
    const res = await share(app, "m1", id, restrictToM2Editor);
    expect(res.status).toBe(200);
    expect(res.body.data.visibility).toBe("restricted");
    expect(res.body.data.access).toEqual([
      {email: people.m2.email, role: "editor", userId: ids.m2},
    ]);

    const patch = await (await as(app, "m2"))
      .patch(`/gpt/artifacts/${id}`)
      .set("X-Organization-Id", orgId)
      .send({name: "Poster 2"});
    expect(patch.status).toBe(200);
    expect(patch.body.data.name).toBe("Poster 2");

    const m3Get = await (await as(app, "m3"))
      .get(`/gpt/artifacts/${id}`)
      .set("X-Organization-Id", orgId);
    expect(m3Get.status).toBe(403);
    const m3List = await (await as(app, "m3"))
      .get("/gpt/artifacts")
      .set("X-Organization-Id", orgId);
    expect(m3List.status).toBe(200);
    expect(m3List.body.data).toEqual([]);
  });

  it("sharing an org artifact with an outsider or with an unknown email gives the same generic 400", async () => {
    const app = buildApp();
    const id = await createPoster(app);
    const outsider = await share(app, "m1", id, {
      access: [{email: people.x.email, role: "viewer"}],
    });
    expectAPIError(outsider, SHARE_ERROR);
    const unknown = await share(app, "m1", id, {
      access: [{email: "nobody-here@example.com", role: "viewer"}],
    });
    expectAPIError(unknown, SHARE_ERROR);
    expect(unknown.body.title).toBe(outsider.body.title);
    expect(unknown.body.detail).toEqual(outsider.body.detail);
    expect(JSON.stringify(unknown.body)).not.toContain("nobody-here@example.com");
  });

  it("a name clash with a hidden artifact is 409 and leaks nothing about it", async () => {
    const app = buildApp();
    const id = await createPoster(app);
    await share(app, "m1", id, restrictToM2Editor).then((res) => expect(res.status).toBe(200));
    const res = await (await as(app, "m3"))
      .post("/gpt/artifacts/generate")
      .set("X-Organization-Id", orgId)
      .send(generateBody({name: "poster"}));
    expectAPIError(res, {status: 409, title: "That name is already taken"});
    const raw = JSON.stringify(res.body);
    expect(raw).not.toContain(id);
    expect(raw).not.toContain(ids.m1);
    expect(raw).not.toContain(people.m1.email);
  });

  it("an editor cannot share or delete (403); the owner deletes and the artifact is soft-deleted", async () => {
    const app = buildApp();
    const id = await createPoster(app);
    await share(app, "m1", id, restrictToM2Editor).then((res) => expect(res.status).toBe(200));

    const editorShare = await share(app, "m2", id, {access: []});
    expect(editorShare.status).toBe(403);
    const editorDelete = await (await as(app, "m2"))
      .delete(`/gpt/artifacts/${id}`)
      .set("X-Organization-Id", orgId);
    expect(editorDelete.status).toBe(403);

    const ownerDelete = await (await as(app, "m1"))
      .delete(`/gpt/artifacts/${id}`)
      .set("X-Organization-Id", orgId);
    // The brief says 200; T1's generic modelRouter delete answers 204. Either is a success.
    expect([200, 204]).toContain(ownerDelete.status);
    const raw = await mongoose.connection
      .collection("artifacts")
      .findOne({_id: new mongoose.Types.ObjectId(id)});
    expect(raw?.deleted).toBe(true);
    const after = await (await as(app, "m1"))
      .get(`/gpt/artifacts/${id}`)
      .set("X-Organization-Id", orgId);
    expect(after.status).toBe(404);
  });

  it("a viewer cannot share (403), and an org admin can", async () => {
    const app = buildApp();
    const id = await createPoster(app);
    const viewerShare = await share(app, "m2", id, {access: []});
    expect(viewerShare.status).toBe(403);
    const adminShare = await share(app, "admin", id, restrictToM2Editor);
    expect(adminShare.status).toBe(200);
    expect(adminShare.body.data.access).toEqual([
      {email: people.m2.email, role: "editor", userId: ids.m2},
    ]);
  });

  it("share needs a token (401) and a valid role (400); an empty access list clears access", async () => {
    const app = buildApp();
    const id = await createPoster(app);
    const noToken = await supertest(app).post(`/gpt/artifacts/${id}/share`).send({access: []});
    expect(noToken.status).toBe(401);
    const badRole = await share(app, "m1", id, {access: [{email: people.m2.email, role: "owner"}]});
    expect(badRole.status).toBe(400);
    await share(app, "m1", id, restrictToM2Editor);
    const cleared = await share(app, "m1", id, {access: []});
    expect(cleared.status).toBe(200);
    expect(cleared.body.data.access).toEqual([]);
  });

  it("personal artifact shared with any registered user as viewer: that user reads (200) but cannot PATCH (403)", async () => {
    const app = buildApp();
    const owner = await authAsUser(app, "notAdmin");
    const created = await owner.post("/gpt/artifacts/generate").send(generateBody());
    expect(created.status).toBe(201);
    const id = created.body.data._id;
    const shared = await owner
      .post(`/gpt/artifacts/${id}/share`)
      .send({access: [{email: OTHER_USER.email, role: "viewer"}]});
    expect(shared.status).toBe(200);
    expect(shared.body.data.access).toEqual([
      {email: OTHER_USER.email, role: "viewer", userId: expect.any(String)},
    ]);
    const other = await authAsUserWithCredentials(app, OTHER_CREDENTIALS);
    expect((await other.get(`/gpt/artifacts/${id}`)).status).toBe(200);
    expect((await other.patch(`/gpt/artifacts/${id}`).send({name: "Mine now"})).status).toBe(403);
    const unknown = await owner
      .post(`/gpt/artifacts/${id}/share`)
      .send({access: [{email: "ghost@example.com", role: "viewer"}]});
    expectAPIError(unknown, SHARE_ERROR);
  });

  it("list: with the header, workspace-visible plus listed artifacts; without it, only personal ones", async () => {
    const app = buildApp();
    await createPoster(app, "m1", "Open");
    const hiddenId = await createPoster(app, "m1", "Hidden");
    await share(app, "m1", hiddenId, {access: [], visibility: "restricted"});
    const sharedId = await createPoster(app, "m1", "Shared");
    await share(app, "m1", sharedId, {
      access: [{email: people.m3.email, role: "viewer"}],
      visibility: "restricted",
    });
    const personal = await (await as(app, "m3"))
      .post("/gpt/artifacts/generate")
      .send(generateBody({name: "Mine"}));
    expect(personal.status).toBe(201);

    const names = (res: {body: {data: {name: string}[]}}): string[] =>
      res.body.data.map((artifact) => artifact.name).sort();
    const inOrg = await (await as(app, "m3")).get("/gpt/artifacts").set("X-Organization-Id", orgId);
    expect(names(inOrg)).toEqual(["Open", "Shared"]);
    const noHeader = await (await as(app, "m3")).get("/gpt/artifacts");
    expect(names(noHeader)).toEqual(["Mine"]);
  });

  it("403 'Not a member of this organization' for a header naming an org the user is outside", async () => {
    const app = buildApp();
    const res = await (await as(app, "x")).get("/gpt/artifacts").set("X-Organization-Id", orgId);
    expectAPIError(res, {status: 403, title: "Not a member of this organization"});
  });

  it("a listed editor removed from the org loses access: GET 403, PATCH 403, no rename saved", async () => {
    const app = buildApp();
    const id = await createPoster(app);
    await share(app, "m1", id, restrictToM2Editor).then((res) => expect(res.status).toBe(200));
    await Membership.deleteOne({organizationId: orgId, userId: ids.m2});

    const get = await (await as(app, "m2")).get(`/gpt/artifacts/${id}`);
    expect(get.status).toBe(403);
    const patch = await (await as(app, "m2"))
      .patch(`/gpt/artifacts/${id}`)
      .send({name: "Taken over"});
    expect(patch.status).toBe(403);
    const raw = await mongoose.connection
      .collection("artifacts")
      .findOne({_id: new mongoose.Types.ObjectId(id)});
    expect(raw?.name).toBe("Poster");
  });

  it("sharing with the owner's own email adds no entry for the owner", async () => {
    const app = buildApp();
    const id = await createPoster(app);
    const res = await share(app, "m1", id, {
      access: [
        {email: people.m1.email.toUpperCase(), role: "viewer"},
        {email: people.m2.email, role: "viewer"},
      ],
    });
    expect(res.status).toBe(200);
    expect(res.body.data.access).toEqual([
      {email: people.m2.email, role: "viewer", userId: ids.m2},
    ]);
    const owner = await (await as(app, "m1"))
      .patch(`/gpt/artifacts/${id}`)
      .set("X-Organization-Id", orgId)
      .send({name: "Still mine"});
    expect(owner.status).toBe(200);
  });

  it("plain PATCH of access or visibility is 400, even for the owner", async () => {
    const app = buildApp();
    const id = await createPoster(app);
    const owner = await as(app, "m1");
    const emptyAccess = await owner
      .patch(`/gpt/artifacts/${id}`)
      .set("X-Organization-Id", orgId)
      .send({access: []});
    expect(emptyAccess.status).toBe(400);
    const visibility = await owner
      .patch(`/gpt/artifacts/${id}`)
      .set("X-Organization-Id", orgId)
      .send({visibility: "restricted"});
    expect(visibility.status).toBe(400);
    const stillWorkspace = await owner.get(`/gpt/artifacts/${id}`).set("X-Organization-Id", orgId);
    expect(stillWorkspace.body.data.visibility).toBe("workspace");
  });
});

describe("artifact versions: POST /gpt/artifacts/:id/revise, GET /gpt/artifacts/:id/versions", () => {
  const people = {
    m1: {admin: false, email: "m1@example.com", name: "M1", password: "password"},
    m2: {admin: false, email: "m2@example.com", name: "M2", password: "password"},
    m3: {admin: false, email: "m3@example.com", name: "M3", password: "password"},
  };
  const V1_BASE64 = "djEtYnl0ZXM="; // "v1-bytes"; the default mock image is "aGVsbG8=" ("hello")
  const ids: Record<string, string> = {};
  let orgId: string;
  let imageModel: ImageOnlyModel;

  beforeAll(async () => {
    FileStorageServiceClass = (await fileStorageModule).FileStorageService;
    await ensureTestUsers();
    await ensureTestUsers(Object.values(people));
  });

  beforeEach(async () => {
    gcs.reset();
    imageModel = createImageOnlyModel();
    await mongoose.connection.collection("artifacts").deleteMany({});
    await mongoose.connection.collection("artifactversions").deleteMany({});
    await mongoose.connection.collection("organizations").deleteMany({});
    await mongoose.connection.collection("memberships").deleteMany({});
    for (const key of Object.keys(people) as (keyof typeof people)[]) {
      const user = await UserModel.findOne({email: people[key].email});
      ids[key] = String(user?._id);
    }
    const org = await Organization.create({name: "Org V", ownerId: ids.m1});
    orgId = String(org._id);
    for (const key of ["m1", "m2", "m3"]) {
      await Membership.create({organizationId: org._id, roleName: "member", userId: ids[key]});
    }
  });

  const buildApp = (artifacts: Record<string, unknown> = {}): express.Application => {
    const aiService = new AIService({
      model: createScriptedModel({steps: [textStep("unused")]}) as unknown as LanguageModel,
    });
    const plugin = new AiApp({
      aiService,
      artifacts,
      fileStorageService: new FileStorageServiceClass({bucketName: BUCKET}),
      gcsBucket: BUCKET,
      imageGeneration: {model: () => imageModel as unknown as LanguageModel, modelId: MODEL_ID},
    } as never);
    return new TerrenoApp({
      configureApp: (router) => plugin.register(router as unknown as express.Application),
      organizations: true,
      skipListen: true,
      userModel: terrenoUserModel,
    }).build();
  };

  const as = (app: express.Application, key: keyof typeof people) =>
    authAsUserWithCredentials(app, {email: people[key].email, password: people[key].password});

  // Generates v1 with distinct bytes so a reference can be traced back to it.
  const createPoster = async (app: express.Application): Promise<string> => {
    imageModel.doGenerate.mockImplementationOnce(async () => ({
      content: [{data: V1_BASE64, mediaType: "image/png", type: "file" as const}],
      finishReason: "stop" as const,
      usage: {inputTokens: 1, outputTokens: 1, totalTokens: 2},
      warnings: [],
    }));
    const res = await (await as(app, "m1"))
      .post("/gpt/artifacts/generate")
      .set("X-Organization-Id", orgId)
      .send(generateBody());
    expect(res.status).toBe(201);
    return res.body.data._id;
  };

  const share = async (
    app: express.Application,
    id: string,
    access: {email: string; role: string}[]
  ): Promise<void> => {
    const res = await (await as(app, "m1"))
      .post(`/gpt/artifacts/${id}/share`)
      .set("X-Organization-Id", orgId)
      .send({access, visibility: "restricted"});
    expect(res.status).toBe(200);
  };

  const revise = async (
    app: express.Application,
    key: keyof typeof people,
    id: string,
    body: Record<string, unknown> = {prompt: "Make it blue"}
  ) =>
    (await as(app, key))
      .post(`/gpt/artifacts/${id}/revise`)
      .set("X-Organization-Id", orgId)
      .send(body);

  const getVersions = async (app: express.Application, key: keyof typeof people, id: string) =>
    (await as(app, key)).get(`/gpt/artifacts/${id}/versions`).set("X-Organization-Id", orgId);

  const toBase64 = (data: unknown): string => {
    if (typeof data === "string") {
      return data.startsWith("data:") ? data.slice(data.indexOf(",") + 1) : data;
    }
    if (data instanceof URL) {
      return data.href.slice(data.href.indexOf(",") + 1);
    }
    return Buffer.from(data as Uint8Array).toString("base64");
  };

  // Every file part in the prompt messages of one doGenerate call.
  const filePartsOfCall = (callIndex: number): {data: unknown; mediaType?: string}[] => {
    const options = imageModel.doGenerate.mock.calls[callIndex][0];
    const parts = options.prompt.flatMap((message) =>
      Array.isArray(message.content)
        ? (message.content as {data?: unknown; mediaType?: string; type: string}[])
        : []
    );
    return parts.filter((part) => part.type === "file") as {data: unknown; mediaType?: string}[];
  };

  it("revise v1 -> v2: 201, currentVersion.version 2, one reference image equal to v1's bytes, v2.png in GCS, v1 still listed", async () => {
    const app = buildApp();
    const id = await createPoster(app);
    const res = await revise(app, "m1", id, {prompt: "Make it blue"});

    expect(res.status).toBe(201);
    expect(res.body.data._id).toBe(id);
    expect(res.body.data.currentVersion.version).toBe(2);
    expect(res.body.data.currentVersion.prompt).toBe("Make it blue");
    expect(res.body.data.currentVersion.mimeType).toBe("image/png");

    expect(imageModel.doGenerate).toHaveBeenCalledTimes(2);
    const files = filePartsOfCall(1);
    expect(files).toHaveLength(1);
    expect(toBase64(files[0].data)).toBe(V1_BASE64);

    const v2 = gcs.getObject({bucket: BUCKET, name: `artifacts/${id}/v2.png`});
    expect(v2?.contents.toString("base64")).toBe("aGVsbG8=");
    const v1 = gcs.getObject({bucket: BUCKET, name: `artifacts/${id}/v1.png`});
    expect(v1?.contents.toString("base64")).toBe(V1_BASE64);

    const versions = await getVersions(app, "m1", id);
    expect(versions.body.data.map((v: {version: number}) => v.version)).toEqual([2, 1]);
    const get = await (await as(app, "m1"))
      .get(`/gpt/artifacts/${id}`)
      .set("X-Organization-Id", orgId);
    expect(get.body.data.currentVersion.version).toBe(2);
  });

  it("an editor can revise (201)", async () => {
    const app = buildApp();
    const id = await createPoster(app);
    await share(app, id, [{email: people.m2.email, role: "editor"}]);
    const res = await revise(app, "m2", id);
    expect(res.status).toBe(201);
    expect(res.body.data.currentVersion.version).toBe(2);
  });

  it("viewer revise -> 403 with no model call and no v2", async () => {
    const app = buildApp();
    const id = await createPoster(app);
    await share(app, id, [{email: people.m2.email, role: "viewer"}]);
    const callsBefore = imageModel.doGenerate.mock.calls.length;
    const res = await revise(app, "m2", id);
    expect(res.status).toBe(403);
    expect(imageModel.doGenerate.mock.calls.length).toBe(callsBefore);
    expect(gcs.getObject({bucket: BUCKET, name: `artifacts/${id}/v2.png`})).toBeUndefined();
    // The route exists: the owner's revise on the same artifact is accepted.
    expect((await revise(app, "m1", id)).status).toBe(201);
  });

  it("revise with no token -> 401", async () => {
    const app = buildApp();
    const id = await createPoster(app);
    const res = await supertest(app).post(`/gpt/artifacts/${id}/revise`).send({prompt: "x"});
    expect(res.status).toBe(401);
    expect((await revise(app, "m1", id)).status).toBe(201);
  });

  it("versions as a viewer -> 200 with exactly the documented keys, newest first (v2, v1)", async () => {
    const app = buildApp();
    const id = await createPoster(app);
    await revise(app, "m1", id).then((res) => expect(res.status).toBe(201));
    await share(app, id, [{email: people.m2.email, role: "viewer"}]);

    const res = await getVersions(app, "m2", id);
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(2);
    expect(res.body.data.map((v: {version: number}) => v.version)).toEqual([2, 1]);
    for (const entry of res.body.data) {
      expect(Object.keys(entry).sort()).toEqual(
        [
          "_id",
          "created",
          "createdBy",
          "displayUrl",
          "mimeType",
          "model",
          "prompt",
          "version",
        ].sort()
      );
    }
    expect(res.body.data[0]).toEqual({
      _id: expect.any(String),
      created: expect.any(String),
      createdBy: ids.m1,
      displayUrl: expect.stringContaining(`${SIGNED_URL_PREFIX}${id}/v2.png`),
      mimeType: "image/png",
      model: MODEL_ID,
      prompt: "Make it blue",
      version: 2,
    });
    expect(res.body.data[1].prompt).toBe("A bake sale poster");
    expect(res.body.data[1].displayUrl).toContain(`${SIGNED_URL_PREFIX}${id}/v1.png`);
  });

  it("versions with role none -> 403; with no token -> 401; unknown id -> 404", async () => {
    const app = buildApp();
    const id = await createPoster(app);
    await share(app, id, [{email: people.m2.email, role: "viewer"}]);
    const none = await getVersions(app, "m3", id);
    expect(none.status).toBe(403);
    const noToken = await supertest(app).get(`/gpt/artifacts/${id}/versions`);
    expect(noToken.status).toBe(401);
    const unknown = await getVersions(app, "m1", "6710c2a4f1c0de0000000009");
    expect(unknown.status).toBe(404);
  });

  it("revise of an unknown id -> 404 with no model call beyond generate", async () => {
    const app = buildApp();
    const res = await revise(app, "m1", "6710c2a4f1c0de0000000009");
    expect(res.status).toBe(404);
    expect(imageModel.doGenerate).not.toHaveBeenCalled();
    const id = await createPoster(app);
    expect((await revise(app, "m1", id)).status).toBe(201);
  });

  it("model failure -> 502 'The image model returned no image', currentVersion still v1, no v2 in GCS", async () => {
    const app = buildApp();
    const id = await createPoster(app);
    imageModel.doGenerate.mockImplementationOnce(async () => ({
      content: [],
      finishReason: "stop" as const,
      usage: {inputTokens: 1, outputTokens: 1, totalTokens: 2},
      warnings: [],
    }));
    const res = await revise(app, "m1", id);
    expectAPIError(res, {status: 502, title: "The image model returned no image"});

    const get = await (await as(app, "m1"))
      .get(`/gpt/artifacts/${id}`)
      .set("X-Organization-Id", orgId);
    expect(get.body.data.currentVersion.version).toBe(1);
    expect(gcs.getObject({bucket: BUCKET, name: `artifacts/${id}/v2.png`})).toBeUndefined();
    const versions = await getVersions(app, "m1", id);
    expect(versions.body.data).toHaveLength(1);
  });

  // T6 replaces the T3 "revise of a template -> 400" case: every kind is revisable now (see "revise for every kind").

  const badBodies: [string, Record<string, unknown>][] = [
    ["an empty prompt", {prompt: ""}],
    ["a 4001-character prompt", {prompt: "x".repeat(4001)}],
    ["an unknown body field", {extra: true, prompt: "ok"}],
    ["a missing prompt", {}],
  ];
  for (const [label, body] of badBodies) {
    it(`revise 400 for ${label}, with no extra model call and no v2`, async () => {
      const app = buildApp();
      const id = await createPoster(app);
      const callsBefore = imageModel.doGenerate.mock.calls.length;
      const res = await revise(app, "m1", id, body);
      expect(res.status).toBe(400);
      expect(imageModel.doGenerate.mock.calls.length).toBe(callsBefore);
      expect(gcs.getObject({bucket: BUCKET, name: `artifacts/${id}/v2.png`})).toBeUndefined();
      // The route exists and validates: a good body on the same artifact is accepted.
      const ok = await revise(app, "m1", id, {prompt: "valid"});
      expect(ok.status).toBe(201);
    });
  }

  it("accepts a 4000-character revise prompt", async () => {
    const app = buildApp();
    const id = await createPoster(app);
    const res = await revise(app, "m1", id, {prompt: "x".repeat(4000)});
    expect(res.status).toBe(201);
  });

  it("revise counts toward maxGenerationsPerHour: 2 (generate + revise ok, second revise 429)", async () => {
    const app = buildApp({maxGenerationsPerHour: 2});
    const id = await createPoster(app);
    await revise(app, "m1", id).then((res) => expect(res.status).toBe(201));
    const callsBefore = imageModel.doGenerate.mock.calls.length;
    const res = await revise(app, "m1", id);
    expectAPIError(res, {status: 429, title: "Generation limit reached, try again later"});
    expect(imageModel.doGenerate.mock.calls.length).toBe(callsBefore);
  });
});

describe("artifact kinds: templates, renders, characters, and SVG output", () => {
  const people = {
    m1: {admin: false, email: "m1@example.com", name: "M1", password: "password"},
    m2: {admin: false, email: "m2@example.com", name: "M2", password: "password"},
    m3: {admin: false, email: "m3@example.com", name: "M3", password: "password"},
  };
  const USAGE = {inputTokens: 1, outputTokens: 1, totalTokens: 2};
  const MAYA_APPEARANCE = "short green coat, curly red hair";
  // A valid 1x1 PNG, so data-URL image validation accepts it.
  const MAYA_PNG_BASE64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
  const MAYA_BYTES = Buffer.from(MAYA_PNG_BASE64, "base64");
  const NOT_ALLOWED = "The model returned SVG that isn't allowed";
  const NO_SVG = "The image model returned no SVG";
  const ids: Record<string, string> = {};
  let orgId: string;
  let imageModel: ImageOnlyModel;
  let svgModel: ReturnType<typeof createSvgModel>;

  const wrapSvg = (body: string): string =>
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 200">${body}</svg>`;
  const plainSvg = (marker: string): string =>
    wrapSvg(`<rect width="50" height="50"/><text x="1" y="9">${marker}</text>`);
  const buildTemplate = (
    body: string,
    variables: {name: string; label: string; kind: string; default?: string}[]
  ): string =>
    wrapSvg(`<metadata data-terreno-template>${JSON.stringify({variables})}</metadata>${body}`);
  const TITLE_TEMPLATE = buildTemplate(`<text x="10" y="20">{{title}}</text>`, [
    {kind: "text", label: "Title", name: "title"},
  ]);
  const HERO_TEMPLATE = buildTemplate(
    `<image data-var="hero" x="0" y="0" width="10" height="10" href=""/>`,
    [{kind: "character", label: "Hero", name: "hero"}]
  );

  // The SVG text sits in the file part (primary path): an `image/svg+xml` file.
  const svgFileResult = (svg: string) => ({
    content: [
      {
        data: Buffer.from(svg).toString("base64"),
        mediaType: "image/svg+xml",
        type: "file" as const,
      },
    ],
    finishReason: "stop" as const,
    usage: USAGE,
    warnings: [],
  });

  // A text model whose doGenerate returns the given SVG as text (the `artifacts.svgModel` fallback).
  function createSvgModel(text: string) {
    return {
      doGenerate: mock(async (_options: ModelCallOptions) => ({
        content: [{text, type: "text" as const}],
        finishReason: "stop" as const,
        usage: USAGE,
        warnings: [],
      })),
      doStream: mock(async (_options: ModelCallOptions) => {
        throw new Error("svgModel is only called through doGenerate");
      }),
      modelId: "svg-text-model",
      provider: "mock-provider",
      specificationVersion: "v2" as const,
      supportedUrls: {},
    };
  }

  beforeAll(async () => {
    FileStorageServiceClass = (await fileStorageModule).FileStorageService;
    await ensureTestUsers();
    await ensureTestUsers(Object.values(people));
  });

  beforeEach(async () => {
    gcs.reset();
    imageModel = createImageOnlyModel();
    svgModel = createSvgModel(plainSvg("FALLBACK"));
    for (const name of ["artifacts", "artifactversions", "organizations", "memberships"]) {
      await mongoose.connection.collection(name).deleteMany({});
    }
    for (const key of Object.keys(people) as (keyof typeof people)[]) {
      const user = await UserModel.findOne({email: people[key].email});
      ids[key] = String(user?._id);
    }
    const org = await Organization.create({name: "Org K", ownerId: ids.m1});
    orgId = String(org._id);
    for (const key of ["m1", "m2", "m3"]) {
      await Membership.create({organizationId: org._id, roleName: "member", userId: ids[key]});
    }
  });

  const buildApp = ({withSvgModel = true}: {withSvgModel?: boolean} = {}): express.Application => {
    const aiService = new AIService({
      model: createScriptedModel({steps: [textStep("unused")]}) as unknown as LanguageModel,
    });
    const plugin = new AiApp({
      aiService,
      artifacts: {
        ...(withSvgModel ? {svgModel: svgModel as unknown as LanguageModel} : {}),
      },
      fileStorageService: new FileStorageServiceClass({bucketName: BUCKET}),
      gcsBucket: BUCKET,
      imageGeneration: {model: () => imageModel as unknown as LanguageModel, modelId: MODEL_ID},
    } as never);
    return new TerrenoApp({
      configureApp: (router) => plugin.register(router as unknown as express.Application),
      organizations: true,
      skipListen: true,
      userModel: terrenoUserModel,
    }).build();
  };

  const as = (app: express.Application, key: keyof typeof people) =>
    authAsUserWithCredentials(app, {email: people[key].email, password: people[key].password});

  const generate = async (
    app: express.Application,
    key: keyof typeof people,
    body: Record<string, unknown>
  ) =>
    (await as(app, key))
      .post("/gpt/artifacts/generate")
      .set("X-Organization-Id", orgId)
      .send(generateBody(body));

  const render = async (
    app: express.Application,
    key: keyof typeof people,
    id: string,
    body: Record<string, unknown>
  ) =>
    (await as(app, key))
      .post(`/gpt/artifacts/${id}/render`)
      .set("X-Organization-Id", orgId)
      .send(body);

  const revise = async (
    app: express.Application,
    key: keyof typeof people,
    id: string,
    body: Record<string, unknown> = {prompt: "Change it"}
  ) =>
    (await as(app, key))
      .post(`/gpt/artifacts/${id}/revise`)
      .set("X-Organization-Id", orgId)
      .send(body);

  const createTemplate = async (
    app: express.Application,
    svg: string,
    name = "Flyer"
  ): Promise<string> => {
    const res = await generate(app, "m1", {kind: "template", name, svg});
    expect(res.status).toBe(201);
    return res.body.data._id;
  };

  const shareWith = async (
    app: express.Application,
    id: string,
    key: keyof typeof people,
    role: "viewer" | "editor"
  ): Promise<void> => {
    const res = await (await as(app, "m1"))
      .post(`/gpt/artifacts/${id}/share`)
      .set("X-Organization-Id", orgId)
      .send({access: [{email: people[key].email, role}], visibility: "restricted"});
    expect(res.status).toBe(200);
  };

  // Seeds a character straight into the DB and GCS so these tests don't depend on the character
  // generate path.
  const seedCharacter = async ({
    name,
    visibility = "workspace",
    bytes = MAYA_BYTES,
    appearance = MAYA_APPEARANCE,
  }: {
    appearance?: string;
    bytes?: Buffer;
    name: string;
    visibility?: string;
  }): Promise<string> => {
    const storage = new FileStorageServiceClass({bucketName: BUCKET});
    const _id = new mongoose.Types.ObjectId();
    const gcsKey = `artifacts/${String(_id)}/v1.png`;
    await storage.storeObject({buffer: bytes, filename: "v1.png", gcsKey, mimeType: "image/png"});
    const version = await ArtifactVersion.create({
      aiModel: "seed",
      artifactId: _id,
      createdBy: ids.m1,
      gcsKey,
      mimeType: "image/png",
      prompt: "seed",
      version: 1,
    });
    await mongoose.connection.collection("artifacts").insertOne({
      _id,
      access: [],
      appearance,
      created: new Date(),
      currentVersionId: version._id,
      deleted: false,
      kind: "character",
      name,
      organizationId: new mongoose.Types.ObjectId(orgId),
      ownerId: new mongoose.Types.ObjectId(ids.m1),
      scopeKey: `org:${orgId}`,
      updated: new Date(),
      visibility,
    });
    return String(_id);
  };

  const countVersions = async (): Promise<number> =>
    mongoose.connection.collection("artifactversions").countDocuments({});
  const countArtifacts = async (): Promise<number> =>
    mongoose.connection.collection("artifacts").countDocuments({});

  const toBase64 = (data: unknown): string => {
    if (typeof data === "string") {
      return data.startsWith("data:") ? data.slice(data.indexOf(",") + 1) : data;
    }
    if (data instanceof URL) {
      return data.href.slice(data.href.indexOf(",") + 1);
    }
    return Buffer.from(data as Uint8Array).toString("base64");
  };
  const partsOfCall = (
    model: {doGenerate: {mock: {calls: unknown[][]}}},
    callIndex: number
  ): {data?: unknown; mediaType?: string; text?: string; type: string}[] => {
    const options = model.doGenerate.mock.calls[callIndex][0] as ModelCallOptions;
    return options.prompt.flatMap((message) =>
      Array.isArray(message.content)
        ? (message.content as {data?: unknown; text?: string; type: string}[])
        : []
    );
  };
  const filePartsOfCall = (callIndex: number) =>
    partsOfCall(imageModel, callIndex).filter((part) => part.type === "file");
  const promptTextOfCall = (callIndex: number): string =>
    JSON.stringify((imageModel.doGenerate.mock.calls[callIndex][0] as ModelCallOptions).prompt);

  const versionDocs = async (artifactId: string) =>
    mongoose.connection
      .collection("artifactversions")
      .find({artifactId: new mongoose.Types.ObjectId(artifactId)})
      .sort({version: 1})
      .toArray();

  describe("kind: template", () => {
    it("with svg given -> 201, currentVersion.svg is the input as a standalone file, variables returned, no model call", async () => {
      const app = buildApp();
      const res = await generate(app, "m1", {kind: "template", name: "Flyer", svg: TITLE_TEMPLATE});
      expect(res.status).toBe(201);
      expect(res.body.data.kind).toBe("template");
      expect(res.body.data.currentVersion.mimeType).toBe("image/svg+xml");
      expect(res.body.data.currentVersion.svg).toBe(toStandaloneSvg(TITLE_TEMPLATE));
      expect(res.body.data.variables).toEqual([
        expect.objectContaining({kind: "text", label: "Title", name: "title"}),
      ]);
      expect(imageModel.doGenerate).not.toHaveBeenCalled();
      expect(svgModel.doGenerate).not.toHaveBeenCalled();
    });

    it("with a <script> -> 400 'Template SVG is not allowed' with the issues in detail, nothing saved", async () => {
      const app = buildApp();
      const bad = buildTemplate(`<script>alert(1)</script><text x="1" y="1">{{title}}</text>`, [
        {kind: "text", label: "Title", name: "title"},
      ]);
      const res = await generate(app, "m1", {kind: "template", name: "Bad", svg: bad});
      expectAPIError(res, {status: 400, title: "Template SVG is not allowed"});
      expect(JSON.stringify(res.body.detail).toLowerCase()).toContain("script");
      expect(await countArtifacts()).toBe(0);
      expect(await countVersions()).toBe(0);
    });

    it("without svg, the model draws it as SVG -> 201 and the drawn SVG is stored (added)", async () => {
      const app = buildApp();
      imageModel.doGenerate.mockImplementationOnce(async () => svgFileResult(TITLE_TEMPLATE));
      const res = await generate(app, "m1", {
        kind: "template",
        name: "Drawn",
        prompt: "A flyer with a title",
      });
      expect(res.status).toBe(201);
      expect(res.body.data.currentVersion.mimeType).toBe("image/svg+xml");
      expect(res.body.data.currentVersion.svg).toBe(toStandaloneSvg(TITLE_TEMPLATE));
      expect(res.body.data.variables.map((v: {name: string}) => v.name)).toEqual(["title"]);
    });
  });

  describe("POST /gpt/artifacts/:id/render", () => {
    it("as a template viewer -> 201 design with sourceTemplateId and values; no model call; SVG holds the value", async () => {
      const app = buildApp();
      const templateId = await createTemplate(app, TITLE_TEMPLATE);
      await shareWith(app, templateId, "m2", "viewer");
      const res = await render(app, "m2", templateId, {
        name: "Bake sale flyer",
        values: {title: "Bake Sale 2026"},
      });
      expect(res.status).toBe(201);
      expect(res.body.data.kind).toBe("design");
      expect(res.body.data.name).toBe("Bake sale flyer");
      expect(res.body.data.ownerId).toBe(ids.m2);
      expect(res.body.data.currentVersion.mimeType).toBe("image/svg+xml");
      expect(res.body.data.currentVersion.svg).toContain("Bake Sale 2026");
      expect(res.body.data.currentVersion.svg).not.toContain("{{title}}");
      expect(imageModel.doGenerate).not.toHaveBeenCalled();
      expect(svgModel.doGenerate).not.toHaveBeenCalled();

      const doc = await mongoose.connection
        .collection("artifacts")
        .findOne({_id: new mongoose.Types.ObjectId(res.body.data._id)});
      expect(String(doc?.sourceTemplateId)).toBe(templateId);
      expect(doc?.values).toEqual({title: "Bake Sale 2026"});
      const [v1] = await versionDocs(res.body.data._id);
      expect(String(v1.sourceTemplateId)).toBe(templateId);
    });

    it("a title too long for the artwork is saved wrapped", async () => {
      const app = buildApp();
      const templateId = await createTemplate(app, TITLE_TEMPLATE);
      const res = await render(app, "m1", templateId, {
        name: "Long flyer",
        values: {title: "Community picnic and bake sale for the new school playground"},
      });
      expect(res.status).toBe(201);
      expect(res.body.data.currentVersion.svg.match(/<tspan /g).length).toBeGreaterThan(1);
    });

    it("the same template and values render the same SVG (deterministic)", async () => {
      const app = buildApp();
      const templateId = await createTemplate(app, TITLE_TEMPLATE);
      const body = {values: {title: "Same"}};
      const a = await render(app, "m1", templateId, {...body, name: "A"});
      const b = await render(app, "m1", templateId, {...body, name: "B"});
      expect(a.status).toBe(201);
      expect(b.body.data.currentVersion.svg).toBe(a.body.data.currentVersion.svg);
    });

    it("missing required value -> 400 and no design saved", async () => {
      const app = buildApp();
      const templateId = await createTemplate(app, TITLE_TEMPLATE);
      const before = await countArtifacts();
      const res = await render(app, "m1", templateId, {name: "Flyer 1", values: {}});
      expect(res.status).toBe(400);
      expect(await countArtifacts()).toBe(before);
    });

    it("missing name -> 400 (added)", async () => {
      const app = buildApp();
      const templateId = await createTemplate(app, TITLE_TEMPLATE);
      const res = await render(app, "m1", templateId, {values: {title: "x"}});
      expect(res.status).toBe(400);
    });

    it("on a template the user can't read -> 403", async () => {
      const app = buildApp();
      const templateId = await createTemplate(app, TITLE_TEMPLATE);
      // Org templates default to workspace visibility (Q7), so restrict it or m3 could read it.
      await shareWith(app, templateId, "m2", "viewer");
      const res = await render(app, "m3", templateId, {name: "Nope", values: {title: "x"}});
      expect(res.status).toBe(403);
      expect(await countArtifacts()).toBe(1);
    });

    it("with no token -> 401 (added)", async () => {
      const app = buildApp();
      const templateId = await createTemplate(app, TITLE_TEMPLATE);
      const res = await supertest(app)
        .post(`/gpt/artifacts/${templateId}/render`)
        .send({name: "x", values: {title: "x"}});
      expect(res.status).toBe(401);
    });

    it("character variable hero: 'Maya' -> the output href holds Maya's reference bytes as a data URL", async () => {
      const app = buildApp();
      await seedCharacter({name: "Maya"});
      const templateId = await createTemplate(app, HERO_TEMPLATE, "Hero card");
      const res = await render(app, "m1", templateId, {name: "Hero 1", values: {hero: "Maya"}});
      expect(res.status).toBe(201);
      expect(res.body.data.currentVersion.svg).toContain(
        `href="data:image/png;base64,${MAYA_PNG_BASE64}"`
      );
      expect(imageModel.doGenerate).not.toHaveBeenCalled();
    });

    it("character variable naming a restricted character the caller can't read -> 400 'Unknown character: Maya'", async () => {
      const app = buildApp();
      await seedCharacter({name: "Maya", visibility: "restricted"});
      const templateId = await createTemplate(app, HERO_TEMPLATE, "Hero card");
      await shareWith(app, templateId, "m2", "viewer");
      const res = await render(app, "m2", templateId, {name: "Hero 2", values: {hero: "Maya"}});
      expectAPIError(res, {status: 400, title: "Unknown character: Maya"});
    });

    it("character variable given a data: URL -> 400 'Unknown character: data:...' (names only)", async () => {
      const app = buildApp();
      await seedCharacter({name: "Maya"});
      const templateId = await createTemplate(app, HERO_TEMPLATE, "Hero card");
      const res = await render(app, "m1", templateId, {
        name: "Hero 3",
        values: {hero: `data:image/png;base64,${MAYA_PNG_BASE64}`},
      });
      expect(res.status).toBe(400);
      expect(res.body.title.startsWith("Unknown character: data:")).toBe(true);
    });
  });

  describe("characters in generate", () => {
    it("image with characters: ['Maya'] -> the model gets Maya's reference bytes and appearance; the version stores her id", async () => {
      const app = buildApp();
      const mayaId = await seedCharacter({name: "Maya"});
      const res = await generate(app, "m1", {characters: ["Maya"], name: "Scene"});
      expect(res.status).toBe(201);
      expect(imageModel.doGenerate).toHaveBeenCalledTimes(1);
      const files = filePartsOfCall(0);
      expect(files).toHaveLength(1);
      expect(toBase64(files[0].data)).toBe(MAYA_PNG_BASE64);
      expect(promptTextOfCall(0)).toContain(MAYA_APPEARANCE);
      const [v1] = await versionDocs(res.body.data._id);
      expect((v1.characterIds ?? []).map(String)).toEqual([mayaId]);
    });

    it("@Maya in the prompt resolves the same way", async () => {
      const app = buildApp();
      const mayaId = await seedCharacter({name: "Maya"});
      const res = await generate(app, "m1", {name: "Mention", prompt: "@Maya at the bake sale"});
      expect(res.status).toBe(201);
      const files = filePartsOfCall(0);
      expect(files).toHaveLength(1);
      expect(toBase64(files[0].data)).toBe(MAYA_PNG_BASE64);
      expect(promptTextOfCall(0)).toContain(MAYA_APPEARANCE);
      const [v1] = await versionDocs(res.body.data._id);
      expect((v1.characterIds ?? []).map(String)).toEqual([mayaId]);
    });

    it("design generation adds the named characters too (added)", async () => {
      const app = buildApp();
      const mayaId = await seedCharacter({name: "Maya"});
      imageModel.doGenerate.mockImplementationOnce(async () => svgFileResult(plainSvg("D")));
      const res = await generate(app, "m1", {
        characters: ["Maya"],
        format: "svg",
        kind: "design",
        name: "Design with Maya",
      });
      expect(res.status).toBe(201);
      expect(toBase64(filePartsOfCall(0)[0].data)).toBe(MAYA_PNG_BASE64);
      expect(promptTextOfCall(0)).toContain(MAYA_APPEARANCE);
      const [v1] = await versionDocs(res.body.data._id);
      expect((v1.characterIds ?? []).map(String)).toEqual([mayaId]);
    });

    it("unknown character -> 400 'Unknown character: Zed', no model call, nothing saved", async () => {
      const app = buildApp();
      const res = await generate(app, "m1", {characters: ["Zed"]});
      expectAPIError(res, {status: 400, title: "Unknown character: Zed"});
      expect(imageModel.doGenerate).not.toHaveBeenCalled();
      expect(await countArtifacts()).toBe(0);
    });

    it("a restricted character the caller can't read -> 400 'Unknown character: Maya'", async () => {
      const app = buildApp();
      await seedCharacter({name: "Maya", visibility: "restricted"});
      const res = await generate(app, "m2", {characters: ["Maya"]});
      expectAPIError(res, {status: 400, title: "Unknown character: Maya"});
      expect(imageModel.doGenerate).not.toHaveBeenCalled();
    });

    it("more than 4 characters -> 400 'Too many references (max 4)', no model call", async () => {
      const app = buildApp();
      const names = ["A1", "B2", "C3", "D4", "E5"];
      for (const name of names) {
        await seedCharacter({name});
      }
      const res = await generate(app, "m1", {characters: names});
      expectAPIError(res, {status: 400, title: "Too many references (max 4)"});
      expect(imageModel.doGenerate).not.toHaveBeenCalled();
    });
  });

  describe("kind: character", () => {
    it("with appearance and a prompt -> 201, a reference image version, appearance stored", async () => {
      const app = buildApp();
      const res = await generate(app, "m1", {
        appearance: MAYA_APPEARANCE,
        kind: "character",
        name: "Maya",
        prompt: "A reference portrait of Maya",
      });
      expect(res.status).toBe(201);
      expect(res.body.data.kind).toBe("character");
      expect(res.body.data.currentVersion.mimeType).toBe("image/png");
      expect(res.body.data.currentVersion.version).toBe(1);
      expect(
        gcs.getObject({bucket: BUCKET, name: `artifacts/${res.body.data._id}/v1.png`})?.contents
      ).toBeDefined();
      const doc = await mongoose.connection
        .collection("artifacts")
        .findOne({_id: new mongoose.Types.ObjectId(res.body.data._id)});
      expect(doc?.appearance).toBe(MAYA_APPEARANCE);
      expect(promptTextOfCall(0)).toContain(MAYA_APPEARANCE);
    });
  });

  describe("format: svg", () => {
    it("the image model returns SVG -> mimeType image/svg+xml and svgModel is not called", async () => {
      const app = buildApp();
      imageModel.doGenerate.mockImplementationOnce(async () => svgFileResult(plainSvg("NATIVE")));
      const res = await generate(app, "m1", {format: "svg", kind: "design", name: "Native"});
      expect(res.status).toBe(201);
      expect(res.body.data.currentVersion.mimeType).toBe("image/svg+xml");
      expect(res.body.data.currentVersion.svg).toContain("NATIVE");
      expect(svgModel.doGenerate).not.toHaveBeenCalled();
    });

    it("the image model returns no SVG -> svgModel is called once and its SVG is stored", async () => {
      const app = buildApp();
      const res = await generate(app, "m1", {format: "svg", kind: "design", name: "Fallback"});
      expect(res.status).toBe(201);
      expect(svgModel.doGenerate).toHaveBeenCalledTimes(1);
      expect(res.body.data.currentVersion.mimeType).toBe("image/svg+xml");
      expect(res.body.data.currentVersion.svg).toContain("FALLBACK");
    });

    it("native SVG with onload= -> 502 'The model returned SVG that isn't allowed', no version saved", async () => {
      const app = buildApp();
      imageModel.doGenerate.mockImplementationOnce(async () =>
        svgFileResult(wrapSvg(`<rect width="5" height="5" onload="alert(1)"/>`))
      );
      const res = await generate(app, "m1", {format: "svg", kind: "design", name: "Evil"});
      expectAPIError(res, {status: 502, title: NOT_ALLOWED});
      expect(await countVersions()).toBe(0);
      expect(svgModel.doGenerate).not.toHaveBeenCalled();
    });

    it("fallback SVG with <script> -> 502 'The model returned SVG that isn't allowed', no version saved", async () => {
      const app = buildApp();
      svgModel.doGenerate.mockImplementationOnce(async () => ({
        content: [{text: wrapSvg(`<script>alert(1)</script>`), type: "text" as const}],
        finishReason: "stop" as const,
        usage: USAGE,
        warnings: [],
      }));
      const res = await generate(app, "m1", {format: "svg", kind: "design", name: "Evil 2"});
      expectAPIError(res, {status: 502, title: NOT_ALLOWED});
      expect(svgModel.doGenerate).toHaveBeenCalledTimes(1);
      expect(await countVersions()).toBe(0);
    });

    it("no SVG and no svgModel -> 502 'The image model returned no SVG'", async () => {
      const app = buildApp({withSvgModel: false});
      const res = await generate(app, "m1", {format: "svg", kind: "design", name: "No SVG"});
      expectAPIError(res, {status: 502, title: NO_SVG});
      expect(await countVersions()).toBe(0);
    });

    it("stored SVG objects have contentDisposition 'attachment' (GCS metadata)", async () => {
      const app = buildApp();
      imageModel.doGenerate.mockImplementationOnce(async () => svgFileResult(plainSvg("STORED")));
      const res = await generate(app, "m1", {format: "svg", kind: "design", name: "Stored"});
      expect(res.status).toBe(201);
      const svgKeys = gcs
        .listObjects()
        .filter((entry: string) => entry.includes(`artifacts/${res.body.data._id}/`))
        .filter((entry: string) => entry.endsWith(".svg"));
      expect(svgKeys.length).toBeGreaterThan(0);
      for (const entry of svgKeys) {
        const stored = gcs.getObject({bucket: BUCKET, name: entry.slice(BUCKET.length + 1)});
        expect(stored?.metadata.contentDisposition).toBe("attachment");
      }
    });
  });

  describe("generation failures and kind rules", () => {
    const GENERATION_FAILED = "Image generation failed";

    it("the image model throws -> 502 'Image generation failed', nothing saved", async () => {
      const app = buildApp();
      imageModel.doGenerate.mockImplementationOnce(async () => {
        throw new Error("model down");
      });
      const res = await generate(app, "m1", {name: "Broken"});
      expectAPIError(res, {status: 502, title: GENERATION_FAILED});
      expect(await countArtifacts()).toBe(0);
      expect(await countVersions()).toBe(0);
    });

    it("the svgModel fallback receives the named characters' reference images", async () => {
      const app = buildApp();
      const mayaId = await seedCharacter({name: "Maya"});
      const res = await generate(app, "m1", {
        characters: ["Maya"],
        format: "svg",
        kind: "design",
        name: "Fallback with Maya",
      });
      expect(res.status).toBe(201);
      expect(svgModel.doGenerate).toHaveBeenCalledTimes(1);
      const files = partsOfCall(svgModel, 0).filter((part) => part.type === "file");
      expect(files).toHaveLength(1);
      expect(toBase64(files[0].data)).toBe(MAYA_PNG_BASE64);
      expect(res.body.data.currentVersion.svg).toContain("FALLBACK");
      const [v1] = await versionDocs(res.body.data._id);
      expect((v1.characterIds ?? []).map(String)).toEqual([mayaId]);
    });

    it("the svgModel fallback throws -> 502 'Image generation failed', nothing saved", async () => {
      const app = buildApp();
      svgModel.doGenerate.mockImplementationOnce(async () => {
        throw new Error("fallback down");
      });
      const res = await generate(app, "m1", {format: "svg", kind: "design", name: "Broken SVG"});
      expectAPIError(res, {status: 502, title: GENERATION_FAILED});
      expect(await countArtifacts()).toBe(0);
    });

    it("the svgModel fallback returns no SVG -> 502 'The image model returned no SVG'", async () => {
      const app = buildApp();
      svgModel.doGenerate.mockImplementationOnce(async () => ({
        content: [{text: "Sorry, I can't draw that.", type: "text" as const}],
        finishReason: "stop" as const,
        usage: USAGE,
        warnings: [],
      }));
      const res = await generate(app, "m1", {format: "svg", kind: "design", name: "No SVG 2"});
      expectAPIError(res, {status: 502, title: NO_SVG});
      expect(await countArtifacts()).toBe(0);
    });

    it("a model-drawn template with unsafe markup -> 502 'The model returned SVG that isn't allowed'", async () => {
      const app = buildApp();
      imageModel.doGenerate.mockImplementationOnce(async () =>
        svgFileResult(wrapSvg(`<script>alert(1)</script><text>{{title}}</text>`))
      );
      const res = await generate(app, "m1", {kind: "template", name: "Evil template"});
      expectAPIError(res, {status: 502, title: NOT_ALLOWED});
      expect(await countArtifacts()).toBe(0);
      expect(await countVersions()).toBe(0);
    });

    it("a model-drawn template with styles, classes and a prolog is tidied and saved", async () => {
      const app = buildApp();
      const metadata = JSON.stringify({variables: [{kind: "text", label: "Title", name: "title"}]});
      const svg = wrapSvg(
        `<metadata data-terreno-template>${metadata}</metadata>` +
          `<style>.heading{fill:#112233}</style><text class="heading">{{title}}</text>`
      );
      imageModel.doGenerate.mockImplementationOnce(async () =>
        svgFileResult(`<?xml version="1.0" encoding="UTF-8"?>\n${svg}`)
      );
      const res = await generate(app, "m1", {kind: "template", name: "Styled template"});
      expect(res.status).toBe(201);
      expect(res.body.data.variables).toHaveLength(1);
      expect(res.body.data.currentVersion.svg).toContain(`<text fill="#112233">{{title}}</text>`);
      const sentPrompt = JSON.stringify(partsOfCall(imageModel, 0));
      const rules = sentPrompt.slice(sentPrompt.indexOf("Use only these elements"));
      expect(rules).toContain("<metadata data-terreno-template>");
    });

    it("a model-drawn template with undeclared slots is saved with those slots", async () => {
      const app = buildApp();
      imageModel.doGenerate.mockImplementationOnce(async () =>
        svgFileResult(wrapSvg("<text>{{eventTitle}}</text>"))
      );
      const res = await generate(app, "m1", {kind: "template", name: "Undeclared"});
      expect(res.status).toBe(201);
      const variables = [{kind: "text", label: "Event title", name: "eventTitle"}];
      expect(res.body.data.variables).toMatchObject(variables);
      expect(res.body.data.currentVersion.svg).toContain("data-terreno-template");
    });

    it("a model-drawn template with no slots -> 502 and nothing is saved", async () => {
      const app = buildApp();
      imageModel.doGenerate.mockImplementationOnce(async () =>
        svgFileResult(wrapSvg("<text>Summer sale</text>"))
      );
      const res = await generate(app, "m1", {kind: "template", name: "No slots"});
      expectAPIError(res, {status: 502, title: "The template has nothing to fill in"});
      expect(await countArtifacts()).toBe(0);
    });

    it("the 502 for unsafe model SVG names what was refused", async () => {
      const app = buildApp();
      imageModel.doGenerate.mockImplementationOnce(async () =>
        svgFileResult(wrapSvg("<script>alert(1)</script>"))
      );
      const res = await generate(app, "m1", {kind: "template", name: "Refused template"});
      expectAPIError(res, {status: 502, title: NOT_ALLOWED});
      expect(res.body.detail).toContain("Remove the <script> element");
    });

    it("storage fails -> 500 'Could not store the artifact' and the artifact is removed", async () => {
      const app = buildApp();
      gcs.fileMocks.save.mockImplementation(async () => {
        throw new Error("bucket unavailable");
      });
      const res = await generate(app, "m1", {name: "Unstored"});
      expectAPIError(res, {status: 500, title: "Could not store the artifact"});
      expect(imageModel.doGenerate).toHaveBeenCalledTimes(1);
      expect(await countArtifacts()).toBe(0);
      expect(await countVersions()).toBe(0);
    });

    const misfits: [string, Record<string, unknown>, string][] = [
      ["svg on an image", {svg: TITLE_TEMPLATE}, "svg is only for templates"],
      ["appearance on an image", {appearance: "tall"}, "appearance is only for characters"],
      ["format on an image", {format: "svg"}, "format is only for designs"],
      [
        "templateId on an image",
        {templateId: "0123456789abcdef01234567"},
        "templateId is only for designs",
      ],
      ["values on an image", {values: {title: "x"}}, "templateId is only for designs"],
      [
        "characters on a template",
        {characters: ["Maya"], kind: "template"},
        "Characters can only be added to images and designs",
      ],
      ["a character with no appearance", {kind: "character"}, "A character needs an appearance"],
    ];
    for (const [label, body, title] of misfits) {
      it(`400 '${title}' for ${label}, with no model call and nothing saved`, async () => {
        const app = buildApp();
        const res = await generate(app, "m1", {name: "Misfit", ...body});
        expectAPIError(res, {status: 400, title});
        expect(imageModel.doGenerate).not.toHaveBeenCalled();
        expect(await countArtifacts()).toBe(0);
      });
    }

    it("generate a design with templateId renders the template: 201, sourceTemplateId, no model call", async () => {
      const app = buildApp();
      const templateId = await createTemplate(app, TITLE_TEMPLATE);
      const res = await generate(app, "m1", {
        kind: "design",
        name: "From generate",
        prompt: undefined,
        templateId,
        values: {title: "Bake sale"},
      });
      expect(res.status).toBe(201);
      expect(res.body.data.kind).toBe("design");
      expect(res.body.data.currentVersion.svg).toContain("Bake sale");
      const [v1] = await versionDocs(res.body.data._id);
      expect(String(v1.sourceTemplateId)).toBe(templateId);
      expect(imageModel.doGenerate).not.toHaveBeenCalled();
    });

    it("generate a design with an unknown templateId -> 404 'Template not found'", async () => {
      const app = buildApp();
      const res = await generate(app, "m1", {
        kind: "design",
        name: "Nowhere",
        templateId: new mongoose.Types.ObjectId().toHexString(),
      });
      expectAPIError(res, {status: 404, title: "Template not found"});
      expect(await countArtifacts()).toBe(0);
    });

    it("generate a design from a template the caller can't read -> 403, nothing saved", async () => {
      const app = buildApp();
      const templateId = await createTemplate(app, TITLE_TEMPLATE);
      const shared = await (await as(app, "m1"))
        .post(`/gpt/artifacts/${templateId}/share`)
        .set("X-Organization-Id", orgId)
        .send({access: [], visibility: "restricted"});
      expect(shared.status).toBe(200);
      const res = await generate(app, "m2", {
        kind: "design",
        name: "Not mine",
        templateId,
        values: {title: "x"},
      });
      expectAPIError(res, {status: 403, title: "Not allowed to use this template"});
      expect(await countArtifacts()).toBe(1);
    });

    it("render of an artifact that isn't a template -> 400 'Only templates can be rendered'", async () => {
      const app = buildApp();
      const created = await generate(app, "m1", {name: "Plain image"});
      expect(created.status).toBe(201);
      const res = await render(app, "m1", created.body.data._id, {name: "Rendered"});
      expectAPIError(res, {status: 400, title: "Only templates can be rendered"});
      expect(await countArtifacts()).toBe(1);
    });
  });

  describe("revise for every kind", () => {
    it("design -> v2 is image/svg+xml and the model received v1's SVG text", async () => {
      const app = buildApp();
      imageModel.doGenerate.mockImplementationOnce(async () => svgFileResult(plainSvg("V1MARKER")));
      const created = await generate(app, "m1", {format: "svg", kind: "design", name: "Logo"});
      expect(created.status).toBe(201);
      imageModel.doGenerate.mockImplementationOnce(async () => svgFileResult(plainSvg("V2MARKER")));
      const res = await revise(app, "m1", created.body.data._id, {prompt: "Make it bolder"});
      expect(res.status).toBe(201);
      expect(res.body.data.currentVersion.version).toBe(2);
      expect(res.body.data.currentVersion.mimeType).toBe("image/svg+xml");
      expect(res.body.data.currentVersion.svg).toContain("V2MARKER");
      expect(promptTextOfCall(1)).toContain("V1MARKER");
    });

    it("template whose new SVG puts {{foo}} in an attribute -> 400 with the parse issues, still v1", async () => {
      const app = buildApp();
      const templateId = await createTemplate(app, TITLE_TEMPLATE);
      const bad = buildTemplate(`<text x="{{foo}}" y="1">{{title}}</text>`, [
        {kind: "text", label: "Title", name: "title"},
      ]);
      imageModel.doGenerate.mockImplementationOnce(async () => svgFileResult(bad));
      const res = await revise(app, "m1", templateId, {prompt: "Use foo"});
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body.detail)).toContain("foo");
      const versions = await versionDocs(templateId);
      expect(versions.map((v) => v.version)).toEqual([1]);
    });

    it("character -> v2 is an image and the model received v1's image as a reference", async () => {
      const app = buildApp();
      const mayaId = await seedCharacter({name: "Maya"});
      const res = await revise(app, "m1", mayaId, {prompt: "Add glasses"});
      expect(res.status).toBe(201);
      expect(res.body.data.currentVersion.version).toBe(2);
      expect(res.body.data.currentVersion.mimeType).toBe("image/png");
      const files = filePartsOfCall(0);
      expect(files).toHaveLength(1);
      expect(toBase64(files[0].data)).toBe(MAYA_PNG_BASE64);
      expect(res.body.data.appearance).toBe(MAYA_APPEARANCE);
    });

    it("character with appearance -> the new text is drawn from and saved", async () => {
      const app = buildApp();
      const mayaId = await seedCharacter({name: "Maya"});
      const appearance = "short green coat, curly blue hair";
      const res = await revise(app, "m1", mayaId, {appearance, prompt: "Make her hair blue"});
      expect(res.status).toBe(201);
      expect(res.body.data.appearance).toBe(appearance);
      expect(promptTextOfCall(0)).toContain(appearance);
      expect(promptTextOfCall(0)).not.toContain(MAYA_APPEARANCE);
      const saved = await Artifact.findExactlyOne({_id: new mongoose.Types.ObjectId(mayaId)});
      expect(saved.appearance).toBe(appearance);
    });

    it("a failed character revision keeps the old appearance", async () => {
      const app = buildApp();
      const mayaId = await seedCharacter({name: "Maya"});
      imageModel.doGenerate.mockImplementationOnce(async () => {
        throw new Error("model down");
      });
      const res = await revise(app, "m1", mayaId, {appearance: "blue hair", prompt: "Blue hair"});
      expect(res.status).toBe(502);
      const saved = await Artifact.findExactlyOne({_id: new mongoose.Types.ObjectId(mayaId)});
      expect(saved.appearance).toBe(MAYA_APPEARANCE);
    });

    it("appearance on a template -> 400 with no model call", async () => {
      const app = buildApp();
      const templateId = await createTemplate(app, TITLE_TEMPLATE);
      const res = await revise(app, "m1", templateId, {appearance: "tall", prompt: "Bolder"});
      expectAPIError(res, {status: 400, title: "appearance is only for characters"});
      expect(imageModel.doGenerate).not.toHaveBeenCalled();
    });
  });
});

describe("addArtifactRoutes with a storage getter", () => {
  let storage: InstanceType<typeof FileStorageServiceClass> | undefined;

  beforeAll(async () => {
    FileStorageServiceClass = (await fileStorageModule).FileStorageService;
    await ensureTestUsers();
  });

  beforeEach(async () => {
    gcs.reset();
    storage = undefined;
    await mongoose.connection.collection("artifacts").deleteMany({});
    await mongoose.connection.collection("artifactversions").deleteMany({});
  });

  const buildApp = (): express.Application => {
    const model = createImageOnlyModel();
    return new TerrenoApp({
      configureApp: (router) =>
        addArtifactRoutes(router as unknown as express.Router, {
          artifacts: {},
          fileStorageService: () => storage,
          imageGeneration: {model: () => model as unknown as LanguageModel, modelId: MODEL_ID},
        }),
      skipListen: true,
      userModel: terrenoUserModel,
    }).build();
  };

  it("answers 503 File storage is not configured while the getter returns undefined", async () => {
    const agent = await authAsUser(buildApp(), "notAdmin");
    const generate = await agent.post("/gpt/artifacts/generate").send(generateBody());
    expectAPIError(generate, {status: 503, title: "File storage is not configured"});
    const list = await agent.get("/gpt/artifacts");
    expectAPIError(list, {status: 503, title: "File storage is not configured"});
    expect(await mongoose.connection.collection("artifacts").countDocuments({})).toBe(0);
  });

  it("still validates the body before checking storage (400, not 503)", async () => {
    const agent = await authAsUser(buildApp(), "notAdmin");
    const res = await agent.post("/gpt/artifacts/generate").send({});
    expect(res.status).toBe(400);
  });

  it("uses storage configured after the routes were mounted", async () => {
    const app = buildApp();
    const agent = await authAsUser(app, "notAdmin");
    storage = new FileStorageServiceClass({bucketName: BUCKET});
    const res = await agent.post("/gpt/artifacts/generate").send(generateBody());
    expect(res.status).toBe(201);
    expect(res.body.data.currentVersion.displayUrl.startsWith(SIGNED_URL_PREFIX)).toBe(true);
  });
});
