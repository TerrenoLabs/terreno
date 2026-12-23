import {afterEach, beforeEach, describe, expect, it} from "bun:test";
import type express from "express";
import supertest from "supertest";

import type {UserModel as AuthUserModel} from "./auth";
import {TerrenoApp} from "./terrenoApp";
import {setupTestData, UserModel} from "./tests";

interface SecurityHeadersOption {
  contentTypeOptions?: boolean;
  frameOptions?: "DENY" | "SAMEORIGIN" | false;
  hsts?: string | false;
  referrerPolicy?: string | false;
}

const probePlugin = {
  register: (app: express.Application): void => {
    app.get("/probe", (_req, res) => {
      res.json({ok: true});
    });
    app.get("/probe-own-frame", (_req, res) => {
      res.setHeader("X-Frame-Options", "DENY");
      res.json({ok: true});
    });
    app.get("/probe-boom", () => {
      throw new Error("boom");
    });
    app.get("/probe-static", (_req, res) => {
      res.type("html").send("<html><body>static page</body></html>");
    });
  },
};

const buildApp = (securityHeaders?: false | SecurityHeadersOption): express.Application =>
  new TerrenoApp({
    logRequests: false,
    rateLimit: false,
    securityHeaders,
    skipListen: true,
    userModel: UserModel as unknown as AuthUserModel,
  } as ConstructorParameters<typeof TerrenoApp>[0])
    .register(probePlugin)
    .build() as express.Application;

describe("TerrenoApp security headers", () => {
  const originalEnv = process.env.NODE_ENV;

  beforeEach(async () => {
    await setupTestData();
    process.env.NODE_ENV = "test";
  });

  afterEach(() => {
    process.env.NODE_ENV = originalEnv;
  });

  it("sends nosniff, no-referrer and SAMEORIGIN by default outside production", async () => {
    const res = await supertest(buildApp()).get("/probe");
    expect(res.status).toBe(200);
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["referrer-policy"]).toBe("no-referrer");
    expect(res.headers["x-frame-options"]).toBe("SAMEORIGIN");
    expect(res.headers["strict-transport-security"]).toBeUndefined();
    expect(res.headers["x-powered-by"]).toBeUndefined();
  });

  it("sends HSTS by default in production", async () => {
    process.env.NODE_ENV = "production";
    const res = await supertest(buildApp()).get("/probe");
    expect(res.headers["strict-transport-security"]).toBe("max-age=15552000");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
  });

  it("sends none of the four headers with securityHeaders: false", async () => {
    process.env.NODE_ENV = "production";
    const res = await supertest(buildApp(false)).get("/probe");
    expect(res.status).toBe(200);
    expect(res.headers["x-content-type-options"]).toBeUndefined();
    expect(res.headers["referrer-policy"]).toBeUndefined();
    expect(res.headers["x-frame-options"]).toBeUndefined();
    expect(res.headers["strict-transport-security"]).toBeUndefined();
    expect(res.headers["x-powered-by"]).toBeUndefined();
  });

  it("omits X-Frame-Options with frameOptions: false and keeps nosniff", async () => {
    const res = await supertest(buildApp({frameOptions: false})).get("/probe");
    expect(res.headers["x-frame-options"]).toBeUndefined();
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
  });

  it("uses custom frameOptions and hsts values in production", async () => {
    process.env.NODE_ENV = "production";
    const res = await supertest(buildApp({frameOptions: "DENY", hsts: "max-age=60"})).get("/probe");
    expect(res.headers["x-frame-options"]).toBe("DENY");
    expect(res.headers["strict-transport-security"]).toBe("max-age=60");
  });

  it("lets a route's own X-Frame-Options win", async () => {
    const res = await supertest(buildApp()).get("/probe-own-frame");
    expect(res.headers["x-frame-options"]).toBe("DENY");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
  });

  it("sends nosniff on a 404", async () => {
    const res = await supertest(buildApp()).get("/does-not-exist");
    expect(res.status).toBe(404);
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["x-frame-options"]).toBe("SAMEORIGIN");
    expect(res.headers["referrer-policy"]).toBe("no-referrer");
  });

  it("sends nosniff on a 500", async () => {
    const res = await supertest(buildApp()).get("/probe-boom");
    expect(res.status).toBe(500);
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
  });

  it("sends X-Frame-Options SAMEORIGIN on a plugin-served page", async () => {
    const res = await supertest(buildApp()).get("/probe-static");
    expect(res.status).toBe(200);
    expect(res.headers["x-frame-options"]).toBe("SAMEORIGIN");
  });
});
