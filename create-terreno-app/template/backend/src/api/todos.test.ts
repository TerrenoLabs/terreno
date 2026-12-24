import {beforeAll, beforeEach, describe, expect, it} from "bun:test";
import {BetterAuthApp, SyncApp, TerrenoApp} from "@terreno/api";
import {authWithToken, expectAPIError} from "@terreno/test";
import type express from "express";
import mongoose from "mongoose";
import supertest from "supertest";
import {access} from "../access";
import {Todo} from "../models/todo";
import {User} from "../models/user";
import {DEFAULT_USER_ROLE} from "../rbacRoles";
import {buildBetterAuthConfig} from "../utils/betterAuthConfig";
import {todoRouter} from "./todos";

type TestUser = {_id: unknown; token: string};

// The template User has no Passport plugin, so tests sign up through Better Auth like the app.
const createUser = async (app: express.Application, name: string): Promise<TestUser> => {
  const res = await supertest(app)
    .post("/api/auth/sign-up/email")
    .set("content-type", "application/json")
    .send({email: `${name}-${crypto.randomUUID()}@example.com`, name, password: "testpassword123"});
  expect(res.status).toBe(200);
  const user = await User.findByEmail(res.body.user.email);
  await User.collection.updateOne(
    {email: res.body.user.email},
    {$addToSet: {roles: DEFAULT_USER_ROLE}}
  );
  return {_id: user?._id, token: res.body.token as string};
};

const agentFor = (app: express.Application, user: TestUser) =>
  authWithToken(app, {token: user.token});

describe("template todo routes", () => {
  let app: express.Application;

  beforeAll(() => {
    process.env.TOKEN_SECRET = process.env.TOKEN_SECRET || "test-secret";
    process.env.TOKEN_ISSUER = process.env.TOKEN_ISSUER || "terreno-template.test";
    process.env.REFRESH_TOKEN_SECRET = process.env.REFRESH_TOKEN_SECRET || "test-refresh";
    process.env.SESSION_SECRET = process.env.SESSION_SECRET || "test-session";
  });

  beforeEach(async () => {
    await access.roles.seedDefaults();
    const config = buildBetterAuthConfig();
    if (!config) {
      throw new Error("Better Auth must be enabled in the test environment");
    }
    app = new TerrenoApp({
      accessControl: access,
      legacyAuth: false,
      rateLimit: false,
      signupEnabled: true,
      skipListen: true,
      userModel: User,
    })
      .register(new BetterAuthApp({config: {...config, signUp: {mode: "open"}}, userModel: User}))
      .register(todoRouter)
      .register(new SyncApp({accessControl: access}))
      .build();
  });

  it("creates a todo owned by the caller", async () => {
    const a = await createUser(app, "a");
    const agent = await agentFor(app, a);
    const res = await agent.post("/todos").send({title: "Buy milk"});
    expect(res.status).toBe(201);
    expect(res.body.data.title).toBe("Buy milk");
    expect(res.body.data.completed).toBe(false);
    expect(String(res.body.data.ownerId)).toBe(String(a._id));
  });

  it("rejects a todo with no title", async () => {
    const agent = await agentFor(app, await createUser(app, "a"));
    const res = await agent.post("/todos").send({});
    expect(res.status).toBe(400);
  });

  it("ignores a client-supplied ownerId", async () => {
    const a = await createUser(app, "a");
    const b = await createUser(app, "b");
    const agent = await agentFor(app, a);
    const res = await agent.post("/todos").send({ownerId: String(b._id), title: "x"});
    expect(res.status).toBe(201);
    expect(String(res.body.data.ownerId)).toBe(String(a._id));
    const stored = await Todo.collection.findOne({_id: res.body.data._id as never});
    expect(stored).not.toBeNull();
    expect(String(stored?.ownerId)).toBe(String(a._id));
    expect(await Todo.collection.countDocuments({ownerId: b._id as never})).toBe(0);
  });

  it("uses a String _id with an ObjectId-hex default so offline clients can mint ids", async () => {
    expect(Todo.schema.path("_id") instanceof mongoose.Schema.Types.String).toBe(true);
    const a = await createUser(app, "a");
    const agent = await agentFor(app, a);
    const res = await agent.post("/todos").send({title: "server id"});
    expect(res.status).toBe(201);
    expect(typeof res.body.data._id).toBe("string");
    expect(res.body.data._id).toMatch(/^[0-9a-f]{24}$/);
    const stored = await Todo.collection.findOne({_id: res.body.data._id as never});
    expect(typeof stored?._id).toBe("string");
  });

  it("accepts a client-minted string _id", async () => {
    const a = await createUser(app, "a");
    const agent = await agentFor(app, a);
    const id = crypto.randomUUID();
    const res = await agent.post("/todos").send({_id: id, title: "client id"});
    expect(res.status).toBe(201);
    expect(res.body.data._id).toBe(id);
    const read = await agent.get(`/todos/${id}`);
    expect(read.status).toBe(200);
    expect(read.body.data.title).toBe("client id");
  });

  it("lists only the caller's todos", async () => {
    const a = await createUser(app, "a");
    const b = await createUser(app, "b");
    const agentA = await agentFor(app, a);
    const agentB = await agentFor(app, b);
    await agentA.post("/todos").send({title: "a1"});
    await agentA.post("/todos").send({title: "a2"});
    await agentB.post("/todos").send({title: "b1"});
    const res = await agentA.get("/todos");
    expect(res.status).toBe(200);
    expect(res.body.data.map((todo: {title: string}) => todo.title).sort()).toEqual(["a1", "a2"]);
  });

  it("forbids another user from reading, updating, or deleting a todo", async () => {
    const a = await createUser(app, "a");
    const b = await createUser(app, "b");
    const created = await (await agentFor(app, a)).post("/todos").send({title: "mine"});
    const id = created.body.data._id as string;
    const agentB = await agentFor(app, b);

    expectAPIError(await agentB.patch(`/todos/${id}`).send({completed: true}), {status: 403});
    expectAPIError(await agentB.get(`/todos/${id}`), {status: 403});
    expectAPIError(await agentB.delete(`/todos/${id}`), {status: 403});

    const stored = await Todo.collection.findOne({_id: id as never});
    expect(stored).not.toBeNull();
    expect(stored?.completed).toBe(false);
    expect(stored?.deleted).not.toBe(true);
    const ownerRead = await (await agentFor(app, a)).get(`/todos/${id}`);
    expect(ownerRead.status).toBe(200);
  });

  it("lets the owner update then delete a todo", async () => {
    const agent = await agentFor(app, await createUser(app, "a"));
    const created = await agent.post("/todos").send({title: "mine"});
    const id = created.body.data._id as string;

    const patched = await agent.patch(`/todos/${id}`).send({completed: true});
    expect(patched.status).toBe(200);
    expect(patched.body.data.completed).toBe(true);

    const deleted = await agent.delete(`/todos/${id}`);
    expect(deleted.status).toBe(204);
    const list = await agent.get("/todos");
    expect(list.body.data.map((todo: {_id: string}) => todo._id)).not.toContain(id);
  });

  it("returns 401 on every verb without a session", async () => {
    const anonymous = supertest(app);
    expectAPIError(await anonymous.get("/todos"), {status: 401});
    expectAPIError(await anonymous.post("/todos").send({title: "x"}), {status: 401});
    expectAPIError(await anonymous.patch("/todos/abc").send({completed: true}), {status: 401});
    expectAPIError(await anonymous.delete("/todos/abc"), {status: 401});
  });

  it("applies syncPlugin: the schema has _syncSeq and a write increments it", async () => {
    expect(Todo.schema.path("_syncSeq")).toBeDefined();
    const agent = await agentFor(app, await createUser(app, "a"));
    const created = await agent.post("/todos").send({title: "seq"});
    const id = created.body.data._id as string;
    const before = await Todo.collection.findOne({_id: id as never});
    await agent.patch(`/todos/${id}`).send({completed: true});
    const after = await Todo.collection.findOne({_id: id as never});
    expect(Number(after?._syncSeq)).toBeGreaterThan(Number(before?._syncSeq));
  });

  it("scopes the todos sync stream to the owner", async () => {
    const a = await createUser(app, "a");
    const b = await createUser(app, "b");
    const todoStreams = async (user: TestUser): Promise<{collection: string; stream: string}[]> => {
      const res = await (await agentFor(app, user)).get("/sync/streams");
      expect(res.status).toBe(200);
      return (res.body.streams as {collection: string; stream: string}[])
        .filter((entry) => entry.collection === "todos")
        .map(({collection, stream}) => ({collection, stream}));
    };

    const streamsA = await todoStreams(a);
    const streamsB = await todoStreams(b);
    expect(streamsA).toEqual([{collection: "todos", stream: `todos|owner:${String(a._id)}`}]);
    expect(streamsB).toEqual([{collection: "todos", stream: `todos|owner:${String(b._id)}`}]);
    expect(streamsB.map((entry) => entry.stream)).not.toContain(streamsA[0]?.stream);
  });
});
