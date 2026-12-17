import {randomUUID} from "node:crypto";
import express from "express";
import type {RouteDef} from "./defineRoutes";
import {
  errorPayload,
  executeRoute,
  type FetchPipelineOptions,
  REQUEST_ID_HEADER,
  resultPayload,
  withRequestScope,
} from "./pipeline";
import {isReply, sendReplyToExpress} from "./reply";
import {type RouteSource, toRouteTable} from "./toFetch";

export interface ToExpressOptions extends FetchPipelineOptions {
  /**
   * Pass handler errors to Express's `next(error)` instead of answering with the JSON error
   * body. Use it inside a `TerrenoApp`, whose error middleware logs and reports the error.
   */
  forwardErrors?: boolean;
  /**
   * Express middleware attached to each route, after Express matches it and before its handler.
   * For Express-only concerns that need the route's path, such as OpenAPI documentation.
   */
  before?: express.RequestHandler[];
  /**
   * Express middleware for the whole mount: it runs for every request that reaches these
   * routes, matched or not, so what it sets up (request fields, an async scope) also reaches
   * the handlers mounted after this one. Mounted without a path, that is every request.
   */
  mountMiddleware?: express.RequestHandler[];
  /**
   * `req.user` alone decides who the caller is, and a request without one is anonymous. Set it
   * when auth middleware runs before the mount, so the routes never read credentials again.
   */
  trustRawUser?: boolean;
}

/** Express 5 hands a named wildcard back as an array of segments; the fetch core wants a path. */
const flattenParams = (params: express.Request["params"]): Record<string, string> => {
  return Object.fromEntries(
    Object.entries(params).map(([key, value]) => [
      key,
      Array.isArray(value) ? value.join("/") : (value ?? ""),
    ])
  );
};

/** The fetch core spells a rest-of-path segment `*`; Express 5 needs it named. */
const expressPath = (path: string): string => path.replace(/\/\*$/, "/*wildcard");

const BODYLESS_METHODS = new Set(["GET", "HEAD"]);

/**
 * The web `Request` body: `req.rawBody` when a body parser stashed it, else the unread request
 * stream. Nothing is copied or drained until the pipeline reads it, so a handler that reads
 * `raw.req` itself still gets the stream.
 */
const webRequestBody = (req: express.Request): ReadableStream<Uint8Array> | undefined => {
  if (BODYLESS_METHODS.has(req.method)) {
    return undefined;
  }
  let isStarted = false;
  let onData: ((chunk: Buffer) => void) | undefined;
  let onEnd: (() => void) | undefined;
  let onError: ((error: Error) => void) | undefined;
  return new ReadableStream<Uint8Array>(
    {
      cancel: () => {
        // The reader gave up (an over-limit upload): stop touching the closed controller and
        // discard the rest of the body so Express can still answer.
        if (onData) {
          req.off("data", onData);
        }
        if (onEnd) {
          req.off("end", onEnd);
        }
        if (onError) {
          req.off("error", onError);
        }
        req.on("error", () => undefined);
        req.resume();
      },
      pull: (controller) => {
        if (isStarted) {
          // The consumer is reading again: let the socket flow.
          req.resume();
          return;
        }
        isStarted = true;
        if (req.rawBody) {
          controller.enqueue(new Uint8Array(req.rawBody));
          controller.close();
          return;
        }
        if (req.readableEnded) {
          controller.close();
          return;
        }
        onData = (chunk: Buffer): void => {
          controller.enqueue(new Uint8Array(chunk));
          // Stop reading from the socket until the consumer catches up.
          if ((controller.desiredSize ?? 1) <= 0) {
            req.pause();
          }
        };
        onEnd = (): void => {
          controller.close();
        };
        onError = (error: Error): void => {
          controller.error(error);
        };
        req.on("data", onData);
        req.on("end", onEnd);
        req.on("error", onError);
      },
    },
    // Zero keeps the stream from pulling before someone reads it.
    {highWaterMark: 0}
  );
};

/** Translates an Express request to a web `Request` with the same URL, method, and headers. */
const expressToWebRequest = (req: express.Request): Request => {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value !== undefined) {
      headers.set(key, Array.isArray(value) ? value.join(", ") : value);
    }
  }
  const body = webRequestBody(req);
  return new Request(`${req.protocol}://${req.get("host") ?? "localhost"}${req.originalUrl}`, {
    body,
    duplex: body ? "half" : undefined,
    headers,
    method: req.method,
  } as RequestInit);
};

/**
 * One fetch-core route as an Express handler. Express has already matched the path, so the
 * route's params come from `req.params`. The handler gets `ctx.raw = {req, res}`.
 */
export const routeToExpressHandler = (
  route: RouteDef,
  options: ToExpressOptions = {}
): express.RequestHandler => {
  const {
    before: _before,
    forwardErrors = false,
    mountMiddleware: _mountMiddleware,
    trustRawUser = false,
    ...pipelineOptions
  } = options;
  return (req, res, next): void => {
    const requestId = req.requestId ?? req.get(REQUEST_ID_HEADER) ?? randomUUID();
    if (!res.getHeader(REQUEST_ID_HEADER)) {
      res.setHeader("X-Request-ID", requestId);
    }
    const run = async (): Promise<void> => {
      let result: unknown;
      try {
        result = await executeRoute({
          options: pipelineOptions,
          params: flattenParams(req.params),
          raw: {req, res},
          request: expressToWebRequest(req),
          requestId,
          route,
          trustRawUser,
        });
      } catch (error) {
        // Once the handler has written to `res`, only Express can end the response.
        if (forwardErrors || res.headersSent) {
          next(error);
          return;
        }
        const {body, status} = errorPayload(error, requestId);
        res.status(status).json(body);
        return;
      }
      // A handler that answered through `ctx.raw.res` has nothing left to write.
      if (res.headersSent) {
        return;
      }
      if (isReply(result)) {
        await sendReplyToExpress(result, res);
        return;
      }
      const payload = resultPayload({result, route});
      res.status(route.status);
      if (payload === undefined) {
        res.end();
        return;
      }
      res.json(payload);
    };
    withRequestScope(requestId, run).catch(next);
  };
};

const EXPRESS_METHODS = {
  ALL: "all",
  DELETE: "delete",
  GET: "get",
  PATCH: "patch",
  POST: "post",
  PUT: "put",
} as const;

/**
 * Mounts route tables and modelRouter registrations on Express: `app.use(toExpress(table))`.
 * Each route runs through the same pipeline as `toFetch`, reusing the body Express already
 * parsed and `req.user` when auth middleware set it. A path no route matches falls through to
 * the next Express handler.
 */
export const toExpress = (
  source: RouteSource | RouteSource[],
  options: ToExpressOptions = {}
): express.Router => {
  const sources = Array.isArray(source) ? source : [source];
  const {before = [], mountMiddleware = [], ...handlerOptions} = options;
  const router = express.Router();
  for (const middleware of mountMiddleware) {
    router.use(middleware);
  }
  // Raw routes answer with a web `Response`, which only the fetch core serves.
  for (const route of sources.flatMap((entry) => toRouteTable(entry).routes)) {
    if (route.raw) {
      continue;
    }
    router[EXPRESS_METHODS[route.method]](
      expressPath(route.path),
      ...before,
      routeToExpressHandler(route, handlerOptions)
    );
  }
  return router;
};
