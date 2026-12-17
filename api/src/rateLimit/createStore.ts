import {APIError} from "../errors";
import {lazyRequire} from "../lazyRequire";
import {createMemoryRateLimitStore} from "./memoryStore";
import type {RateLimitOptions, RateLimitStore} from "./types";

export const createRateLimitStore = (options: RateLimitOptions): RateLimitStore => {
  if (options.storeImpl) {
    return options.storeImpl;
  }
  const kind = options.store ?? "memory";
  if (kind === "memory") {
    return createMemoryRateLimitStore();
  }
  if (kind === "redis") {
    // Loaded on demand: ioredis stays out of a fetch-only bundle.
    const redis = lazyRequire<typeof import("./redisStore")>("./redisStore", () => __dirname);
    if (!redis) {
      throw new APIError({status: 500, title: "The redis rate limit store is unavailable here"});
    }
    return redis.createRedisRateLimitStore(options);
  }
  if (kind === "mongo") {
    const mongo = lazyRequire<typeof import("./mongoStore")>("./mongoStore", () => __dirname);
    if (!mongo) {
      throw new APIError({status: 500, title: "The mongo rate limit store is unavailable here"});
    }
    return mongo.createMongoRateLimitStore();
  }
  throw new APIError({
    status: 500,
    title: `Unknown rate limit store: ${String(kind)}`,
  });
};
