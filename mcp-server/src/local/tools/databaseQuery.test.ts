import {afterEach, beforeEach, describe, expect, it} from "bun:test";
import mongoose from "mongoose";
import {localMcpTools} from "../localTools.js";
import {databaseQuery} from "./databaseQuery.js";

const ENV_KEYS = ["MONGO_URI", "TERRENO_MCP_ALLOW_REMOTE_DB", "TERRENO_MCP_ALLOW_SENSITIVE_DATA"];

interface FakeDb {
  connections: string[];
  calls: string[];
}

const fakeConnections = (rows: unknown[], count = 7): {state: FakeDb; restore: () => void} => {
  const original = mongoose.createConnection;
  const state: FakeDb = {calls: [], connections: []};
  const cursor = {
    limit: () => cursor,
    toArray: async (): Promise<unknown[]> => rows,
  };
  const db = {
    collection: (name: string) => ({
      aggregate: () => {
        state.calls.push(`aggregate:${name}`);
        return cursor;
      },
      countDocuments: async (): Promise<number> => {
        state.calls.push(`count:${name}`);
        return count;
      },
      distinct: async (): Promise<unknown[]> => [],
      find: () => {
        state.calls.push(`find:${name}`);
        return cursor;
      },
    }),
    databaseName: "fake",
  };
  mongoose.createConnection = ((uri: string) => {
    state.connections.push(uri);
    return {
      asPromise: async (): Promise<void> => undefined,
      db,
      destroy: async (): Promise<void> => undefined,
    };
  }) as unknown as typeof mongoose.createConnection;
  return {
    restore: (): void => {
      mongoose.createConnection = original;
    },
    state,
  };
};

describe("databaseQuery guards", () => {
  const saved: Record<string, string | undefined> = {};
  let restore: () => void = () => undefined;

  beforeEach((): void => {
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach((): void => {
    restore();
    restore = () => undefined;
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = saved[key];
      }
    }
  });

  it("refuses a mongodb+srv URI naming the env var, without connecting", async (): Promise<void> => {
    const fake = fakeConnections([]);
    restore = fake.restore;
    process.env.MONGO_URI = "mongodb+srv://cluster0.example.mongodb.net/app";
    const text = await databaseQuery({collection: "todos", operation: "find"});
    expect(text).toContain("TERRENO_MCP_ALLOW_REMOTE_DB");
    expect(fake.state.connections).toEqual([]);
  });

  it("refuses a non-loopback host without connecting", async (): Promise<void> => {
    const fake = fakeConnections([]);
    restore = fake.restore;
    process.env.MONGO_URI = "mongodb://db.internal:27017/app";
    const text = await databaseQuery({collection: "todos", operation: "countDocuments"});
    expect(text).toContain("TERRENO_MCP_ALLOW_REMOTE_DB");
    expect(fake.state.connections).toEqual([]);
  });

  it("connects to a remote URI when TERRENO_MCP_ALLOW_REMOTE_DB=1", async (): Promise<void> => {
    const fake = fakeConnections([]);
    restore = fake.restore;
    process.env.MONGO_URI = "mongodb+srv://cluster0.example.mongodb.net/app";
    const refused = await databaseQuery({collection: "todos", operation: "countDocuments"});
    expect(refused).toContain("TERRENO_MCP_ALLOW_REMOTE_DB");
    expect(fake.state.connections).toHaveLength(0);
    process.env.TERRENO_MCP_ALLOW_REMOTE_DB = "1";
    const text = await databaseQuery({collection: "todos", operation: "countDocuments"});
    expect(text).not.toContain("TERRENO_MCP_ALLOW_REMOTE_DB");
    expect(fake.state.connections).toHaveLength(1);
  });

  it("returns the count on loopback as before", async (): Promise<void> => {
    const fake = fakeConnections([], 7);
    restore = fake.restore;
    process.env.MONGO_URI = "mongodb://127.0.0.1:27017/app";
    const text = await databaseQuery({collection: "todos", operation: "countDocuments"});
    expect(JSON.parse(text)).toEqual({collection: "todos", count: 7});
  });

  it("refuses find on sessions naming the sensitive-data env var, without connecting", async (): Promise<void> => {
    const fake = fakeConnections([]);
    restore = fake.restore;
    process.env.MONGO_URI = "mongodb://127.0.0.1:27017/app";
    const text = await databaseQuery({collection: "sessions", operation: "find"});
    expect(text).toContain("TERRENO_MCP_ALLOW_SENSITIVE_DATA");
    expect(fake.state.connections).toEqual([]);
  });

  it("refuses chatSessions and authTokens but allows hashtags and accounting", async (): Promise<void> => {
    const fake = fakeConnections([]);
    restore = fake.restore;
    process.env.MONGO_URI = "mongodb://127.0.0.1:27017/app";
    for (const collection of ["chatSessions", "authTokens"]) {
      const text = await databaseQuery({collection, operation: "find"});
      expect(text).toContain("TERRENO_MCP_ALLOW_SENSITIVE_DATA");
    }
    for (const collection of ["hashtags", "accounting"]) {
      const text = await databaseQuery({collection, operation: "find"});
      expect(JSON.parse(text).collection).toBe(collection);
    }
  });

  it("allows a sensitive collection with TERRENO_MCP_ALLOW_SENSITIVE_DATA=1", async (): Promise<void> => {
    const fake = fakeConnections([{hash: "abc"}]);
    restore = fake.restore;
    process.env.MONGO_URI = "mongodb://127.0.0.1:27017/app";
    const refused = await databaseQuery({collection: "sessions", operation: "find"});
    expect(refused).toContain("TERRENO_MCP_ALLOW_SENSITIVE_DATA");
    process.env.TERRENO_MCP_ALLOW_SENSITIVE_DATA = "1";
    const text = await databaseQuery({collection: "sessions", operation: "find"});
    expect(JSON.parse(text).rows).toEqual([{hash: "abc"}]);
  });

  it("refuses aggregate $lookup and $unionWith into sensitive collections without connecting", async (): Promise<void> => {
    const fake = fakeConnections([]);
    restore = fake.restore;
    process.env.MONGO_URI = "mongodb://127.0.0.1:27017/app";
    const pipelines: unknown[][] = [
      [{$lookup: {as: "a", foreignField: "_id", from: "accounts", localField: "x"}}],
      [{$unionWith: "authTokens"}],
      [{$unionWith: {coll: "sessions"}}],
    ];
    for (const pipeline of pipelines) {
      const text = await databaseQuery({collection: "todos", operation: "aggregate", pipeline});
      expect(text).toContain("TERRENO_MCP_ALLOW_SENSITIVE_DATA");
    }
    expect(fake.state.connections).toEqual([]);
  });

  it("redacts credential-like keys in find rows", async (): Promise<void> => {
    const fake = fakeConnections([{email: "a@example.com", hash: "abc", profile: {apiKey: "k"}}]);
    restore = fake.restore;
    process.env.MONGO_URI = "mongodb://127.0.0.1:27017/app";
    const text = await databaseQuery({collection: "users", operation: "find"});
    expect(JSON.parse(text).rows).toEqual([
      {email: "a@example.com", hash: "<REDACTED>", profile: {apiKey: "<REDACTED>"}},
    ]);
  });

  it("redacts aggregate rows too", async (): Promise<void> => {
    const fake = fakeConnections([{refreshToken: "abc", tokensUsed: 42}]);
    restore = fake.restore;
    process.env.MONGO_URI = "mongodb://127.0.0.1:27017/app";
    const text = await databaseQuery({
      collection: "users",
      operation: "aggregate",
      pipeline: [{$match: {}}],
    });
    expect(JSON.parse(text).rows).toEqual([{refreshToken: "<REDACTED>", tokensUsed: 42}]);
  });

  it("returns raw rows with TERRENO_MCP_ALLOW_SENSITIVE_DATA=1", async (): Promise<void> => {
    const fake = fakeConnections([{hash: "abc", profile: {apiKey: "k"}}]);
    restore = fake.restore;
    process.env.MONGO_URI = "mongodb://127.0.0.1:27017/app";
    process.env.TERRENO_MCP_ALLOW_SENSITIVE_DATA = "1";
    const text = await databaseQuery({collection: "users", operation: "find"});
    expect(JSON.parse(text).rows).toEqual([{hash: "abc", profile: {apiKey: "k"}}]);
  });

  it("keeps numbers like tokensUsed and plain words like hashtags", async (): Promise<void> => {
    const fake = fakeConnections([
      {hashtags: ["a"], refreshToken: "abc", salted: "x", tokensUsed: 42},
    ]);
    restore = fake.restore;
    process.env.MONGO_URI = "mongodb://127.0.0.1:27017/app";
    const text = await databaseQuery({collection: "users", operation: "find"});
    expect(JSON.parse(text).rows).toEqual([
      {hashtags: ["a"], refreshToken: "<REDACTED>", salted: "x", tokensUsed: 42},
    ]);
  });

  it("refuses $accumulator in an aggregate and $out/$merge/$function/$where, without connecting", async (): Promise<void> => {
    const fake = fakeConnections([]);
    restore = fake.restore;
    process.env.MONGO_URI = "mongodb://127.0.0.1:27017/app";
    const pipelines: unknown[][] = [
      [{$group: {_id: null, x: {$accumulator: {init: "function(){}"}}}}],
      [{$out: "x"}],
      [{$merge: {into: "x"}}],
      [{$project: {x: {$function: {body: "function(){}"}}}}],
      [{$match: {$where: "1==1"}}],
    ];
    for (const pipeline of pipelines) {
      const text = await databaseQuery({collection: "todos", operation: "aggregate", pipeline});
      expect(text).toMatch(/rejected/i);
    }
    expect(fake.state.connections).toEqual([]);
  });

  it("refuses $function inside a find $expr, and $merge anywhere in a filter, without connecting", async (): Promise<void> => {
    const fake = fakeConnections([]);
    restore = fake.restore;
    process.env.MONGO_URI = "mongodb://127.0.0.1:27017/app";
    const text = await databaseQuery({
      collection: "todos",
      filter: {$expr: {$function: {body: "function(){}"}}},
      operation: "find",
    });
    expect(text).toMatch(/rejected/i);
    const merged = await databaseQuery({
      collection: "todos",
      filter: {a: {$merge: 1}},
      operation: "countDocuments",
    });
    expect(merged).toMatch(/rejected/i);
    expect(fake.state.connections).toEqual([]);
  });

  it("states the guards in the tool description", (): void => {
    const tool = localMcpTools.find((t) => t.name === "database_query");
    const description = tool?.description ?? "";
    expect(description).toContain("TERRENO_MCP_ALLOW_REMOTE_DB");
    expect(description).toContain("TERRENO_MCP_ALLOW_SENSITIVE_DATA");
    expect(description).toContain("<REDACTED>");
  });
});
