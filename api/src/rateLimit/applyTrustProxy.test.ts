import {afterEach, beforeEach, describe, it, spyOn} from "bun:test";
import {assert} from "chai";
import type {Application} from "express";
import express from "express";
import supertest from "supertest";

import type {UserModel as AuthUserModel} from "../auth";
import {logger} from "../logger";
import {TerrenoApp} from "../terrenoApp";
import {setupTestData, UserModel} from "../tests";
import {applyRateLimitTrustProxy} from "./applyTrustProxy";
import type {RateLimitOptions} from "./types";

const buildApp = (rateLimit?: RateLimitOptions | false): Application => {
  return new TerrenoApp({
    configureApp: (app) => {
      app.get("/proto", (req, res) => {
        res.json({protocol: req.protocol, secure: req.secure});
      });
      app.get("/health", (_req, res) => {
        res.json({ok: true});
      });
    },
    logRequests: false,
    rateLimit,
    skipListen: true,
    userModel: UserModel as unknown as AuthUserModel,
  }).start();
};

const login = (app: Application, forwardedFor: string): supertest.Test =>
  supertest(app)
    .post("/auth/login")
    .set("X-Forwarded-For", forwardedFor)
    .send({email: "notAdmin@example.com", password: "password"});

describe("rate limit trust proxy platform default", () => {
  let savedK: string | undefined;
  let savedVercel: string | undefined;

  beforeEach(async () => {
    savedK = process.env.K_SERVICE;
    savedVercel = process.env.VERCEL;
    delete process.env.K_SERVICE;
    delete process.env.VERCEL;
    await setupTestData();
  });

  afterEach(() => {
    if (savedK === undefined) {
      delete process.env.K_SERVICE;
    } else {
      process.env.K_SERVICE = savedK;
    }
    if (savedVercel === undefined) {
      delete process.env.VERCEL;
    } else {
      process.env.VERCEL = savedVercel;
    }
  });

  describe("applyRateLimitTrustProxy", () => {
    it("is false with no platform env and trustProxy unset", () => {
      const app = express();
      applyRateLimitTrustProxy(app, {});
      assert.equal(app.get("trust proxy"), false);
    });

    it("is 1 on Cloud Run when trustProxy is unset", () => {
      process.env.K_SERVICE = "svc";
      const app = express();
      applyRateLimitTrustProxy(app, {});
      assert.equal(app.get("trust proxy"), 1);
    });

    it("is 1 on Vercel when trustProxy is unset", () => {
      process.env.VERCEL = "1";
      const app = express();
      applyRateLimitTrustProxy(app, {});
      assert.equal(app.get("trust proxy"), 1);
    });

    it("lets an explicit false win on Cloud Run", () => {
      process.env.K_SERVICE = "svc";
      const app = express();
      applyRateLimitTrustProxy(app, {trustProxy: false});
      assert.equal(app.get("trust proxy"), false);
    });

    it("lets an explicit hop count win on Cloud Run", () => {
      process.env.K_SERVICE = "svc";
      const app = express();
      applyRateLimitTrustProxy(app, {trustProxy: 2});
      assert.equal(app.get("trust proxy"), 2);
    });
  });

  describe("through a built TerrenoApp", () => {
    it("gives two forwarded IPs separate auth buckets on Cloud Run", async () => {
      process.env.K_SERVICE = "svc";
      const app = buildApp({limits: {authMax: 1}});
      const first = await login(app, "1.1.1.1");
      assert.notEqual(first.status, 429);
      const second = await login(app, "1.1.1.1");
      assert.equal(second.status, 429);
      const other = await login(app, "2.2.2.2");
      assert.notEqual(other.status, 429);
    });

    it("leaves trust proxy off when rateLimit is false on Cloud Run", () => {
      process.env.K_SERVICE = "svc";
      const app = buildApp(false);
      assert.equal(app.get("trust proxy"), false);
    });

    it("follows X-Forwarded-Proto on Cloud Run", async () => {
      process.env.K_SERVICE = "svc";
      const app = buildApp({});
      const res = await supertest(app).get("/proto").set("X-Forwarded-Proto", "https");
      assert.equal(res.body.protocol, "https");
      assert.isTrue(res.body.secure);
    });

    it("ignores X-Forwarded-Proto with no platform env", async () => {
      const app = buildApp({});
      const res = await supertest(app).get("/proto").set("X-Forwarded-Proto", "https");
      assert.equal(res.body.protocol, "http");
      assert.isFalse(res.body.secure);
    });
  });

  describe("ignored forwarded address warning", () => {
    const trustProxyErrors = (spy: {mock: {calls: unknown[][]}}): unknown[][] =>
      spy.mock.calls.filter((call) => call.some((arg) => String(arg).includes("trustProxy")));

    it("logs one error naming trustProxy per app", async () => {
      const errorSpy = spyOn(logger, "error").mockImplementation(() => logger);
      try {
        const app = buildApp({});
        await supertest(app).get("/health").set("X-Forwarded-For", "1.1.1.1");
        assert.equal(trustProxyErrors(errorSpy).length, 1);
        await supertest(app).get("/health").set("X-Forwarded-For", "1.1.1.1");
        assert.equal(trustProxyErrors(errorSpy).length, 1);
      } finally {
        errorSpy.mockRestore();
      }
    });

    it("does not log when the request has no forwarded header", async () => {
      const errorSpy = spyOn(logger, "error").mockImplementation(() => logger);
      try {
        const app = buildApp({});
        await supertest(app).get("/health");
        assert.equal(trustProxyErrors(errorSpy).length, 0);
      } finally {
        errorSpy.mockRestore();
      }
    });

    it("does not log when trust proxy is on", async () => {
      process.env.K_SERVICE = "svc";
      const errorSpy = spyOn(logger, "error").mockImplementation(() => logger);
      try {
        const app = buildApp({});
        await supertest(app).get("/health").set("X-Forwarded-For", "1.1.1.1");
        assert.equal(trustProxyErrors(errorSpy).length, 0);
      } finally {
        errorSpy.mockRestore();
      }
    });
  });
});
