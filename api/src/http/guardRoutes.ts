import type express from "express";
import {UnauthorizedError} from "../errors";
import type {RouteDef, RouteInput, RouteTable} from "./defineRoutes";

/**
 * Runs one Express guard against a request-shaped view of the call. The guard only decides
 * whether the caller may continue, so it gets no response to write to.
 */
const runGuard = (guard: express.RequestHandler, input: RouteInput): Promise<void> => {
  const req = {
    body: input.body,
    headers: input.headers,
    params: input.params,
    query: input.query,
    user: input.user,
  } as unknown as express.Request;
  return new Promise<void>((resolve, reject) => {
    const next = (error?: unknown): void => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    };
    Promise.resolve(guard(req, {} as express.Response, next)).catch(reject);
  });
};

/**
 * Keeps a plugin's Express guards in force when its table is served by `toFetch`. `mountRoutes`
 * runs the guards as middleware; without Express nothing would, so each route runs them itself
 * before its handler. A request that came through Express (`input.raw` set) is not checked twice.
 *
 * `authenticate` (default true) mirrors `mountRoutes`: Express refuses a caller with no user
 * before the guards, so the fetch path answers 401 at the same point.
 */
export const guardRoutes = (
  table: RouteTable,
  guardsFor: (route: RouteDef) => express.RequestHandler[],
  {authenticate = true}: {authenticate?: boolean} = {}
): RouteTable => {
  return {
    routes: table.routes.map((route) => {
      const guards = guardsFor(route);
      if (guards.length === 0 && !authenticate) {
        return route;
      }
      return {
        ...route,
        handle: async (input: RouteInput): Promise<unknown> => {
          if (!input.raw) {
            if (authenticate && !input.user) {
              throw new UnauthorizedError({title: "Unauthorized"});
            }
            for (const guard of guards) {
              await runGuard(guard, input);
            }
          }
          return route.handle(input);
        },
      };
    }),
  };
};
