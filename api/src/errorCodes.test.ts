import {beforeEach, describe, expect, it} from "bun:test";
import type express from "express";
import supertest from "supertest";
import type TestAgent from "supertest/lib/agent";

import {modelRouter} from "./api";
import {type UserModel as AuthUserModel, addAuthRoutes, setupAuth} from "./auth";
import {apiUnauthorizedMiddleware} from "./errors";
import {Permissions} from "./permissions";
import {authAsUser, type Food, FoodModel, getBaseServer, setupDb, UserModel} from "./tests";

type TestUser = Awaited<ReturnType<typeof setupDb>>[number];

describe("framework throw sites carry catalog codes", () => {
  let app: express.Application;
  let admin: TestUser;
  let notAdmin: TestUser;
  let agent: TestAgent;
  let mine: Food;
  let theirs: Food;

  beforeEach(async () => {
    [admin, notAdmin] = await setupDb();
    mine = (await FoodModel.create({calories: 1, name: "Mine", ownerId: notAdmin._id})) as Food;
    theirs = (await FoodModel.create({calories: 2, name: "Theirs", ownerId: admin._id})) as Food;
    app = getBaseServer();
    setupAuth(app, UserModel as unknown as AuthUserModel);
    addAuthRoutes(app, UserModel as unknown as AuthUserModel);
    app.use(
      "/food",
      modelRouter(FoodModel, {
        permissions: {
          create: [Permissions.IsAuthenticated],
          delete: [],
          list: [Permissions.IsAuthenticated],
          read: [Permissions.IsAuthenticated],
          update: [Permissions.IsOwner],
        },
        queryFields: ["name"],
        sortFields: ["calories"],
      })
    );
    app.use(
      "/admin-food",
      modelRouter(FoodModel, {
        permissions: {
          create: [Permissions.IsAdmin],
          delete: [Permissions.IsAdmin],
          list: [Permissions.IsAdmin],
          read: [Permissions.IsAdmin],
          update: [Permissions.IsAdmin],
        },
      })
    );
    app.use(
      "/custom-food",
      modelRouter(FoodModel, {
        permissions: {
          create: [Permissions.IsAuthenticated],
          delete: [],
          list: [Permissions.IsAuthenticated],
          read: [Permissions.IsAuthenticated, (_method, _user, obj?: Food) => !obj],
          update: [],
        },
      })
    );
    app.use(apiUnauthorizedMiddleware);
    agent = await authAsUser(app, "notAdmin");
  });

  it("unknown query field → 400 query-param-not-allowed with a queryFields hint", async () => {
    const res = await agent.get("/food?foo=1").expect(400);
    expect(res.body.code).toBe("query-param-not-allowed");
    expect(res.body.meta.hint).toContain("queryFields");
    expect(res.body.links.about).toEndWith("#query-param-not-allowed");
  });

  it("PATCH another user's document → 403 permission-denied-owner", async () => {
    const res = await agent.patch(`/food/${theirs._id}`).send({name: "x"}).expect(403);
    expect(res.body.code).toBe("permission-denied-owner");
    expect(res.body.meta.hint).toContain("Permissions.IsOwner");
    expect(res.body.meta.hint).toContain("ownerId");
    expect(res.body.links.about).toEndWith("#permission-denied-owner");
  });

  it("non-owner object permission denies → 403 permission-denied with a hint", async () => {
    const res = await agent.get(`/custom-food/${mine._id}`).expect(403);
    expect(res.body.code).toBe("permission-denied");
    expect(res.body.meta.hint).toEqual(expect.any(String));
    expect(res.body.links.about).toEndWith("#permission-denied");
  });

  it("method whose permission list rejects the user → 405 method-not-permitted", async () => {
    const res = await agent.get("/admin-food").expect(405);
    expect(res.body.code).toBe("method-not-permitted");
    expect(res.body.meta.hint).toEqual(expect.any(String));
    expect(res.body.links.about).toEndWith("#method-not-permitted");
  });

  it("DELETE with an empty permission list → 405 method-disabled", async () => {
    const res = await agent.delete(`/food/${mine._id}`).expect(405);
    expect(res.body.code).toBe("method-disabled");
    expect(res.body.meta.hint).toEqual(expect.any(String));
  });

  it("no token → 401 unauthenticated", async () => {
    const res = await supertest(app).get("/food").expect(401);
    expect(res.body.code).toBe("unauthenticated");
    expect(res.body.links.about).toEndWith("#unauthenticated");
  });

  it("missing id → 404 document-not-found", async () => {
    const res = await agent.get("/food/507f1f77bcf86cd799439011").expect(404);
    expect(res.body.code).toBe("document-not-found");
    expect(res.body.links.about).toEndWith("#document-not-found");
  });

  it("disallowed sort → 400 sort-field-not-allowed with a hint", async () => {
    const res = await agent.get("/food?sort=hidden").expect(400);
    expect(res.body.code).toBe("sort-field-not-allowed");
    expect(res.body.meta.hint).toEqual(expect.any(String));
  });

  it("schema validation failure on create → 400 validation-failed", async () => {
    const res = await agent.post("/food").send({calories: "not a number", name: "x"}).expect(400);
    expect(res.body.code).toBe("validation-failed");
    expect(res.body.links.about).toEndWith("#validation-failed");
  });

  it("an existing code keeps its spelling (invalid-cursor)", async () => {
    const res = await agent
      .get("/food?pagination=cursor&sort=calories&after=not-base64")
      .expect(400);
    expect(res.body.code).toBe("invalid-cursor");
    expect(res.body.links.about).toEndWith("#invalid-cursor");
  });
});
