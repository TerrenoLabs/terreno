import {beforeAll, beforeEach, describe, expect, it} from "bun:test";
import express from "express";
import mongoose from "mongoose";
import supertest from "supertest";
import {modelRouter} from "../api";
import {generateTokens} from "../auth";
import {Permissions} from "../permissions";
import {createAccess} from "../rbac/access";
import {terrenoStatements} from "../rbac/statements";
import {TerrenoApp} from "../terrenoApp";
import {FoodModel, setupDb, UserModel} from "../tests";
import {defineRoutes} from "./defineRoutes";
import {toExpress} from "./toExpress";
import {toFetch} from "./toFetch";

describe("whole-app fetch with inherited access control", () => {
  let adminToken: string;
  let app: TerrenoApp;
  let access: ReturnType<typeof createAccess>;
  let hasLocals = false as boolean | undefined;
  const router = modelRouter("/foods", FoodModel, {
    access: {resource: "food"},
    collectionActions: {
      probe: {
        handler: ({app: actionApp}) => {
          hasLocals = Boolean(actionApp.locals.terrenoAuthOptions);
          return {ok: true};
        },
        method: "POST",
        permissions: [Permissions.IsAuthenticated],
      },
    },
    permissions: {
      create: [Permissions.IsAuthenticated],
      delete: [Permissions.IsAuthenticated],
      list: [Permissions.IsAuthenticated],
      read: [Permissions.IsAuthenticated],
      update: [Permissions.IsAuthenticated],
    },
  });

  beforeAll(async () => {
    await setupDb();
    access = createAccess({
      connection: mongoose.connection,
      defaultRoles: [
        {
          displayName: "Cook",
          name: "cook",
          permissions: {food: ["create", "read", "update", "delete", "list"]},
        },
      ],
      statements: {...terrenoStatements, food: ["create", "read", "update", "delete", "list"]},
    });
    app = new TerrenoApp({
      accessControl: access,
      rateLimit: false,
      skipListen: true,
      userModel: UserModel as never,
    }).register(router);
    // Building configures JWT auth, so the token is signed with the app's issuer.
    app.build();
  });

  // The test preload resets the token env before each test, so sign the token per test.
  beforeEach(async () => {
    const [admin] = await setupDb();
    await access.roles.seedDefaults();
    await UserModel.updateOne({_id: admin._id}, {$set: {roles: ["cook"]}});
    adminToken = (await generateTokens(admin)).token as string;
  });

  const call = (path: string, method = "GET"): Promise<Response> =>
    app.fetch(
      new Request(`http://localhost${path}`, {
        headers: {Authorization: `Bearer ${adminToken}`},
        method,
      })
    );

  it("serves CRUD for a router that waits for the app's accessControl", async () => {
    const res = await call("/foods");
    expect(res.status).toBe(200);
  });

  it("gives a fetch action the real app, with its auth options", async () => {
    const res = await call("/foods/probe", "POST");
    expect(res.status).toBe(200);
    expect(hasLocals).toBe(true);
  });

  it("gives a direct action the real app after the app is built", async () => {
    hasLocals = undefined as boolean | undefined;
    await router.actions.probe({user: {admin: true, id: "x"} as never});
    expect(hasLocals as boolean | undefined).toBe(true);
  });
});

describe("route handler context fields", () => {
  const seen: Record<string, unknown> = {};
  const table = defineRoutes("/ctx", {
    "GET /probe": {
      allowAnonymous: true,
      handler: (ctx) => {
        seen[ctx.transport] = {
          app: typeof ctx.app.get,
          get: ctx.get("X-Custom"),
          hasLog: typeof ctx.log.info,
          hasRequest: ctx.request instanceof Request,
          ip: ctx.ip,
          requestId: ctx.requestId,
          transport: ctx.transport,
        };
        return {ok: true};
      },
      permissions: [Permissions.IsAny],
    },
  });

  it("gives a fetch route the app, header reader, logger, request, id and transport", async () => {
    const res = await toFetch(table, {rateLimit: false})(
      new Request("http://localhost/ctx/probe", {
        headers: {"x-custom": "yes", "x-request-id": "req-123"},
      })
    );
    expect(res.status).toBe(200);
    expect(seen.fetch).toMatchObject({
      app: "function",
      get: "yes",
      hasLog: "function",
      hasRequest: true,
      requestId: "req-123",
      transport: "fetch",
    });
  });

  it("gives the same fields to a route mounted on Express, with the socket ip", async () => {
    const app = express();
    app.use(toExpress(table));
    const res = await supertest(app).get("/ctx/probe").set("X-Custom", "yes");
    expect(res.status).toBe(200);
    expect(seen.rest).toMatchObject({
      app: "function",
      get: "yes",
      hasLog: "function",
      hasRequest: true,
      transport: "rest",
    });
    expect((seen.rest as {ip?: string}).ip).toBeTruthy();
    expect((seen.rest as {requestId?: string}).requestId).toBeTruthy();
  });
});
