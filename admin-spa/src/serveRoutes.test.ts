import {afterAll, beforeAll, describe, expect, it} from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {toFetch} from "@terreno/api";
import express from "express";
import request from "supertest";
import {AdminSpaServeApp} from "./serve";
import {removeStubSsrBuild, writeStubSsrBuild} from "./testing/ssrStubBuild";

// Behaviour the admin SPA's fetch-core routes keep from the Express static and gate mounts.

const ORIGIN = "http://localhost";
const SECRET_CONTENT = "DOTFILE-SECRET";
let distDir: string;

beforeAll(() => {
  distDir = writeStubSsrBuild();
  fs.writeFileSync(path.join(distDir, "client", "assets", ".env"), SECRET_CONTENT);
});

afterAll(() => {
  removeStubSsrBuild(distDir);
});

const makeExpressApp = (): express.Application => {
  const app = express();
  new AdminSpaServeApp({distDir}).register(app);
  app.use((_req, res) => res.status(404).send("not found"));
  return app;
};

describe("AdminSpaServeApp asset routes", () => {
  it("does not serve a dotfile from an asset directory over Express", async () => {
    const res = await request(makeExpressApp()).get("/console/assets/.env");
    expect(res.status).toBe(404);
    expect(res.text).not.toContain(SECRET_CONTENT);
  });

  it("does not serve a dotfile from an asset directory over toFetch", async () => {
    const serve = toFetch(new AdminSpaServeApp({distDir}).fetchRoutes());
    const res = await serve(new Request(`${ORIGIN}/console/assets/.env`));
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain(SECRET_CONTENT);
  });
});

describe("AdminSpaServeApp with a stale token under Express", () => {
  // A well-formed JWT whose signature does not verify, as an expired session would send.
  const staleBearer = "Bearer eyJhbGciOiJIUzI1NiJ9.eyJpZCI6IngifQ.c2lnbmF0dXJl";
  let originalSecret: string | undefined;

  beforeAll(() => {
    originalSecret = process.env.TOKEN_SECRET;
    process.env.TOKEN_SECRET = "admin-spa-routes-test-secret";
  });

  afterAll(() => {
    if (originalSecret === undefined) {
      delete process.env.TOKEN_SECRET;
      return;
    }
    process.env.TOKEN_SECRET = originalSecret;
  });

  it("still renders the login page, since only req.user says who is signed in", async () => {
    const res = await request(makeExpressApp())
      .get("/console/login")
      .set("authorization", staleBearer);
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("text/html");
  });

  it("still serves app-config.json", async () => {
    const res = await request(makeExpressApp())
      .get("/console/app-config.json")
      .set("authorization", staleBearer);
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
  });
});
