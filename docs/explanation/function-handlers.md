# Function handlers and the fetch core

Handlers are plain async functions. A transport adapter turns a standard `Request` into a
handler call and the result into a `Response`, so the same handler runs under `Bun.serve`,
a direct call in a test, or (later) Express and Workers.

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
