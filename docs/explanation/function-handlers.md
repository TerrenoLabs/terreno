# Function handlers and the fetch core

Handlers are plain async functions. A transport adapter turns a standard `Request` into a
handler call and the result into a `Response`, so the same handler runs under `Bun.serve`,
a direct call in a test, Express, or (later) Workers.

## What exists today (T1)

- `defineRoutes(prefix, {"METHOD /path": {permissions, body?, query?, handler}})` returns a
  route table. `body` and `query` are zod schemas and type the handler's `body` and `query`.
- `toFetch(tableOrRegistration, options?)` returns `(Request) => Promise<Response>`.
  `Bun.serve({fetch: toFetch(todoRouter)})` serves a `modelRouter` registration's
  `collectionActions` and `instanceActions`. Only actions are served; CRUD stays on Express.
- Every `modelRouter(path, ...)` registration exposes `.actions.<name>({user, body, query, id})`
  for direct calls. They run authentication, permissions, and validation, but no HTTP.
  A missing user is an `APIError` 401.

## Behavior

- **Auth.** The pipeline resolves the user from a bearer or `jwt` cookie JWT verified with
  `TOKEN_SECRET`, or from a Better Auth session when `options.betterAuth` is passed. The user
  comes from `options.userModel`, default the Mongoose model named `User`. Rate limiting,
  CORS, and body limits are not part of T1.
- **Responses.** Results are wrapped as `{data}` like `wrapActionResponse` does on Express.
  Errors use the `APIError` body plus `requestId`, and every response carries `X-Request-ID`.
- **`res`.** Handlers that destructure `{req, res}` keep working on Express. Under `toFetch`
  and direct calls, `req` is a plain object and `res` throws `raw-unavailable` when touched.
  Return a value instead of writing to `res`.

## Adapters (T2)

One route table runs on two adapters. Both call the same pipeline, so a handler returns the
same status and body on either.

| Adapter | Returns | Use it for |
| --- | --- | --- |
| `toFetch(source, options?)` | `(Request) => Promise<Response>` | `Bun.serve`, tests, fetch runtimes |
| `toExpress(source, options?)` | an Express router | an existing Express app or `TerrenoApp` |

```typescript
import {defineRoutes, Permissions, toExpress} from "@terreno/api";

const routes = defineRoutes("/things", {
  "GET /ip": {
    handler: ({raw}) => ({ip: raw?.req.ip ?? null}),
    permissions: [Permissions.IsAuthenticated],
  },
});

app.use(toExpress(routes));
```

What `toExpress` does:

- **Routing.** Each route is registered on the router with its full path. A request no route
  matches falls through to the next Express handler.
- **Request.** `req` is translated to a `Request` with the same URL, method, and headers. Its
  body is `req.rawBody` when a body parser stashed it, else the unread stream. A body Express
  already parsed (`req.body`) and `req.query` are reused, not read again. With no parsed body,
  a JSON body is read and parsed; any other content type is left unread for the handler.
- **Uploads.** A `multipart()` body is read after the route's permission checks, on both
  adapters, so a denied caller's upload is never buffered.
- **Auth.** `req.user` is used when auth middleware set it. Otherwise the pipeline resolves the
  user the same way `toFetch` does.
- **`ctx.raw`.** Handlers get `raw: {req, res}`, the escape hatch for Express-only fields such
  as `raw.req.ip`. It is undefined under `toFetch`, direct calls, and MCP, so a handler that
  needs it is not portable. A handler that answers through `raw.res` is left alone.
- **Response.** JSON goes out through `res.json`, so Express's own headers still apply.
  `reply`, `redirect`, `file`, and `stream` results are written to `res`, streams frame by
  frame.
- **Errors.** By default the adapter answers with the `APIError` body plus `requestId`. Pass
  `{forwardErrors: true}` to hand errors to `next(error)` instead; do that inside a
  `TerrenoApp`, whose error middleware logs and reports them. An error thrown after the
  handler wrote to `raw.res` always goes to `next(error)`.
- **Express middleware.** `before: [...]` attaches middleware to each route, after Express
  matches it and before its handler; use it for Express-only concerns that need the route's
  path, such as OpenAPI documentation or a per-route rate limit. `mountMiddleware: [...]` runs
  for every request that reaches the mount, matched or not, so what it sets up (a request
  field, an async scope) also reaches handlers mounted after it. Neither runs under `toFetch`.
  `trustRawUser: true` makes `req.user` the only source of the caller: use it when auth
  middleware runs before the mount, so a public route never rejects a stale token.
- **Request id.** The adapter reuses the id the request-context middleware set, else the
  `X-Request-ID` header, else a new one, and echoes it in the `X-Request-ID` response header.

`modelRouter` mounts `collectionActions` and `instanceActions` through this adapter. Each
action keeps its Express chain: auth middleware, then the OpenAPI middleware, then the
fetch-core route. Headers, auth, rate limiting, error bodies, and the OpenAPI output are the
same as before; action handlers also get `ctx.raw` next to `req` and `res`.

## Replies (T3)

A handler returns a value, or a reply helper from `@terreno/api` for anything that is not
plain `{data}` JSON. Both adapters render them.

- `reply(status, body?, headers?)` sends JSON with an explicit status and headers.
- `redirect(url, status = 302)` sends a `Location` redirect.
- `file({body, contentType, filename})` sends a download with `Content-Disposition`.
- `stream(asyncIterable, {format: "sse" | "ndjson"})` writes one frame per yielded value.
  SSE frames are `data: <json>\n\n` (`text/event-stream`); NDJSON lines are `<json>\n`
  (`application/x-ndjson`). A client disconnect calls `return()` on the iterator so the
  generator can clean up.
- `multipart({maxBytes})` as an action's `body` reads `multipart/form-data` into
  `ctx.files` (`{field, file, name, size, type}`) and text fields into `body`. Uploads over
  `maxBytes` fail with a 413 `payload-too-large` `APIError`.

Not supported yet: replies and multipart on the MCP path.

## The middleware stack (T25)

`toFetch` runs the app middleware inside the fetch pipeline, so a function handler sees the
same protections an Express route does. `createStack` (`api/src/http/stack.ts`) builds the
stages once per server, and `runStack` runs them in order around route matching:

1. **Logging**: request id, method, path, status, and duration through `logger`.
2. **CORS and preflight**: `corsOrigin` (default `*`). An `OPTIONS` preflight is answered
   here and never reaches a handler; CORS headers are added to every response, errors too.
3. **Body limit**: `bodyLimit` (bytes or `"1mb"`, default 50mb like Express). An oversized
   body gets a 413 before it is read.
4. **Rate limit**: `rateLimit` (on unless `false`), with the same auth and api buckets and
   stores as `TerrenoApp`.
5. **User resolution**: `ctx.resolveUser()` resolves the caller at most once per request and
   rejects on bad credentials.
6. **Error reporting**: an unhandled handler error is captured to Sentry in the pipeline
   (`reportError`), then rendered as a JSON:API error.

`toExpress` does not use the stack, because Express has already run its own middleware, so
nothing runs twice. `fetchStackWarnings(options)` returns stable codes for risky settings,
such as `rate-limit-store-per-instance`.

## Hook context

`preCreate`, `preUpdate`, `preDelete`, `postCreate`, `postUpdate` and `postDelete` keep their
names and argument order. The argument that used to be `express.Request` is a `HookContext`
built by `createContext` for REST, MCP, sync mutations, bulk and direct calls. It carries `user`,
`body`, `query`, `params`, `headers`, `get()`, `ip`, `app`, `requestId`, `log`, `transport`
(`rest`, `mcp`, `sync` or `direct`), and `raw` (the Express request, REST only). Hooks annotated
with `express.Request` still typecheck: every required member of `HookContext` is one a plain
`express.Request` has, and the context-only fields (`requestId`, `log`, `transport`, `request`,
`raw`, `sessionId`, `organization`, `membership`) are optional, so read them as
`ctx.log?.info(...)`. `HookContext` is exported from `@terreno/api`; type a helper that a hook
calls with it instead of `express.Request`.

`responseHandler(value, method, ctx, options)` receives the same context over REST and MCP, so
it sees `ctx.transport`, `ctx.requestId` and anything a hook wrote.

- Under REST the context writes through to the real request, so `req.foo = x` in one hook is
  visible in later hooks, `responseHandler`, and downstream middleware. Members outside
  `HookContext` (`req.accepts`) fall through to Express and are recorded for the doctor, with
  the hook that read them (`todos.preCreate`). `ctx.raw` is the Express request; it also answers
  `ctx.raw.req` (itself) and `ctx.raw.res`, the shape route handlers get.
- Under MCP and sync there is no Express request: reading such a member throws
  `raw-unavailable`. Writes are shared by every hook of the same operation.
- A call that hands the executors no request (a script, a job, a test) gets transport `direct`,
  with the same rules as MCP and sync.
- `ctx.app` is the Express app under REST and whatever `createContext({app})` was given
  elsewhere. It exposes `locals` and `get()`, enough for `changeUserPassword({app: ctx.app})`.
