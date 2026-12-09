import type express from "express";
import {authenticateMiddleware} from "../authGuards";
import type {RouteDef, RouteTable} from "./defineRoutes";
import {routeToExpressHandler, toExpress} from "./toExpress";

const METHODS = {
  ALL: "all",
  DELETE: "delete",
  GET: "get",
  PATCH: "patch",
  POST: "post",
  PUT: "put",
} as const;

const specificityKey = (path: string): string[] =>
  path.split("/").map((segment) => (segment.startsWith(":") ? "1" : `0${segment}`));

const compareSpecificity = (a: string[], b: string[]): number => {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) {
      return a[i] < b[i] ? -1 : 1;
    }
  }
  return 0;
};

export interface MountRouteTableOptions {
  /** Routes that answer anonymous callers skip `authenticateMiddleware` when this returns true. */
  isPublic?: (route: RouteTable["routes"][number]) => boolean;
  /**
   * OpenAPI documentation middleware per route, keyed `"METHOD /full/path"`. It runs after
   * authentication and before the handler.
   */
  docs?: Record<string, express.RequestHandler>;
}

/**
 * Mounts a route table on an Express app or router one route at a time, each behind
 * `authenticateMiddleware` (unless `isPublic` says otherwise), so a path that matches no route is
 * never authenticated. Literal paths mount before `:param` paths, whatever order the table is in,
 * because Express answers with the first match.
 */
export const mountRouteTable = (
  router: express.IRouter,
  table: RouteTable,
  options: MountRouteTableOptions = {}
): void => {
  const ordered = table.routes
    .map((route) => ({key: specificityKey(route.path), route}))
    .sort((a, b) => compareSpecificity(a.key, b.key));
  for (const {route} of ordered) {
    const doc = options.docs?.[`${route.method} ${route.path}`];
    const auth = options.isPublic?.(route) ? [] : [authenticateMiddleware()];
    router[METHODS[route.method]](
      route.path,
      ...auth,
      ...(doc ? [doc] : []),
      toExpress({routes: [route]}, {forwardErrors: true})
    );
  }
};

/** Mounts an Express router (such as a `modelRouter` built from a model) at a path. */
export const mountRouter = (
  app: express.IRouter,
  path: string,
  ...handlers: express.RequestHandler[]
): void => {
  app.use(path, ...handlers);
};

export interface MountRoutesOptions {
  /** Run `authenticateMiddleware()` before each route so `req.user` is set. Default true. */
  authenticate?: boolean;
  /** Extra middleware for a route, such as its OpenAPI documentation. Runs after auth. */
  middleware?: (route: RouteDef) => express.RequestHandler[];
}

/**
 * Mounts a plugin's route table on Express: authentication, optional per-route middleware, then
 * the shared fetch-core handler. Errors go to the app's error middleware.
 */
export const mountRoutes = (
  router: express.Router | express.Application,
  table: RouteTable,
  options: MountRoutesOptions = {}
): void => {
  const {authenticate = true, middleware} = options;
  for (const route of table.routes) {
    const handlers: express.RequestHandler[] = [
      ...(authenticate ? [authenticateMiddleware()] : []),
      ...(middleware?.(route) ?? []),
      routeToExpressHandler(route, {forwardErrors: true, trustRawUser: authenticate}),
    ];
    (router as express.Router)[METHODS[route.method]](route.path, handlers);
  }
};
