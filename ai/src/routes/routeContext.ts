import {createContext, type HookContext, type RouteHandlerContext} from "@terreno/api";

/**
 * The hook context for a route handler: the Express request behind it under `toExpress`, or the
 * ctx fields (headers, user, params) under `toFetch`. App callbacks such as `createRequestTools`
 * read the same members either way.
 */
export const hookContextOf = (ctx: RouteHandlerContext<unknown, unknown>): HookContext => {
  if (ctx.raw) {
    return createContext({req: ctx.raw.req, source: "ai-route", user: ctx.user ?? undefined});
  }
  return createContext({
    req: {
      body: ctx.body,
      headers: ctx.headers,
      params: ctx.params,
      query: ctx.query,
      user: ctx.user,
    },
    source: "ai-route",
    transport: "fetch",
    user: ctx.user ?? undefined,
  });
};
