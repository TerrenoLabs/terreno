import {afterEach, beforeEach, describe, expect, it, spyOn} from "bun:test";
import supertest from "supertest";

import type {UserModel as UserModelType} from "./auth";
import {assertSafeCorsOrigin} from "./corsDefaults";
import {logger} from "./logger";
import {createSecureDefaultsReporter} from "./secureDefaults";
import {TerrenoApp} from "./terrenoApp";
import {UserModel} from "./tests";

const typedUserModel = UserModel as unknown as UserModelType;
const STRONG = "k9Xv2mQ7pLz4Rt8WbN3cY6hJ1sD5fG0aE2uI7oP9";

type CorsOption = ConstructorParameters<typeof TerrenoApp>[0]["corsOrigin"];

const buildApp = (
  secureDefaults: "warn" | "enforce",
  corsOrigin?: CorsOption
): ReturnType<TerrenoApp["build"]> =>
  new TerrenoApp({corsOrigin, secureDefaults, skipListen: true, userModel: typedUserModel}).build();

describe("assertSafeCorsOrigin", () => {
  const run = (mode: "warn" | "enforce", corsOrigin: unknown): void =>
    assertSafeCorsOrigin({
      corsOrigin: corsOrigin as never,
      reporter: createSecureDefaultsReporter({mode}),
    });

  it("throws under enforce for unset, true and *, naming corsOrigin", () => {
    for (const value of [undefined, true, "*"]) {
      expect(() => run("enforce", value)).toThrow("corsOrigin");
      expect(() => run("enforce", value)).toThrow("cors-wildcard");
    }
  });

  it("passes string, RegExp, array and function origins under enforce", () => {
    for (const value of [
      "https://app.example.com",
      /\.example\.com$/,
      ["https://app.example.com"],
      () => true,
    ]) {
      expect(() => run("enforce", value)).not.toThrow();
    }
  });

  it("warns once under warn for a wildcard", () => {
    const warn = spyOn(logger, "warn").mockImplementation(() => logger);
    expect(() => run("warn", "*")).not.toThrow();
    const lines = warn.mock.calls.map((call) => JSON.stringify(call));
    expect(lines.filter((line) => line.includes("cors-wildcard"))).toHaveLength(1);
    warn.mockRestore();
  });
});

describe("TerrenoApp CORS production check", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      NODE_ENV: "production",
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

  it("warns and keeps wildcard CORS when unset under warn", async () => {
    const warn = spyOn(logger, "warn").mockImplementation(() => logger);
    const app = buildApp("warn");
    const lines = warn.mock.calls.map((call) => JSON.stringify(call));
    expect(lines.filter((line) => line.includes("cors-wildcard"))).toHaveLength(1);
    warn.mockRestore();
    const res = await supertest(app as never)
      .options("/health")
      .set("Origin", "https://a.example")
      .set("Access-Control-Request-Method", "GET");
    expect(res.headers["access-control-allow-origin"]).toBe("*");
  });

  it("throws at build when unset under enforce", () => {
    expect(() => buildApp("enforce")).toThrow("corsOrigin");
  });

  it("throws at build for true and * under enforce", () => {
    expect(() => buildApp("enforce", true)).toThrow("corsOrigin");
    expect(() => buildApp("enforce", "*")).toThrow("corsOrigin");
  });

  it("builds with an explicit origin list under enforce without a warning", () => {
    const warn = spyOn(logger, "warn").mockImplementation(() => logger);
    expect(() => buildApp("enforce", ["https://app.example.com"])).not.toThrow();
    const lines = warn.mock.calls.map((call) => JSON.stringify(call));
    expect(lines.filter((line) => line.includes("cors-wildcard"))).toHaveLength(0);
    warn.mockRestore();
  });

  it("builds with a RegExp origin under enforce", () => {
    expect(() => buildApp("enforce", /\.example\.com$/)).not.toThrow();
  });

  it("does not check outside production", () => {
    process.env.NODE_ENV = "test";
    expect(() => buildApp("enforce")).not.toThrow();
  });
});
