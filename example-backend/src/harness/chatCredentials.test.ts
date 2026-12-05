import {describe, expect, it} from "bun:test";

import {getChatCredentials} from "./chatCredentials";

describe("getChatCredentials", () => {
  it("returns one store for the process", () => {
    expect(getChatCredentials()).toBe(getChatCredentials());
  });

  it("holds a key by conversation id until removed", () => {
    const credentials = getChatCredentials();
    credentials.set({apiKey: "key-1", conversationId: "c1"});
    expect(credentials.get("c1")).toBe("key-1");
    credentials.remove("c1");
    expect(credentials.get("c1")).toBeUndefined();
  });
});
