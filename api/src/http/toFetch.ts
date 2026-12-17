import type {ModelRouterRegistration} from "../api";
import {APIError} from "../errors";
import type {RouteTable} from "./defineRoutes";
import {type FetchPipelineOptions, handleFetchRequest} from "./pipeline";
import {createStack, type FetchStackOptions} from "./stack";

/** A `TerrenoApp`: serves its whole route table, with the options it was configured with. */
interface FetchApp {
  fetchSetup: () => {
    boot?: () => Promise<void>;
    pipeline: FetchPipelineOptions;
    stack: FetchStackOptions;
    table: RouteTable;
  };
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

/** What Bun passes `fetch` as its second argument; other runtimes pass nothing. */
export interface FetchServerHandle {
  requestIP?: (request: Request) => {address: string} | null;
}

export type FetchHandler = (request: Request, server?: FetchServerHandle) => Promise<Response>;

/**
 * Serves route tables, modelRouter registrations, or a whole `TerrenoApp` as a standard
 * `(Request) => Response` handler: `Bun.serve({fetch: toFetch(todoRouter)})`. An app brings its
 * own auth, CORS, and rate limit settings; `options` override them.
 */
export const toFetch = (
  source: FetchSource | FetchSource[],
  options: FetchPipelineOptions & FetchStackOptions = {}
): FetchHandler => {
  const sources = Array.isArray(source) ? source : [source];
  const routes: RouteTable["routes"] = [];
  let pipeline: FetchPipelineOptions = {};
  let stackOptions: FetchStackOptions = {};
  const bootChecks: (() => Promise<void>)[] = [];
  // Every route runs behind one pipeline (auth, user model, settings), so a second app's settings
  // would silently replace the first's and its routes would be authenticated by the wrong app.
  if (sources.filter(isFetchApp).length > 1) {
    throw new APIError({
      detail: "Register the other app's plugins on one app, or serve each app on its own handler.",
      status: 500,
      title: "toFetch serves one TerrenoApp at a time",
    });
  }
  for (const entry of sources) {
    if (!isFetchApp(entry)) {
      routes.push(...toRouteTable(entry).routes);
      continue;
    }
    const setup = entry.fetchSetup();
    routes.push(...setup.table.routes);
    if (setup.boot) {
      bootChecks.push(setup.boot);
    }
    pipeline = {...pipeline, ...setup.pipeline};
    stackOptions = {...stackOptions, ...setup.stack};
  }
  const merged = {...pipeline, ...stackOptions, ...definedOnly(options)};
  const table: RouteTable = {routes};
  const stack = createStack(merged);
  // The doctor runs once, on the first request; an error report fails every request with the whole list.
  let booted: Promise<void> | undefined;
  return async (request: Request, server?: FetchServerHandle): Promise<Response> => {
    if (bootChecks.length > 0) {
      booted ??= Promise.all(bootChecks.map((check) => check())).then(() => undefined);
      await booted;
    }
    const peerIp = server?.requestIP?.(request)?.address;
    return handleFetchRequest({options: merged, peerIp, request, stack, table});
  };
};

const definedOnly = <T extends object>(value: T): Partial<T> =>
  Object.fromEntries(
    Object.entries(value).filter(([, entry]) => entry !== undefined)
  ) as Partial<T>;
