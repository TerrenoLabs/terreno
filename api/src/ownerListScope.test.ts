import {afterEach, beforeEach, describe, expect, it, spyOn} from "bun:test";
import {createServer, type Server as HttpServer} from "node:http";
import type {AddressInfo} from "node:net";
import type express from "express";
import mongoose, {type Model, model, Schema} from "mongoose";
import {io as connectSocket, type Socket} from "socket.io-client";
import supertest from "supertest";
import type TestAgent from "supertest/lib/agent";

import {type ModelRouterOptions, modelRouter} from "./api";
import {type UserModel as AuthUserModel, addAuthRoutes, generateTokens, setupAuth} from "./auth";
import {apiErrorMiddleware, apiUnauthorizedMiddleware} from "./errors";
import {logger} from "./logger";
import {OwnerQueryFilter, Permissions} from "./permissions";
import {createdUpdatedPlugin, type IsDeleted, isDeletedPlugin} from "./plugins";
import {RealtimeApp} from "./realtime/realtimeApp";
import {clearSyncRegistry} from "./sync/registry";
import {SyncApp} from "./sync/syncApp";
import {syncPlugin} from "./sync/syncSeqPlugin";
import {
  authAsUser,
  type Food,
  FoodModel,
  getBaseServer,
  RequiredModel,
  setupDb,
  UserModel,
} from "./tests";

interface OwnedBanner extends IsDeleted {
  name: string;
  ownerId: mongoose.Types.ObjectId;
}

const ownedBannerSchema = new Schema<OwnedBanner>({
  name: {description: "The banner name", required: true, type: String},
  ownerId: {description: "The user who owns this banner", type: Schema.Types.ObjectId},
});
ownedBannerSchema.plugin(isDeletedPlugin);
ownedBannerSchema.plugin(createdUpdatedPlugin);
ownedBannerSchema.plugin(syncPlugin);
const OwnedBannerModel = model<OwnedBanner>("OwnerScopeBanner", ownedBannerSchema);

const ownerPermissions = {
  create: [Permissions.IsAuthenticated],
  delete: [Permissions.IsOwner],
  list: [Permissions.IsOwner],
  read: [Permissions.IsOwner],
  update: [Permissions.IsOwner],
};

const callsContaining = (spy: {mock: {calls: unknown[][]}}, text: string): unknown[][] => {
  return spy.mock.calls.filter((call) => String(call[0]).includes(text));
};

describe("owner-scoped list", () => {
  let notAdminId: mongoose.Types.ObjectId;
  let adminId: mongoose.Types.ObjectId;

  const buildApp = (register: (app: express.Application) => void): express.Application => {
    const app = getBaseServer();
    setupAuth(app, UserModel as unknown as AuthUserModel);
    addAuthRoutes(app, UserModel as unknown as AuthUserModel);
    register(app);
    app.use(apiUnauthorizedMiddleware);
    app.use(apiErrorMiddleware);
    return app;
  };

  const mountFood = (
    app: express.Application,
    options: Partial<ModelRouterOptions<Food>> = {}
  ): void => {
    app.use(
      "/food",
      modelRouter(FoodModel, {
        permissions: ownerPermissions,
        queryFields: ["_id", "ownerId", "name"],
        ...options,
      } as ModelRouterOptions<Food>)
    );
  };

  beforeEach(async () => {
    const [admin, notAdmin] = await setupDb();
    adminId = admin._id as mongoose.Types.ObjectId;
    notAdminId = notAdmin._id as mongoose.Types.ObjectId;
    await FoodModel.deleteMany({});
    await OwnedBannerModel.collection.deleteMany({});
    // 2 rows owned by A (notAdmin), 3 owned by B (admin id used as the "other" owner)
    await FoodModel.insertMany(
      [notAdminId, notAdminId, adminId, adminId, adminId].map((ownerId, index) => ({
        calories: index,
        hidden: false,
        name: `food-${index}`,
        ownerId,
      }))
    );
  }, 30000);

  it("scopes a list to the caller when list uses IsOwner with no filter", async () => {
    const app = buildApp((a) => mountFood(a));
    const agent = await authAsUser(app, "notAdmin");
    const res = await agent.get("/food").expect(200);
    expect(res.body.data).toHaveLength(2);
    expect(res.body.total).toBe(2);
    for (const row of res.body.data) {
      expect(String(row.ownerId)).toBe(String(notAdminId));
    }
  });

  it("ignores an ownerId query param that targets another user", async () => {
    const app = buildApp((a) => mountFood(a));
    const agent = await authAsUser(app, "notAdmin");
    const res = await agent.get(`/food?ownerId=${adminId}`).expect(200);
    expect(res.body.data).toHaveLength(2);
    for (const row of res.body.data) {
      expect(String(row.ownerId)).toBe(String(notAdminId));
    }
  });

  it("lets an admin list every owner's rows", async () => {
    const app = buildApp((a) => mountFood(a));
    const agent = await authAsUser(app, "admin");
    const res = await agent.get("/food").expect(200);
    expect(res.body.data).toHaveLength(5);
  });

  it("refuses an anonymous caller even with allowAnonymous", async () => {
    // Permissions.IsOwner never grants an anonymous user, so the list filter is never reached.
    const app = buildApp((a) => mountFood(a, {allowAnonymous: true}));
    const res = await supertest(app).get("/food");
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.body.data).toBeUndefined();
  });

  it("returns 401 with no token when anonymous access is off", async () => {
    const app = buildApp((a) => mountFood(a));
    await supertest(app).get("/food").expect(401);
  });

  it("restores every row with ownerScopedList: false", async () => {
    const app = buildApp((a) => mountFood(a, {ownerScopedList: false}));
    const agent = await authAsUser(app, "notAdmin");
    const res = await agent.get("/food").expect(200);
    expect(res.body.data).toHaveLength(5);
  });

  it("keeps an explicit queryFilter and does not log the scoping line", async () => {
    const infoSpy = spyOn(logger, "info");
    const app = buildApp((a) => mountFood(a, {queryFilter: () => ({})}));
    const agent = await authAsUser(app, "notAdmin");
    const res = await agent.get("/food").expect(200);
    expect(res.body.data).toHaveLength(5);
    expect(callsContaining(infoSpy, "ownerScopedList")).toHaveLength(0);
    infoSpy.mockRestore();
  });

  it("logs one info line naming the model and the opt-out when it scopes", async () => {
    const infoSpy = spyOn(logger, "info");
    buildApp((a) => mountFood(a));
    const calls = callsContaining(infoSpy, "ownerScopedList");
    expect(calls).toHaveLength(1);
    expect(String(calls[0][0])).toContain("Food");
    infoSpy.mockRestore();
  });

  it("leaves IsOwnerOrReadOnly lists unscoped", async () => {
    const app = buildApp((a) =>
      mountFood(a, {permissions: {...ownerPermissions, list: [Permissions.IsOwnerOrReadOnly]}})
    );
    const agent = await authAsUser(app, "notAdmin");
    const res = await agent.get("/food").expect(200);
    expect(res.body.data).toHaveLength(5);
  });

  it("warns, but does not scope, when list is open and read uses IsOwner", async () => {
    const warnSpy = spyOn(logger, "warn");
    const app = buildApp((a) =>
      mountFood(a, {permissions: {...ownerPermissions, list: [Permissions.IsAuthenticated]}})
    );
    const calls = callsContaining(warnSpy, "queryFilter");
    expect(calls).toHaveLength(1);
    expect(String(calls[0][0])).toContain("Food");
    const agent = await authAsUser(app, "notAdmin");
    const res = await agent.get("/food").expect(200);
    expect(res.body.data).toHaveLength(5);
    warnSpy.mockRestore();
  });

  it("does not warn when the open list has an OwnerQueryFilter", async () => {
    const warnSpy = spyOn(logger, "warn");
    buildApp((a) =>
      mountFood(a, {
        permissions: {...ownerPermissions, list: [Permissions.IsAuthenticated]},
        queryFilter: OwnerQueryFilter,
      })
    );
    expect(callsContaining(warnSpy, "queryFilter")).toHaveLength(0);
    warnSpy.mockRestore();
  });

  it("warns once and leaves the list unscoped when the model has no ownerId path", async () => {
    const warnSpy = spyOn(logger, "warn");
    await RequiredModel.deleteMany({});
    await RequiredModel.create({name: "one"});
    await RequiredModel.create({name: "two"});
    const app = buildApp((a) => {
      a.use(
        "/required",
        modelRouter(
          RequiredModel as unknown as Model<unknown>,
          {
            permissions: ownerPermissions,
          } as ModelRouterOptions<unknown>
        )
      );
    });
    const calls = callsContaining(warnSpy, "ownerId");
    expect(calls).toHaveLength(1);
    expect(String(calls[0][0])).toContain("Required");
    const agent: TestAgent = await authAsUser(app, "notAdmin");
    const res = await agent.get("/required").expect(200);
    expect(res.body.data).toHaveLength(2);
    warnSpy.mockRestore();
  });

  describe("sync snapshot", () => {
    it("serves a broadcast-scoped IsOwner router only the caller's rows", async () => {
      clearSyncRegistry();
      await OwnedBannerModel.create({name: "mine", ownerId: notAdminId});
      await OwnedBannerModel.create({name: "theirs", ownerId: adminId});
      const app = buildApp((a) => {
        const registration = modelRouter(
          "/ownerScopeBanners",
          OwnedBannerModel as unknown as Model<unknown>,
          {
            permissions: ownerPermissions,
            sync: {scope: {type: "broadcast"}},
          } as ModelRouterOptions<unknown>
        );
        a.use(registration.path, registration.router);
        new SyncApp().register(a);
      });
      const agent = await authAsUser(app, "notAdmin");
      const res = await agent
        .get(`/sync/snapshot?stream=${encodeURIComponent("ownerScopeBanners|all")}`)
        .expect(200);
      expect(res.body.entities).toHaveLength(1);
      expect(res.body.entities[0].data.name).toBe("mine");
    });
  });
  describe("live sync delta", () => {
    let httpServer: HttpServer | undefined;
    let realtimeApp: RealtimeApp | undefined;
    let socket: Socket | undefined;

    afterEach(async () => {
      socket?.disconnect();
      realtimeApp?.getIo()?.disconnectSockets(true);
      httpServer?.closeAllConnections?.();
      await realtimeApp?.close();
      realtimeApp = undefined;
      socket = undefined;
      httpServer = undefined;
    });

    const hasReplicaSet = async (): Promise<boolean> => {
      try {
        const status = await mongoose.connection.db?.admin().command({replSetGetStatus: 1});
        return Boolean(status?.ok);
      } catch {
        return false;
      }
    };

    // Finding to record for sync-and-query-performance if this fails: a broadcast-scoped
    // router fans every document out to every subscriber, so the gap would exist for an
    // explicit queryFilter too.
    it("does not deliver B's document change to A's socket on a broadcast-scoped IsOwner router", async () => {
      if (!(await hasReplicaSet())) {
        // Change streams need a replica set; without one no delta can be observed.
        return;
      }
      clearSyncRegistry();
      const app = buildApp((a) => {
        const registration = modelRouter(
          "/ownerScopeBanners",
          OwnedBannerModel as unknown as Model<unknown>,
          {
            permissions: ownerPermissions,
            sync: {scope: {type: "broadcast"}},
          } as ModelRouterOptions<unknown>
        );
        a.use(registration.path, registration.router);
        new SyncApp().register(a);
      });
      realtimeApp = new RealtimeApp({});
      realtimeApp.register(app);
      httpServer = createServer(app);
      await new Promise<void>((resolve) => {
        httpServer?.listen(0, () => resolve());
      });
      const {port} = httpServer.address() as AddressInfo;
      realtimeApp.onServerCreated(httpServer);
      await new Promise((resolve) => setTimeout(resolve, 300));

      const userA = await UserModel.findById(notAdminId);
      const tokens = await generateTokens(userA as never);
      socket = connectSocket(`http://127.0.0.1:${port}`, {
        auth: {token: `Bearer ${tokens.token}`},
        transports: ["websocket"],
      });
      const deltas: Array<{data?: {name?: string}; payload?: {name?: string}}> = [];
      socket.on("sync:delta", (payload: (typeof deltas)[number]) => {
        deltas.push(payload);
      });
      await new Promise<void>((resolve, reject) => {
        socket?.once("connect", () => resolve());
        socket?.once("connect_error", reject);
      });
      const subscribed = new Promise<void>((resolve) => {
        socket?.once("sync:subscribed", () => resolve());
      });
      socket.emit("sync:subscribe", {collections: ["ownerScopeBanners"]});
      await subscribed;

      // Positive control first: A's own change must arrive, proving the stream is live.
      await OwnedBannerModel.create({name: "a-control", ownerId: notAdminId});
      const start = Date.now();
      while (Date.now() - start < 8000 && !JSON.stringify(deltas).includes("a-control")) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(JSON.stringify(deltas)).toContain("a-control");

      await OwnedBannerModel.create({name: "b-secret", ownerId: adminId});
      await new Promise((resolve) => setTimeout(resolve, 1500));
      expect(JSON.stringify(deltas)).not.toContain("b-secret");
    }, 30000);
  });
});
