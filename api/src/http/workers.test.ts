import {afterAll, beforeAll, describe, expect, it} from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {TerrenoApp} from "../terrenoApp";
import {setupDb, UserModel} from "../tests";
import {toFetch} from "./toFetch";

const WORKER_ENTRY = path.join(__dirname, "fixtures", "workerApp.fixture.ts");

describe("TerrenoApp.fetch", () => {
  beforeAll(async () => {
    await setupDb();
  });

  it("is a (Request) => Response handler that serves the whole app", async () => {
    const app = new TerrenoApp({legacyAuth: false, rateLimit: false, userModel: UserModel});
    expect(typeof app.fetch).toBe("function");
    const res = await app.fetch(new Request("http://localhost/openapi.json"));
    expect(res.status).toBe(200);
    const doc = (await res.json()) as {openapi?: string};
    expect(doc.openapi).toBeDefined();
  });

  it("answers the same as toFetch(app)", async () => {
    const app = new TerrenoApp({legacyAuth: false, rateLimit: false, userModel: UserModel});
    const viaProperty = await app.fetch(new Request("http://localhost/nope"));
    const viaAdapter = await toFetch(app)(new Request("http://localhost/nope"));
    expect(viaProperty.status).toBe(viaAdapter.status);
  });

  it("works as export default {fetch} on Bun.serve", async () => {
    const app = new TerrenoApp({legacyAuth: false, rateLimit: false, userModel: UserModel});
    const server = Bun.serve({fetch: app.fetch, port: 0});
    try {
      const res = await fetch(`http://localhost:${server.port}/openapi.json`);
      expect(res.status).toBe(200);
    } finally {
      await server.stop(true);
    }
  });
});

describe("workerd", () => {
  let mf: {
    dispatchFetch: (url: string, init?: RequestInit) => Promise<Response>;
    dispose: () => Promise<void>;
  };
  let dir: string;

  beforeAll(async () => {
    const {Miniflare} = await import("miniflare");
    const base = process.env.TERRENO_TEST_TMP ?? os.tmpdir();
    fs.mkdirSync(base, {recursive: true});
    dir = fs.mkdtempSync(path.join(base, "workers-"));
    const built = await Bun.build({
      define: {"import.meta.url": JSON.stringify("file:///worker.js")},
      entrypoints: [WORKER_ENTRY],
      format: "esm",
      outdir: dir,
      target: "node",
    });
    expect(built.success).toBe(true);
    mf = new Miniflare({
      compatibilityDate: "2025-09-15",
      compatibilityFlags: ["nodejs_compat"],
      modules: true,
      modulesRoot: dir,
      scriptPath: path.join(dir, "workerApp.fixture.js"),
    }) as unknown as typeof mf;
  }, 60000);

  afterAll(async () => {
    await mf?.dispose();
    if (dir) {
      fs.rmSync(dir, {force: true, recursive: true});
    }
  });

  it("serves GET /ping as 200 {data: 'pong'}", async () => {
    const res = await mf.dispatchFetch("http://localhost/ping");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {data: string};
    expect(body.data).toBe("pong");
  });

  it("rejects an invalid zod body with 400 validation-failed", async () => {
    const res = await mf.dispatchFetch("http://localhost/echo", {
      body: JSON.stringify({count: "not a number"}),
      headers: {"content-type": "application/json"},
      method: "POST",
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as {code?: string};
    expect(body.code).toMatch(/validation-failed$/);
  });

  it("accepts a valid body", async () => {
    const res = await mf.dispatchFetch("http://localhost/echo", {
      body: JSON.stringify({count: 3}),
      headers: {"content-type": "application/json"},
      method: "POST",
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({data: {count: 3}});
  });
});
