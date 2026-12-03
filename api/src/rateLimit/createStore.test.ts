import {afterEach, beforeEach, describe, expect, it, spyOn} from "bun:test";
import mongoose from "mongoose";

import {logger} from "../logger";
import {createSecureDefaultsReporter, type SecureDefaultsMode} from "../secureDefaults";
import {setupTestData} from "../tests";
import {createRateLimitStore} from "./createStore";
import {RATE_LIMIT_HITS_COLLECTION} from "./mongoStore";

const CONSUME = {key: "t8-key", max: 5, now: 1_000_000, windowMs: 60_000};

const countHits = async (): Promise<number> => {
  const db = mongoose.connection.db;
  if (!db) {
    throw new Error("no db");
  }
  return db.collection(RATE_LIMIT_HITS_COLLECTION).countDocuments({});
};

const reporterFor = (mode: SecureDefaultsMode): ReturnType<typeof createSecureDefaultsReporter> =>
  createSecureDefaultsReporter({mode});

describe("createRateLimitStore production default (T8)", () => {
  const originalEnv = process.env.NODE_ENV;
  let warn: ReturnType<typeof spyOn>;

  beforeEach(async () => {
    await setupTestData();
    const db = mongoose.connection.db;
    if (db) {
      await db.collection(RATE_LIMIT_HITS_COLLECTION).deleteMany({});
    }
    warn = spyOn(logger, "warn").mockImplementation(() => logger);
  });

  afterEach(() => {
    process.env.NODE_ENV = originalEnv;
    warn.mockRestore();
  });

  const memoryWarnings = (): unknown[][] =>
    warn.mock.calls.filter((call: unknown[]) =>
      String(call[0]).includes("rate-limit-memory-store")
    );

  it("production, no store, warn: keeps the memory store and warns once", async () => {
    process.env.NODE_ENV = "production";
    const store = createRateLimitStore({}, {reporter: reporterFor("warn")});
    const result = await store.consume(CONSUME);
    expect(result.allowed).toBe(true);
    expect(await countHits()).toBe(0);
    expect(memoryWarnings()).toHaveLength(1);
  });

  it("production, no store, enforce: uses the Mongo store", async () => {
    process.env.NODE_ENV = "production";
    const store = createRateLimitStore({}, {reporter: reporterFor("enforce")});
    await store.consume(CONSUME);
    expect(await countHits()).toBeGreaterThan(0);
    expect(memoryWarnings()).toHaveLength(0);
  });

  it("production, explicit memory store: memory, no warning in either mode", async () => {
    process.env.NODE_ENV = "production";
    for (const mode of ["warn", "enforce"] as const) {
      const store = createRateLimitStore({store: "memory"}, {reporter: reporterFor(mode)});
      await store.consume(CONSUME);
    }
    expect(await countHits()).toBe(0);
    expect(memoryWarnings()).toHaveLength(0);
  });

  it("test env, no store, enforce: memory store, no warning", async () => {
    process.env.NODE_ENV = "test";
    const store = createRateLimitStore({}, {reporter: reporterFor("enforce")});
    await store.consume(CONSUME);
    expect(await countHits()).toBe(0);
    expect(memoryWarnings()).toHaveLength(0);
  });

  it("test env, no store, warn: no warning", () => {
    process.env.NODE_ENV = "test";
    createRateLimitStore({}, {reporter: reporterFor("warn")});
    expect(memoryWarnings()).toHaveLength(0);
  });

  it("production, no store, no reporter: still memory and does not throw", async () => {
    process.env.NODE_ENV = "production";
    const store = createRateLimitStore({});
    await store.consume(CONSUME);
    expect(await countHits()).toBe(0);
  });
});
