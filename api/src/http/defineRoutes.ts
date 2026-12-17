import type {ZodType} from "zod";
import {APIError, ValidationError} from "../errors";
import {logger} from "../logger";
import type {PermissionMethod} from "../permissions";
import {checkPermissions, Permissions} from "../permissions";
import type {RegisteredUser} from "../types/register";
import type {RawExpress, TerrenoAppHandle} from "./context";
import {createAppStub} from "./context";
import {
  isMultipartBody,
  type MultipartBody,
  type ParsedMultipart,
  type UploadedFile,
} from "./reply";
import {flattenZodFieldErrors} from "./zodErrors";

type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** `ALL` answers every method; a route table built by TerrenoApp uses it for protocol endpoints. */
type RouteMethod = HttpMethod | "ALL";

/** What a raw route sees: the web request itself, with the caller already resolved if possible. */
interface RawRouteInput {
  params: Record<string, string>;
  request: Request;
  requestId: string;
  /** Undefined for an anonymous caller or credentials the pipeline could not verify. */
  user: RegisteredUser | undefined;
}

/** What a route needs to run, independent of the transport that delivered it. */
export interface RouteInput {
  /** The app the route runs on (`locals`, settings); a stub when the transport has none. */
  app?: TerrenoAppHandle;
  /** The client address, when the transport knows it. */
  ip?: string;
  /** The web `Request` as received. */
  request?: Request;
  requestId?: string;
  transport?: "fetch" | "rest";
  body?: unknown;
  headers: Record<string, string>;
  /**
   * Reads the multipart upload, set for a route whose body is `multipart()`. The route calls it
   * after its permission checks, so a denied caller's upload is never buffered.
   */
  loadUpload?: () => Promise<ParsedMultipart>;
  params: Record<string, string>;
  query?: unknown;
  /** The unparsed request body, set for a route declared with `rawBody: true`. */
  rawBody?: Buffer;
  /** The Express request and response, set by `toExpress` only. */
  raw?: RawExpress;
  /** The request URL as received, for a route that decides on the exact path and query. */
  url: string;
  user: RegisteredUser | undefined;
}

export interface RouteDef {
  allowAnonymous: boolean;
  /** Runs permissions, validation, and the handler. Returns the unwrapped result. */
  handle: (input: RouteInput) => Promise<unknown>;
  method: RouteMethod;
  /**
   * Answers with a web `Response` instead of a JSON result. For protocol endpoints that own
   * their wire format (Better Auth, MCP, OpenAPI). `toFetch` serves them; `toExpress` does not.
   * A trailing `*` path segment matches the rest of the path.
   */
  raw?: (input: RawRouteInput) => Promise<Response>;
  /** Set when the route reads a multipart upload; the pipeline parses it into `files`. */
  multipart?: {maxBytes: number; optional?: boolean};
  /** Leave the `requestId` out of the JSON body; the `X-Request-ID` header still carries it. */
  omitRequestId?: boolean;
  /** Full path with `:param` segments. */
  path: string;
  /** Set when the handler needs the unparsed body, for example to check a webhook signature. */
  rawBody?: boolean;
  status: number;
  unwrapResponse: boolean;
}

export interface RouteTable {
  routes: RouteDef[];
}

/**
 * A table whose routes were declared relative to a sub-router, with the mount path put back so
 * `toFetch` matches the same full paths Express serves.
 */
export const prefixRoutes = (prefix: string, table: RouteTable): RouteTable => {
  return {routes: table.routes.map((route) => ({...route, path: `${prefix}${route.path}`}))};
};

export interface RouteHandlerContext<TBody, TQuery> {
  /** The app the route runs on: `locals` and settings, the same handle hooks get as `ctx.app`. */
  app: TerrenoAppHandle;
  body: TBody;
  /** Uploaded files, for a route whose body is `multipart()`. */
  files: UploadedFile[];
  /** Reads a request header, case-insensitively, like `req.get`. */
  get: (name: string) => string | undefined;
  headers: Record<string, string>;
  /** The client address; undefined when the transport cannot tell. */
  ip: string | undefined;
  /** A logger; request id and user are added by the request scope. */
  log: typeof logger;
  params: Record<string, string>;
  query: TQuery;
  /** The web `Request` as received (its body may already be read). */
  request: Request | undefined;
  /** The id that joins this request's log lines, the `X-Request-ID` header, and error bodies. */
  requestId: string | undefined;
  /** Which adapter runs the route. */
  transport: "fetch" | "rest";
  /** The unparsed request body bytes, set when the route is declared with `rawBody: true`. */
  rawBody?: Buffer;
  /**
   * Escape hatch for Express-only fields such as `raw.req.ip`. Set when the route is mounted
   * with `toExpress`; undefined under `toFetch`, so a handler that reads it is not portable.
   */
  raw?: RawExpress;
  user: RegisteredUser | undefined;
}

export interface RouteSpec<TBody = unknown, TQuery = unknown, TResponse = unknown> {
  allowAnonymous?: boolean;
  body?: ZodType<TBody> | MultipartBody;
  handler: (ctx: RouteHandlerContext<TBody, TQuery>) => TResponse | Promise<TResponse>;
  /**
   * Leave the `requestId` out of the JSON body under `toFetch`, error bodies included. For routes
   * Express mounts ahead of the app's `requestId` wrapper, whose bodies never carried it.
   */
  omitRequestId?: boolean;
  permissions: PermissionMethod<unknown>[];
  query?: ZodType<TQuery>;
  /** Hand the handler the unparsed body bytes as `ctx.rawBody`. */
  rawBody?: boolean;
  response?: ZodType<TResponse>;
  status?: number;
  /**
   * Send the handler's return value as the whole response body instead of wrapping it as
   * `{data}`. An `undefined` return sends an empty body.
   */
  unwrapResponse?: boolean;
}

/**
 * A route spec with its schema types erased: body and query are `unknown`. `handler` is declared
 * as a method so a spec whose handler is typed from its own schemas (`RouteSpec<TBody, TQuery>`)
 * is still assignable. The schemas validate both at runtime before the handler runs.
 */
interface AnyRouteSpec
  extends Omit<RouteSpec<unknown, unknown, unknown>, "body" | "handler" | "query" | "response"> {
  body?: ZodType<unknown> | MultipartBody;
  handler(ctx: RouteHandlerContext<unknown, unknown>): unknown;
  query?: ZodType<unknown>;
  response?: ZodType<unknown>;
}

/** A route spec without its schemas and handler, which `defineRoutes` types per route. */
type RouteSpecBase = Omit<AnyRouteSpec, "body" | "handler" | "query">;

/** Each route's handler, typed from the body and query types inferred for that route. */
type RouteHandlers<TBodies, TQueries> = {
  [K in keyof TBodies]: {
    handler(
      ctx: RouteHandlerContext<TBodies[K], K extends keyof TQueries ? TQueries[K] : unknown>
    ): unknown;
  };
};

const ROUTE_KEY = /^(GET|POST|PUT|PATCH|DELETE) (\/\S*)$/;

const parseWithSchema = <T>({
  code,
  detail,
  schema,
  value,
}: {
  code: string;
  detail: string;
  schema: ZodType<T> | undefined;
  value: unknown;
}): T => {
  if (!schema) {
    return value as T;
  }
  const parsed = schema.safeParse(value);
  if (parsed.success) {
    return parsed.data;
  }
  throw new ValidationError({
    code,
    detail,
    fields: flattenZodFieldErrors(parsed.error.flatten().fieldErrors),
    title: "Validation failed",
  });
};

const specificityKey = (path: string): string[] =>
  path.split("/").map((segment) => {
    if (segment.startsWith("*")) {
      return "2";
    }
    return segment.startsWith(":") ? "1" : `0${segment}`;
  });

const compareSpecificity = (a: string[], b: string[]): number => {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) {
      return a[i] < b[i] ? -1 : 1;
    }
  }
  return 0;
};

/**
 * Orders routes so a literal segment comes before a `:param`, and both before a `*`, in the same place (`/help/search`
 * before `/help/:id`). Both the fetch core and Express answer with the first match, so a table
 * routes the same whatever order its keys were written in. The sort is stable otherwise.
 */
export const sortRoutesBySpecificity = <R extends {path: string}>(routes: R[]): R[] =>
  routes
    .map((route) => ({key: specificityKey(route.path), route}))
    .sort((a, b) => compareSpecificity(a.key, b.key))
    .map(({route}) => route);

/**
 * Declares plain-function routes: `defineRoutes("/todos", {"POST /bulk": {permissions, body,
 * handler}})`. Handler `body` and `query` are typed from their zod schemas. The returned table
 * is served by `toFetch` or mounted on Express with `toExpress`.
 */
export const defineRoutes = <TBodies, TQueries>(
  prefix: string,
  specs: {[K in keyof TBodies]: RouteSpecBase & {body?: ZodType<TBodies[K]> | MultipartBody}} & {
    [K in keyof TQueries]: {query?: ZodType<TQueries[K]>};
  } & RouteHandlers<NoInfer<TBodies>, NoInfer<TQueries>>
): RouteTable => {
  const erasedSpecs: Record<string, AnyRouteSpec> = specs;
  const routes: RouteDef[] = Object.entries(erasedSpecs).map(([key, spec]) => {
    const match = ROUTE_KEY.exec(key);
    if (!match) {
      throw new APIError({
        status: 500,
        title: `Invalid route key "${key}". Use "METHOD /path", for example "POST /bulk".`,
      });
    }
    const method = match[1] as HttpMethod;
    return {
      allowAnonymous: spec.allowAnonymous ?? spec.permissions.includes(Permissions.IsAny),
      handle: async (input: RouteInput): Promise<unknown> => {
        const allowed = await checkPermissions(
          method === "GET" ? "list" : "create",
          spec.permissions,
          input.user
        );
        if (!allowed) {
          throw new APIError({
            code: "route-access-denied",
            status: 403,
            title: "Access denied",
          });
        }
        const upload = await input.loadUpload?.();
        const body = parseWithSchema({
          code: "route-body-validation-failed",
          detail: "The request body did not match the route's schema",
          schema: isMultipartBody(spec.body) ? undefined : spec.body,
          value: upload ? upload.fields : input.body,
        });
        const query = parseWithSchema({
          code: "route-query-validation-failed",
          detail: "The query parameters did not match the route's schema",
          schema: spec.query,
          value: input.query,
        });
        return spec.handler({
          app: input.app ?? createAppStub(),
          body,
          files: upload?.files ?? [],
          get: (name: string) => input.headers[name.toLowerCase()],
          headers: input.headers,
          ip: input.ip,
          log: logger,
          params: input.params,
          query,
          raw: input.raw,
          rawBody: input.rawBody,
          request: input.request,
          requestId: input.requestId,
          transport: input.transport ?? "fetch",
          user: input.user,
        });
      },
      method,
      multipart: isMultipartBody(spec.body)
        ? {maxBytes: spec.body.maxBytes, optional: spec.body.optional}
        : undefined,
      omitRequestId: spec.omitRequestId,
      path: `${prefix.replace(/\/$/, "")}${match[2]}`,
      rawBody: spec.rawBody,
      status: spec.status ?? 200,
      unwrapResponse: spec.unwrapResponse ?? false,
    };
  });
  // Object keys sort `:id` before `search`; the fetch core answers with the first match.
  return {routes: sortRoutesBySpecificity(routes)};
};
