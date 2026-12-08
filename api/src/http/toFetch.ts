import type {ModelRouterRegistration} from "../api";
import type {RouteTable} from "./defineRoutes";
import {type FetchPipelineOptions, handleFetchRequest} from "./pipeline";
import {createStack, type FetchStackOptions} from "./stack";

/** A `TerrenoApp`: serves its whole route table, with the options it was configured with. */
interface FetchApp {
  fetchSetup: () => {pipeline: FetchPipelineOptions; stack: FetchStackOptions; table: RouteTable};
}

/** Sources both adapters take: a route table or a modelRouter registration. */
export type RouteSource = RouteTable | ModelRouterRegistration;

export type FetchSource = RouteSource | FetchApp;

const isFetchApp = (source: FetchSource): source is FetchApp => "fetchSetup" in source;

export const toRouteTable = (source: RouteSource): RouteTable => {
  if ("routes" in source) {
    return source;
  }
  return source.fetchRoutes;
};

/**
 * Serves route tables, modelRouter registrations, or a whole `TerrenoApp` as a standard
 * `(Request) => Response` handler: `Bun.serve({fetch: toFetch(todoRouter)})`. An app brings its
 * own auth, CORS, and rate limit settings; `options` override them.
 */
export const toFetch = (
  source: FetchSource | FetchSource[],
  options: FetchPipelineOptions & FetchStackOptions = {}
): ((request: Request) => Promise<Response>) => {
  const sources = Array.isArray(source) ? source : [source];
  const routes: RouteTable["routes"] = [];
  let pipeline: FetchPipelineOptions = {};
  let stackOptions: FetchStackOptions = {};
  for (const entry of sources) {
    if (!isFetchApp(entry)) {
      routes.push(...toRouteTable(entry).routes);
      continue;
    }
    const setup = entry.fetchSetup();
    routes.push(...setup.table.routes);
    pipeline = {...pipeline, ...setup.pipeline};
    stackOptions = {...stackOptions, ...setup.stack};
  }
  const merged = {...pipeline, ...stackOptions, ...definedOnly(options)};
  const table: RouteTable = {routes};
  const stack = createStack(merged);
  return (request: Request): Promise<Response> =>
    handleFetchRequest({options: merged, request, stack, table});
};

const definedOnly = <T extends object>(value: T): Partial<T> =>
  Object.fromEntries(
    Object.entries(value).filter(([, entry]) => entry !== undefined)
  ) as Partial<T>;
