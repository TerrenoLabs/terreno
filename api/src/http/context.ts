import {randomUUID} from "node:crypto";
import type {Request, Response} from "express";
import {APIError} from "../errors";
import {logger, type ScopedLogger} from "../logger";
import {getCurrentRequestContext} from "../requestContext";

/** How a handler was reached. `express` is the legacy transport, `direct` skips HTTP entirely. */
export type FetchTransport = "direct" | "express" | "fetch";

/**
 * The Express request and response behind a handler call. Set only when the route is served by
 * `toExpress`; undefined under `toFetch` and direct calls.
 */
export interface RawExpress {
  req: Request;
  res: Response;
}

export const RAW_UNAVAILABLE_CODE = "raw-unavailable";

const rawUnavailable = (property: string): APIError => {
  return new APIError({
    code: RAW_UNAVAILABLE_CODE,
    detail:
      `The handler used res.${property}, which only exists under Express. ` +
      "Return a value from the handler instead of writing to the response.",
    status: 500,
    title: "Raw response unavailable",
  });
};

/**
 * Stand-in for the Express response on transports that have none. Touching any property throws
 * `raw-unavailable`, so a handler that writes to `res` fails loudly instead of silently.
 */
export const createRawUnavailableResponse = (): Response => {
  return new Proxy({} as Response, {
    get: (_target, property) => {
      // Promise resolution probes `then`; symbols are runtime internals (inspect, toPrimitive).
      if (property === "then" || typeof property === "symbol") {
        return undefined;
      }
      throw rawUnavailable(property);
    },
  });
};

export interface PlainRequestInit {
  body?: unknown;
  headers?: Record<string, string>;
  method?: string;
  params?: Record<string, string>;
  query?: unknown;
  user?: Request["user"];
}

/** A plain object shaped like the parts of `req` that action handlers read. */
export const createPlainRequest = (init: PlainRequestInit): Request => {
  return {
    body: init.body ?? {},
    headers: init.headers ?? {},
    isMCPRequest: false,
    method: init.method ?? "POST",
    params: init.params ?? {},
    query: init.query ?? {},
    user: init.user,
  } as unknown as Request;
};

/**
 * A request-shaped object for a route served without Express (`toFetch`), so hooks and executors
 * read the same members they read from an Express request.
 */
export const plainRouteRequest = ({
  input,
  method,
}: {
  input: {
    body?: unknown;
    headers: Record<string, string>;
    params: Record<string, string>;
    query?: unknown;
    user?: unknown;
  };
  method: string;
}): Request => {
  return {
    ...createPlainRequest({
      body: input.body,
      headers: input.headers,
      method,
      params: input.params,
      query: input.query,
      user: input.user as Request["user"],
    }),
    transport: "fetch",
  } as unknown as Request;
};

/** The transport a hook runs under. `rest` is the Express route; `direct` is a plain call. */
export type HookTransport = "direct" | "fetch" | "mcp" | "rest" | "sync";

/** What `req.app` was used for in hooks: `locals` and `get` (auth options). */
export type TerrenoAppHandle = Pick<import("express").Application, "get" | "locals">;

const appByOptions = new WeakMap<object, TerrenoAppHandle>();

/** Remembers the real app a router's options run on, for transports that have no `req.app`. */
export const bindOptionsApp = (options: object, app: TerrenoAppHandle): void => {
  appByOptions.set(options, app);
};

export const appForOptions = (options: object): TerrenoAppHandle | undefined =>
  appByOptions.get(options);

/** The app handle for a transport with no Express app behind it: empty `locals`, `get` is a no-op. */
export const createAppStub = (): TerrenoAppHandle =>
  ({get: () => undefined, locals: {}}) as unknown as TerrenoAppHandle;

// Only members a plain `express.Request` has. Anything the api package adds by augmentation
// (`requestId`, `sessionId`, ...) is declared below instead: the augmentation is not visible to a
// package compiled against the built `@terreno/api`, and a `Pick` of a missing member there would
// make `express.Request` unassignable to `HookContext`.
type ExpressFields =
  | "body"
  | "cookies"
  | "get"
  | "header"
  | "headers"
  | "hostname"
  | "ip"
  | "ips"
  | "method"
  | "originalUrl"
  | "path"
  | "protocol"
  | "query"
  | "url";

/** `req.user` as the consuming app typed it (Passport or `@terreno/api/expressUser`). */
export type HookUser = Request extends {user?: infer U} ? U : unknown;

/**
 * The argument hooks receive where they used to get `express.Request`. Every required member is
 * one a plain `express.Request` has and the ctx-only fields are optional, so an `express.Request`
 * is assignable to it and hooks annotated with the old type keep compiling.
 */
export type HookContext = Pick<Request, ExpressFields> & {
  app: TerrenoAppHandle;
  params: Request["params"];
  user?: HookUser;
  log?: ScopedLogger;
  membership?: unknown;
  organization?: unknown;
  /**
   * The real Express request, which also answers `raw.req` (itself) and `raw.res`, the shape
   * route handlers get. REST only; reading it under `toFetch` throws `raw-unavailable`.
   */
  raw?: Request;
  request?: unknown;
  requestId?: string;
  sessionId?: string;
  transport?: HookTransport;
};

const CONTEXT_MARKER = Symbol.for("terreno.hookContext");
// Written through the context to rename the source of later raw-access records.
const HOOK_SOURCE = Symbol.for("terreno.hookSource");

const hookOwners = new WeakMap<object, string>();

/** Remembers which route path a modelRouter options object belongs to, for hook names. */
export const registerHookOwner = (options: object, path: string): void => {
  // Index scan, not a regex: a path is caller data, and /^\/+|\/+$/ backtracks on long runs of "/".
  let start = 0;
  let end = path.length;
  while (start < end && path[start] === "/") {
    start += 1;
  }
  while (end > start && path[end - 1] === "/") {
    end -= 1;
  }
  const owner = path.slice(start, end);
  if (owner) {
    hookOwners.set(options, owner);
  }
};

/**
 * Names the hook about to run on `ctx` (`todos.preCreate`), so a raw-access record made inside
 * it says which hook read the Express-only member.
 */
export const nameHook = ({
  ctx,
  fallbackOwner,
  hook,
  options,
}: {
  ctx: HookContext;
  /** Used when the options never went through a path-first `modelRouter`. */
  fallbackOwner?: string;
  hook: string;
  options: object;
}): void => {
  (ctx as unknown as Bag)[HOOK_SOURCE] =
    `${hookOwners.get(options) ?? fallbackOwner ?? "modelRouter"}.${hook}`;
};

const HOOK_CONTEXT_KEYS = new Set<string>([
  "app",
  "body",
  "cookies",
  "get",
  "header",
  "headers",
  "hostname",
  "ip",
  "ips",
  "log",
  // The document the REST permission check loaded; undefined outside REST.
  "obj",
  "method",
  "membership",
  "organization",
  "originalUrl",
  "params",
  "path",
  "protocol",
  "query",
  "raw",
  "request",
  "requestId",
  "sessionId",
  "transport",
  "url",
  "user",
]);

// Members probed by promise resolution, serializers and inspectors; never a raw access.
const INERT_KEYS = new Set<string>([
  "then",
  "toJSON",
  "constructor",
  "asymmetricMatch",
  // Set by the framework itself (never by an app) to let admin writes touch user identity.
  "terrenoAllowUserAdminWrite",
]);

// `terreno*` members are scratch values the framework hands from one hook to the next (never an
// Express member), so reading one is never a raw access.
const isFrameworkKey = (property: string): boolean => property.startsWith("terreno");

export interface RawAccessRecord {
  member: string;
  /** The hook or route that read it, when the caller named one. */
  source?: string;
  /** True when no Express request existed (`toFetch`), so the read threw. */
  unavailable?: boolean;
}

// Keyed by source, member and availability so a long-running server records each distinct read
// once instead of growing by one entry per request.
const rawAccessRecords = new Map<string, RawAccessRecord>();

const recordRawAccess = (record: RawAccessRecord): void => {
  const key = `${record.source ?? ""}:${record.member}:${record.unavailable ? 1 : 0}`;
  if (!rawAccessRecords.has(key)) {
    rawAccessRecords.set(key, record);
  }
};

/** Express-only reads seen under `toExpress`, for the doctor's `express-only-member` warning. */
export const getRawAccessRecords = (): RawAccessRecord[] => [...rawAccessRecords.values()];

export const clearRawAccessRecords = (): void => {
  rawAccessRecords.clear();
};

const rawMemberUnavailable = (member: string): APIError => {
  return new APIError({
    code: RAW_UNAVAILABLE_CODE,
    detail: `${member} needs an Express request`,
    status: 500,
    title: "Raw request unavailable",
  });
};

export interface CreateContextInit {
  app?: TerrenoAppHandle;
  /** An Express request, a request-shaped object, or an existing context. */
  req?: unknown;
  /** Names the hook or route in raw-access records. */
  source?: string;
  transport?: HookTransport;
  user?: object;
}

type Bag = Record<string | symbol, unknown>;

const isExpressRequest = (value: Bag): boolean => {
  return typeof value.get === "function" && "app" in value && "res" in value;
};

const headerFrom =
  (headers: Record<string, unknown>) =>
  (name: string): string | undefined => {
    const value = headers[name.toLowerCase()];
    return Array.isArray(value) ? String(value[0]) : (value as string | undefined);
  };

// `ctx.raw` over REST: the request, answering `req` with itself so `raw.req` and `raw.res` work.
const createHookRaw = (req: Request): Request =>
  new Proxy(req, {
    get: (target, property) =>
      property === "req" ? target : Reflect.get(target, property, target),
  });

const createRestContext = (req: Request, initialSource?: string): HookContext => {
  let source = initialSource;
  const handler: ProxyHandler<Request> = {
    get: (target, property) => {
      if (property === CONTEXT_MARKER) {
        return true;
      }
      if (typeof property === "symbol" || INERT_KEYS.has(property)) {
        return Reflect.get(target, property, target);
      }
      if (property === "transport") {
        return "rest";
      }
      if (property === "raw") {
        recordRawAccess({member: "raw", source});
        return createHookRaw(target);
      }
      if (property === "log") {
        return logger;
      }
      if (property === "request") {
        return undefined;
      }
      if (property === "requestId") {
        return target.requestId ?? getCurrentRequestContext()?.requestId;
      }
      if (!HOOK_CONTEXT_KEYS.has(property) && !isFrameworkKey(property)) {
        recordRawAccess({member: property, source});
      }
      const value = Reflect.get(target, property, target);
      // The Express app is itself a function; binding it would hide `locals` and `get`.
      if (property === "app") {
        return value;
      }
      return typeof value === "function" ? value.bind(target) : value;
    },
    // Writes go to the real request so later hooks, responseHandler and middleware see them.
    set: (target, property, value) => {
      if (property === HOOK_SOURCE) {
        source = value as string;
        return true;
      }
      return Reflect.set(target, property, value, target);
    },
  };
  return new Proxy(req, handler) as unknown as HookContext;
};

const createPlainContext = (
  transport: HookTransport,
  source: Bag,
  init: CreateContextInit
): HookContext => {
  const headers = (source.headers as Record<string, unknown> | undefined) ?? {};
  let hookSource = init.source;
  const store: Bag = {
    ...source,
    app: init.app ?? source.app ?? {get: () => undefined, locals: {}},
    body: source.body ?? {},
    get: headerFrom(headers),
    header: headerFrom(headers),
    headers,
    log: logger,
    params: source.params ?? {},
    query: source.query ?? {},
    requestId: source.requestId ?? getCurrentRequestContext()?.requestId ?? randomUUID(),
    transport,
    user: (init.user ?? source.user) as Request["user"],
  };
  const handler: ProxyHandler<Bag> = {
    get: (target, property) => {
      if (property === CONTEXT_MARKER) {
        return true;
      }
      if (typeof property === "symbol" || INERT_KEYS.has(property)) {
        return Reflect.get(target, property);
      }
      if (property === "raw" && transport === "fetch") {
        recordRawAccess({member: "raw", source: hookSource, unavailable: true});
        throw rawMemberUnavailable("raw");
      }
      if (property in target || HOOK_CONTEXT_KEYS.has(property) || isFrameworkKey(property)) {
        return target[property];
      }
      recordRawAccess({member: property, source: hookSource, unavailable: true});
      throw rawMemberUnavailable(property);
    },
    // The one shared object carries writes from one hook to the next in the same operation.
    set: (target, property, value) => {
      if (property === HOOK_SOURCE) {
        hookSource = value as string;
        return true;
      }
      return Reflect.set(target, property, value);
    },
  };
  return new Proxy(store, handler) as unknown as HookContext;
};

/**
 * Build the context handed to every hook, for REST, MCP, sync mutations, bulk and direct calls.
 * Pass an existing context and it is returned as is, so one operation shares one object.
 */
export const createContext = (init: CreateContextInit = {}): HookContext => {
  const source = (init.req ?? {}) as Bag;
  if (source[CONTEXT_MARKER] === true) {
    return source as unknown as HookContext;
  }
  if (init.transport !== "mcp" && init.transport !== "sync" && isExpressRequest(source)) {
    return createRestContext(source as unknown as Request, init.source);
  }
  const transport =
    init.transport ??
    (source.isMCPRequest === true
      ? "mcp"
      : ((source.transport as HookTransport | undefined) ?? "direct"));
  return createPlainContext(transport, source, init);
};
