import {
  ADMIN_PAGE_ACTION,
  type AnyTerrenoAccess,
  authenticateMiddleware,
  ForbiddenError,
  type PermissionMethod,
  Permissions,
  type RouteTable,
  toExpress,
  UnauthorizedError,
} from "@terreno/api";
import type express from "express";

export interface ObservabilityRoutePermission {
  action: string;
  resource: string;
}

export interface ObservabilityRouteAccessOptions {
  accessControl?: AnyTerrenoAccess;
  openApi?: unknown;
}

const isLegacyAdmin = (user: unknown): boolean => {
  return Permissions.IsAdmin("read", user as Parameters<typeof Permissions.IsAdmin>[1]);
};

export const assertObservabilityRouteAccess = async (
  user: unknown,
  accessControl?: AnyTerrenoAccess,
  permission?: ObservabilityRoutePermission
): Promise<void> => {
  if (!user) {
    throw new UnauthorizedError("Authentication required");
  }

  if (!accessControl) {
    if (!isLegacyAdmin(user)) {
      throw new ForbiddenError("Admin access required");
    }
    return;
  }

  if (isLegacyAdmin(user)) {
    return;
  }

  const shell = await accessControl.can({
    permissions: {admin: [ADMIN_PAGE_ACTION]},
    user: user as Parameters<AnyTerrenoAccess["can"]>[0]["user"],
  });
  if (!shell.allowed) {
    throw new ForbiddenError({
      detail: shell.reason,
      title: "Admin access required",
    });
  }

  if (!permission) {
    return;
  }

  const result = await accessControl.can({
    permissions: {[permission.resource]: [permission.action]},
    user: user as Parameters<AnyTerrenoAccess["can"]>[0]["user"],
  });
  if (!result.allowed) {
    throw new ForbiddenError({
      detail: result.reason,
      title: "Observability access denied",
    });
  }
};

/**
 * A route permission that applies the observability access rules. It throws the same 401 and 403
 * errors the admin screens already handle, so the route table needs no extra middleware.
 */
export const observabilityPermission = (
  accessControl?: AnyTerrenoAccess,
  permission?: ObservabilityRoutePermission
): PermissionMethod<unknown> => {
  return async (_method, user): Promise<boolean> => {
    await assertObservabilityRouteAccess(user, accessControl, permission);
    return true;
  };
};

const METHODS = {DELETE: "delete", GET: "get", PATCH: "patch", POST: "post", PUT: "put"} as const;

/** Orders a path so a literal segment sorts before a `:param` at the same position. */
const specificityKey = (path: string): string[] => {
  return path.split("/").map((segment) => (segment.startsWith(":") ? "1" : `0${segment}`));
};

const compareSpecificity = (a: string[], b: string[]): number => {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) {
      return a[i] < b[i] ? -1 : 1;
    }
  }
  return 0;
};

let captured: RouteTable["routes"][number][] | undefined;

const stubRouter = (): express.Router => {
  const noop = (): void => undefined;
  return new Proxy({}, {get: () => noop}) as unknown as express.Router;
};

/**
 * Runs `register` against a throwaway router and returns every route table the registrars mounted.
 * `fetchRoutes()` of the AI plugins uses it, so `toFetch` serves the same tables Express mounts.
 */
export const captureRoutes = (register: (router: express.Router) => void): RouteTable => {
  const previous = captured;
  const collected: RouteTable["routes"][number][] = [];
  captured = collected;
  try {
    register(stubRouter());
  } finally {
    captured = previous;
  }
  return {routes: collected};
};

/**
 * Mounts a path-first `modelRouter` registration on an Express router. While `captureRoutes`
 * runs, its fetch routes are collected instead.
 */
export const mountModelRegistration = (
  router: express.IRouter,
  registration: {fetchRoutes: RouteTable; path: string; router: express.Router}
): void => {
  if (captured) {
    captured.push(...registration.fetchRoutes.routes);
    return;
  }
  router.use(registration.path, registration.router);
};

/**
 * Mounts a route table on an Express app or router one route at a time, each behind
 * `authenticateMiddleware`, so a path that matches no route is never authenticated. Literal
 * paths mount before `:param` paths (`/review/batches` before `/review/:id`), whatever order the
 * table's keys are in, because Express answers with the first match. `bodyParsers` run on their
 * path before any route.
 */
export const mountObservabilityRoutes = (
  router: express.IRouter,
  table: RouteTable,
  bodyParsers: {handler: express.RequestHandler; path: string}[] = [],
  /**
   * OpenAPI documentation middleware per route, keyed `"METHOD /full/path"`. It runs after
   * authentication and before the handler, so the spec and request validation stay as they were.
   */
  docs: Record<string, express.RequestHandler> = {}
): void => {
  if (captured) {
    captured.push(...table.routes);
    return;
  }
  for (const {handler, path} of bodyParsers) {
    router.use(path, handler);
  }
  const ordered = table.routes
    .map((route) => ({key: specificityKey(route.path), route}))
    .sort((a, b) => compareSpecificity(a.key, b.key));
  for (const {route} of ordered) {
    const doc = docs[`${route.method} ${route.path}`];
    router[METHODS[route.method]](
      route.path,
      authenticateMiddleware(),
      ...(doc ? [doc] : []),
      toExpress({routes: [route]}, {forwardErrors: true})
    );
  }
};
