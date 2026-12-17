import {describe, expect, it} from "bun:test";

import {createMemoryRateLimitStore} from "./memoryStore";
import {withNodeRateLimitStore} from "./nodeStores";
import type {RateLimitRedisClient} from "./types";

describe("withNodeRateLimitStore", () => {
  it("resolves the mongo store without the runtime require a compiled binary cannot follow", () => {
    const options = withNodeRateLimitStore({store: "mongo"});
    expect(options.store).toBe("mongo");
    expect(typeof options.storeImpl?.consume).toBe("function");
  });

  it("resolves the redis store with the app's client", () => {
    const redisClient = {} as RateLimitRedisClient;
    const options = withNodeRateLimitStore({redisClient, store: "redis"});
    expect(typeof options.storeImpl?.consume).toBe("function");
  });

  it("keeps the memory store and an explicit storeImpl as they are", () => {
    const memory = {store: "memory" as const};
    expect(withNodeRateLimitStore(memory)).toBe(memory);
    const unset = {};
    expect(withNodeRateLimitStore(unset)).toBe(unset);
    const storeImpl = createMemoryRateLimitStore();
    expect(withNodeRateLimitStore({store: "mongo", storeImpl}).storeImpl).toBe(storeImpl);
  });
});
