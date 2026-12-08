import type {Request, Response} from "express";
import {APIError} from "../errors";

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
