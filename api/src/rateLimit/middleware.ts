import type {NextFunction, Request, Response} from "express";
import type {AugmentedRequest, Options} from "express-rate-limit";
import {DateTime} from "luxon";

import {APIError} from "../errors";
import {logger} from "../logger";
import {classifyRateLimitPolicy, rateLimitKey, shouldSkipRateLimit} from "./policies";
import type {RateLimitOptions, RateLimitStore} from "./types";
import {DEFAULT_API_MAX, DEFAULT_AUTH_MAX, DEFAULT_WINDOW_MS} from "./types";

const secondsUntil = (resetAt: number, now: number): number => {
  return Math.max(1, Math.ceil((resetAt - now) / 1000));
};

export const setRateLimitExceededHeaders = ({
  max,
  remaining,
  resetAt,
  now,
  windowMs,
  res,
}: {
  max: number;
  remaining: number;
  resetAt: number;
  now: number;
  windowMs: number;
  res: Response;
}): void => {
  const retryAfter = secondsUntil(resetAt, now);
  const windowSec = Math.max(1, Math.ceil(windowMs / 1000));
  res.setHeader("Retry-After", String(retryAfter));
  res.setHeader("RateLimit", `limit=${max}, remaining=${remaining}, reset=${retryAfter}`);
  res.setHeader("RateLimit-Policy", `${max};w=${windowSec}`);
};

const rateLimitExceeded = (): APIError =>
  new APIError({code: "rate-limit-exceeded", status: 429, title: "Too many requests"});

const createBucketResolver = (options: RateLimitOptions) => {
  const authMax = options.limits?.authMax ?? DEFAULT_AUTH_MAX;
  const apiMax = options.limits?.apiMax ?? DEFAULT_API_MAX;
  return (req: Request) => {
    const policy = classifyRateLimitPolicy(req, options.betterAuthBasePath);
    return {
      key: `${policy}:${rateLimitKey(req, policy)}`,
      max: policy === "auth" ? authMax : apiMax,
    };
  };
};

// Logs one error per mounted limiter when a proxy header arrives but `trust proxy` is off,
// because then every client behind that proxy shares one bucket.
export const createIgnoredForwardedForCheck = (): ((req: Request) => void) => {
  let hasLoggedIgnoredForwardedFor = false;
  return (req: Request): void => {
    if (
      hasLoggedIgnoredForwardedFor ||
      req.headers["x-forwarded-for"] === undefined ||
      req.app.get("trust proxy")
    ) {
      return;
    }
    hasLoggedIgnoredForwardedFor = true;
    logger.error(
      "Rate limiting ignored an X-Forwarded-For header because trust proxy is off, so every client behind a proxy shares one bucket. Set rateLimit.trustProxy to the number of proxies in front of this app."
    );
  };
};

export const memoryRateLimitOptions = (options: RateLimitOptions): Partial<Options> => {
  const windowMs = options.limits?.windowMs ?? DEFAULT_WINDOW_MS;
  const bucket = createBucketResolver(options);
  return {
    handler: (req, res, next) => {
      const {limit, remaining, resetTime} = (req as AugmentedRequest).terrenoRateLimit;
      const now = DateTime.now().toMillis();
      setRateLimitExceededHeaders({
        max: limit,
        now,
        remaining,
        res,
        resetAt: resetTime?.getTime() ?? now + windowMs,
        windowMs,
      });
      next(rateLimitExceeded());
    },
    keyGenerator: (req) => bucket(req).key,
    legacyHeaders: false,
    limit: (req) => bucket(req).max,
    requestPropertyName: "terrenoRateLimit",
    skip: (req) => shouldSkipRateLimit(req, options.skip),
    standardHeaders: false,
    windowMs,
  };
};

export const createRateLimitMiddleware = (
  store: RateLimitStore,
  options: RateLimitOptions = {}
): ((req: Request, res: Response, next: NextFunction) => Promise<void>) => {
  const windowMs = options.limits?.windowMs ?? DEFAULT_WINDOW_MS;
  const bucket = createBucketResolver(options);
  const nowFn = options.now ?? ((): number => DateTime.now().toMillis());

  const warnIgnoredForwardedFor = createIgnoredForwardedForCheck();

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    warnIgnoredForwardedFor(req);
    if (shouldSkipRateLimit(req, options.skip)) {
      next();
      return;
    }
    const {key, max} = bucket(req);
    const now = nowFn();
    try {
      const result = await store.consume({key, max, now, windowMs});
      if (result.allowed) {
        next();
        return;
      }
      setRateLimitExceededHeaders({
        max,
        now,
        remaining: result.remaining,
        res,
        resetAt: result.resetAt,
        windowMs,
      });
      next(rateLimitExceeded());
    } catch (error) {
      next(error);
    }
  };
};
