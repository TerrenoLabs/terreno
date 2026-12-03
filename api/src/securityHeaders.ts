import type express from "express";

export interface SecurityHeadersOptions {
  contentTypeOptions?: boolean;
  frameOptions?: "DENY" | "SAMEORIGIN" | false;
  hsts?: string | false;
  referrerPolicy?: string | false;
}

const DEFAULT_HSTS = "max-age=15552000";

// Headers are set up front so a route or plugin that sets the same header later overrides it.
export const createSecurityHeadersMiddleware = (
  options: SecurityHeadersOptions = {}
): express.RequestHandler => {
  const {
    contentTypeOptions = true,
    frameOptions = "SAMEORIGIN",
    referrerPolicy = "no-referrer",
  } = options;
  return (_req, res, next): void => {
    if (contentTypeOptions) {
      res.setHeader("X-Content-Type-Options", "nosniff");
    }
    if (referrerPolicy) {
      res.setHeader("Referrer-Policy", referrerPolicy);
    }
    if (frameOptions) {
      res.setHeader("X-Frame-Options", frameOptions);
    }
    // Read per request so the production check follows the environment at runtime.
    const hsts = options.hsts ?? (process.env.NODE_ENV === "production" ? DEFAULT_HSTS : false);
    if (hsts) {
      res.setHeader("Strict-Transport-Security", hsts);
    }
    next();
  };
};
