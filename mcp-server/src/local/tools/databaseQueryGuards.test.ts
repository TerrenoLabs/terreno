import {describe, expect, it} from "bun:test";

import {findSensitiveCollection, isLoopbackMongoUri, redactRows} from "./databaseQueryGuards.js";

describe("isLoopbackMongoUri", () => {
  it.each([
    "mongodb://127.0.0.1:27017/app",
    "mongodb://localhost/app?replicaSet=rs0",
    "mongodb://127.5.6.7/app",
    "mongodb://[::1]:27017/app",
    "mongodb://user:pass@localhost:27017/app",
  ])("treats %s as loopback", (uri: string): void => {
    expect(isLoopbackMongoUri(uri)).toBe(true);
  });

  it.each([
    "mongodb://db.internal:27017/app",
    "mongodb://127.0.0.1,10.0.0.5/app",
    "mongodb://localhost,db.internal/app",
    "mongodb+srv://cluster0.example.mongodb.net/app",
    "mongodb+srv://localhost/app",
    "mongodb://10.0.0.5/app",
    "mongodb://128.0.0.1/app",
    "mongodb://localhost.evil.com/app",
    "not a uri",
    "",
  ])("treats %s as not loopback", (uri: string): void => {
    expect(isLoopbackMongoUri(uri)).toBe(false);
  });
});

describe("findSensitiveCollection", () => {
  const find = (collection: string): string | undefined =>
    findSensitiveCollection({collection, operation: "find"});

  it("allows ordinary collections and words that merely contain a sensitive substring", () => {
    expect(find("users")).toBeUndefined();
    expect(find("todos")).toBeUndefined();
    expect(find("hashtags")).toBeUndefined();
    expect(find("accounting")).toBeUndefined();
    expect(find("tokenizers")).toBeUndefined();
  });

  it("refuses collections with a sensitive word, splitting on case and separators", () => {
    expect(find("sessions")).toBe("sessions");
    expect(find("session")).toBe("session");
    expect(find("chatSessions")).toBe("chatSessions");
    expect(find("authTokens")).toBe("authTokens");
    expect(find("accounts")).toBe("accounts");
    expect(find("account")).toBe("account");
    expect(find("verifications")).toBe("verifications");
    expect(find("verification")).toBe("verification");
    expect(find("apikey")).toBe("apikey");
    expect(find("apikeys")).toBe("apikeys");
    expect(find("apiKeys")).toBe("apiKeys");
    expect(find("api_keys")).toBe("api_keys");
    expect(find("userApiKeys")).toBe("userApiKeys");
    expect(find("private-keys")).toBe("private-keys");
    expect(find("apikey_audit")).toBe("apikey_audit");
    expect(find("apiKeyRotations")).toBe("apiKeyRotations");
    expect(find("user_sessions")).toBe("user_sessions");
    expect(find("refresh-token")).toBe("refresh-token");
    expect(find("system.sessions")).toBe("system.sessions");
  });

  it("refuses $lookup.from and $graphLookup.from", () => {
    expect(
      findSensitiveCollection({
        collection: "todos",
        operation: "aggregate",
        pipeline: [{$lookup: {as: "a", foreignField: "_id", from: "accounts", localField: "x"}}],
      })
    ).toBe("accounts");
    expect(
      findSensitiveCollection({
        collection: "todos",
        operation: "aggregate",
        pipeline: [
          {
            $graphLookup: {
              as: "a",
              connectFromField: "x",
              connectToField: "y",
              from: "sessions",
              startWith: "$x",
            },
          },
        ],
      })
    ).toBe("sessions");
  });

  it("refuses $unionWith in string and object form", () => {
    expect(
      findSensitiveCollection({
        collection: "todos",
        operation: "aggregate",
        pipeline: [{$unionWith: "authTokens"}],
      })
    ).toBe("authTokens");
    expect(
      findSensitiveCollection({
        collection: "todos",
        operation: "aggregate",
        pipeline: [{$unionWith: {coll: "sessions"}}],
      })
    ).toBe("sessions");
  });

  it("refuses a sensitive lookup nested inside a sub-pipeline", () => {
    expect(
      findSensitiveCollection({
        collection: "todos",
        operation: "aggregate",
        pipeline: [
          {$lookup: {as: "a", from: "todos", pipeline: [{$lookup: {as: "b", from: "sessions"}}]}},
        ],
      })
    ).toBe("sessions");
  });

  it("allows lookups into ordinary collections", () => {
    expect(
      findSensitiveCollection({
        collection: "todos",
        operation: "aggregate",
        pipeline: [{$lookup: {as: "u", foreignField: "_id", from: "users", localField: "owner"}}],
      })
    ).toBeUndefined();
  });
});

describe("redactRows", () => {
  it("redacts credential-like keys at any depth and leaves other keys intact", () => {
    const rows = redactRows([
      {email: "a@example.com", hash: "abc", profile: {apiKey: "k", name: "A"}},
    ]);
    expect(rows).toEqual([
      {email: "a@example.com", hash: "<REDACTED>", profile: {apiKey: "<REDACTED>", name: "A"}},
    ]);
  });

  it("matches on whole words, not substrings", () => {
    const rows = redactRows([{hashtags: ["a"], refreshToken: "abc", salted: "x", tokensUsed: 42}]);
    expect(rows).toEqual([
      {hashtags: ["a"], refreshToken: "<REDACTED>", salted: "x", tokensUsed: 42},
    ]);
  });

  it("matches every listed word and the apikey/privatekey suffixes", () => {
    const row: Record<string, string> = {
      Authorization: "a",
      api_key: "a",
      "api-key": "a",
      apiKey: "a",
      client_secret: "a",
      credential: "a",
      passwd: "a",
      password: "a",
      passwordHash: "a",
      privateKey: "a",
      salt: "a",
      stripeApiKey: "a",
      title: "keep",
    };
    const [out] = redactRows([row]) as Array<Record<string, string>>;
    for (const key of Object.keys(row)) {
      expect(out[key]).toBe(key === "title" ? "keep" : "<REDACTED>");
    }
  });

  it("redacts only string values: numbers, booleans and dates are never redacted", () => {
    const when = new Date("2026-01-01T00:00:00Z");
    const [out] = redactRows([
      {expiresAt: when, hash: when, password: 12345, secret: true},
    ]) as Array<Record<string, unknown>>;
    expect(out.password).toBe(12345);
    expect(out.secret).toBe(true);
    expect(out.hash).toEqual(when);
  });

  it("redacts string values inside arrays of objects", () => {
    const rows = redactRows([{items: [{token: "t1"}, {n: 1, token: "t2"}]}]);
    expect(rows).toEqual([{items: [{token: "<REDACTED>"}, {n: 1, token: "<REDACTED>"}]}]);
  });

  it("handles empty input and does not mutate its input", () => {
    expect(redactRows([])).toEqual([]);
    const input = [{hash: "abc"}];
    redactRows(input);
    expect(input).toEqual([{hash: "abc"}]);
  });
});
