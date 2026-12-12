import {createMongoRateLimitStore} from "./mongoStore";
import {createRedisRateLimitStore} from "./redisStore";
import type {RateLimitOptions, RateLimitStore} from "./types";

/**
 * Resolves the redis or mongo store with static imports, for the Node-only `TerrenoApp`. The
 * portable `createRateLimitStore` loads those stores with a non-literal `require`, which a
 * `bun build --compile` binary or a bundled serverless function cannot resolve.
 */
export const withNodeRateLimitStore = <T extends RateLimitOptions>(
  options: T
): T & {storeImpl?: RateLimitStore} => {
  if (options.storeImpl || !options.store || options.store === "memory") {
    return options;
  }
  if (options.store === "mongo") {
    return {...options, storeImpl: createMongoRateLimitStore()};
  }
  if (options.store === "redis") {
    return {...options, storeImpl: createRedisRateLimitStore(options)};
  }
  return options;
};
