import {afterEach, beforeEach, describe, expect, it, spyOn} from "bun:test";
import express from "express";

import {logger} from "../logger";
import {WebhooksApp} from "./webhooksApp";

describe("WebhooksApp idempotency store warning (T8)", () => {
  const originalEnv = process.env.NODE_ENV;
  let warn: ReturnType<typeof spyOn>;

  beforeEach(() => {
    warn = spyOn(logger, "warn").mockImplementation(() => logger);
  });

  afterEach(() => {
    process.env.NODE_ENV = originalEnv;
    warn.mockRestore();
  });

  const idempotencyWarnings = (): unknown[][] =>
    warn.mock.calls.filter((call: unknown[]) =>
      String(call.join(" ")).includes("idempotency.store")
    );

  it("production, default store: one warning at register()", () => {
    process.env.NODE_ENV = "production";
    const webhooks = new WebhooksApp();
    expect(idempotencyWarnings()).toHaveLength(0);
    webhooks.register(express());
    expect(idempotencyWarnings()).toHaveLength(1);
    expect(String(idempotencyWarnings()[0].join(" "))).toContain("mongo");
  });

  it("production, mongo store: no warning", () => {
    process.env.NODE_ENV = "production";
    new WebhooksApp({idempotency: {store: "mongo"}}).register(express());
    expect(idempotencyWarnings()).toHaveLength(0);
  });

  it("test env, default store: no warning", () => {
    process.env.NODE_ENV = "test";
    new WebhooksApp().register(express());
    expect(idempotencyWarnings()).toHaveLength(0);
  });
});
