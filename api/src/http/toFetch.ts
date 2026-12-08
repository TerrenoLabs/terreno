import type {ModelRouterRegistration} from "../api";
import type {RouteTable} from "./defineRoutes";
import {type FetchPipelineOptions, handleFetchRequest} from "./pipeline";
import {createStack, type FetchStackOptions} from "./stack";

export type FetchSource = RouteTable | ModelRouterRegistration;

export const toRouteTable = (source: FetchSource): RouteTable => {
  if ("routes" in source) {
    return source;
  }
  return source.fetchRoutes;
};

/**
 * Serves route tables and modelRouter registrations as a standard `(Request) => Response`
 * handler: `Bun.serve({fetch: toFetch(todoRouter)})`.
 */
export const toFetch = (
  source: FetchSource | FetchSource[],
  options: FetchPipelineOptions & FetchStackOptions = {}
): ((request: Request) => Promise<Response>) => {
  const sources = Array.isArray(source) ? source : [source];
  const table: RouteTable = {routes: sources.flatMap((entry) => toRouteTable(entry).routes)};
  const stack = createStack(options);
  return (request: Request): Promise<Response> =>
    handleFetchRequest({options, request, stack, table});
};
