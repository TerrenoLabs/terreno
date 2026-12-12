import {afterAll, beforeAll, beforeEach, describe, expect, expectTypeOf, it} from "bun:test";
import mongoose, {model, Schema} from "mongoose";
import supertest from "supertest";
import {modelRouter} from "../api";
import {generateTokens} from "../auth";
import {APIError} from "../errors";
import {Permissions} from "../permissions";
import {TerrenoApp} from "../terrenoApp";
import {setupDb, UserModel} from "../tests";
import {z} from "../zodOpenApi";
import {toFetch} from "./toFetch";

interface FetchCoreTodo {
  _id: mongoose.Types.ObjectId;
  completed: boolean;
  ownerId: mongoose.Types.ObjectId;
  title: string;
}

const todoSchema = new Schema<FetchCoreTodo>({
  completed: {default: false, description: "Whether the todo is done", type: Boolean},
  ownerId: {description: "Owner", ref: "User", required: true, type: Schema.Types.ObjectId},
  title: {description: "Title", required: true, type: String},
});
const TodoModel =
  (mongoose.models.FetchCoreTodo as mongoose.Model<FetchCoreTodo> | undefined) ??
  model<FetchCoreTodo>("FetchCoreTodo", todoSchema);

const bulkCompleteBody = z.object({ids: z.array(z.string()).min(1)}).strict();

const todoRouter = modelRouter("/todos", TodoModel, {
  collectionActions: {
    bulkComplete: {
      body: bulkCompleteBody,
      handler: async ({body, user}) => {
        if (!user?._id) {
          throw new APIError({status: 401, title: "Authentication required"});
        }
        // No cast: the body type comes from the zod schema (fails typecheck if it is unknown).
        expectTypeOf(body.ids).toEqualTypeOf<string[]>();
        const ids = body.ids;
        const todos = await TodoModel.find({
          _id: {$in: ids},
          ownerId: new mongoose.Types.ObjectId(String(user._id)),
        });
        let modified = 0;
        for (const todo of todos) {
          if (!todo.completed) {
            todo.completed = true;
            await todo.save();
            modified += 1;
          }
        }
        return {matched: todos.length, modified};
      },
      method: "POST",
      permissions: [Permissions.IsAuthenticated],
    },
    // Exercises the Express-style {req, res} destructure that must keep working.
    setsHeader: {
      handler: async ({res}) => {
        res.setHeader("x-b", "2");
        return {ok: true};
      },
      method: "POST",
      permissions: [Permissions.IsAuthenticated],
    },
  },
  permissions: {
    create: [Permissions.IsAuthenticated],
    delete: [],
    list: [Permissions.IsAuthenticated],
    read: [Permissions.IsAuthenticated],
    update: [Permissions.IsAuthenticated],
  },
});

// Success bodies carry the request id, as they do under TerrenoApp's Express stack.
const withoutRequestId = (body: Record<string, unknown>): Record<string, unknown> => {
  const {requestId: _requestId, ...rest} = body;
  return rest;
};

describe("fetch core: modelRouter action over toFetch", () => {
  let server: ReturnType<typeof Bun.serve>;
  let baseUrl: string;
  let ownerToken: string;
  let otherToken: string;
  let owner: {_id: mongoose.Types.ObjectId};
  let ids: string[];

  const post = (path: string, body: unknown, token?: string): Promise<Response> =>
    fetch(`${baseUrl}${path}`, {
      body: JSON.stringify(body),
      headers: {
        "content-type": "application/json",
        ...(token ? {authorization: `Bearer ${token}`} : {}),
      },
      method: "POST",
    });

  beforeAll(async () => {
    server = Bun.serve({fetch: toFetch(todoRouter), port: 0});
    baseUrl = `http://localhost:${server.port}`;
  });

  afterAll(async () => {
    await server.stop(true);
  });

  beforeEach(async () => {
    const [admin, notAdmin] = await setupDb();
    owner = notAdmin as unknown as {_id: mongoose.Types.ObjectId};
    ownerToken = (await generateTokens(notAdmin)).token as string;
    otherToken = (await generateTokens(admin)).token as string;
    await TodoModel.deleteMany({});
    const docs = await TodoModel.create([
      {completed: false, ownerId: owner._id, title: "a"},
      {completed: false, ownerId: owner._id, title: "b"},
      {completed: true, ownerId: owner._id, title: "c"},
    ]);
    ids = docs.map((doc) => String(doc._id));
  });

  it("completes the owner's todos and returns {data: {matched, modified}}", async () => {
    const res = await post("/todos/bulkComplete", {ids}, ownerToken);
    expect(res.status).toBe(200);
    expect(withoutRequestId((await res.json()) as Record<string, unknown>)).toEqual({
      data: {matched: 3, modified: 2},
    });
    expect(await TodoModel.countDocuments({completed: true})).toBe(3);
  });

  it("rejects an empty ids array with 400 and meta.fields.ids", async () => {
    const res = await post("/todos/bulkComplete", {ids: []}, ownerToken);
    expect(res.status).toBe(400);
    const body = (await res.json()) as {meta?: {fields?: Record<string, unknown>}};
    expect(body.meta?.fields?.ids).toBeDefined();
  });

  it("rejects unknown body keys with 400 (strict schema)", async () => {
    const res = await post("/todos/bulkComplete", {extra: 1, ids: ["a"]}, ownerToken);
    expect(res.status).toBe(400);
  });

  it("returns 401 without a token", async () => {
    const res = await post("/todos/bulkComplete", {ids});
    expect(res.status).toBe(401);
  });

  it("returns matched 0 and modified 0 for another user's ids", async () => {
    const res = await post("/todos/bulkComplete", {ids}, otherToken);
    expect(res.status).toBe(200);
    expect(withoutRequestId((await res.json()) as Record<string, unknown>)).toEqual({
      data: {matched: 0, modified: 0},
    });
    expect(await TodoModel.countDocuments({completed: true})).toBe(1);
  });

  it("sends X-Request-ID equal to requestId in the error body", async () => {
    const res = await post("/todos/bulkComplete", {ids: []}, ownerToken);
    const body = (await res.json()) as {requestId?: string};
    expect(typeof body.requestId).toBe("string");
    expect(res.headers.get("x-request-id")).toBe(body.requestId ?? "missing");
  });

  it("throws raw-unavailable when a handler touches res under toFetch", async () => {
    const res = await post("/todos/setsHeader", {}, ownerToken);
    expect(res.status).toBe(500);
    const body = (await res.json()) as {code?: string};
    expect(body.code).toBe("raw-unavailable");
  });
});

describe("fetch core: direct calls", () => {
  beforeEach(async () => {
    await setupDb();
    await TodoModel.deleteMany({});
  });

  it("runs bulkComplete directly with a user and returns {matched, modified}", async () => {
    const [, notAdmin] = await setupDb();
    const docs = await TodoModel.create([
      {completed: false, ownerId: notAdmin._id, title: "a"},
      {completed: true, ownerId: notAdmin._id, title: "b"},
    ]);
    const result = await todoRouter.actions.bulkComplete({
      body: {ids: docs.map((doc) => String(doc._id))},
      user: notAdmin as never,
    });
    expect(result).toEqual({matched: 2, modified: 1});
  });

  it("rejects a direct call with no user as APIError 401", async () => {
    let caught: unknown;
    try {
      await todoRouter.actions.bulkComplete({body: {ids: ["a"]}});
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(APIError);
    expect((caught as APIError).status).toBe(401);
  });

  it("rejects an invalid body on a direct call with 400", async () => {
    const [, notAdmin] = await setupDb();
    let caught: unknown;
    try {
      await todoRouter.actions.bulkComplete({body: {ids: []}, user: notAdmin as never});
    } catch (error) {
      caught = error;
    }
    expect((caught as APIError).status).toBe(400);
  });
});

describe("fetch core: Express keeps {req, res} destructuring", () => {
  it("lets a handler set a response header and wraps the result in {data}", async () => {
    const [, notAdmin] = await setupDb();
    const {token} = await generateTokens(notAdmin);
    const app = new TerrenoApp({skipListen: true, userModel: UserModel as never})
      .register(todoRouter)
      .build();
    const res = await supertest(app)
      .post("/todos/setsHeader")
      .set("Authorization", `Bearer ${token}`)
      .send({});
    expect(res.status).toBe(200);
    expect(res.headers["x-b"]).toBe("2");
    // requestMiddleware already adds `requestId` to JSON object bodies on Express.
    expect(res.body.data).toEqual({ok: true});
  });
});

interface BaUser {
  admin: boolean;
  betterAuthId: string;
  email: string;
  name: string;
}

const baUserSchema = new Schema<BaUser>({
  admin: {default: false, description: "Admin flag", type: Boolean},
  betterAuthId: {description: "Better Auth user id", type: String},
  email: {description: "Email", type: String},
  name: {description: "Name", type: String},
});
const BaUserModel =
  (mongoose.models.FetchCoreBaUser as mongoose.Model<BaUser> | undefined) ??
  model<BaUser>("FetchCoreBaUser", baUserSchema);

describe("fetch core: Better Auth session", () => {
  let server: ReturnType<typeof Bun.serve>;
  let baseUrl: string;
  let sessionUser: {email: string; id: string; name: string} | null = null;
  let seenHeaders: Headers | undefined;

  const betterAuth = {
    $context: Promise.resolve({
      isTrustedOrigin: (origin: string) => origin === "https://app.example.com",
      options: {},
    }),
    api: {
      getSession: async ({headers}: {headers: Headers}) => {
        seenHeaders = headers;
        return sessionUser ? {session: {id: "s1"}, user: sessionUser} : null;
      },
    },
  };

  beforeAll(() => {
    server = Bun.serve({
      fetch: toFetch(todoRouter, {
        betterAuth: betterAuth as never,
        userModel: BaUserModel as never,
      }),
      port: 0,
    });
    baseUrl = `http://localhost:${server.port}`;
  });

  afterAll(async () => {
    await server.stop(true);
  });

  beforeEach(async () => {
    await BaUserModel.deleteMany({});
    await BaUserModel.create({
      betterAuthId: "ba-user-1",
      email: "ba-session-user@example.com",
      name: "Session User",
    });
    await TodoModel.deleteMany({});
    sessionUser = null;
    seenHeaders = undefined;
  });

  it("authenticates a request through the Better Auth session cookie", async () => {
    sessionUser = {email: "ba-session-user@example.com", id: "ba-user-1", name: "Session User"};
    const res = await fetch(`${baseUrl}/todos/bulkComplete`, {
      body: JSON.stringify({ids: [String(new mongoose.Types.ObjectId())]}),
      headers: {"content-type": "application/json", cookie: "better-auth.session_token=abc"},
      method: "POST",
    });
    expect(res.status).toBe(200);
    expect(withoutRequestId((await res.json()) as Record<string, unknown>)).toEqual({
      data: {matched: 0, modified: 0},
    });
    expect(seenHeaders?.get("cookie")).toContain("better-auth.session_token=abc");
  });

  it("ignores a session cookie on a cross-site write and accepts a same-origin one", async () => {
    sessionUser = {email: "ba-session-user@example.com", id: "ba-user-1", name: "Session User"};
    const send = (origin: string): Promise<Response> =>
      fetch(`${baseUrl}/todos/bulkComplete`, {
        body: JSON.stringify({ids: [String(new mongoose.Types.ObjectId())]}),
        headers: {
          "content-type": "application/json",
          cookie: "better-auth.session_token=abc",
          origin,
        },
        method: "POST",
      });
    expect((await send("https://evil.example.com")).status).toBe(401);
    expect((await send("https://app.example.com")).status).toBe(200);
  });

  it("returns 401 when Better Auth has no session", async () => {
    const res = await fetch(`${baseUrl}/todos/bulkComplete`, {
      body: JSON.stringify({ids: [String(new mongoose.Types.ObjectId())]}),
      headers: {"content-type": "application/json"},
      method: "POST",
    });
    expect(res.status).toBe(401);
  });
});
