import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn} from "bun:test";
import {logger, TerrenoApp} from "@terreno/api";
import type express from "express";
import supertest from "supertest";

import {Harness} from "../harness/harness";
import {HarnessApp} from "../harness/harnessApp";
import {GptSkill, setSkillFileStorage} from "../models/gptSkill";
import {getProjectModel} from "../models/project";
import {createLocalObservabilityPlugin} from "../observability/local/localPlugin";
import {addProjectRoutes} from "../routes/projects";
import {addSkillRoutes} from "../routes/skills";
import {authAsUser, ensureTestUsers, terrenoUserModel} from "../tests/helpers";

/** Request text that must never reach the log: it stands in for a patient's details. */
const SECRET = "PATIENT-JANE-DOE-DOB-1990";

type Spy = ReturnType<typeof spyOn>;

/** Every `logger.warn` and `logger.error` line since the spies were set, as one string. */
const loggedText = (spies: Spy[]): string =>
  JSON.stringify(
    spies.flatMap((spy) => spy.mock.calls),
    (_key, value: unknown) =>
      value instanceof Error ? {message: value.message, stack: value.stack} : value
  );

describe("every @terreno/ai modelRouter keeps request text out of the log", () => {
  let app: express.Application;
  let harness: Harness;
  let spies: Spy[] = [];

  beforeAll(async () => {
    await ensureTestUsers();
    createLocalObservabilityPlugin();
    harness = await Harness.open({registry: []});
    app = new TerrenoApp({
      configureApp: (router, options) => {
        addSkillRoutes(router, {openApiOptions: options} as never);
        addProjectRoutes(router, {openApiOptions: options} as never);
      },
      skipListen: true,
      userModel: terrenoUserModel,
    })
      .register(new HarnessApp({harness}))
      .build();
  });

  afterAll(async () => {
    await harness?.stop();
  });

  beforeEach(async () => {
    await GptSkill.deleteMany({});
    await getProjectModel().deleteMany({});
    setSkillFileStorage(undefined);
    spies = [spyOn(logger, "warn"), spyOn(logger, "error")];
  });

  afterEach(() => {
    for (const spy of spies) {
      spy.mockRestore();
    }
  });

  it("a skill write's validation failure keeps its title and fields but not the written value", async () => {
    const agent = await authAsUser(app, "notAdmin");
    const res = await agent
      .post("/gpt/skills")
      .send({description: `${SECRET} `.repeat(50), instructions: "i", name: "x-skill"});
    expect(res.status).toBe(400);
    expect(res.body.title).toBe("Validation failed");
    expect(Object.keys(res.body.meta?.fields ?? {})).toContain("description");
    expect(loggedText(spies)).not.toContain(SECRET);
    expect(loggedText(spies)).not.toContain("Path `description`");
  });

  it("a skill read with a malformed id answers 404 without logging the id", async () => {
    const agent = await authAsUser(app, "notAdmin");
    const res = await agent.get(`/gpt/skills/${SECRET}`);
    expect(res.status).toBe(404);
    expect(res.body.title).toBe("Document not found");
    expect(JSON.stringify(res.body)).not.toContain(SECRET);
    expect(loggedText(spies)).not.toContain(SECRET);
  });

  it("a project read with a malformed id answers 404 without logging the id", async () => {
    const agent = await authAsUser(app, "notAdmin");
    const res = await agent.get(`/gpt/projects/${SECRET}`);
    expect(res.status).toBe(404);
    expect(JSON.stringify(res.body)).not.toContain(SECRET);
    expect(loggedText(spies)).not.toContain(SECRET);
  });

  it("a project write whose value cannot be cast logs no part of it", async () => {
    const agent = await authAsUser(app, "notAdmin");
    const res = await agent
      .post("/gpt/projects")
      .send({memories: [{category: {note: SECRET}, text: "t"}], name: "p"});
    // The field message goes to the client that sent the value, never to the log or tracking.
    expect(res.status).toBe(400);
    expect(res.body.title).toBe("Validation failed");
    expect(res.body.detail).toBeUndefined();
    expect(Object.keys(res.body.meta?.fields ?? {})).toEqual(["memories.0.category"]);
    expect(res.body.disableExternalErrorTracking).toBe(true);
    expect(loggedText(spies)).not.toContain(SECRET);
  });

  it("still answers a request without a session 401, not a rebuilt failure", async () => {
    for (const path of ["/gpt/skills", "/gpt/projects", "/harness/tasks"]) {
      const res = await supertest(app).get(path);
      expect(res.status).toBe(401);
    }
  });

  for (const collection of ["conversations", "tasks", "approvals"]) {
    it(`a harness ${collection} read with a malformed id logs no part of the id`, async () => {
      const agent = await authAsUser(app, "admin");
      const res = await agent.get(`/harness/${collection}/${SECRET}`);
      expect(res.status).toBe(404);
      expect(JSON.stringify(res.body)).not.toContain(SECRET);
      expect(loggedText(spies)).not.toContain(SECRET);
    });
  }
});
