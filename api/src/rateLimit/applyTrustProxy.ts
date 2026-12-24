import type {Application} from "express";

import type {RateLimitOptions} from "./types";

export const applyRateLimitTrustProxy = (app: Application, options: RateLimitOptions): void => {
  if (options.trustProxy === false) {
    app.set("trust proxy", false);
    return;
  }
  if (options.trustProxy !== undefined) {
    app.set("trust proxy", options.trustProxy);
    return;
  }
  // Cloud Run and Vercel always put one proxy in front of the app, so one hop is correct there.
  // Elsewhere the default stays off so a client cannot rotate X-Forwarded-For to get fresh buckets.
  const isBehindPlatformProxy = Boolean(process.env.K_SERVICE || process.env.VERCEL);
  app.set("trust proxy", isBehindPlatformProxy ? 1 : false);
};
