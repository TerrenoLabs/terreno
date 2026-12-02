import express from "express";

import type {SecureDefaultsReporter} from "./secureDefaults";
import {jsonBodyParserOptionsFor} from "./webhooks/rawBody";

export type JsonLimit = string | number;

export interface BodyParserOptions {
  jsonLimit?: JsonLimit;
  routeJsonLimits?: Record<string, JsonLimit>;
}

const ENFORCE_JSON_LIMIT = "1mb";
const WARN_JSON_LIMIT = "50mb";
const WARN_THRESHOLD_BYTES = 1024 * 1024;

const matchesPrefix = (path: string, prefix: string): boolean => {
  const bare = prefix.length > 1 ? prefix.replace(/\/+$/, "") : prefix;
  return bare === "/" || path === bare || path.startsWith(`${bare}/`);
};

/** `/todos/123` becomes `/todos`, so ids in paths cannot grow the set of warning keys. */
const firstSegment = (path: string): string => `/${path.split("/")[1] ?? ""}`;

/**
 * Mounts the JSON parser with a per-path limit. The parser for each distinct limit is built once.
 * In warn mode with no explicit limit, the old 50mb limit stays and the first body over 1 MB per
 * path prefix is reported, using the declared Content-Length.
 */
export const createJsonBodyParser = ({
  options,
  reporter,
}: {
  options?: BodyParserOptions;
  reporter: SecureDefaultsReporter;
}): express.RequestHandler => {
  const hasExplicitDefault = options?.jsonLimit !== undefined;
  const defaultLimit =
    options?.jsonLimit ?? (reporter.mode === "enforce" ? ENFORCE_JSON_LIMIT : WARN_JSON_LIMIT);
  const routeLimits = Object.entries(options?.routeJsonLimits ?? {}).sort(
    ([a], [b]) => b.length - a.length
  );

  const parsers = new Map<JsonLimit, express.RequestHandler>();
  const parserFor = (limit: JsonLimit): express.RequestHandler => {
    let parser = parsers.get(limit);
    if (!parser) {
      parser = express.json(jsonBodyParserOptionsFor(limit));
      parsers.set(limit, parser);
    }
    return parser;
  };

  return (req, res, next): void => {
    const routeMatch = routeLimits.find(([prefix]) => matchesPrefix(req.path, prefix));
    const isUnbounded = !routeMatch && !hasExplicitDefault && reporter.mode === "warn";
    if (isUnbounded && req.is("json")) {
      const length = Number(req.headers["content-length"]);
      if (length > WARN_THRESHOLD_BYTES) {
        const key = firstSegment(req.path);
        reporter.report({
          code: "json-limit",
          key,
          message: `A JSON body over 1 MB reached ${key}; the limit is ${WARN_JSON_LIMIT} and becomes ${ENFORCE_JSON_LIMIT}. Set bodyParser.jsonLimit or bodyParser.routeJsonLimits to choose your own.`,
        });
      }
    }
    parserFor(routeMatch ? routeMatch[1] : defaultLimit)(req, res, next);
  };
};
