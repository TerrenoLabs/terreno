import {beforeEach, describe, it} from "bun:test";
import {assert} from "chai";
import mongoose from "mongoose";

import {setupTestData} from "../tests";
import {createRateLimitStore} from "./createStore";
import {createMongoRateLimitStore, RATE_LIMIT_HITS_COLLECTION} from "./mongoStore";

describe("mongo rate limit store", () => {
  beforeEach(async () => {
    await setupTestData();
    const db = mongoose.connection.db;
    if (db) {
      await db.collection(RATE_LIMIT_HITS_COLLECTION).deleteMany({});
    }
  });

  it("isolates keys and resets after the window", async () => {
    const store = createRateLimitStore({store: "mongo"});
    const t0 = 1_000_000;
    const a1 = await store.consume({key: "a", max: 2, now: t0, windowMs: 1000});
    const a2 = await store.consume({key: "a", max: 2, now: t0 + 10, windowMs: 1000});
    const a3 = await store.consume({key: "a", max: 2, now: t0 + 20, windowMs: 1000});
    const b1 = await store.consume({key: "b", max: 2, now: t0, windowMs: 1000});
    assert.isTrue(a1.allowed);
    assert.isTrue(a2.allowed);
    assert.isFalse(a3.allowed);
    assert.isTrue(b1.allowed);
    const after = await store.consume({key: "a", max: 2, now: t0 + 1001, windowMs: 1000});
    assert.isTrue(after.allowed);
  });

  it("does not expose rateLimitHits as a modelRouter catalog path", () => {
    const names = mongoose.modelNames();
    assert.notInclude(names, RATE_LIMIT_HITS_COLLECTION);
    assert.notInclude(names, "RateLimitHits");
  });

  it("creates a TTL index on expiresAt", async () => {
    const store = createMongoRateLimitStore();
    await store.consume({key: "idx", max: 1, now: 1, windowMs: 1000});
    const db = mongoose.connection.db;
    assert.ok(db);
    const indexes = await db.collection(RATE_LIMIT_HITS_COLLECTION).indexes();
    const ttl = indexes.find((index) => index.key.expiresAt === 1);
    assert.ok(ttl);
    assert.equal(ttl.expireAfterSeconds, 0);
  });

  it("throws APIError when mongoose has no open db", async () => {
    const store = createMongoRateLimitStore();
    const connection = mongoose.connection as {db?: unknown};
    const previous = connection.db;
    Object.defineProperty(mongoose.connection, "db", {
      configurable: true,
      value: undefined,
    });
    try {
      await store.consume({key: "none", max: 1, now: 1, windowMs: 1000});
      assert.fail("expected missing mongoose db to throw");
    } catch (error) {
      assert.include(String(error), "open mongoose connection");
    } finally {
      Object.defineProperty(mongoose.connection, "db", {
        configurable: true,
        value: previous,
      });
    }
  });

  it("does not allow more than max under concurrent consumes", async () => {
    const store = createMongoRateLimitStore();
    const now = 9_000_000;
    const results = await Promise.all(
      Array.from({length: 20}, () => store.consume({key: "burst", max: 5, now, windowMs: 60_000}))
    );
    const allowed = results.filter((result) => result.allowed).length;
    assert.equal(allowed, 5);
  });

  it("waits for a connection that opens after the request arrives", async () => {
    // Stands in for a connection that is still connecting, then opens onto the test database.
    let open: () => void = () => {};
    const connection = {
      asPromise: (): Promise<void> =>
        new Promise<void>((resolve) => {
          open = resolve;
        }),
      db: undefined as mongoose.mongo.Db | undefined,
      readyState: mongoose.ConnectionStates.connecting as number,
    };
    const store = createMongoRateLimitStore({
      connection: connection as unknown as mongoose.Connection,
      connectionWaitMs: 10_000,
    });
    const pending = store.consume({key: "late", max: 1, now: 1_000_000, windowMs: 1000});
    connection.db = mongoose.connection.db;
    connection.readyState = mongoose.ConnectionStates.connected;
    open();
    const result = await pending;
    assert.isTrue(result.allowed);
  });

  it("answers 503 when the connection never opens", async () => {
    const connection = mongoose.createConnection();
    const store = createMongoRateLimitStore({connection, connectionWaitMs: 20});
    try {
      await store.consume({key: "never", max: 1, now: 1_000_000, windowMs: 1000});
      assert.fail("expected consume to throw");
    } catch (error) {
      assert.strictEqual((error as {status?: number}).status, 503);
    } finally {
      await connection.close();
    }
  });
});
