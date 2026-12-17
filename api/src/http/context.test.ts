import {beforeEach, describe, expect, it} from "bun:test";
import {Writable} from "node:stream";
import type express from "express";
import mongoose, {model, Schema} from "mongoose";
import supertest from "supertest";
import winston from "winston";

import {modelRouter} from "../api";
import {type UserModel as AuthUserModel, addAuthRoutes, setupAuth, type User} from "../auth";
import {winstonLogger} from "../logger";
import {getMCPErrorCause, handleCreate, handleUpdate} from "../mcp/handlers";
import type {MCPRegistryEntry} from "../mcp/types";
import {Permissions} from "../permissions";
import {createdUpdatedPlugin, isDeletedPlugin} from "../plugins";
import {requestContextMiddleware} from "../requestContext";
import {executeCreate} from "../sync/executors";
import {SyncCounter, SyncMutation} from "../sync/models";
import {applySyncMutation} from "../sync/mutationHandler";
import {clearSyncRegistry, registerSync} from "../sync/registry";
import {syncPlugin} from "../sync/syncSeqPlugin";
import {authAsUser, FoodModel, getBaseServer, setupDb, UserModel} from "../tests";
import {clearRawAccessRecords, createContext, getRawAccessRecords} from "./context";
import {
  appOptions,
  appSeen,
  augmentedOptions,
  augmentedSeen,
  CHANGED_PASSWORD,
  changePasswordDirect,
  changePasswordOptions,
  hookCompatSeen,
  legacyAcceptsOptions,
  legacyOptions,
  requestFieldsOptions,
  requestFieldsSeen,
  responseHandlerOptions,
  responseHandlerSeen,
} from "./hookCompat.fixture";

// The ctx fields hooks read, declared locally so these tests do not depend on the new typings.
interface SeenCtx {
  hasLog: boolean;
  prevTitle?: unknown;
  raw: boolean;
  requestId: unknown;
  transport: unknown;
  userId: string;
}

interface CtxLike {
  log?: {info: (message: string) => void};
  prevTitle?: unknown;
  raw?: unknown;
  requestId?: unknown;
  transport?: unknown;
  user?: {_id: unknown};
}

const ctxOf = (req: unknown): CtxLike => req as CtxLike;

const makeHooks = (seen: Partial<SeenCtx>) => ({
  postUpdate: (_doc: unknown, _cleanedBody: unknown, req: unknown): void => {
    seen.prevTitle = ctxOf(req).prevTitle;
  },
  preCreate: <T>(body: T, req: unknown): T => {
    const ctx = ctxOf(req);
    seen.userId = String(ctx.user?._id);
    seen.transport = ctx.transport;
    seen.raw = ctx.raw !== undefined;
    seen.requestId = ctx.requestId;
    seen.hasLog = typeof ctx.log?.info === "function";
    ctx.log?.info("t4-ctx-hook-line");
    return body;
  },
  preUpdate: <T>(body: T, req: unknown): T => {
    ctxOf(req).prevTitle = "a";
    return body;
  },
});

const captureLogs = (): {lines: Array<{message: string; requestId: unknown}>; stop: () => void} => {
  const lines: Array<{message: string; requestId: unknown}> = [];
  const transport = new winston.transports.Stream({
    format: winston.format((info) => {
      lines.push({message: String(info.message), requestId: info.requestId});
      return info;
    })(),
    stream: new Writable({
      write(_chunk, _encoding, callback): void {
        callback();
      },
    }),
  });
  winstonLogger.add(transport);
  return {lines, stop: () => winstonLogger.remove(transport)};
};

const resetSeen = (): void => {
  for (const seen of [appSeen, hookCompatSeen, requestFieldsSeen, responseHandlerSeen] as Record<
    string,
    unknown
  >[]) {
    for (const key of Object.keys(seen)) {
      delete seen[key];
    }
  }
};

const permissive = {
  create: [Permissions.IsAny],
  delete: [Permissions.IsAny],
  list: [Permissions.IsAny],
  read: [Permissions.IsAny],
  update: [Permissions.IsAny],
};

describe("hook context over REST", () => {
  let app: express.Application;
  let agent: ReturnType<typeof supertest>;
  let notAdminId: string;

  beforeEach(async () => {
    resetSeen();
    await setupDb();
    app = getBaseServer();
    app.use(requestContextMiddleware);
    setupAuth(app, UserModel as unknown as AuthUserModel);
    addAuthRoutes(app, UserModel as unknown as AuthUserModel);
    agent = await authAsUser(app, "notAdmin");
    notAdminId = String((await UserModel.findOne({email: "notAdmin@example.com"}))?._id);
  });

  it("gives preCreate the user, transport rest, raw, requestId and a log", async () => {
    const seen: Partial<SeenCtx> = {};
    app.use(
      "/food",
      modelRouter(FoodModel, {
        permissions: permissive,
        preCreate: makeHooks(seen).preCreate as never,
      })
    );
    const res = await agent.post("/food").send({calories: 1, name: "Rest"}).expect(201);
    expect(seen.userId).toBe(notAdminId);
    expect(seen.transport).toBe("rest");
    expect(seen.raw).toBe(true);
    expect(seen.hasLog).toBe(true);
    expect(seen.requestId).toBe(res.headers["x-request-id"]);
  });

  it("stamps ctx.log lines with the request id", async () => {
    const capture = captureLogs();
    try {
      app.use(
        "/food",
        modelRouter(FoodModel, {
          permissions: permissive,
          preCreate: makeHooks({}).preCreate as never,
        })
      );
      const res = await agent.post("/food").send({calories: 1, name: "Log"}).expect(201);
      const line = capture.lines.find((l) => l.message.includes("t4-ctx-hook-line"));
      expect(line).toBeDefined();
      expect(line?.requestId).toBe(res.headers["x-request-id"]);
    } finally {
      capture.stop();
    }
  });

  it("shows a legacy express.Request hook method, path, originalUrl and headers", async () => {
    let expressPath: string | undefined;
    app.use("/widgets", (req, _res, next) => {
      expressPath = req.path;
      next();
    });
    app.use("/widgets", modelRouter(FoodModel, {...legacyOptions, permissions: permissive}));
    await agent.post("/widgets").set("x-a", "1").send({calories: 1, name: "Compat"}).expect(201);
    expect(hookCompatSeen.method).toBe("POST");
    expect(hookCompatSeen.originalUrl).toBe("/widgets");
    // Whatever Express reported for `req.path` before ctx, the hook still sees.
    expect(hookCompatSeen.path).toBe(expressPath);
    expect(hookCompatSeen.get).toBe("1");
  });

  it("falls through to the Express request for members outside HookContext", async () => {
    app.use("/widgets", modelRouter(FoodModel, {...legacyAcceptsOptions, permissions: permissive}));
    await agent.post("/widgets").send({calories: 1, name: "Accepts"}).expect(201);
    expect(hookCompatSeen.accepts).toBe("json");
  });

  it("persists writes to req across hooks, responseHandler and downstream middleware", async () => {
    let afterFinish: unknown;
    let inResponseHandler: unknown;
    app.use("/food", (req, res, next) => {
      res.on("finish", () => {
        afterFinish = (req as unknown as {marker?: unknown}).marker;
      });
      next();
    });
    app.use(
      "/food",
      modelRouter(FoodModel, {
        permissions: permissive,
        preCreate: (body: unknown, req: unknown) => {
          (req as {marker?: string}).marker = "m1";
          return body as never;
        },
        responseHandler: async (value: unknown, _method: unknown, req: unknown) => {
          inResponseHandler = (req as {marker?: unknown}).marker;
          return value as never;
        },
      })
    );
    await agent.post("/food").send({calories: 1, name: "Persist"}).expect(201);
    expect(inResponseHandler).toBe("m1");
    expect(afterFinish).toBe("m1");
  });

  it("records a fallthrough read with the hook name as source", async () => {
    clearRawAccessRecords();
    app.use(
      "/food",
      modelRouter(FoodModel, {
        permissions: permissive,
        preCreate: legacyAcceptsOptions.preCreate as never,
      })
    );
    await agent.post("/food").send({calories: 1, name: "Rec"}).expect(201);
    const records = getRawAccessRecords().filter((record) => record.member === "accepts");
    expect(records.length).toBeGreaterThan(0);
    expect(typeof records[0].source).toBe("string");
    expect((records[0].source as string).length).toBeGreaterThan(0);
  });

  it("runs hooks typed against sessionId, organization and params unedited", async () => {
    app.use("/food", modelRouter(FoodModel, {permissions: permissive, ...augmentedOptions}));
    await agent.post("/food").send({calories: 1, name: "Aug"}).expect(201);
    expect(augmentedSeen.organization).toBeUndefined();
    const food = await FoodModel.create({calories: 1, name: "Before"});
    await agent.patch(`/food/${food._id}`).send({name: "After"}).expect(200);
    expect(augmentedSeen.paramId).toBe(String(food._id));
  });

  it("persists a preUpdate write for postUpdate", async () => {
    const seen: Partial<SeenCtx> = {};
    const hooks = makeHooks(seen);
    app.use(
      "/food",
      modelRouter(FoodModel, {
        permissions: permissive,
        postUpdate: hooks.postUpdate as never,
        preUpdate: hooks.preUpdate as never,
      })
    );
    const food = await FoodModel.create({calories: 1, name: "Before"});
    await agent.patch(`/food/${food._id}`).send({name: "After"}).expect(200);
    expect(seen.prevTitle).toBe("a");
  });

  it("shows hostname, protocol, cookies, ips, header() and url as Express reports them", async () => {
    let expressSeen: Record<string, unknown> = {};
    app.use("/widgets", (req, _res, next) => {
      // Stand in for cookie-parser, which apps mount before their routes.
      (req as unknown as {cookies: Record<string, string>}).cookies = {c: "1"};
      expressSeen = {
        hostname: req.hostname,
        ips: req.ips,
        protocol: req.protocol,
        url: req.url,
      };
      next();
    });
    app.use("/widgets", modelRouter(FoodModel, {...requestFieldsOptions, permissions: permissive}));
    await agent.post("/widgets").set("x-b", "2").send({calories: 1, name: "Fields"}).expect(201);
    expect(requestFieldsSeen.header).toBe("2");
    expect(requestFieldsSeen.cookies).toEqual({c: "1"});
    expect(requestFieldsSeen.hostname).toBe("127.0.0.1");
    expect(requestFieldsSeen.hostname).toBe(expressSeen.hostname as string);
    expect(requestFieldsSeen.protocol).toBe("http");
    expect(requestFieldsSeen.ips).toEqual(expressSeen.ips as string[]);
    expect(requestFieldsSeen.url).toBe(expressSeen.url as string);
  });

  it("exposes app.locals and app.get() through ctx.app", async () => {
    app.locals.t4Marker = "from-locals";
    app.set("t4-setting", "from-settings");
    app.use("/food", modelRouter(FoodModel, {...appOptions, permissions: permissive}));
    await agent.post("/food").send({calories: 1, name: "App"}).expect(201);
    expect(appSeen.localsValue).toBe("from-locals");
    expect(appSeen.getValue).toBe("from-settings");
  });

  it("runs changeUserPassword({app: ctx.app}) with the auth options registered on the app", async () => {
    const synced: string[] = [];
    const authApp = getBaseServer();
    authApp.use(requestContextMiddleware);
    setupAuth(authApp, UserModel as unknown as AuthUserModel);
    addAuthRoutes(authApp, UserModel as unknown as AuthUserModel, {
      syncPasswordResetToBetterAuth: async (_user, password): Promise<void> => {
        synced.push(password);
      },
    });
    authApp.use(
      "/food",
      modelRouter(FoodModel, {...changePasswordOptions, permissions: permissive})
    );
    const authAgent = await authAsUser(authApp, "notAdmin");
    await authAgent.post("/food").send({calories: 1, name: "Pw"}).expect(201);
    expect(synced).toEqual([CHANGED_PASSWORD]);
    const stored = await UserModel.findOne({email: "notAdmin@example.com"});
    expect((stored as unknown as {tokenEpoch?: number})?.tokenEpoch).toBe(1);
    await supertest(authApp)
      .post("/auth/login")
      .send({email: "notAdmin@example.com", password: CHANGED_PASSWORD})
      .expect(200);
  });

  it("gives responseHandler the hooks' ctx: transport rest, requestId, log and hook writes", async () => {
    app.use("/food", modelRouter(FoodModel, {...responseHandlerOptions, permissions: permissive}));
    const res = await agent.post("/food").send({calories: 1, name: "RhRest"}).expect(201);
    expect(responseHandlerSeen.method).toBe("create");
    expect(responseHandlerSeen.transport).toBe("rest");
    expect(responseHandlerSeen.requestId).toBe(res.headers["x-request-id"]);
    expect(responseHandlerSeen.hasLog).toBe(true);
    expect(responseHandlerSeen.marker).toBe("rh-marker");
  });

  it("builds the same ctx for each operation of a bulk request", async () => {
    const seen: Partial<SeenCtx> = {};
    app.use(
      "/food",
      modelRouter(FoodModel, {
        bulk: true,
        permissions: permissive,
        preCreate: makeHooks(seen).preCreate as never,
      })
    );
    const res = await agent
      .post("/food/bulk")
      .send({atomic: false, operations: [{body: {calories: 1, name: "Bulk"}, method: "create"}]})
      .expect(200);
    expect(seen.userId).toBe(notAdminId);
    expect(seen.transport).toBe("rest");
    expect(seen.raw).toBe(true);
    expect(seen.hasLog).toBe(true);
    expect(seen.requestId).toBe(res.headers["x-request-id"]);
  });
});

describe("hook context over MCP", () => {
  const userId = new mongoose.Types.ObjectId();
  const user = {_id: userId, admin: false, id: userId.toString()} as unknown as User;

  const entryFor = (options: MCPRegistryEntry["options"]): MCPRegistryEntry => ({
    config: {methods: ["create"]},
    model: FoodModel as never,
    modelName: "Food",
    options,
  });

  beforeEach(async () => {
    resetSeen();
    await setupDb();
  });

  it("gives preCreate the same user id, transport mcp, no raw, a requestId and a log", async () => {
    const seen: Partial<SeenCtx> = {};
    const entry = entryFor({
      permissions: {...permissive, create: [Permissions.IsAuthenticated]},
      preCreate: makeHooks(seen).preCreate as never,
    });
    const result = await handleCreate(entry, {calories: 1, name: "Mcp"}, user);
    expect(result.isError).toBeFalsy();
    expect(seen.userId).toBe(userId.toString());
    expect(seen.transport).toBe("mcp");
    expect(seen.raw).toBe(false);
    expect(seen.hasLog).toBe(true);
    expect(typeof seen.requestId).toBe("string");
    expect((seen.requestId as string).length).toBeGreaterThan(0);
  });

  it("persists a preUpdate write for postUpdate", async () => {
    const seen: Partial<SeenCtx> = {};
    const hooks = makeHooks(seen);
    const food = await FoodModel.create({calories: 1, name: "Before"});
    const entry: MCPRegistryEntry = {
      ...entryFor({
        permissions: {...permissive, update: [Permissions.IsAuthenticated]},
        postUpdate: hooks.postUpdate as never,
        preUpdate: hooks.preUpdate as never,
      }),
      config: {methods: ["update"]},
    };
    const result = await handleUpdate(entry, {id: String(food._id), name: "After"}, user);
    expect(result.isError).toBeFalsy();
    expect(seen.prevTitle).toBe("a");
  });

  it("gives responseHandler the hooks' ctx: transport mcp, requestId, log and hook writes", async () => {
    const entry = entryFor({
      permissions: {...permissive, create: [Permissions.IsAuthenticated]},
      preCreate: responseHandlerOptions.preCreate as never,
      responseHandler: responseHandlerOptions.responseHandler as never,
    });
    const result = await handleCreate(entry, {calories: 1, name: "RhMcp"}, user);
    expect(result.isError).toBeFalsy();
    expect(responseHandlerSeen.method).toBe("create");
    expect(responseHandlerSeen.transport).toBe("mcp");
    expect(typeof responseHandlerSeen.requestId).toBe("string");
    expect((responseHandlerSeen.requestId as string).length).toBeGreaterThan(0);
    expect(responseHandlerSeen.hasLog).toBe(true);
    expect(responseHandlerSeen.marker).toBe("rh-marker");
  });

  it("answers the HookContext request fields without raw-unavailable", async () => {
    const entry = entryFor({
      permissions: {...permissive, create: [Permissions.IsAuthenticated]},
      ...requestFieldsOptions,
    });
    requestFieldsSeen.header = "sentinel";
    const result = await handleCreate(entry, {calories: 1, name: "McpFields"}, user);
    expect(result.isError).toBeFalsy();
    expect(requestFieldsSeen.header).toBeUndefined();
  });

  it("fails raw-unavailable naming the member when a hook reads req.accepts", async () => {
    const entry = entryFor({
      permissions: {...permissive, create: [Permissions.IsAuthenticated]},
      preCreate: legacyAcceptsOptions.preCreate as never,
    });
    const result = await handleCreate(entry, {calories: 1, name: "McpAccepts"}, user);
    expect(result.isError).toBe(true);
    const cause = getMCPErrorCause(result) as {code?: string; detail?: string; status?: number};
    expect(cause.code).toBe("raw-unavailable");
    expect(cause.status).toBe(500);
    expect(cause.detail).toContain("accepts");
  });
});

describe("hook context from a direct call", () => {
  beforeEach(async () => {
    resetSeen();
    await setupDb();
  });

  it("gives an executor's preCreate the user, transport direct, no raw, a requestId and a log", async () => {
    const seen: Partial<SeenCtx> = {};
    const userDoc = await UserModel.findOne({email: "notAdmin@example.com"});
    await executeCreate({
      body: {calories: 1, name: "Direct"},
      model: FoodModel as never,
      options: {permissions: permissive, preCreate: makeHooks(seen).preCreate as never} as never,
      user: userDoc as unknown as User,
    });
    expect(seen.userId).toBe(String(userDoc?._id));
    expect(seen.transport).toBe("direct");
    expect(seen.raw).toBe(false);
    expect(seen.hasLog).toBe(true);
    expect(typeof seen.requestId).toBe("string");
    expect((seen.requestId as string).length).toBeGreaterThan(0);
  });

  it("fails an executor call raw-unavailable naming the member when a hook reads req.accepts", async () => {
    const userDoc = await UserModel.findOne({email: "notAdmin@example.com"});
    let caught: {code?: string; detail?: string} | undefined;
    try {
      await executeCreate({
        body: {calories: 1, name: "DirectAccepts"},
        model: FoodModel as never,
        options: {permissions: permissive, ...legacyAcceptsOptions} as never,
        user: userDoc as unknown as User,
      });
    } catch (error) {
      caught = error as {code?: string; detail?: string};
    }
    expect(caught?.code).toBe("raw-unavailable");
    expect(caught?.detail).toContain("accepts");
  });

  it("builds ctx with the user, transport direct, no raw and ctx.app", async () => {
    const app = getBaseServer();
    app.locals.t4Marker = "direct-locals";
    const userDoc = await UserModel.findOne({email: "notAdmin@example.com"});
    const ctx = createContext({app, transport: "direct", user: userDoc as object});
    expect(String(ctx.user?._id)).toBe(String(userDoc?._id));
    expect(ctx.transport).toBe("direct");
    expect(ctx.raw).toBeUndefined();
    expect(ctx.app.locals.t4Marker).toBe("direct-locals");
    expect(typeof ctx.requestId).toBe("string");
  });

  it("throws raw-unavailable naming the member for an Express-only read", () => {
    const ctx = createContext({transport: "direct"});
    let caught: {code?: string; detail?: string} | undefined;
    try {
      (ctx as unknown as {accepts: (type: string) => unknown}).accepts("json");
    } catch (error) {
      caught = error as {code?: string; detail?: string};
    }
    expect(caught?.code).toBe("raw-unavailable");
    expect(caught?.detail).toContain("accepts");
  });

  it("runs changeUserPassword({app: ctx.app}) with the app's auth options", async () => {
    const synced: string[] = [];
    const app = getBaseServer();
    setupAuth(app, UserModel as unknown as AuthUserModel);
    addAuthRoutes(app, UserModel as unknown as AuthUserModel, {
      syncPasswordResetToBetterAuth: async (_user, password): Promise<void> => {
        synced.push(password);
      },
    });
    const userDoc = await UserModel.findOne({email: "notAdmin@example.com"});
    const ctx = createContext({app, transport: "direct", user: userDoc as object});
    await changePasswordDirect(ctx, userDoc?._id);
    expect(synced).toEqual([CHANGED_PASSWORD]);
  });
});

interface SyncStuff {
  name: string;
  ownerId: string;
}

const syncStuffSchema = new Schema<SyncStuff>({
  name: {description: "The name of the item", required: true, type: String},
  ownerId: {description: "The user who owns this item", type: String},
});
syncStuffSchema.plugin(isDeletedPlugin);
syncStuffSchema.plugin(createdUpdatedPlugin);
syncStuffSchema.plugin(syncPlugin);
const SyncStuffModel = model<SyncStuff>("CtxSyncStuff", syncStuffSchema);

describe("hook context over sync mutations", () => {
  const owner = {_id: "ctx-owner", admin: false, id: "ctx-owner"} as unknown as User;

  const register = (seen: Partial<SeenCtx>): void => {
    const hooks = makeHooks(seen);
    clearSyncRegistry();
    registerSync({
      config: {scope: {type: "owner"}},
      model: SyncStuffModel,
      options: {
        permissions: {
          ...permissive,
          create: [Permissions.IsAuthenticated],
          delete: [Permissions.IsAuthenticated],
          update: [Permissions.IsAuthenticated],
        },
        postUpdate: hooks.postUpdate as never,
        preCreate: hooks.preCreate as never,
        preUpdate: hooks.preUpdate as never,
      } as never,
      routePath: "/ctxSyncStuff",
    });
  };

  beforeEach(async () => {
    resetSeen();
    await setupDb();
    await Promise.all([
      SyncStuffModel.collection.deleteMany({}),
      SyncCounter.deleteMany({}),
      SyncMutation.deleteMany({}),
    ]);
  });

  it("gives preCreate the same user id, transport sync, no raw, a requestId and a log", async () => {
    const seen: Partial<SeenCtx> = {};
    register(seen);
    const outcome = await applySyncMutation({
      mutation: {
        collection: "ctxSyncStuff",
        data: {name: "sync", ownerId: owner.id},
        mutationId: "t4-sync-create",
        operation: "create",
      },
      user: owner,
    });
    expect(outcome.type).toBe("ack");
    expect(seen.userId).toBe("ctx-owner");
    expect(seen.transport).toBe("sync");
    expect(seen.raw).toBe(false);
    expect(seen.hasLog).toBe(true);
    expect(typeof seen.requestId).toBe("string");
  });

  it("persists a preUpdate write for postUpdate", async () => {
    const seen: Partial<SeenCtx> = {};
    register(seen);
    const doc = await SyncStuffModel.create({name: "before", ownerId: owner.id});
    const outcome = await applySyncMutation({
      mutation: {
        baseVersion: 1,
        collection: "ctxSyncStuff",
        data: {name: "after"},
        id: String(doc._id),
        mutationId: "t4-sync-update",
        operation: "update",
      },
      user: owner,
    });
    expect(outcome.type).toBe("ack");
    expect(seen.prevTitle).toBe("a");
  });
});

describe("raw access records", () => {
  it("keeps one record however many requests read the same member", () => {
    clearRawAccessRecords();
    for (let i = 0; i < 50; i++) {
      const ctx = createContext({
        req: {app: {}, get: () => undefined, headers: {}, res: {}},
        source: "hook",
      } as never);
      void (ctx as unknown as {baseUrl: string}).baseUrl;
    }
    expect(getRawAccessRecords().filter((r) => r.member === "baseUrl")).toHaveLength(1);
  });
});
