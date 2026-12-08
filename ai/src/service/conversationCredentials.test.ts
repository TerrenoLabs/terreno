import {afterEach, describe, expect, it, setSystemTime} from "bun:test";

import {createConversationCredentials} from "./conversationCredentials";

// The 24-hour idle expiry the credentials store documents.
const TTL_MS = 24 * 60 * 60 * 1000;

describe("conversationCredentials", () => {
  afterEach(() => {
    setSystemTime();
  });

  it("returns the key stored for a conversation", () => {
    const credentials = createConversationCredentials();
    credentials.set({apiKey: "k1", conversationId: "c1"});

    expect(credentials.get("c1")).toBe("k1");
    expect(credentials.get("c2")).toBeUndefined();
  });

  it("replaces the key when a newer one arrives", () => {
    const credentials = createConversationCredentials();
    credentials.set({apiKey: "k1", conversationId: "c1"});
    credentials.set({apiKey: "k2", conversationId: "c1"});

    expect(credentials.get("c1")).toBe("k2");
  });

  it("forgets a key 24 hours after its last use", () => {
    const credentials = createConversationCredentials();
    const start = Date.now();
    credentials.set({apiKey: "k1", conversationId: "c1"});

    setSystemTime(new Date(start + TTL_MS + 1000));

    expect(credentials.get("c1")).toBeUndefined();
  });

  it("restarts the clock on each use", () => {
    const credentials = createConversationCredentials();
    const start = Date.now();
    credentials.set({apiKey: "k1", conversationId: "c1"});

    setSystemTime(new Date(start + TTL_MS - 1000));
    expect(credentials.get("c1")).toBe("k1");
    setSystemTime(new Date(start + 2 * TTL_MS - 2000));

    expect(credentials.get("c1")).toBe("k1");
  });

  it("drops expired keys of other conversations when it stores a new one", () => {
    const credentials = createConversationCredentials();
    const start = Date.now();
    credentials.set({apiKey: "old", conversationId: "c1"});

    setSystemTime(new Date(start + TTL_MS + 1000));
    credentials.set({apiKey: "new", conversationId: "c2"});

    expect(credentials.get("c1")).toBeUndefined();
    expect(credentials.get("c2")).toBe("new");
  });

  it("removes a key, and the keys bound to its requests, on request", () => {
    const credentials = createConversationCredentials();
    credentials.set({apiKey: "k1", conversationId: "c1"});
    credentials.bindRequest({apiKey: "k1", conversationId: "c1", requestId: "r1"});
    credentials.bindRequest({apiKey: "k9", conversationId: "c9", requestId: "r1"});
    credentials.remove("c1");

    expect(credentials.get("c1")).toBeUndefined();
    expect(credentials.getForRequest({conversationId: "c1", requestId: "r1"})).toBeUndefined();
    expect(credentials.getForRequest({conversationId: "c9", requestId: "r1"})).toBe("k9");
  });

  it("keeps each request's key when a later request brings another", () => {
    const credentials = createConversationCredentials();
    credentials.bindRequest({apiKey: "k1", conversationId: "c1", requestId: "r1"});
    credentials.set({apiKey: "k2", conversationId: "c1"});
    credentials.bindRequest({apiKey: "k2", conversationId: "c1", requestId: "r2"});

    expect(credentials.getForRequest({conversationId: "c1", requestId: "r1"})).toBe("k1");
    expect(credentials.getForRequest({conversationId: "c1", requestId: "r2"})).toBe("k2");
    expect(credentials.getForRequest({conversationId: "c1", requestId: "r3"})).toBeUndefined();
  });

  it("forgets a request's key 24 hours after its last use", () => {
    const credentials = createConversationCredentials();
    const start = Date.now();
    credentials.bindRequest({apiKey: "k1", conversationId: "c1", requestId: "r1"});

    setSystemTime(new Date(start + TTL_MS + 1000));

    expect(credentials.getForRequest({conversationId: "c1", requestId: "r1"})).toBeUndefined();
  });
});
