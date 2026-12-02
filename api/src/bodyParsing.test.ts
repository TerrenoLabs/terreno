import {afterEach, beforeEach, describe, expect, it, spyOn} from "bun:test";
import type express from "express";
import supertest from "supertest";

import type {UserModel as UserModelType} from "./auth";
import {logger} from "./logger";
import {TerrenoApp, type TerrenoAppOptions} from "./terrenoApp";
import {UserModel} from "./tests";

const typedUserModel = UserModel as unknown as UserModelType;
const STRONG = "k9Xv2mQ7pLz4Rt8WbN3cY6hJ1sD5fG0aE2uI7oP9";
const KB = 1024;
const MB = 1024 * 1024;

type BodyParserOption = {
  jsonLimit?: string | number;
  routeJsonLimits?: Record<string, string | number>;
};

// A JSON body whose serialized size is just over `bytes`.
const jsonBodyOfSize = (bytes: number): string => JSON.stringify({blob: "a".repeat(bytes)});

const echoPlugin = {
  register: (app: express.Application): void => {
    app.post(/^\/(echo|uploads)(\/.*)?$/, (req, res) => {
      res.json({ok: true, size: JSON.stringify(req.body ?? {}).length});
    });
  },
};

const buildApp = (
  secureDefaults: "warn" | "enforce",
  bodyParser?: BodyParserOption
): express.Application => {
  const options = {
    bodyParser,
    secureDefaults,
    skipListen: true,
    userModel: typedUserModel,
  } as TerrenoAppOptions;
  return new TerrenoApp(options).register(echoPlugin).build() as express.Application;
};

const post = (app: express.Application, path: string, bytes: number): supertest.Test =>
  supertest(app).post(path).set("Content-Type", "application/json").send(jsonBodyOfSize(bytes));

const jsonLimitWarnings = (warn: {mock: {calls: unknown[][]}}): string[] =>
  warn.mock.calls.map((call) => JSON.stringify(call)).filter((line) => line.includes("json-limit"));

describe("JSON body size limit", () => {
  const originalEnv = process.env;
  let warn: ReturnType<typeof spyOn>;

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      REFRESH_TOKEN_SECRET: STRONG,
      SESSION_SECRET: STRONG,
      TOKEN_EXPIRES_IN: "1h",
      TOKEN_ISSUER: "test-issuer",
      TOKEN_SECRET: STRONG,
    };
    delete process.env.TERRENO_SECURE_DEFAULTS;
    warn = spyOn(logger, "warn").mockImplementation(() => logger);
  });

  afterEach(() => {
    warn.mockRestore();
    process.env = originalEnv;
  });

  it("enforce rejects a 2 MB body with 413 by default", async () => {
    const res = await post(buildApp("enforce"), "/echo", 2 * MB);
    expect(res.status).toBe(413);
  });

  it("enforce accepts a 500 KB body", async () => {
    const res = await post(buildApp("enforce"), "/echo", 500 * KB);
    expect(res.status).toBe(200);
  });

  it("warn accepts a 2 MB body and reports json-limit once for /echo", async () => {
    const app = buildApp("warn");
    const first = await post(app, "/echo", 2 * MB);
    expect(first.status).toBe(200);
    const afterFirst = jsonLimitWarnings(warn);
    expect(afterFirst).toHaveLength(1);
    expect(afterFirst[0]).toContain("/echo");

    const second = await post(app, "/echo", 2 * MB);
    expect(second.status).toBe(200);
    expect(jsonLimitWarnings(warn)).toHaveLength(1);
  });

  it("warn does not report a 500 KB body", async () => {
    const res = await post(buildApp("warn"), "/echo", 500 * KB);
    expect(res.status).toBe(200);
    expect(jsonLimitWarnings(warn)).toHaveLength(0);
  });

  it("warn keys the warning on the first path segment", async () => {
    const app = buildApp("warn");
    expect((await post(app, "/echo/1", 2 * MB)).status).toBe(200);
    expect((await post(app, "/echo/2", 2 * MB)).status).toBe(200);
    const lines = jsonLimitWarnings(warn);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("/echo");
  });

  it("warn still rejects a 51 MB body with 413", async () => {
    const res = await post(buildApp("warn"), "/echo", 51 * MB);
    expect(res.status).toBe(413);
  });

  for (const mode of ["warn", "enforce"] as const) {
    it(`${mode} with jsonLimit 5mb accepts 2 MB without a warning`, async () => {
      const res = await post(buildApp(mode, {jsonLimit: "5mb"}), "/echo", 2 * MB);
      expect(res.status).toBe(200);
      expect(jsonLimitWarnings(warn)).toHaveLength(0);
    });

    it(`${mode} with jsonLimit 5mb rejects 6 MB with 413`, async () => {
      const res = await post(buildApp(mode, {jsonLimit: "5mb"}), "/echo", 6 * MB);
      expect(res.status).toBe(413);
    });
  }

  it("accepts a numeric jsonLimit in bytes", async () => {
    const app = buildApp("enforce", {jsonLimit: 3 * MB});
    expect((await post(app, "/echo", 2 * MB)).status).toBe(200);
    expect((await post(app, "/echo", 4 * MB)).status).toBe(413);
  });

  it("enforce applies routeJsonLimits by path prefix", async () => {
    const app = buildApp("enforce", {routeJsonLimits: {"/uploads": "10mb"}});
    expect((await post(app, "/uploads/a", 2 * MB)).status).toBe(200);
    expect((await post(app, "/echo", 2 * MB)).status).toBe(413);
  });

  it("the longest matching routeJsonLimits prefix wins over jsonLimit", async () => {
    const app = buildApp("enforce", {
      jsonLimit: "5mb",
      routeJsonLimits: {"/echo": "100kb", "/echo/big": "10mb"},
    });
    expect((await post(app, "/echo", 200 * KB)).status).toBe(413);
    expect((await post(app, "/echo/big", 6 * MB)).status).toBe(200);
  });

  it("caps json-limit warning keys at 50 per code", async () => {
    const app = buildApp("warn");
    for (let i = 0; i < 55; i++) {
      await supertest(app)
        .post(`/echo${i}`)
        .set("Content-Type", "application/json")
        .send(jsonBodyOfSize(1100 * KB));
    }
    const count = jsonLimitWarnings(warn).length;
    expect(count).toBeGreaterThan(0);
    expect(count).toBeLessThanOrEqual(50);
  });
});
