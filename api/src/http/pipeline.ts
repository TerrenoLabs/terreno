import {randomUUID} from "node:crypto";
import type jwt from "jsonwebtoken";
import qs from "qs";
import type {TerrenoUserModel} from "../auth";
import {isUserDisabled} from "../authGuards";
import type {BetterAuthInstance} from "../betterAuthSetup";
import {
  APIError,
  bodyParserErrorToAPIError,
  isAPIError,
  mongooseErrorToAPIError,
  UnauthorizedError,
} from "../errors";
import {loadMongoose} from "../lazyMongoose";
import {lazyRequire} from "../lazyRequire";
import {logger} from "../logger";
import {
  getCurrentRequestContext,
  type RequestCredential,
  runWithRequestContext,
  setRequestContext,
} from "../requestContext";
import {getSentry} from "../sentryRuntime";
import type {RegisteredUser} from "../types/register";
import type {RawExpress, TerrenoAppHandle} from "./context";
import type {RouteDef, RouteInput, RouteTable} from "./defineRoutes";
import {isReply, parseMultipartRequest, replyToResponse} from "./reply";
import {runStack, type StackContext, type StackStage} from "./stack";

export interface FetchPipelineOptions {
  /** The app a handler reads `locals` and settings from (`ctx.app`). */
  app?: TerrenoAppHandle;
  /** The client address of a request, as the app's trust-proxy setting defines it. */
  /** Most elements the query string may put in one array (qs `arrayLimit`). Defaults to 200. */
  arrayLimit?: number;
  ip?: (request: Request, peerIp?: string) => string | undefined;
  /** Better Auth instance. A session cookie or bearer on the request resolves to the app user. */
  betterAuth?: Pick<BetterAuthInstance, "api">;
  /** Legacy Passport/JWT auth. `false` stops the pipeline from verifying `TOKEN_SECRET` bearers. */
  legacyAuth?: boolean;
  /** Model that holds app users. Defaults to the Mongoose model registered as `User`. */
  userModel?: TerrenoUserModel;
}

export const REQUEST_ID_HEADER = "x-request-id";

const readBearer = (request: Request): string | undefined => {
  const [scheme, value] = (request.headers.get("authorization") ?? "").split(" ");
  if (scheme?.toLowerCase() === "bearer" && value && value !== "null" && value !== "undefined") {
    return value;
  }
  return undefined;
};

const readJwtCookie = (request: Request): string | undefined => {
  const cookies = request.headers.get("cookie") ?? "";
  for (const part of cookies.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === "jwt" && rest.length > 0) {
      return decodeURIComponent(rest.join("="));
    }
  }
  return undefined;
};

/**
 * Records which credential proved the caller, as the Express auth middleware does, so guards
 * such as account security's own-session check answer the same under `toFetch`. A credential an
 * earlier layer recorded is kept.
 */
const recordCredential = (credential: RequestCredential): void => {
  if (!getCurrentRequestContext()?.credential) {
    setRequestContext({credential});
  }
};

// jsonwebtoken needs Node streams, so it loads on first use and stays out of a Workers bundle.
const loadJwt = (): typeof jwt | undefined => lazyRequire<typeof jwt>("jsonwebtoken");

const resolveJwtUser = async (
  token: string,
  userModel: TerrenoUserModel | undefined
): Promise<{handled: boolean; user?: RegisteredUser}> => {
  const secret = process.env.TOKEN_SECRET;
  if (!secret) {
    return {handled: false};
  }
  const jwtLib = loadJwt();
  if (!jwtLib) {
    return {handled: false};
  }
  let decoded: jwt.JwtPayload;
  try {
    decoded = jwtLib.verify(token, secret, {issuer: process.env.TOKEN_ISSUER}) as jwt.JwtPayload;
  } catch (error) {
    // An opaque token (a Better Auth session token) is not ours to reject. A real JWT that
    // fails verification is a 401 so clients refresh their token.
    if (jwtLib.decode(token, {complete: true}) === null) {
      return {handled: false};
    }
    logger.debug(`[fetch] Error decoding token: ${error}`);
    throw new UnauthorizedError({code: "invalid-token", title: "Invalid or expired token"});
  }
  if (!decoded?.id || !userModel) {
    return {handled: true};
  }
  const user = await userModel.findById(decoded.id);
  if (user && isUserDisabled(user)) {
    throw new UnauthorizedError({title: "User is disabled"});
  }
  if (user) {
    recordCredential("jwt");
  }
  return {handled: true, user: (user ?? undefined) as RegisteredUser | undefined};
};

/**
 * Resolves the caller: a legacy bearer JWT verified with `TOKEN_SECRET`, else a Better Auth
 * session (cookie or bearer). Returns undefined for an anonymous request.
 */
export const resolveUser = async ({
  options,
  request,
}: {
  options: FetchPipelineOptions;
  request: Request;
}): Promise<RegisteredUser | undefined> => {
  const userModel =
    options.userModel ?? (loadMongoose()?.models.User as TerrenoUserModel | undefined);
  const token =
    options.legacyAuth === false ? undefined : (readBearer(request) ?? readJwtCookie(request));
  if (token) {
    const jwtResult = await resolveJwtUser(token, userModel);
    if (jwtResult.handled) {
      return jwtResult.user;
    }
  }
  if (!options.betterAuth || !userModel) {
    return undefined;
  }
  const session = await options.betterAuth.api.getSession({headers: request.headers});
  if (!session?.user) {
    return undefined;
  }
  // better-auth loads only when an app configures it, never with the fetch core.
  const betterAuthSetup = lazyRequire<typeof import("../betterAuthSetup")>(
    "../betterAuthSetup",
    () => __dirname
  );
  if (!betterAuthSetup) {
    return undefined;
  }
  // A cookie session on a cross-site write is a forged request, as under Express: anonymous.
  const isForged = await betterAuthSetup.isUntrustedCookieWrite(
    options.betterAuth as unknown as Parameters<typeof betterAuthSetup.isUntrustedCookieWrite>[0],
    {headers: Object.fromEntries(request.headers.entries()), method: request.method},
    String((session as {session?: {token?: unknown}}).session?.token ?? "")
  );
  if (isForged) {
    return undefined;
  }
  const resolved = await betterAuthSetup.resolveBetterAuthAppUser({
    betterAuthUser: session.user as never,
    userModel,
  });
  if (resolved.isDisabled || !resolved.user) {
    return undefined;
  }
  recordCredential("better-auth-session");
  return resolved.user as unknown as RegisteredUser;
};

const compilePath = (path: string): {names: string[]; pattern: RegExp} => {
  const names: string[] = [];
  // Express ignores a trailing slash, so `defineRoutes("/configuration", {"GET /": …})` must
  // answer `/configuration` here too.
  const source = (path.length > 1 ? path.replace(/\/$/, "") : path)
    .split("/")
    .map((segment) => {
      // `*` or a named `*key` (Express 5 style) takes the rest of the path.
      if (segment.startsWith("*")) {
        names.push(segment.slice(1) || "wildcard");
        return "(.*)";
      }
      if (segment.startsWith(":")) {
        names.push(segment.slice(1));
        return "([^/]+)";
      }
      return segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    })
    .join("/");
  return {names, pattern: new RegExp(`^${source}/?$`)};
};

const matchRoute = ({
  method,
  pathname,
  routes,
}: {
  method: string;
  pathname: string;
  routes: RouteDef[];
}): {params: Record<string, string>; route: RouteDef} | undefined => {
  for (const route of routes) {
    if (route.method !== method && route.method !== "ALL") {
      continue;
    }
    const {names, pattern} = compilePath(route.path);
    const match = pattern.exec(pathname);
    if (!match) {
      continue;
    }
    const params: Record<string, string> = {};
    names.forEach((name, index) => {
      params[name] = decodeURIComponent(match[index + 1]);
    });
    return {params, route};
  }
  return undefined;
};

const jsonResponse = ({
  body,
  requestId,
  status,
}: {
  body: unknown;
  requestId: string;
  status: number;
}): Response => {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    headers: {"content-type": "application/json", "x-request-id": requestId},
    status,
  });
};

/** Client errors that arrive as library errors: Mongoose validation and cast, body parsing. */
const toKnownAPIError = (error: unknown): unknown => {
  if (isAPIError(error) || !(error instanceof Error)) {
    return error;
  }
  return mongooseErrorToAPIError(error) ?? bodyParserErrorToAPIError(error) ?? error;
};

/** The error every transport answers with: the APIError body plus the `requestId`. */
export const errorPayload = (
  rawError: unknown,
  requestId: string
): {body: Record<string, unknown>; status: number} => {
  const error = toKnownAPIError(rawError);
  if (isAPIError(error)) {
    return {body: {...error.toJSON(), requestId}, status: error.status};
  }
  logger.error(`[fetch] Unhandled error: ${error}`);
  const apiError = new APIError({status: 500, title: "Internal server error"});
  return {body: {...apiError.toJSON(), requestId}, status: 500};
};

/** Reports a failure nobody handled, with the request id so the report joins the log lines. */
const reportError = ({error, requestId}: {error: unknown; requestId: string}): void => {
  if (isAPIError(error) && (error.status < 500 || error.disableExternalErrorTracking)) {
    return;
  }
  getSentry().captureException(error, {tags: {request_id: requestId}});
};

const errorResponse = ({
  error: rawError,
  omitRequestId = false,
  requestId,
}: {
  error: unknown;
  /** The matched route keeps the `requestId` out of its bodies, error bodies included. */
  omitRequestId?: boolean;
  requestId: string;
}): Response => {
  // Normalized first, so a client's bad input is a 400 that never reaches Sentry.
  const error = toKnownAPIError(rawError);
  reportError({error, requestId});
  const {body, status} = errorPayload(error, requestId);
  if (!omitRequestId) {
    return jsonResponse({body, requestId, status});
  }
  const {requestId: _omitted, ...bodyWithoutRequestId} = body;
  return jsonResponse({body: bodyWithoutRequestId, requestId, status});
};

/** The query exactly as Express's `qs` parser gives it: repeated keys are arrays, brackets nest. */
const parseQuery = (request: Request, arrayLimit: number | undefined): RouteInput["query"] => {
  return qs.parse(new URL(request.url).search.slice(1), {arrayLimit: arrayLimit ?? 200}) as never;
};

const readBody = async (request: Request): Promise<unknown> => {
  if (request.method === "GET") {
    return undefined;
  }
  const text = await request.text();
  if (!text) {
    return {};
  }
  if ((request.headers.get("content-type") ?? "").toLowerCase().includes("urlencoded")) {
    // Same shape Express's urlencoded parser gives: repeated keys become arrays.
    const parsed: Record<string, string | string[]> = {};
    for (const [key, value] of new URLSearchParams(text)) {
      const existing = parsed[key];
      if (existing === undefined) {
        parsed[key] = value;
      } else {
        parsed[key] = Array.isArray(existing) ? [...existing, value] : [existing, value];
      }
    }
    return parsed;
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new APIError({
      code: "invalid-json",
      status: 400,
      title: "Request body is not valid JSON",
    });
  }
};

const headersToObject = (headers: Headers): Record<string, string> => {
  const result: Record<string, string> = {};
  headers.forEach((value, key) => {
    result[key] = value;
  });
  return result;
};

const isJsonRequest = (request: Request): boolean => {
  return (request.headers.get("content-type") ?? "").toLowerCase().includes("json");
};

/**
 * Runs a matched route: auth, body parsing, validation, and the handler. Returns the handler's
 * result and throws its errors, so each adapter renders them its own way. Under Express (`raw`)
 * the parsed `req.body` and `req.query` are reused instead of being read again, and a body that
 * is not JSON is left unread for the handler. An upload is parsed only when the route asks for
 * it, after its permission checks.
 */
export const executeRoute = async ({
  options,
  params,
  raw,
  request,
  requestId,
  route,
  trustRawUser = false,
  userPromise,
}: {
  options: FetchPipelineOptions;
  params: Record<string, string>;
  raw?: RawExpress;
  request: Request;
  requestId?: string;
  route: RouteDef;
  /** The Express auth middleware already ran: `raw.req.user` is the caller, anonymous if unset. */
  trustRawUser?: boolean;
  /** The caller, when a middleware stage already resolved it. Saves a second lookup. */
  userPromise?: Promise<RegisteredUser | undefined>;
}): Promise<unknown> => {
  const user =
    (raw?.req.user as RegisteredUser | undefined) ??
    (trustRawUser ? undefined : await (userPromise ?? resolveUser({options, request})));
  if (!user && !route.allowAnonymous) {
    throw new UnauthorizedError({code: "unauthenticated", title: "Authentication required"});
  }
  const {multipart} = route;
  const readParsedBody = async (): Promise<unknown> => {
    if (multipart) {
      return undefined;
    }
    if (!raw) {
      return readBody(request);
    }
    if (raw.req.body !== undefined) {
      return raw.req.body;
    }
    return isJsonRequest(request) ? readBody(request) : undefined;
  };
  // Clone before the body is parsed: a signature check needs the exact bytes that were sent.
  const rawBody = route.rawBody
    ? (raw?.req.rawBody ?? Buffer.from(await request.clone().arrayBuffer()))
    : undefined;
  const input: RouteInput = {
    app: raw ? (raw.req.app as TerrenoAppHandle) : options.app,
    body: await readParsedBody(),
    headers: headersToObject(request.headers),
    ip: raw ? raw.req.ip : options.ip?.(request),
    loadUpload: multipart
      ? () =>
          parseMultipartRequest({
            maxBytes: multipart.maxBytes,
            optional: multipart.optional,
            request,
          })
      : undefined,
    params,
    query: raw ? raw.req.query : parseQuery(request, options.arrayLimit),
    raw,
    rawBody,
    request,
    requestId:
      requestId ?? raw?.req.requestId ?? request.headers.get(REQUEST_ID_HEADER) ?? undefined,
    transport: raw ? "rest" : "fetch",
    url: request.url,
    user,
  };
  return route.handle(input);
};

/** The JSON a handler result is sent as: `{data}` unless the route unwraps its response. */
export const resultPayload = ({result, route}: {result: unknown; route: RouteDef}): unknown => {
  return route.unwrapResponse ? result : {data: result ?? null};
};

/**
 * Plain-object bodies carry the `requestId`, as TerrenoApp's `res.json` wrapper adds it under
 * Express. Arrays and primitives are left as they are.
 */
const withRequestId = ({body, requestId}: {body: unknown; requestId: string}): unknown => {
  if (body !== null && typeof body === "object" && !Array.isArray(body)) {
    return {...(body as Record<string, unknown>), requestId};
  }
  return body;
};

const renderResult = ({
  requestId,
  result,
  route,
}: {
  requestId: string;
  result: unknown;
  route: RouteDef;
}): Response => {
  const tagged = (body: unknown): unknown =>
    route.omitRequestId ? body : withRequestId({body, requestId});
  if (isReply(result)) {
    const sent =
      result.kind === "json" && !result.omitRequestId
        ? {...result, body: tagged(result.body)}
        : result;
    return replyToResponse(sent, {[REQUEST_ID_HEADER]: requestId});
  }
  return jsonResponse({
    body: tagged(resultPayload({result, route})),
    requestId,
    status: route.status,
  });
};

/**
 * Runs `callback` in the active request scope, or opens one when the request has none (a plain
 * Express app or a fetch handler, where no request-context middleware ran).
 */
export const withRequestScope = <T>(requestId: string, callback: () => Promise<T>): Promise<T> => {
  if (getCurrentRequestContext()) {
    return callback();
  }
  return runWithRequestContext({requestId}, callback);
};

/** Copies the headers stages collected (CORS, rate limit) onto the response the request ends with. */
const withStackHeaders = ({ctx, response}: {ctx: StackContext; response: Response}): Response => {
  ctx.headers.forEach((value, key) => {
    if (key === "vary") {
      response.headers.append(key, value);
      return;
    }
    response.headers.set(key, value);
  });
  return response;
};

/**
 * Runs one request through the middleware stack, route matching, auth, validation, the handler,
 * and `{data}` wrapping.
 */
export const handleFetchRequest = async ({
  options: baseOptions,
  peerIp,
  request,
  stack,
  table,
}: {
  options: FetchPipelineOptions;
  /** The connection's socket address, from the runtime. */
  peerIp?: string;
  request: Request;
  stack: StackStage[];
  table: RouteTable;
}): Promise<Response> => {
  const requestId = request.headers.get(REQUEST_ID_HEADER) ?? randomUUID();
  // Handlers read `ctx.ip`: the forwarded address the trust setting allows, else the socket's.
  const options: FetchPipelineOptions = {
    ...baseOptions,
    ip: (req) => baseOptions.ip?.(req, peerIp) ?? peerIp,
  };
  return runWithRequestContext({requestId}, async () => {
    let userPromise: Promise<RegisteredUser | undefined> | undefined;
    const ctx: StackContext = {
      headers: new Headers(),
      peerIp,
      request,
      requestId,
      resolveUser: () => {
        userPromise ??= resolveUser({options, request: ctx.request});
        return userPromise;
      },
    };
    let matchedRoute: RouteDef | undefined;
    try {
      const response = await runStack({
        ctx,
        final: async () => {
          const matched = matchRoute({
            method: ctx.request.method.toUpperCase(),
            pathname: new URL(ctx.request.url).pathname,
            routes: table.routes,
          });
          if (!matched) {
            throw new APIError({code: "route-not-found", status: 404, title: "Not found"});
          }
          const {params, route} = matched;
          matchedRoute = route;
          if (route.raw) {
            // Protocol endpoints read their own credentials, so a bad token is theirs to judge.
            const rawUser = await ctx.resolveUser().catch(() => undefined);
            const rawResponse = await route.raw({
              params,
              request: ctx.request,
              requestId,
              user: rawUser,
            });
            if (!rawResponse.headers.has(REQUEST_ID_HEADER)) {
              rawResponse.headers.set(REQUEST_ID_HEADER, requestId);
            }
            return rawResponse;
          }
          const result = await executeRoute({
            options,
            params,
            request: ctx.request,
            requestId,
            route,
            userPromise: route.allowAnonymous && !userPromise ? undefined : ctx.resolveUser(),
          });
          return renderResult({requestId, result, route});
        },
        stages: stack,
      });
      return withStackHeaders({ctx, response});
    } catch (error) {
      return withStackHeaders({
        ctx,
        response: errorResponse({
          error,
          omitRequestId: matchedRoute?.omitRequestId,
          requestId,
        }),
      });
    }
  });
};
