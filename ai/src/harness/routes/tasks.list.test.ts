import {afterEach, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout} from "bun:test";
import {TerrenoApp} from "@terreno/api";
import type express from "express";
import supertest from "supertest";
import type TestAgent from "supertest/lib/agent";

import {createLocalObservabilityPlugin} from "../../observability/local/localPlugin";
import {registerObsSpan} from "../../observability/local/models/obsSpan";
import {registerObsTrace} from "../../observability/local/models/obsTrace";
import {ensureTestUsers, terrenoUserModel, UserModel} from "../../tests/helpers";
import type {ObsSpanModel, ObsTraceModel} from "../../types/observability";
import {defineTask, Harness, HarnessApp, InProcessRunner} from "../harness";
import {registerHarnessEvent, registerHarnessEventStream} from "../models/harnessEvent";
import {registerHarnessOwner} from "../models/harnessOwner";
import {registerHarnessTask} from "../models/harnessTask";

setDefaultTimeout(30_000);

const TaskModel = registerHarnessTask();
const OwnerModel = registerHarnessOwner();
const EventModel = registerHarnessEvent();
const EventStreamModel = registerHarnessEventStream();
let SpanModel: ObsSpanModel;
let TraceModel: ObsTraceModel;

const OWNER = {admin: false, email: "owner@example.com", name: "Owner", password: "pw-owner"};
const OTHER = {admin: false, email: "other@example.com", name: "Other", password: "pw-other"};
const ADMIN = {admin: true, email: "admin@example.com", name: "Admin", password: "pw-admin"};

/** Waits for an event that never comes, so the task stays `waiting` until aborted. */
const parked = defineTask<Record<string, never>, unknown, string>({
  initial: () => ({phase: "wait"}),
  name: "test.parked",
  phases: {
    wait: {
      replay: "safe",
      run: async (_task, rt) => {
        await rt.waitFor("never");
        await rt.commit({terminal: {result: "woke", status: "completed"}});
      },
    },
  },
  version: 1,
});

const openHarnesses: Harness[] = [];

const setup = async ({start = false}: {start?: boolean} = {}) => {
  const harness = await Harness.open({
    registry: [parked],
    runner: new InProcessRunner({pollInterval: {milliseconds: 20}}),
  });
  openHarnesses.push(harness);
  if (start) {
    await harness.start();
  }
  const app: express.Application = new TerrenoApp({
    openApiAccess: "public",
    skipListen: true,
    userModel: terrenoUserModel,
  })
    .register(new HarnessApp({harness}))
    .build();
  const login = async ({email, password}: {email: string; password: string}) => {
    const agent = supertest.agent(app);
    const res = await agent.post("/auth/login").send({email, password}).expect(200);
    agent.set("authorization", `Bearer ${res.body.data.token}`);
    return agent as unknown as TestAgent;
  };
  const ownerId = String((await UserModel.find({email: OWNER.email}).lean())[0]?._id);
  const adminId = String((await UserModel.find({email: ADMIN.email}).lean())[0]?._id);
  return {adminId, app, harness, login, ownerId};
};

const hasKey = (value: unknown, key: string): boolean => {
  if (Array.isArray(value)) {
    return value.some((entry) => hasKey(entry, key));
  }
  if (value && typeof value === "object") {
    return Object.entries(value).some(([name, entry]) => name === key || hasKey(entry, key));
  }
  return false;
};

describe("Harness task list route", () => {
  beforeAll(async () => {
    createLocalObservabilityPlugin();
    SpanModel = registerObsSpan();
    TraceModel = registerObsTrace();
    await ensureTestUsers([OWNER, OTHER, ADMIN]);
  });

  beforeEach(async () => {
    await Promise.all(
      [TaskModel, OwnerModel, EventModel, EventStreamModel, SpanModel, TraceModel].map((model) =>
        (model as {deleteMany: (filter: object) => Promise<unknown>}).deleteMany({})
      )
    );
  });

  afterEach(async () => {
    await Promise.all(openHarnesses.splice(0).map((harness) => harness.stop()));
  });

  it("lists tasks for admins only: non-admins are refused, anonymous is 401", async () => {
    const {app, harness, login, ownerId} = await setup();
    await harness.createTask(parked, {}, {userId: ownerId});
    const listed = await (await login(ADMIN)).get("/harness/tasks").expect(200);
    expect(listed.body.data).toHaveLength(1);
    expect(listed.body.data[0].name).toBe("test.parked");

    // modelRouter answers a failing list permission with 405, and must not return data.
    const refused = await (await login(OWNER)).get("/harness/tasks").expect(405);
    expect(refused.body.data).toBeUndefined();
    await (await login(OTHER)).get("/harness/tasks").expect(405);
    await supertest(app).get("/harness/tasks").expect(401);
  });

  it("filters by status", async () => {
    const {harness, login, ownerId} = await setup();
    const first = await harness.createTask(parked, {}, {userId: ownerId});
    const second = await harness.createTask(parked, {}, {userId: ownerId});
    await TaskModel.updateOne({_id: second._id}, {$set: {status: "interrupted"}});
    const admin = await login(ADMIN);
    const interrupted = await admin.get("/harness/tasks?status=interrupted").expect(200);
    expect(interrupted.body.data.map((task: {_id: string}) => task._id)).toEqual([
      String(second._id),
    ]);
    const pending = await admin.get("/harness/tasks?status=pending").expect(200);
    expect(pending.body.data.map((task: {_id: string}) => task._id)).toEqual([String(first._id)]);
    const none = await admin.get("/harness/tasks?status=failed").expect(200);
    expect(none.body.data).toEqual([]);
  });

  it("filters by rootTaskId: the root plus its descendants, not other trees", async () => {
    const {harness, login, ownerId} = await setup();
    const root = await harness.createTask(parked, {}, {userId: ownerId});
    const child = await harness.createTask(parked, {}, {userId: ownerId});
    const other = await harness.createTask(parked, {}, {userId: ownerId});
    await TaskModel.updateOne(
      {_id: child._id},
      {
        $set: {
          ancestorIds: [root._id],
          ownership: {id: root._id, kind: "task"},
          rootTaskId: root._id,
        },
      }
    );
    const admin = await login(ADMIN);
    const tree = await admin.get(`/harness/tasks?rootTaskId=${root._id}`).expect(200);
    expect(tree.body.data.map((task: {_id: string}) => task._id).sort()).toEqual(
      [String(root._id), String(child._id)].sort()
    );
    expect(tree.body.data.map((task: {_id: string}) => task._id)).not.toContain(String(other._id));
  });

  it("filters by name and sorts newest first", async () => {
    const {harness, login, ownerId} = await setup();
    const first = await harness.createTask(parked, {}, {userId: ownerId});
    await new Promise((resolve) => setTimeout(resolve, 15));
    const second = await harness.createTask(parked, {}, {userId: ownerId});
    const admin = await login(ADMIN);
    const byName = await admin.get("/harness/tasks?name=test.parked").expect(200);
    expect(byName.body.data.map((task: {_id: string}) => task._id)).toEqual([
      String(second._id),
      String(first._id),
    ]);
    const missing = await admin.get("/harness/tasks?name=nope").expect(200);
    expect(missing.body.data).toEqual([]);
  });

  it("never returns the lease from the list, even for a leased running task", async () => {
    const {harness, login, ownerId} = await setup();
    const task = await harness.createTask(parked, {}, {userId: ownerId});
    await TaskModel.updateOne(
      {_id: task._id},
      {$set: {lease: {owner: "runner-1", token: "fence-secret"}, status: "running"}}
    );
    const listed = await (await login(ADMIN)).get("/harness/tasks?status=running").expect(200);
    expect(listed.body.data).toHaveLength(1);
    expect(listed.body.data[0].status).toBe("running");
    expect("lease" in listed.body.data[0]).toBe(false);
    expect(JSON.stringify(listed.body)).not.toContain("fence-secret");
  });

  it("publishes the list in OpenAPI with no lease anywhere in its schema", async () => {
    const {app} = await setup();
    const spec = await supertest(app).get("/openapi.json").expect(200);
    const list = spec.body.paths["/harness/tasks/"]?.get;
    expect(list).toBeDefined();
    expect(hasKey(list.responses, "lease")).toBe(false);
    const read = spec.body.paths["/harness/tasks/{id}"].get;
    expect(hasKey(read.responses, "lease")).toBe(false);
  });
});
