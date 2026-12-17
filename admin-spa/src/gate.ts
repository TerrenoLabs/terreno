import {logger} from "@terreno/api";
import type express from "express";
import type {AdminSpaAppConfig} from "./appConfig";
import {sanitizeReturnTo} from "./returnTo";
import {
  type AdminSpaRequestScope,
  type AdminSpaSessionSnapshot,
  runInAdminSpaRequest,
} from "./serverContext";
import {isSignedInOnlyRoute} from "./signedInOnlyRoutes";

/** Longest the gate waits on any of its loopback reads before failing closed. */
const UPSTREAM_TIMEOUT_MS = 5000;

/** Where Expo's client fetches route loader data, at the site root and under `basePath`. */
const LOADERS_PATH = "/_expo/loaders";

/** Paths under `basePath` that are never gated: hashed assets and the runtime config. */
const UNGATED_PREFIXES = ["/_expo/static", "/assets", "/app-config.json"];

/** Routes an anonymous or forbidden visitor may render (and load data for). */
const PUBLIC_ROUTES = new Set(["/login", "/forbidden"]);

/** Statuses the gate understands; anything else fails closed. */
const KNOWN_STATUSES = new Set([200, 401, 403]);

export interface AdminSpaGateOptions {
  /** Base path of the admin API on this origin (`/admin`). */
  adminApiBasePath: string;
  appConfig: AdminSpaAppConfig;
  /** Where the SPA is mounted (`/console`). */
  basePath: string;
  /** Origin of this backend for loopback reads. Never derived from the request. */
  internalOrigin: string;
}

/** Options for the Express middleware form of the gate. */
export interface AdminSpaGateMiddlewareOptions extends AdminSpaGateOptions {
  /** Renders the page or loader; called inside the request scope. */
  handler: express.RequestHandler;
}

type Classified =
  | {kind: "outside"}
  | {kind: "static"}
  | {kind: "write"}
  | {kind: "page"; route: string}
  | {kind: "loader"; route: string};

type Access = "anonymous" | "forbidden" | "admin";

interface UpstreamResult {
  body: unknown;
  status: number;
}

interface ShellPayload {
  access: Access;
  adminConfig: unknown;
  adminConfigStatus: number | null;
  profile: unknown;
  session: AdminSpaSessionSnapshot | null;
}

const ANONYMOUS: ShellPayload = {
  access: "anonymous",
  adminConfig: null,
  adminConfigStatus: null,
  profile: null,
  session: null,
};

/** Thrown when an upstream read fails in a way the gate cannot decide on. */
class GateUnavailableError extends Error {}

/** Base for resolving a request URL on its own. */
const URL_BASE = "http://gate.invalid";

/** Characters RFC 3986 calls unreserved: an escape of one of them means the character itself. */
const UNRESERVED = /^[A-Za-z0-9\-._~]$/;

/**
 * RFC 3986 percent-encoding normalization: decode escapes of unreserved characters and
 * uppercase the hex of the rest. `/console/User/%36ae…` and `/console/User/6ae…` name the same
 * record, and Expo keys loader data by the raw path while the router looks it up by the decoded
 * params, so only the canonical form renders with its data. The URL parser already treats `%2E`
 * as a dot, so this changes no dot-segment decision.
 */
const canonicalizeEscapes = (url: string): string => {
  return url.replace(/%([0-9A-Fa-f]{2})/g, (match, hex: string) => {
    const character = String.fromCharCode(Number.parseInt(hex, 16));
    return UNRESERVED.test(character) ? character : match.toUpperCase();
  });
};

/**
 * Classify a request by its normalized path: dot segments, including encoded ones, resolved
 * the way Expo will resolve them. Deciding on the raw path would let `/console/assets/../Todo`
 * pass as an asset and then render as `/Todo`.
 */
const classify = (method: string, requestPath: string, basePath: string): Classified => {
  const isRead = method === "GET" || method === "HEAD";
  if (requestPath.startsWith(`${LOADERS_PATH}/`)) {
    return isRead
      ? {kind: "loader", route: requestPath.slice(LOADERS_PATH.length)}
      : {kind: "write"};
  }
  if (requestPath !== basePath && !requestPath.startsWith(`${basePath}/`)) {
    return {kind: "outside"};
  }
  if (!isRead) {
    return {kind: "write"};
  }
  const inner = requestPath.slice(basePath.length) || "/";
  if (inner.startsWith(`${LOADERS_PATH}/`)) {
    return {kind: "loader", route: inner.slice(LOADERS_PATH.length)};
  }
  if (UNGATED_PREFIXES.some((prefix) => inner === prefix || inner.startsWith(`${prefix}/`))) {
    return {kind: "static"};
  }
  return {kind: "page", route: inner};
};

/** One loopback read with the visitor's cookie. Only a 200 body is read. */
const readUpstream = async (url: string, cookie: string | undefined): Promise<UpstreamResult> => {
  let response: Response;
  try {
    response = await fetch(url, {
      headers: cookie ? {Accept: "application/json", Cookie: cookie} : {Accept: "application/json"},
      redirect: "manual",
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch (error) {
    const reason = error instanceof Error ? error.name : "unknown error";
    throw new GateUnavailableError(`${new URL(url).pathname} failed: ${reason}`);
  }
  if (!KNOWN_STATUSES.has(response.status)) {
    throw new GateUnavailableError(`${new URL(url).pathname} answered ${response.status}`);
  }
  if (response.status !== 200) {
    return {body: null, status: response.status};
  }
  try {
    return {body: await response.json(), status: 200};
  } catch {
    throw new GateUnavailableError(`${new URL(url).pathname} answered a body that is not JSON`);
  }
};

/** The session snapshot from a Better Auth `get-session` body, or null when signed out. */
const sessionSnapshotOf = (body: unknown): AdminSpaSessionSnapshot | null => {
  const value = body as {session?: {userId?: unknown}; user?: unknown} | null;
  const userId = value?.session?.userId;
  if (typeof userId !== "string" || !value?.user) {
    return null;
  }
  return {user: value.user, userId};
};

/** Read the session, profile and admin config in parallel and decide the visitor's access. */
const loadShellPayload = async ({
  cookie,
  options: {adminApiBasePath, appConfig, internalOrigin},
}: {
  cookie: string | undefined;
  options: AdminSpaGateOptions;
}): Promise<ShellPayload> => {
  const authBasePath = appConfig.authBasePath ?? "/api/auth";
  const [session, profile, config] = await Promise.all([
    readUpstream(`${internalOrigin}${authBasePath}/get-session`, cookie),
    readUpstream(`${internalOrigin}/auth/me`, cookie),
    readUpstream(`${internalOrigin}${adminApiBasePath}/config`, cookie),
  ]);
  const snapshot = session.status === 200 ? sessionSnapshotOf(session.body) : null;
  if (!snapshot || profile.status === 401 || config.status === 401) {
    return ANONYMOUS;
  }
  const profileBody = profile.status === 200 ? profile.body : null;
  if (config.status === 403) {
    return {
      access: "forbidden",
      adminConfig: null,
      adminConfigStatus: 403,
      profile: profileBody,
      session: snapshot,
    };
  }
  return {
    access: "admin",
    adminConfig: config.body,
    adminConfigStatus: 200,
    profile: profileBody,
    session: snapshot,
  };
};

/** What the gate decided for one request. */
export type GateDecision =
  | {kind: "pass"}
  | {kind: "render"; payload: ShellPayload; url: string}
  | {kind: "redirect"; location: string}
  | {kind: "deny"; status: 401 | 403}
  | {kind: "unavailable"; reason: string};

/** `returnTo` as Express's query parser reads it: a string, an array when repeated, or none. */
const returnToOf = (search: URLSearchParams): string | string[] | undefined => {
  const values = search.getAll("returnTo");
  if (values.length === 0) {
    return undefined;
  }
  return values.length === 1 ? values[0] : values;
};

/**
 * Decides access for one request, independent of the transport. `url` is the path and query
 * as received; `hasUser` says whether the request carried a signed-in app user. A decision of
 * `render` carries the exact `url` the renderer must be handed.
 */
export const decideGate = async ({
  cookie,
  hasUser,
  method,
  options,
  url,
}: {
  cookie: string | undefined;
  hasUser: boolean;
  method: string;
  options: AdminSpaGateOptions;
  url: string;
}): Promise<GateDecision> => {
  const basePath = options.basePath === "/" ? "" : options.basePath;
  const normalized = new URL(canonicalizeEscapes(url), URL_BASE);
  const classified = classify(method, normalized.pathname, basePath);
  // Static paths are served by the static middleware mounted before the gate. A miss must
  // never reach the page renderer, which would render it as a route (`/assets/Todo` matches
  // `[model]/[id]`) without an access decision.
  // The admin SPA serves only reads: a write never reaches the renderer or a loader.
  if (
    classified.kind === "outside" ||
    classified.kind === "static" ||
    classified.kind === "write"
  ) {
    return {kind: "pass"};
  }
  // Hand the renderer exactly the path the gate decided on.
  const renderUrl = `${normalized.pathname}${normalized.search}`;
  const returnTo = returnToOf(normalized.searchParams);
  try {
    const payload = hasUser ? await loadShellPayload({cookie, options}) : ANONYMOUS;
    const {route} = classified;
    const isPublic = PUBLIC_ROUTES.has(route);
    // Signed-in-only routes (MCP OAuth consent) render for any signed-in user.
    const isOpenToVisitor =
      isPublic || (payload.access !== "anonymous" && isSignedInOnlyRoute(route));
    const render: GateDecision = {kind: "render", payload, url: renderUrl};

    if (classified.kind === "loader") {
      if (payload.access === "admin" || isOpenToVisitor) {
        return render;
      }
      return {kind: "deny", status: payload.access === "anonymous" ? 401 : 403};
    }

    if (payload.access === "anonymous") {
      if (route === "/login") {
        return render;
      }
      const returnPath = encodeURIComponent(`${route}${normalized.search}`);
      return {kind: "redirect", location: `${basePath}/login?returnTo=${returnPath}`};
    }
    if (payload.access === "forbidden") {
      // Like the client gate: a signed-in user on /login goes to a safe returnTo, which
      // renders when signed-in-only (the MCP consent flow) and otherwise redirects again.
      const forbiddenTarget = route === "/login" ? sanitizeReturnTo(returnTo) : null;
      if (forbiddenTarget) {
        return {kind: "redirect", location: `${basePath}${forbiddenTarget}`};
      }
      if (isOpenToVisitor) {
        return render;
      }
      return {kind: "redirect", location: `${basePath}/forbidden`};
    }
    if (route === "/login") {
      return {kind: "redirect", location: `${basePath}${sanitizeReturnTo(returnTo) ?? "/"}`};
    }
    if (route === "/forbidden") {
      return {kind: "redirect", location: `${basePath}/`};
    }
    return render;
  } catch (error) {
    if (!(error instanceof GateUnavailableError)) {
      throw error;
    }
    return {kind: "unavailable", reason: error.message};
  }
};

/**
 * Express middleware that decides access before the admin SPA renders anything. Mounted at
 * the site root, it gates `GET` page and loader requests under `basePath` and loader requests
 * at the root `/_expo/loaders`, and passes every other path through.
 *
 * - Anonymous: pages other than `/login` redirect to `{basePath}/login?returnTo=<path>`;
 *   loaders answer 401 JSON (the `login` and `forbidden` loaders run).
 * - Signed in but not an admin (`/admin/config` 403): signed-in-only routes (`/oauth/consent`)
 *   render, `/login` with a safe `returnTo` redirects there; other pages redirect to
 *   `{basePath}/forbidden`;
 *   loaders answer 403 JSON.
 * - Admin: `/login` redirects to a safe `returnTo` (or `{basePath}/`); everything else renders
 *   inside a request scope holding the session, profile and admin config, so the page renders
 *   with its shell instead of a spinner.
 * - An upstream answer other than 200 / 401 / 403, a network error or a 5 s timeout answers
 *   503 without rendering. A 401 counts as anonymous.
 */
export const createAdminSpaGate = (
  options: AdminSpaGateMiddlewareOptions
): express.RequestHandler => {
  const {appConfig, handler} = options;

  const render = (
    req: express.Request,
    res: express.Response,
    next: express.NextFunction,
    payload: ShellPayload
  ): void => {
    const scope: AdminSpaRequestScope = {
      adminConfig: payload.adminConfig,
      adminConfigStatus: payload.adminConfigStatus,
      appConfig,
      basePath: options.basePath,
      profile: payload.profile,
      session: payload.session,
    };
    runInAdminSpaRequest(scope, () => handler(req, res, next));
  };

  return (req, res, next): void => {
    decideGate({
      cookie: req.headers.cookie,
      hasUser: Boolean(req.user),
      method: req.method,
      options,
      url: req.url,
    })
      .then((decision) => {
        switch (decision.kind) {
          case "pass":
            next();
            return;
          case "render":
            req.url = decision.url;
            render(req, res, next, decision.payload);
            return;
          case "redirect":
            // Every decision depends on the visitor's session, so no redirect may be cached.
            res.set("Cache-Control", "no-store, private").redirect(302, decision.location);
            return;
          case "deny":
            res
              .status(decision.status)
              .set("Cache-Control", "no-store, private")
              .json({title: decision.status === 401 ? "Unauthorized" : "Forbidden"});
            return;
          case "unavailable":
            logger.warn(`Admin SPA gate failed closed for ${req.path}`, {reason: decision.reason});
            res
              .status(503)
              .set("Cache-Control", "no-store, private")
              .type("text")
              .send("Admin SPA unavailable");
            return;
        }
      })
      .catch(next);
  };
};
