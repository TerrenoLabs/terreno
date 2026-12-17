import {describe, expect, it} from "bun:test";
import express from "express";
import supertest from "supertest";
import {lazyRequire} from "../lazyRequire";
import {Permissions} from "../permissions";
import {defineRoutes} from "./defineRoutes";
import {mountRouter, mountRoutes, mountRouteTable} from "./mountRoutes";

const table = defineRoutes("/things", {
  "GET /:id": {
    allowAnonymous: true,
    handler: ({params}) => ({id: params.id, kind: "param"}),
    permissions: [Permissions.IsAny],
  },
  "GET /all": {
    allowAnonymous: true,
    handler: () => ({kind: "literal"}),
    permissions: [Permissions.IsAny],
  },
});

const buildApp = (): express.Application => {
  const app = express();
  app.use(express.json());
  return app;
};

describe("mountRouteTable", () => {
  it("mounts literal paths before param paths and honors isPublic and docs", async () => {
    const app = buildApp();
    const docs = express.Router();
    const seen: string[] = [];
    mountRouteTable(app, table, {
      docs: {
        "GET /things/all": (_req, _res, next) => {
          seen.push("doc");
          next();
        },
      },
      isPublic: () => true,
    });
    void docs;
    expect((await supertest(app).get("/things/all")).body).toEqual({data: {kind: "literal"}});
    expect((await supertest(app).get("/things/abc")).body.data.id).toBe("abc");
    expect(seen).toEqual(["doc"]);
  });
});

describe("mountRouter", () => {
  it("mounts handlers at a path", async () => {
    const app = buildApp();
    mountRouter(app, "/plain", (_req, res) => {
      res.json({ok: true});
    });
    expect((await supertest(app).get("/plain")).body).toEqual({ok: true});
  });
});

describe("mountRoutes", () => {
  it("runs per-route middleware and the handler without authentication", async () => {
    const app = buildApp();
    const hits: string[] = [];
    mountRoutes(app, table, {
      authenticate: false,
      middleware: (route) => [
        (_req, _res, next) => {
          hits.push(route.path);
          next();
        },
      ],
    });
    const res = await supertest(app).get("/things/abc");
    expect(res.status).toBe(200);
    expect(hits).toContain("/things/:id");
  });
});

describe("lazyRequire", () => {
  it("loads a package, a relative module, and returns undefined for a missing one", () => {
    expect(lazyRequire<{join: unknown}>("node:path")?.join).toBeDefined();
    expect(
      lazyRequire<{lazyRequire: unknown}>("../lazyRequire", () => __dirname)?.lazyRequire
    ).toBeDefined();
    expect(lazyRequire("./does-not-exist", () => __dirname)).toBeUndefined();
    expect(
      lazyRequire("./x", () => {
        throw new Error("no dirname");
      })
    ).toBeUndefined();
  });
});
