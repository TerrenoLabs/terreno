import {beforeAll, beforeEach, describe, expect, it} from "bun:test";
import {Membership, Organization, TerrenoApp} from "@terreno/api";
import {registerGcsMock} from "@terreno/test";
import type {LanguageModel} from "ai";
import type express from "express";
import mongoose from "mongoose";

import {AiApp} from "../aiApp";
import {Artifact} from "../models/artifact";
import {GptHistory} from "../models/gptHistory";
import {
  conversationOf,
  createImageOnlyModel,
  createScriptedModel,
  type ImageOnlyModel,
  modelCall,
  type ScriptedModel,
  textStep,
  toolCallStep,
  toolNamesOf,
} from "../tests/chatHarness";
import {
  authAsUserWithCredentials,
  ensureTestUsers,
  terrenoUserModel,
  UserModel,
} from "../tests/helpers";
import {AIService} from "./aiService";
import {CHARACTER_APPEARANCE_INSTRUCTION} from "./prompts";

// In-memory @google-cloud/storage so the real FileStorageService runs. It must be registered
// before the service module loads.
const gcs = registerGcsMock();
const fileStorageModule = import("../service/fileStorage.js");
let FileStorageServiceClass: Awaited<typeof fileStorageModule>["FileStorageService"];

const BUCKET = "test-bucket";
const MODEL_ID = "gemini-nano-banana-3";
const SIGNED_URL_PREFIX = `https://storage.googleapis.com/${BUCKET}/artifacts/`;
const ARTIFACT_TOOLS = [
  "list_artifacts",
  "create_artifact",
  "revise_artifact",
  "render_template",
  "create_character",
];

const people = {
  m1: {admin: false, email: "tools-m1@example.com", name: "M1", password: "password"},
  m2: {admin: false, email: "tools-m2@example.com", name: "M2", password: "password"},
};
type PersonKey = keyof typeof people;

const TITLE_TEMPLATE =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">' +
  `<metadata data-terreno-template>${JSON.stringify({
    variables: [{kind: "text", label: "Title", name: "title"}],
  })}</metadata><text x="10" y="20">{{title}}</text></svg>`;

const createCall = (name: string, id = "call_create", extra: Record<string, unknown> = {}) => ({
  input: {kind: "image", name, prompt: `A picture called ${name}`, ...extra},
  toolCallId: id,
  toolName: "create_artifact",
});

type SseEvent = Record<string, unknown>;

describe("artifact chat tools", () => {
  let imageModel: ImageOnlyModel;
  let orgId: string;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    FileStorageServiceClass = (await fileStorageModule).FileStorageService;
    await ensureTestUsers([people.m1, people.m2]);
  });

  beforeEach(async () => {
    gcs.reset();
    imageModel = createImageOnlyModel();
    for (const name of ["artifacts", "artifactversions", "organizations", "memberships"]) {
      await mongoose.connection.collection(name).deleteMany({});
    }
    await GptHistory.collection.deleteMany({});
    for (const key of Object.keys(people) as PersonKey[]) {
      const user = await UserModel.findOne({email: people[key].email});
      ids[key] = String(user?._id);
    }
    const org = await Organization.create({name: "Org O", ownerId: ids.m1});
    orgId = String(org._id);
    for (const key of Object.keys(people) as PersonKey[]) {
      await Membership.create({organizationId: org._id, roleName: "member", userId: ids[key]});
    }
  });

  const buildApp = ({
    artifacts = {},
    asks,
    imageGeneration = {},
    model,
    organizations = true,
  }: {
    artifacts?: Record<string, unknown> | null;
    asks?: boolean;
    imageGeneration?: Record<string, unknown>;
    model: ScriptedModel;
    organizations?: boolean;
  }): express.Application => {
    const plugin = new AiApp({
      aiService: new AIService({model: model as unknown as LanguageModel}),
      ...(artifacts ? {artifacts} : {}),
      ...(asks ? {asks} : {}),
      fileStorageService: new FileStorageServiceClass({bucketName: BUCKET}),
      gcsBucket: BUCKET,
      imageGeneration: {
        model: () => imageModel as unknown as LanguageModel,
        modelId: MODEL_ID,
        ...imageGeneration,
      },
      maxSteps: 10,
    } as never);
    return new TerrenoApp({
      configureApp: (router) => plugin.register(router as unknown as express.Application),
      organizations,
      skipListen: true,
      userModel: terrenoUserModel,
    }).build();
  };

  const as = (app: express.Application, key: PersonKey) =>
    authAsUserWithCredentials(app, {email: people[key].email, password: people[key].password});

  /** Runs /gpt/prompt and parses the SSE events, optionally in an org context. */
  const prompt = async (
    app: express.Application,
    key: PersonKey,
    {org}: {org?: string} = {}
  ): Promise<{events: SseEvent[]; status: number}> => {
    const agent = await as(app, key);
    let req = agent.post("/gpt/prompt");
    if (org) {
      req = req.set("X-Organization-Id", org);
    }
    const res = await req
      .send({prompt: "Make me something"})
      .buffer(true)
      .parse(((
        stream: {on: (e: string, h: (c: Buffer) => void) => void},
        cb: (e: Error | null, b: string) => void
      ) => {
        let body = "";
        stream.on("data", (chunk: Buffer) => {
          body += chunk.toString();
        });
        stream.on("end", () => cb(null, body));
      }) as never);
    const events = (res.body as string)
      .split("\n\n")
      .filter((chunk) => chunk.startsWith("data: "))
      .map((chunk) => JSON.parse(chunk.slice("data: ".length)) as SseEvent)
      .filter((event) => event.started !== true);
    return {events, status: res.status};
  };

  const artifactEvents = (events: SseEvent[]) => events.filter((e) => e.artifact !== undefined);

  /** Every tool result the chat model saw on its last call, in order. */
  const toolOutputsOf = (model: ScriptedModel): unknown[] => {
    const lastIndex = model.doStream.mock.calls.length - 1;
    return conversationOf(modelCall(model, lastIndex))
      .filter((message) => message.role === "tool")
      .flatMap((message) =>
        (message.content as {output: {value: unknown}}[]).map((part) => part.output.value)
      );
  };

  const artifactDocs = async (filter: Record<string, unknown> = {}) =>
    mongoose.connection.collection("artifacts").find(filter).toArray();
  const versionDocs = async (artifactId: unknown) =>
    mongoose.connection
      .collection("artifactversions")
      .find({artifactId: new mongoose.Types.ObjectId(String(artifactId))})
      .toArray();

  const createViaRoute = async (
    app: express.Application,
    key: PersonKey,
    body: Record<string, unknown>,
    org = orgId
  ): Promise<string> => {
    const res = await (await as(app, key))
      .post("/gpt/artifacts/generate")
      .set("X-Organization-Id", org)
      .send(body);
    expect(res.status).toBe(201);
    return res.body.data._id;
  };

  const savedAssistant = async (events: SseEvent[]) => {
    const done = events.find((event) => event.done !== undefined);
    const history = await GptHistory.findById(String(done?.historyId));
    return JSON.parse(JSON.stringify(history?.prompts.find((row) => row.type === "assistant"))) as {
      content: Record<string, unknown>[];
    };
  };

  const createModelSteps = (name: string) => [toolCallStep(createCall(name)), textStep("Made it")];

  describe("organization context", () => {
    it("create_artifact with X-Organization-Id O files the artifact under O", async () => {
      const model = createScriptedModel({steps: createModelSteps("Poster")});
      const {status} = await prompt(buildApp({model}), "m1", {org: orgId});
      expect(status).toBe(200);
      const docs = await artifactDocs({name: "Poster"});
      expect(docs).toHaveLength(1);
      expect(String(docs[0].organizationId)).toBe(orgId);
      expect((toolOutputsOf(model)[0] as {artifact: {name: string}}).artifact.name).toBe("Poster");
    });

    it("create_artifact without the header files the artifact as personal (organizationId null)", async () => {
      const model = createScriptedModel({steps: createModelSteps("Poster")});
      await prompt(buildApp({model}), "m1");
      const docs = await artifactDocs({name: "Poster"});
      expect(docs).toHaveLength(1);
      expect(docs[0].organizationId).toBeNull();
    });

    it("the headless turn action reads X-Organization-Id and passes it to the tools", async () => {
      const model = createScriptedModel({steps: createModelSteps("Turn poster")});
      const app = buildApp({asks: true, model});
      const agent = await as(app, "m1");
      const created = await agent.post("/gpt/histories").send({});
      const res = await agent
        .post(`/gpt/histories/${created.body.data._id}/turn`)
        .set("X-Organization-Id", orgId)
        .send({prompt: "Make me something"});
      expect(res.status).toBe(200);
      const docs = await artifactDocs({name: "Turn poster"});
      expect(docs).toHaveLength(1);
      expect(String(docs[0].organizationId)).toBe(orgId);
    });

    it("ignores the header when the app has no organizations (personal artifact)", async () => {
      const model = createScriptedModel({steps: createModelSteps("Poster")});
      await prompt(buildApp({model, organizations: false}), "m1", {org: orgId});
      const docs = await artifactDocs({name: "Poster"});
      expect(docs).toHaveLength(1);
      expect(docs[0].organizationId).toBeNull();
    });
  });

  describe("artifact event and content part", () => {
    it("emits exactly one artifact SSE event with a signed displayUrl; the saved part has the ids and no URL", async () => {
      const model = createScriptedModel({steps: createModelSteps("Poster")});
      const {events} = await prompt(buildApp({model}), "m1", {org: orgId});

      const [doc] = await artifactDocs({name: "Poster"});
      const emitted = artifactEvents(events);
      expect(emitted).toHaveLength(1);
      expect(emitted[0].artifact).toMatchObject({
        artifactId: String(doc._id),
        kind: "image",
        name: "Poster",
        versionId: String(doc.currentVersionId),
      });
      const displayUrl = (emitted[0].artifact as {displayUrl: string}).displayUrl;
      expect(displayUrl.startsWith(`${SIGNED_URL_PREFIX}${doc._id}/v1.png`)).toBe(true);

      const assistant = await savedAssistant(events);
      const parts = assistant.content.filter((part) => part.type === "artifact");
      expect(parts).toHaveLength(1);
      const {_id: _partId, ...part} = parts[0];
      expect(part).toEqual({
        artifactId: String(doc._id),
        kind: "image",
        name: "Poster",
        type: "artifact",
        versionId: String(doc.currentVersionId),
      });
      expect(JSON.stringify(assistant)).not.toContain("storage.googleapis.com");
      expect(JSON.stringify(assistant)).not.toContain("displayUrl");
    });

    it("GET /gpt/histories/:id returns the artifact part after reload", async () => {
      const model = createScriptedModel({steps: createModelSteps("Poster")});
      const app = buildApp({model});
      const {events} = await prompt(app, "m1", {org: orgId});
      const historyId = String(events.find((event) => event.done !== undefined)?.historyId);
      const [doc] = await artifactDocs({name: "Poster"});

      const res = await (await as(app, "m1")).get(`/gpt/histories/${historyId}`);
      expect(res.status).toBe(200);
      const assistant = res.body.data.prompts.find(
        (row: {type: string}) => row.type === "assistant"
      );
      expect(assistant.content).toContainEqual(
        expect.objectContaining({
          artifactId: String(doc._id),
          kind: "image",
          name: "Poster",
          type: "artifact",
          versionId: String(doc.currentVersionId),
        })
      );
    });

    it("create_character emits an artifact event and saves a character part", async () => {
      const model = createScriptedModel({
        steps: [
          toolCallStep({
            input: {appearance: "short green coat", name: "Maya", prompt: "Maya, smiling"},
            toolCallId: "call_char",
            toolName: "create_character",
          }),
          textStep("Done"),
        ],
      });
      const {events} = await prompt(buildApp({model}), "m1", {org: orgId});
      expect(artifactEvents(events)).toHaveLength(1);
      const assistant = await savedAssistant(events);
      expect(assistant.content).toContainEqual(
        expect.objectContaining({kind: "character", name: "Maya", type: "artifact"})
      );
    });

    it("render_template renders without a model call and emits an artifact event", async () => {
      const app = buildApp({
        model: createScriptedModel({
          steps: [textStep("unused")],
        }),
      });
      const templateId = await createViaRoute(app, "m1", {
        kind: "template",
        name: "Flyer",
        svg: TITLE_TEMPLATE,
      });
      const model = createScriptedModel({
        steps: [
          toolCallStep({
            input: {name: "Flyer one", templateId, values: {title: "Bake sale"}},
            toolCallId: "call_render",
            toolName: "render_template",
          }),
          textStep("Done"),
        ],
      });
      const {events} = await prompt(buildApp({model}), "m1", {org: orgId});
      expect(artifactEvents(events)).toHaveLength(1);
      expect(artifactEvents(events)[0].artifact).toMatchObject({kind: "design", name: "Flyer one"});
      expect(imageModel.doGenerate).not.toHaveBeenCalled();
    });

    it("a template that cannot be drawn tells the model how to save its own, and that one is saved", async () => {
      const bare =
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 9 9"><text>Hi</text></svg>';
      const model = createScriptedModel({
        steps: [
          toolCallStep(createCall("Flyer", "c1", {kind: "template"})),
          toolCallStep(createCall("Flyer", "c2", {kind: "template", svg: bare})),
          toolCallStep(
            createCall("Flyer", "c3", {
              kind: "template",
              svg: bare.replace("<text>Hi", '<text class="t">{{title}}'),
            })
          ),
          textStep("Done"),
        ],
      });
      const {events} = await prompt(buildApp({model}), "m1", {org: orgId});
      const outputs = toolOutputsOf(model) as Record<string, unknown>[];
      expect(outputs[0].error).toBe("The image model returned no SVG");
      expect(outputs[0].nextStep).toContain("call create_artifact again");
      expect(outputs[1].error).toBe("The template has nothing to fill in");
      expect(outputs[1].nextStep).toContain("call create_artifact again");
      expect(outputs[2].artifact).toMatchObject({kind: "template", name: "Flyer"});
      expect(artifactEvents(events)).toHaveLength(1);
      const [saved] = await artifactDocs({name: "Flyer"});
      expect(saved.variables).toMatchObject([{kind: "text", label: "Title", name: "title"}]);
    });

    it("a failed create (duplicate name) returns {error: string} and emits no artifact event", async () => {
      const model = createScriptedModel({
        steps: [
          toolCallStep(createCall("Poster", "c1")),
          toolCallStep(createCall("Poster", "c2")),
          textStep("Done"),
        ],
      });
      const {events} = await prompt(buildApp({model}), "m1", {org: orgId});
      const outputs = toolOutputsOf(model) as {artifact?: unknown; error?: string}[];
      expect(outputs[0].artifact).toBeDefined();
      expect(typeof outputs[1].error).toBe("string");
      expect(outputs[1].artifact).toBeUndefined();
      expect(artifactEvents(events)).toHaveLength(1);
      expect(await artifactDocs({name: "Poster"})).toHaveLength(1);
    });
  });

  describe("access", () => {
    it("revise_artifact by a viewer returns the can't-edit error and adds no version", async () => {
      const seedApp = buildApp({model: createScriptedModel({steps: [textStep("unused")]})});
      const artifactId = await createViaRoute(seedApp, "m1", {
        kind: "image",
        name: "Bake sale poster",
        prompt: "A bake sale poster",
      });
      const shared = await (await as(seedApp, "m1"))
        .post(`/gpt/artifacts/${artifactId}/share`)
        .set("X-Organization-Id", orgId)
        .send({access: [{email: people.m2.email, role: "viewer"}], visibility: "restricted"});
      expect(shared.status).toBe(200);
      const drawsBefore = imageModel.doGenerate.mock.calls.length;

      const model = createScriptedModel({
        steps: [
          toolCallStep({
            input: {artifactId, prompt: "Make it blue"},
            toolCallId: "call_revise",
            toolName: "revise_artifact",
          }),
          textStep("Sorry"),
        ],
      });
      const {events} = await prompt(buildApp({model}), "m2", {org: orgId});

      expect(toolOutputsOf(model)).toEqual([{error: "You can't edit Bake sale poster"}]);
      expect(await versionDocs(artifactId)).toHaveLength(1);
      expect(imageModel.doGenerate.mock.calls.length).toBe(drawsBefore);
      expect(artifactEvents(events)).toHaveLength(0);
    });

    it("list_artifacts {kind: character} returns only readable characters in the current org", async () => {
      const seedApp = buildApp({model: createScriptedModel({steps: [textStep("unused")]})});
      const character = (name: string) => ({
        appearance: "short green coat",
        kind: "character",
        name,
        prompt: `${name}, smiling`,
      });
      await createViaRoute(seedApp, "m1", character("Maya"));
      const secretId = await createViaRoute(seedApp, "m1", character("Secret"));
      await createViaRoute(seedApp, "m1", {kind: "image", name: "Poster", prompt: "A poster"});
      const shared = await (await as(seedApp, "m1"))
        .post(`/gpt/artifacts/${secretId}/share`)
        .set("X-Organization-Id", orgId)
        .send({access: [], visibility: "restricted"});
      expect(shared.status).toBe(200);
      const otherOrg = await Organization.create({name: "Org P", ownerId: ids.m1});
      await Membership.create({
        organizationId: otherOrg._id,
        roleName: "member",
        userId: ids.m1,
      });
      await Membership.create({
        organizationId: otherOrg._id,
        roleName: "member",
        userId: ids.m2,
      });
      await createViaRoute(seedApp, "m1", character("Elsewhere"), String(otherOrg._id));

      const model = createScriptedModel({
        steps: [
          toolCallStep({
            input: {kind: "character"},
            toolCallId: "call_list",
            toolName: "list_artifacts",
          }),
          textStep("Here they are"),
        ],
      });
      await prompt(buildApp({model}), "m2", {org: orgId});

      const [output] = toolOutputsOf(model) as {artifacts: {kind: string; name: string}[]}[];
      expect(output.artifacts.map((entry) => entry.name)).toEqual(["Maya"]);
      expect(output.artifacts.every((entry) => entry.kind === "character")).toBe(true);
    });
  });

  describe("image limit", () => {
    it("the fifth image-producing call in a turn returns the limit error (maxCallsPerTurn: 4)", async () => {
      const model = createScriptedModel({
        steps: [
          ...[1, 2, 3, 4, 5].map((n) => toolCallStep(createCall(`Poster ${n}`, `c${n}`))),
          textStep("Done"),
        ],
      });
      const {events} = await prompt(
        buildApp({imageGeneration: {maxCallsPerTurn: 4}, model}),
        "m1",
        {org: orgId}
      );
      const outputs = toolOutputsOf(model) as {artifact?: unknown; error?: string}[];
      expect(outputs).toHaveLength(5);
      expect(outputs.slice(0, 4).every((output) => output.artifact !== undefined)).toBe(true);
      expect(outputs[4]).toEqual({error: "Image limit reached for this turn"});
      expect(imageModel.doGenerate).toHaveBeenCalledTimes(4);
      expect(artifactEvents(events)).toHaveLength(4);
      expect(await artifactDocs({name: "Poster 5"})).toHaveLength(0);
    });

    it("artifact tools share the limit with generate_image", async () => {
      const imageCall = (n: number) =>
        toolCallStep({
          input: {prompt: `Fox ${n}`},
          toolCallId: `g${n}`,
          toolName: "generate_image",
        });
      const model = createScriptedModel({
        steps: [
          imageCall(1),
          imageCall(2),
          imageCall(3),
          imageCall(4),
          toolCallStep(createCall("Poster", "c5")),
          textStep("Done"),
        ],
      });
      await prompt(buildApp({imageGeneration: {maxCallsPerTurn: 4}, model}), "m1", {org: orgId});
      const outputs = toolOutputsOf(model) as {error?: string}[];
      expect(outputs[4]).toEqual({error: "Image limit reached for this turn"});
      expect(await artifactDocs({name: "Poster"})).toHaveLength(0);
    });
  });

  describe("revise_artifact, render_template and list_artifacts results", () => {
    const reviseStep = (artifactId: string, id = "call_revise") =>
      toolCallStep({
        input: {artifactId, prompt: "Make it blue"},
        toolCallId: id,
        toolName: "revise_artifact",
      });

    it("an editor's revise_artifact adds v2, emits an artifact event and returns version 2", async () => {
      const seedApp = buildApp({model: createScriptedModel({steps: [textStep("unused")]})});
      const artifactId = await createViaRoute(seedApp, "m1", {
        kind: "image",
        name: "Bake sale poster",
        prompt: "A bake sale poster",
      });

      const model = createScriptedModel({steps: [reviseStep(artifactId), textStep("Done")]});
      const {events} = await prompt(buildApp({model}), "m1", {org: orgId});

      expect(toolOutputsOf(model)).toEqual([
        {artifact: {_id: artifactId, kind: "image", name: "Bake sale poster", version: 2}},
      ]);
      const versions = await versionDocs(artifactId);
      expect(versions.map((version) => version.version).sort()).toEqual([1, 2]);
      expect(artifactEvents(events)).toHaveLength(1);
      expect(artifactEvents(events)[0].artifact).toMatchObject({
        artifactId,
        name: "Bake sale poster",
      });
    });

    it("revising a character without appearance draws nothing, then saves the rewritten text", async () => {
      const seedApp = buildApp({model: createScriptedModel({steps: [textStep("unused")]})});
      const artifactId = await createViaRoute(seedApp, "m1", {
        appearance: "curly red hair, green coat",
        kind: "character",
        name: "Maya",
        prompt: "Standing",
      });
      const callsBefore = imageModel.doGenerate.mock.calls.length;
      const model = createScriptedModel({
        steps: [
          reviseStep(artifactId, "r1"),
          toolCallStep({
            input: {
              appearance: "curly blue hair, green coat",
              artifactId,
              prompt: "Make her hair blue",
            },
            toolCallId: "r2",
            toolName: "revise_artifact",
          }),
          textStep("Done"),
        ],
      });
      // One image per turn: the refused first call must not use it up.
      const app = buildApp({imageGeneration: {maxCallsPerTurn: 1}, model});
      const {events} = await prompt(app, "m1", {org: orgId});

      const outputs = toolOutputsOf(model);
      expect(outputs).toContainEqual({
        appearance: "curly red hair, green coat",
        error: "Pass appearance to revise a character",
        nextStep: CHARACTER_APPEARANCE_INSTRUCTION,
      });
      expect(outputs).toContainEqual({
        artifact: {_id: artifactId, kind: "character", name: "Maya", version: 2},
      });
      expect(imageModel.doGenerate.mock.calls.length).toBe(callsBefore + 1);
      expect(artifactEvents(events)).toHaveLength(1);
      const saved = await Artifact.findExactlyOne({
        _id: new mongoose.Types.ObjectId(artifactId),
      });
      expect(saved.appearance).toBe("curly blue hair, green coat");
    });

    it("revise_artifact of an unknown id returns 'Artifact not found' with no model call", async () => {
      const model = createScriptedModel({
        steps: [reviseStep(new mongoose.Types.ObjectId().toHexString()), textStep("Sorry")],
      });
      const {events} = await prompt(buildApp({model}), "m1", {org: orgId});
      expect(toolOutputsOf(model)).toEqual([{error: "Artifact not found"}]);
      expect(imageModel.doGenerate).not.toHaveBeenCalled();
      expect(artifactEvents(events)).toHaveLength(0);
    });

    it("the second revise_artifact in a turn returns the image limit error (maxCallsPerTurn: 1)", async () => {
      const seedApp = buildApp({model: createScriptedModel({steps: [textStep("unused")]})});
      const artifactId = await createViaRoute(seedApp, "m1", {
        kind: "image",
        name: "Poster",
        prompt: "A poster",
      });
      const drawsBefore = imageModel.doGenerate.mock.calls.length;

      const model = createScriptedModel({
        steps: [reviseStep(artifactId, "r1"), reviseStep(artifactId, "r2"), textStep("Done")],
      });
      await prompt(buildApp({imageGeneration: {maxCallsPerTurn: 1}, model}), "m1", {org: orgId});

      const outputs = toolOutputsOf(model) as {artifact?: {version: number}; error?: string}[];
      expect(outputs).toHaveLength(2);
      expect(outputs[0].artifact?.version).toBe(2);
      expect(outputs[1]).toEqual({error: "Image limit reached for this turn"});
      expect(imageModel.doGenerate.mock.calls.length).toBe(drawsBefore + 1);
      expect(await versionDocs(artifactId)).toHaveLength(2);
    });

    it("an unexpected (non-API) failure returns the generic tool error and adds no version", async () => {
      const seedApp = buildApp({model: createScriptedModel({steps: [textStep("unused")]})});
      const artifactId = await createViaRoute(seedApp, "m1", {
        kind: "image",
        name: "Poster",
        prompt: "A poster",
      });
      // The current version's bytes are gone, so downloading the revise reference throws a
      // plain storage error rather than an APIError.
      gcs.fileMocks.download.mockImplementation(async () => {
        throw new Error("storage unavailable");
      });

      const model = createScriptedModel({steps: [reviseStep(artifactId), textStep("Sorry")]});
      const {events} = await prompt(buildApp({model}), "m1", {org: orgId});

      expect(toolOutputsOf(model)).toEqual([{error: "The artifact tool failed"}]);
      expect(await versionDocs(artifactId)).toHaveLength(1);
      expect(artifactEvents(events)).toHaveLength(0);
    });

    it("when signing the display URL fails, the artifact is still made and the event has no displayUrl", async () => {
      gcs.fileMocks.getSignedUrl.mockImplementation(async () => {
        throw new Error("signing unavailable");
      });
      const model = createScriptedModel({steps: createModelSteps("Poster")});
      const {events} = await prompt(buildApp({model}), "m1", {org: orgId});

      const [doc] = await artifactDocs({name: "Poster"});
      expect(doc).toBeDefined();
      expect(toolOutputsOf(model)).toEqual([
        {artifact: {_id: String(doc._id), kind: "image", name: "Poster", version: 1}},
      ]);
      const emitted = artifactEvents(events);
      expect(emitted).toHaveLength(1);
      expect(emitted[0].artifact).toEqual({
        artifactId: String(doc._id),
        kind: "image",
        name: "Poster",
        versionId: String(doc.currentVersionId),
      });
    });

    it("render_template of an unknown template returns 'Template not found'", async () => {
      const model = createScriptedModel({
        steps: [
          toolCallStep({
            input: {
              name: "Flyer one",
              templateId: new mongoose.Types.ObjectId().toHexString(),
              values: {title: "Bake sale"},
            },
            toolCallId: "call_render",
            toolName: "render_template",
          }),
          textStep("Sorry"),
        ],
      });
      const {events} = await prompt(buildApp({model}), "m1", {org: orgId});
      expect(toolOutputsOf(model)).toEqual([{error: "Template not found"}]);
      expect(artifactEvents(events)).toHaveLength(0);
    });

    it("render_template with a name already taken returns the API error title as the result", async () => {
      const seedApp = buildApp({model: createScriptedModel({steps: [textStep("unused")]})});
      const templateId = await createViaRoute(seedApp, "m1", {
        kind: "template",
        name: "Flyer",
        svg: TITLE_TEMPLATE,
      });
      const renderStep = (id: string) =>
        toolCallStep({
          input: {name: "Flyer one", templateId, values: {title: "Bake sale"}},
          toolCallId: id,
          toolName: "render_template",
        });
      const model = createScriptedModel({
        steps: [renderStep("r1"), renderStep("r2"), textStep("Done")],
      });
      const {events} = await prompt(buildApp({model}), "m1", {org: orgId});

      const outputs = toolOutputsOf(model) as {artifact?: unknown; error?: string}[];
      expect(outputs[0].artifact).toBeDefined();
      expect(outputs[1]).toEqual({error: "That name is already taken"});
      expect(artifactEvents(events)).toHaveLength(1);
      expect(await artifactDocs({kind: "design", name: "Flyer one"})).toHaveLength(1);
    });

    it("list_artifacts with nothing to list returns an empty list", async () => {
      const model = createScriptedModel({
        steps: [
          toolCallStep({input: {}, toolCallId: "call_list", toolName: "list_artifacts"}),
          textStep("Nothing yet"),
        ],
      });
      await prompt(buildApp({model}), "m1", {org: orgId});
      expect(toolOutputsOf(model)).toEqual([{artifacts: []}]);
    });
  });

  describe("tool offering", () => {
    it("offers all five artifact tools when artifacts is on", async () => {
      const model = createScriptedModel({steps: [textStep("ok")]});
      await prompt(buildApp({model}), "m1", {org: orgId});
      expect(toolNamesOf(modelCall(model, 0))).toEqual(expect.arrayContaining(ARTIFACT_TOOLS));
    });

    it("offers none of them when artifacts is off", async () => {
      const model = createScriptedModel({steps: [textStep("ok")]});
      await prompt(buildApp({artifacts: null, model}), "m1");
      const offered = toolNamesOf(modelCall(model, 0));
      for (const name of ARTIFACT_TOOLS) {
        expect(offered).not.toContain(name);
      }
    });
  });
});
