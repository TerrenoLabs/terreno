import {afterEach, beforeEach, describe, expect, it, spyOn} from "bun:test";

import type {UserModel as UserModelType} from "./auth";
import {logger} from "./logger";
import {TerrenoApp} from "./terrenoApp";
import {UserModel} from "./tests";

const typedUserModel = UserModel as unknown as UserModelType;
const STRONG = "k9Xv2mQ7pLz4Rt8WbN3cY6hJ1sD5fG0aE2uI7oP9";
const SECRET_KEYS = [
  "TOKEN_SECRET",
  "REFRESH_TOKEN_SECRET",
  "SESSION_SECRET",
  "BETTER_AUTH_SECRET",
];

const buildApp = (secureDefaults?: "warn" | "enforce"): unknown =>
  new TerrenoApp({
    corsOrigin: ["https://app.example.com"],
    secureDefaults,
    skipListen: true,
    userModel: typedUserModel,
  }).build();

const modeOf = (app: unknown): string | undefined =>
  (app as {locals: {secureDefaults?: {mode: string}}}).locals.secureDefaults?.mode;

describe("TerrenoApp secureDefaults weak-secret check", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      REFRESH_TOKEN_SECRET: STRONG,
      SESSION_SECRET: STRONG,
      TOKEN_EXPIRES_IN: "1h",
      TOKEN_ISSUER: "test-issuer",
      TOKEN_SECRET: STRONG,
    };
    delete process.env.BETTER_AUTH_SECRET;
    delete process.env.TERRENO_SECURE_DEFAULTS;
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("throws at build for an unknown TERRENO_SECURE_DEFAULTS value", () => {
    process.env.TERRENO_SECURE_DEFAULTS = "strict";
    expect(() => buildApp()).toThrow("TERRENO_SECURE_DEFAULTS");
  });

  it("warns about a short TOKEN_SECRET in production without leaking it", () => {
    process.env.NODE_ENV = "production";
    process.env.TOKEN_SECRET = "short";
    const warn = spyOn(logger, "warn").mockImplementation(() => logger);
    expect(() => buildApp("warn")).not.toThrow();
    const lines = warn.mock.calls.map((call) => JSON.stringify(call));
    const weak = lines.filter((line) => line.includes("weak-secret"));
    expect(weak).toHaveLength(1);
    expect(weak[0]).toContain("TOKEN_SECRET");
    expect(weak[0]).not.toContain("short");
    warn.mockRestore();
  });

  it("throws at build for a short TOKEN_SECRET in production under enforce", () => {
    process.env.NODE_ENV = "production";
    process.env.TOKEN_SECRET = "short";
    let message = "";
    try {
      buildApp("enforce");
    } catch (error) {
      message = String((error as Error).message);
    }
    expect(message).toContain("TOKEN_SECRET");
    expect(message).not.toContain("short");
  });

  it("reads enforce from TERRENO_SECURE_DEFAULTS", () => {
    process.env.NODE_ENV = "production";
    process.env.TERRENO_SECURE_DEFAULTS = "enforce";
    process.env.TOKEN_SECRET = "short";
    expect(() => buildApp()).toThrow("TOKEN_SECRET");
  });

  it("lets the option beat the env var", () => {
    process.env.NODE_ENV = "production";
    process.env.TERRENO_SECURE_DEFAULTS = "enforce";
    process.env.TOKEN_SECRET = "short";
    const warn = spyOn(logger, "warn").mockImplementation(() => logger);
    expect(modeOf(buildApp("warn"))).toBe("warn");
    warn.mockRestore();
  });

  it("rejects a long but known example SESSION_SECRET under enforce", () => {
    process.env.NODE_ENV = "production";
    process.env.SESSION_SECRET = "terreno-example-better-auth-secret-dev-only-32";
    expect(() => buildApp("enforce")).toThrow("SESSION_SECRET");
  });

  it("rejects each known example value", () => {
    process.env.NODE_ENV = "production";
    const known = [
      "your-secret-key-here",
      "your-refresh-secret-key-here",
      "your-session-secret-here",
      "dev-token-secret",
      "dev-refresh-secret",
      "dev-session-secret",
      "secret",
      "changeme",
    ];
    for (const value of known) {
      process.env.REFRESH_TOKEN_SECRET = value;
      expect(() => buildApp("enforce")).toThrow("REFRESH_TOKEN_SECRET");
    }
  });

  it("checks BETTER_AUTH_SECRET when set", () => {
    process.env.NODE_ENV = "production";
    process.env.BETTER_AUTH_SECRET = "tiny";
    expect(() => buildApp("enforce")).toThrow("BETTER_AUTH_SECRET");
  });

  it("does not check BETTER_AUTH_SECRET when unset", () => {
    process.env.NODE_ENV = "production";
    expect(SECRET_KEYS.every((key) => key === "BETTER_AUTH_SECRET" || process.env[key])).toBe(true);
    expect(modeOf(buildApp("enforce"))).toBe("enforce");
  });

  it("passes strong secrets in production under enforce with no weak-secret warning", () => {
    process.env.NODE_ENV = "production";
    const warn = spyOn(logger, "warn").mockImplementation(() => logger);
    expect(modeOf(buildApp("enforce"))).toBe("enforce");
    const lines = warn.mock.calls.map((call) => JSON.stringify(call));
    expect(lines.some((line) => line.includes("weak-secret"))).toBe(false);
    warn.mockRestore();
  });

  it("checks nothing outside production", () => {
    process.env.NODE_ENV = "test";
    process.env.TOKEN_SECRET = "short";
    expect(modeOf(buildApp("enforce"))).toBe("enforce");
  });

  it("stores the reporter on app.locals.secureDefaults", () => {
    const app = buildApp("enforce") as {locals: {secureDefaults?: {mode: string}}};
    expect(app.locals.secureDefaults?.mode).toBe("enforce");
  });
});
