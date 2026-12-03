import type {IncomingMessage, OutgoingMessage} from "node:http";
import express, {type Request} from "express";

import type {SecureDefaultsReporter} from "./secureDefaults";
import {captureRawBody, jsonBodyParserOptionsFor} from "./webhooks/rawBody";

export type JsonLimit = string | number;

export interface BodyParserOptions {
  jsonLimit?: JsonLimit;
  /** Path prefixes (besides `WebhooksApp` routes) whose requests keep `req.rawBody`. */
  rawBodyPaths?: string[];
  routeJsonLimits?: Record<string, JsonLimit>;
}

const ENFORCE_JSON_LIMIT = "1mb";
const WARN_JSON_LIMIT = "50mb";
const WARN_THRESHOLD_BYTES = 1024 * 1024;

const matchesPrefix = (path: string, prefix: string): boolean => {
  const bare = prefix.length > 1 ? prefix.replace(/\/+$/, "") : prefix;
  return bare === "/" || path === bare || path.startsWith(`${bare}/`);
};

/**
 * Builds the body parser `verify` hook that decides who gets `req.rawBody`.
 * enforce: only requests under `paths`. warn: every request, but reading it elsewhere is reported
 * once per first path segment.
 */
export const createRawBodyCapture = ({
  paths,
  reporter,
}: {
  paths: string[];
  reporter: SecureDefaultsReporter;
}): ((req: IncomingMessage, res: OutgoingMessage, buf: Buffer) => void) => {
  return (req, res, buf): void => {
    const path = (req as Request).path ?? req.url?.split("?")[0] ?? "/";
    if (paths.some((prefix) => matchesPrefix(path, prefix))) {
      captureRawBody(req, res, buf);
      return;
    }
    if (reporter.mode === "enforce" || !Buffer.isBuffer(buf)) {
      return;
    }
    const copy = Buffer.from(buf);
    Object.defineProperty(req, "rawBody", {
      configurable: true,
      enumerable: true,
      get: (): Buffer => {
        const key = firstSegment(path);
        reporter.report({
          code: "raw-body",
          key,
          message: `req.rawBody was read on ${key}, which is not a webhook route; rawBody is only captured for WebhooksApp routes. Add the path to bodyParser.rawBodyPaths to keep it.`,
        });
        return copy;
      },
      set: (value: Buffer | undefined): void => {
        Object.defineProperty(req, "rawBody", {
          configurable: true,
          enumerable: true,
          value,
          writable: true,
        });
      },
    });
  };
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
  verify,
}: {
  options?: BodyParserOptions;
  reporter: SecureDefaultsReporter;
  verify?: (req: IncomingMessage, res: OutgoingMessage, buf: Buffer) => void;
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
      parser = express.json(jsonBodyParserOptionsFor(limit, verify));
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
