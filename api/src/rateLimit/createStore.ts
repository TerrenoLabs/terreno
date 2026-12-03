import {APIError} from "../errors";
import type {SecureDefaultsReporter} from "../secureDefaults";
import {createMemoryRateLimitStore} from "./memoryStore";
import {createMongoRateLimitStore} from "./mongoStore";
import {createRedisRateLimitStore} from "./redisStore";
import type {RateLimitOptions, RateLimitStore} from "./types";

export interface CreateRateLimitStoreContext {
  reporter?: SecureDefaultsReporter;
}

export const createRateLimitStore = (
  options: RateLimitOptions,
  context: CreateRateLimitStoreContext = {}
): RateLimitStore => {
  if (options.storeImpl) {
    return options.storeImpl;
  }
  let kind = options.store;
  if (!kind) {
    kind = "memory";
    // The memory store is per-process, so limits multiply across instances in production.
    if (process.env.NODE_ENV === "production" && context.reporter) {
      if (context.reporter.mode === "enforce") {
        kind = "mongo";
      } else {
        context.reporter.report({
          code: "rate-limit-memory-store",
          message:
            'rateLimit.store is unset, so the in-memory store is used and limits are per instance. Set rateLimit.store: "mongo" or "redis".',
        });
      }
    }
  }
  if (kind === "memory") {
    return createMemoryRateLimitStore();
  }
  if (kind === "redis") {
    return createRedisRateLimitStore(options);
  }
  if (kind === "mongo") {
    return createMongoRateLimitStore();
  }
  throw new APIError({
    status: 500,
    title: `Unknown rate limit store: ${String(kind)}`,
  });
};
