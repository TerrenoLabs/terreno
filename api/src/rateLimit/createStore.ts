import {APIError} from "../errors";
import type {SecureDefaultsReporter} from "../secureDefaults";
import {createMemoryRateLimitStore} from "./memoryStore";
import {createMongoRateLimitStore} from "./mongoStore";
import {createRedisRateLimitStore} from "./redisStore";
import type {RateLimitOptions, RateLimitStore} from "./types";

export interface CreateRateLimitStoreContext {
  reporter?: SecureDefaultsReporter;
}

export type RateLimitStoreKind = NonNullable<RateLimitOptions["store"]>;

// Picks the store an unset `rateLimit.store` resolves to. The memory store is per-process, so
// limits multiply across instances in production: enforce moves to Mongo, warn reports it.
export const resolveRateLimitStoreKind = (
  options: RateLimitOptions,
  context: CreateRateLimitStoreContext = {}
): RateLimitStoreKind => {
  if (options.store) {
    return options.store;
  }
  if (process.env.NODE_ENV !== "production" || !context.reporter) {
    return "memory";
  }
  if (context.reporter.mode === "enforce") {
    return "mongo";
  }
  context.reporter.report({
    code: "rate-limit-memory-store",
    message:
      'rateLimit.store is unset, so the in-memory store is used and limits are per instance. Set rateLimit.store: "mongo" or "redis".',
  });
  return "memory";
};

export const createRateLimitStore = (
  options: RateLimitOptions,
  context: CreateRateLimitStoreContext = {}
): RateLimitStore => {
  if (options.storeImpl) {
    return options.storeImpl;
  }
  const kind = resolveRateLimitStoreKind(options, context);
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
