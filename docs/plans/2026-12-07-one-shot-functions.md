# One-shot features: function handlers on a portable fetch core, actionable errors, and an eval

A coding agent that adds a feature to a Terreno app today has to learn six different hook
argument orders, cast its own request bodies (`body as z.infer<...>`, `doc as TodoDocument`),
reason about an 890-line Express closure, and, when something fails, match browser and backend
logs by timestamp and guess at a fix from a bare `{status, title}`. This change makes every
HTTP route in Terreno a plain function that takes a context and returns a value, compiled onto
a web-standard `(Request) => Response` core, with Express as one adapter. The same app can then
run on Cloud Run, Cloud Functions, Bun.serve, or a Cloudflare Worker's HTTP layer. Errors carry
a stable code, a hint, a docs link, and a request id the frontend shows, a boot-time doctor
reports every misconfiguration at once, and `terreno generate resource` produces a working
resource in one command. A five-prompt agent eval proves the goal: a fresh agent builds each
feature in one shot, or diagnoses its failure from `terreno logs` alone. App authors and the
agents writing their code feel it first. Existing apps (Flourish) keep working unchanged.

## The idea

- **One handler contract.** Every route, whether modelRouter CRUD, an action, or a model-less
  endpoint, is `(ctx) => value | Reply`. `ctx` is plain data, built the same way for REST, MCP,
  sync, and direct calls in tests: `user`, `body`, `query`, `params`, `headers`, `get(name)`,
  `ip`, `app` (the TerrenoApp handle), `requestId`, `log`, `transport`, `request` (a standard
  `Request`), and `raw` (`{req, res}`, set only by the Express adapter).
- **Hooks keep their names and argument order.** `preCreate(body, req)` and the other hooks
  still exist, but the `req` argument is now a `ctx` that offers everything authors read from
  `req` today. `req.user` keeps working, and code that needs Express-only fields reaches them
  through `ctx.raw` on REST. Nothing existing breaks.
- **Fetch core, two adapters.** `defineRoutes`, `modelRouter`, and the built-in plugins compile
  to one fetch handler. `toFetch(app)` serves it on Bun.serve, Cloud Functions v2, and Workers.
  `toExpress(app)` serves it on Express for Cloud Run, which is what every app uses today.
  Non-JSON replies are values: `stream(iterable)` (SSE through `ReadableStream`),
  `redirect(url)`, `file(...)`, and `reply(status, body, headers)`. Multipart bodies come from
  `Request.formData()`.
- **Actionable errors.** A catalog maps stable kebab-case codes to a status, a hint, and a docs
  anchor. Apps' own codes keep working. A throw site may override the hint.
  - Every response carries `code`, `links.about`, and `requestId`.
  - `meta.hint` is sent only outside production (Q13), and the server log always has it.
  - The frontend sends `x-request-id`. Its error toast shows `<code> · <requestId>` in every
    build, plus the hint in dev builds.
  - `terreno logs --request <id>` joins the browser and backend lines.
- **`terreno doctor` and boot checks** report every problem at once, each with a fix.
- **`terreno generate resource`** (the approved plan `2026-11-13-resource-generator.md`) is
  built on the new handler shape.
- **`bun run eval:oneshot`** runs five feature prompts through a fresh agent and scores them.

Rejected:
- A composable `resource(Todo, [owned(), sync()])` API. Same functions, bigger migration, no
  extra one-shot benefit (Q1).
- Leaving SSE, uploads, OAuth, and webhooks on raw Express. That breaks the Workers and Cloud
  Functions lens (Q8).

## The plan

| # | Task | Depends on | Lands in | Proves it |
| --- | --- | --- | --- | --- |
| T1 | Serve a modelRouter action through the fetch core (tracer) | none | api/src/http/* | bun test: `bulkComplete` over Bun.serve and by direct call |
| T2 | Mount fetch-core routes on Express with `toExpress` | T1 | api/src/http/toExpress.ts, terrenoApp.ts, actions.ts | existing actions supertest suites pass unchanged |
| T3 | Stream, redirect, file, and multipart replies | T1 | api/src/http/reply.ts | bun test on both adapters |
| T4 | Hooks receive a plain context instead of `req` | T1 | api/src/http/context.ts, sync/executors.ts, api.ts | hook tests: `req.user` code still works; MCP and sync get the same ctx |
| T5 | Extract list into a pure executor shared with MCP | T4 | api/src/sync/listExecutor.ts, api.ts, mcp/handlers.ts | list suites and MCP list parity test |
| T6 | Compile modelRouter CRUD, arrays, and bulk onto the fetch core | T2, T3, T5 | api/src/api.ts, bulk.ts | api.test.ts and a dual-adapter parity suite |
| T7 | Serve the built-in API plugins from the fetch core | T6 | api/src/*App.ts, rbac/routes.ts, browserLogsRoute.ts, versionCheckPlugin.ts | each plugin's suites pass on both adapters |
| T8 | Serve auth, `/auth/me`, OpenAPI, sync, and MCP from the fetch core | T6 | betterAuthApp.ts, auth.ts (`/auth/me`), openApiBuilder.ts, sync/routes.ts, mcp/* | auth, sync, and MCP suites on both adapters |
| T25 | Run the app middleware stack inside the fetch pipeline | T1, T2, T3 | api/src/http/pipeline.ts, api/src/http/stack.ts | parity: rate limit 429, CORS, disabled user 401, body limit 413 on `toFetch` |
| T9 | Portable app: `terrenoApp.fetch` with a Workers harness | T7, T8, T16, T25 | terrenoApp.ts, api/e2e/fetchSmoke.ts, api/src/http/workers.test.ts | smoke over Bun.serve; workerd test of a db-free app |
| T10 | Convert ai observability routes | T3, T6 | ai/src/observability/routes/* (incl. testMultiStage) | ai observability suites pass |
| T11 | Convert ai chat, files, skills, MCP, and harness routes | T3, T6, T10 | ai/src/routes/*, ai/src/harness/routes/* | ai suites, including SSE and upload |
| T12 | Convert admin-backend and admin-spa serve routes | T3, T6 | admin-backend/src/*, admin-spa/src/serve.ts | admin-backend suites pass |
| T13 | Convert jobs, feature-flags, announcements, and api-health routes | T3, T6 | those packages' route files | each package's suites pass |
| T14 | Convert example-backend routes and drop handler casts | T6, T11 | example-backend/src/api/*, webhooksExample.ts | example-backend suites; typecheck with no casts |
| T15 | Error code catalog with hints and docs links | T1 | api/src/errorCatalog.ts, errors.ts, docs/reference/errors.md | bun test; `check:error-catalog` |
| T16 | Framework throw sites use catalog codes | T6, T15, T25 | api/src/permissions.ts, api.ts, actions.ts, http/pipeline.ts | permission and validation suites assert codes |
| T17 | Request id from browser to backend, with joined logs | T15 | syncdb/src/api/*, cli/src/commands/project.ts, mcp-server/src/local/* | syncdb, CLI, and MCP tool tests |
| T18 | Show error code, hint, and request id in the example app | T17 | example-frontend/store/errorToast.ts, apiClient.ts | browser e2e spec |
| T19 | `terreno doctor` and aggregated boot checks | T9, T15 | api/src/doctor.ts, cli/src/commands/doctor.ts | bun test; process smoke |
| T26–T34 | `terreno generate resource`: the approved generator IP's T1–T9, with deltas | per task | mcp-server/src/scaffold/*, cli, mcp-server local and hosted tools | that IP's tests; generated app typechecks, its test passes, browser proof |
| T22 | `bun run eval:oneshot` with five prompts and a manual CircleCI job | T15 | scripts/bootstrapLoop/oneshot/*, .circleci | harness unit tests; dry run |
| T24 | Convert comms routes | T3, T6 | comms/src/routes/{commsDashboard,pushTokens}.ts | comms suites pass |
| T23 | Run the eval and gate the PR on 5/5 | all others | SCORE.md attached to the PR | 5/5 |

Tracer: `todoRouter`'s `bulkComplete` action served by `toFetch()` on Bun.serve, with a typed
body (no cast) and a direct-call unit test.

Delivery: single PR (Q7). Tasks fan out after T6. Frontier: T1, T26. T29 follows T26. T27 and T28 wait for the handler rewrite (T4, T6, T14).

E2E: 3 specs (http fetch smoke, browser error toast, process doctor).

Regression: None. Every behavior is automated, and the eval covers agent flows.

User guide: 1 page (G1, error codes in the toast and what to send support).

Design: None. The only UI is an error toast detail line that uses the existing ui Toast.

Out of scope: Mongo on Workers, Socket.IO realtime on the fetch adapter, legacy Passport login
and GitHub legacy OAuth on the fetch adapter (Q14), the standalone docs MCP server's own HTTP app,
a composable resource DSL (see Expansions).

Open risks:
- The single PR is very large, about 93 route conversions plus internals.
- "Nothing breaks" for Flourish is proven against Terreno's own packages and the T4
  compatibility fixture. Flourish is not in this workspace, so its typecheck against the
  branch is a manual step before release.
- The eval is nondeterministic. T22 pins the model and states the rerun policy.
- T25 (the middleware stack inside fetch) and the generator deltas were written after the
  last independent cut, so nobody has attacked them independently.

## E2E tests

| ID | Spec or flow | Layer | Proves | Written in |
| --- | --- | --- | --- | --- |
| E1 | api/e2e/fetchSmoke.ts | http | The compiled API served by `toFetch` on Bun.serve answers `/health`, signs a user up through Better Auth, and creates, lists, and runs `bulkComplete` on a document | T9 |
| E2 | example-frontend/e2e/errorDetails.spec.ts | browser | Saving a new email on Profile with a wrong current password (`PATCH /auth/me`, rejected by the backend) shows a toast with the error code and request id, and that id appears in `terreno logs --request <id>` output | T18 |
| E3 | cli/e2e/smoke.ts (doctor case) | process | `terreno doctor` on a misconfigured project exits 1 and prints every problem with its fix | T19 |

## Regression cases

None. No hard-to-automate change: no hardware, OS, or cross-device behavior.

## User guide

| ID | Page | Change | Audience | Written in |
| --- | --- | --- | --- | --- |
| G1 | docs/user-guide/account/error-codes.md | new: what the code and id under an error message mean, and to send them to support | user | T18 |

## Design

None. No new screen. T18 adds one detail line to the existing ui Toast.

## Assumptions

- **No-break rule (Q17).** Every function a package exports today that takes an Express
  `Router` or `Application` keeps its signature, and it mounts the new route table onto the
  router it is given through `toExpress`. In ai that covers `addGptRoutes`,
  `addGptHistoryRoutes`, `addAiRequestsExplorerRoutes`, `addGptActionRoutes`,
  `addFileRoutes`, `addProjectRoutes`, `addGptDatasetRoutes`, `addSkillRoutes`, and
  `addMcpRoutes`. The same holds for `TerrenoPlugin.register(app)` classes (`AdminApp`,
  `AiApp`, and the rest). Each converting task carries a fixture that calls its package's
  registrars with an `express.Router` and asserts the routes answer.

- The MCP SDK in use (^1.32.2) ships `webStandardStreamableHttp`, so MCP can run on the fetch
  core (`node_modules/@modelcontextprotocol/sdk/dist/esm/server/webStandardStreamableHttp.js`).
- Better Auth is fetch-native (`auth.handler(Request)`), so session auth works in `toFetch`
  without Passport.
- Per Q14, legacy Passport login, signup, and refresh routes and GitHub legacy OAuth stay
  Express-only. Under `toFetch`, the fetch pipeline still verifies bearer JWTs with the same
  secret, and doctor reports `legacy-auth-express-only` as an error when they are enabled.
- `mcp-server/src/httpApp.ts` is the standalone docs and codegen MCP server, not an app built
  on `@terreno/api`. It is outside "every route of a Terreno app" (X6).
- Socket.IO `RealtimeApp` stays Node-only. Under `toFetch` it is reported by doctor as
  unsupported, not silently dropped.
- `TerrenoPlugin.register(app)` plugins that hand-mount Express keep working under
  `toExpress`. Under `toFetch` doctor lists them by name as Express-only.
- The existing supertest suites (about 138 files) are the compatibility proof. They run
  against `toExpress` and are not rewritten. New parity tests run selected cases through both
  adapters.
- The tracer's Workers proof uses `miniflare`/workerd as a devDependency of `api` for one
  db-free test. Mongo-backed routes are proven on Bun.serve only.
- Request ids are generated client-side with `crypto.randomUUID()`. The server keeps its
  existing header precedence (`api/src/requestContext.ts:34`).
- The eval reuses `scripts/bootstrapLoop` (stage results, scorer, upload), adding a `oneshot`
  command instead of a second harness.
- The resource generator is the approved IP `docs/plans/2026-11-13-resource-generator.md`,
  built as T26–T34 with the deltas in that entry (Q16). The offline SDK (offline-sdk IP) is not
  built here.

## Tasks

- [x] **T1** — Serve a modelRouter action through the fetch core
  - Depends on: none
  - Files: api/src/http/context.ts, api/src/http/pipeline.ts, api/src/http/toFetch.ts,
    api/src/http/defineRoutes.ts, api/src/http/fetchCore.test.ts, api/src/actions.ts,
    api/src/actions.test.ts, api/src/errors.ts (requestId in the body), api/src/index.ts,
    docs/explanation/function-handlers.md
  - Criteria:
    - `defineRoutes(prefix, {"METHOD /path": {permissions, body?, query?, response?, handler}})`
      returns a route table. `toFetch(table)` returns `(Request) => Promise<Response>`.
    - modelRouter `collectionActions`/`instanceActions` compile into the same table.
    - A handler's `body`, `query`, and `doc` are typed from its zod schemas and the model, so
      no cast is needed. A typecheck test proves `body.ids` is `string[]`.
    - Action handler context keeps `req` and `res` (Q17). `req` is the ctx proxy (T4). `res` is
      the real Express response under `toExpress`. Under any other transport it is a stub that
      throws `raw-unavailable` when used, as MCP's response stub does today. Existing
      handlers that destructure `{req, res}` compile and run unchanged on `toExpress`.
    - Every registration exposes `.actions.<name>(ctx)` for direct calls. `ctx` defaults
      `transport: "direct"` and runs permissions and validation, not HTTP.
    - The pipeline resolves the user (`resolveUser`) from a Better Auth session (cookie or
      bearer, through `auth.api.getSession({headers})`) or a legacy bearer JWT verified with
      `TOKEN_SECRET`. That is the only middleware T1 builds. The rest of the stack is T25.
    - JSON results are wrapped as `{data}` exactly as `wrapActionResponse` does today.
      `APIError` serializes with the existing body plus `requestId`.
  - Seam: `toFetch(...)` served by `Bun.serve` on a free port, and the direct
    `.actions.bulkComplete(...)` call.
  - Interface: `POST /todos/bulkComplete` with `{ids: string[]}` and a Better Auth session
    cookie or bearer token → 200 `{data: {matched: number, modified: number}}`.
    `todoRouter.actions.bulkComplete({user, body: {ids}})` → `{matched, modified}`.
  - Cases:
    - owner with 2 open and 1 done todo, ids of all 3 → 200 `{data: {matched: 3, modified: 2}}`
    - `{ids: []}` → 400 with `meta.fields.ids`
    - `{ids: ["a"], extra: 1}` → 400 (strict schema)
    - no token → 401
    - other user's ids → 200 `{matched: 0, modified: 0}`
    - direct call with no user → APIError 401, no HTTP
    - response has an `X-Request-ID` header equal to `requestId` in the body on errors
    - over `toExpress`, a handler destructuring `{req, res}` that calls `res.setHeader("x-b",
      "2")` and returns `{ok: true}` → 200, `x-b: 2`, body `{data: {ok: true}}`
  - Blast radius: actions used by MCP (`mcp/actionTools.ts`) now call the compiled handler →
    case in `mcp/actionTools.test.ts`: `todos_bulk_complete` still returns matched/modified.
  - Test skills: terreno-backend-tests
  - Verify: `bun test api/src/http/fetchCore.test.ts api/src/actions.test.ts api/src/mcp`
  - Docs: docs/explanation/function-handlers.md (new), docs/explanation/model-router-actions.md,
    docs/reference/api.md
  - Skills: terreno-backend-api, model-router-actions, update-docs

- [x] **T2** — Mount fetch-core routes on Express with `toExpress`
  - Depends on: T1
  - Files: api/src/http/toExpress.ts, api/src/http/toExpress.test.ts, api/src/terrenoApp.ts,
    api/src/actions.ts
  - Criteria:
    - `toExpress(table)` returns an Express router. It translates `req` to a `Request`
      (reusing the parsed body and `req.rawBody`), sets `ctx.raw = {req, res}`, and writes the
      `Response`, including streams, back.
    - TerrenoApp mounts actions through `toExpress`, after the existing middleware (auth,
      requestContext, OpenAPI), so header, auth, and rate-limit behavior is unchanged.
    - OpenAPI output for actions is byte-identical to before (snapshot).
  - Seam: Express app built by `TerrenoApp`, with supertest.
  - Interface: same routes and bodies as before T1. Existing `actions.test.ts` and
    `actions.openApi.test.ts` pass unedited.
  - Cases:
    - existing actions suites green, unedited
    - handler reads `ctx.raw.req.ip` → defined under Express
    - OpenAPI snapshot unchanged
    - error thrown in a handler → same status and body as before, plus `requestId`
  - Blast radius: every package registering actions → covered by their existing suites, run
    in Verify.
  - Test skills: terreno-backend-tests
  - Verify: `bun run --cwd api test:ci`; `bun run --cwd example-backend test:ci`
  - Docs: docs/explanation/function-handlers.md (adapters section)
  - Skills: terreno-backend-api

- [x] **T3** — Stream, redirect, file, and multipart replies
  - Depends on: T1
  - Files: api/src/http/reply.ts, api/src/http/reply.test.ts, api/src/http/pipeline.ts
  - Criteria:
    - `stream(asyncIterable, {format: "sse" | "ndjson"})`, `redirect(url, status = 302)`,
      `file({body, contentType, filename})`, and `reply(status, body, headers)` are returned
      by handlers and rendered by both adapters.
    - `body: multipart({maxBytes})` gives the handler `ctx.files` from `Request.formData()`.
  - Seam: `toFetch` and `toExpress` routes.
  - Interface: as above. SSE frames are `data: <json>\n\n`. An oversize upload gets 413.
  - Cases:
    - an SSE handler yielding 3 events → client reads 3 frames, then the connection closes,
      on both adapters
    - a client abort mid-stream → the iterator's `return()` is called
    - `redirect("/x")` → 302 with `Location: /x`
    - `file` → `Content-Disposition` carries the filename
    - multipart upload of 1 file → `ctx.files[0].name` and size match
    - over `maxBytes` → 413
  - Blast radius: none (new helpers)
  - Test skills: terreno-backend-tests
  - Verify: `bun test api/src/http/reply.test.ts`
  - Docs: docs/reference/api.md (replies)
  - Skills: terreno-backend-api

- [x] **T4** — Hooks receive a plain context instead of `req`
  - Depends on: T1
  - Files: api/src/http/context.ts, api/src/sync/executors.ts, api/src/api.ts (hook call
    sites only), api/src/mcp/handlers.ts, api/src/api.hooks.test.ts,
    api/src/http/context.test.ts, api/src/http/hookCompat.fixture.ts, api/src/express.d.ts
  - Criteria:
    - Every hook keeps its name and argument order. The argument that was `express.Request`
      is a `HookContext`: `user`, `body`, `query`, `params`, `headers`, `get()`, `ip`, `app`,
      `requestId`, `log`, `transport`, `request`, and `raw?`.
    - `HookContext` also carries the other `req` fields apps read: `method`, `path`, `url`,
      `originalUrl`, `hostname`, `protocol`, `cookies`, `header()`, and `ips`. Existing hook
      definitions typecheck unchanged, including ones that annotate the parameter as
      `express.Request`. The mechanism:
      - `HookContext` is typed as `Pick<express.Request, <the fields above>>` plus the ctx
        fields, with `app: TerrenoAppHandle` where
        `TerrenoAppHandle = Pick<express.Application, "locals" | "get">`.
      - `api/src/express.d.ts` augments `Express.Request` with the ctx fields (`requestId`,
        `log`, `transport`, `request`, `raw`), so an `express.Request` is assignable to
        `HookContext`.
      - Hook options are declared with method syntax, so they are checked bivariantly and a
        `(body, req: express.Request)` hook is accepted.
    - At runtime ctx is a Proxy. Under `toExpress`, a member outside HookContext (`req.res`,
      `req.accepts`) falls through to the real Express request, so old code behaves as before.
      Under any other transport, reading one throws
      `APIError({code: "raw-unavailable", detail: "<member> needs an Express request"})`.
    - Writes persist for the whole request (Q17). Under `toExpress`, `req.foo = x` in one hook
      is visible as `req.foo` in later hooks, `responseHandler`, and downstream Express
      middleware, because the proxy writes through to the real request. Under other transports
      it is visible in later hooks of the same operation, because the ctx object is shared.
    - Under `toExpress`, each fallthrough read and each `ctx.raw` read is recorded with the hook
      or route name. Doctor (T19) warns `express-only-member` before an app moves to `toFetch`.
    - REST, MCP, sync mutations, bulk, and direct calls build ctx through one `createContext`.
      `stubRequest` is removed.
    - `ctx.app` exposes what `req.app` was used for (`locals`, auth options).
      `changeUserPassword({app: ctx.app})` works.
  - Seam: modelRouter hooks over HTTP, MCP, and sync.
  - Interface: `preCreate(body, ctx)`, `preUpdate(body, ctx)`, `preDelete(doc, ctx)`,
    `postCreate(doc, ctx)`, `postUpdate(doc, cleanedBody, ctx, prev)`, `postDelete(ctx, doc)`,
    `responseHandler(value, method, ctx, options)`.
  - Cases:
    - existing `api.hooks.test.ts` unedited → green
    - `preCreate` reading `req.user._id` gets the same id over REST, MCP, and sync mutation
    - `ctx.transport` is `"rest"`, `"mcp"`, or `"sync"` respectively
    - `ctx.raw` is defined only over REST via `toExpress`
    - `ctx.requestId` equals the response `X-Request-ID`
    - `ctx.log.info` lines carry that `requestId`
    - compat fixture `api/src/http/hookCompat.fixture.ts`: a hook typed
      `(body, req: express.Request)` that reads `req.method`, `req.path`, `req.originalUrl`,
      and `req.get("x-a")` typechecks. Over REST, `POST /widgets` with header `x-a: 1` sees
      `"POST"`, `"/widgets"`, `"/widgets"`, and `"1"`
    - the same fixture hook calling `req.accepts("json")` → `"json"` over `toExpress`; over
      MCP → 500 with code `raw-unavailable` and detail naming `accepts`
    - `preUpdate` sets `req.prevTitle = "a"` and `postUpdate` reads `req.prevTitle` → `"a"` over
      REST, MCP, and sync
  - Blast radius: every hook in admin-backend (7 take req), ai (5), and example-backend (2) →
    their suites run in Verify.
  - Test skills: terreno-backend-tests
  - Verify: `bun run --cwd api test:ci`; `bun run --cwd admin-backend test:ci`;
    `bun run --cwd ai test:ci`
  - Docs: docs/explanation/function-handlers.md (context), docs/reference/api.md (hooks)
  - Skills: terreno-backend-api

- [x] **T5** — Extract list into a pure executor shared with MCP
  - Depends on: T4
  - Files: api/src/sync/listExecutor.ts, api/src/sync/listExecutor.test.ts, api/src/api.ts,
    api/src/mcp/handlers.ts
  - Criteria:
    - `executeList({model, options, ctx, query}) → {data, more, total?, nextCursor?}` holds
      everything the REST list handler did: allowlist, defaults, date ranges, queryFilter,
      cursor, page, sort, populate, total modes, and responseHandler.
    - The REST list handler and MCP `handleList` both call it. The duplicate logic is deleted.
    - No function in the list path is longer than 60 lines.
  - Seam: `executeList` direct, plus GET `/todos`.
  - Interface: as above. REST response shape is unchanged.
  - Cases:
    - existing `api.query.test.ts`, `api.listCursor.test.ts`, and `api.listTotal.test.ts`
      unedited → green
    - MCP list and REST list with the same query → same ids and order
    - queryFilter returns null → empty data
    - disallowed query param → 400
  - Blast radius: admin list screens and syncdb initial load read list → their suites in
    Verify.
  - Test skills: terreno-backend-tests
  - Verify: `bun run --cwd api test:ci`
  - Docs: docs/explanation/function-handlers.md (executors)
  - Skills: terreno-backend-api

- [x] **T6** — Compile modelRouter CRUD, arrays, and bulk onto the fetch core
  - Depends on: T2, T3, T5
  - Files: api/src/api.ts, api/src/bulk.ts, api/src/http/parity.test.ts
  - Criteria:
    - modelRouter's create, list, read, patch, put, delete, array, and bulk routes are entries
      in the route table, served by both adapters. `_buildModelRouter` is split into
      single-purpose functions, none over 60 lines.
    - The array-operation path reuses `executeUpdate` (the old TODO is resolved).
    - `endpoints(router)` still works under `toExpress`. Doctor flags it under `toFetch`.
  - Seam: HTTP via both adapters.
  - Interface: unchanged REST contract.
  - Cases:
    - `api.test.ts`, `api.arrayOperations.test.ts`, `bulk.test.ts`, and
      `api.errorPaths.test.ts` unedited → green
    - parity suite: 12 representative requests (create, list with filter, read 404, patch 409
      conflict, delete 204, array push, bulk mixed) give the same status and body through
      `toFetch` and `toExpress`
  - Blast radius: every modelRouter consumer → package suites in Verify.
  - Test skills: terreno-backend-tests
  - Verify: `bun run test:agent`
  - Docs: docs/explanation/modular-api-design.md, docs/reference/api.md
  - Skills: terreno-backend-api

- [x] **T7** — Serve the built-in API plugins from the fetch core
  - Depends on: T6
  - Files: api/src/consentApp.ts, orgs/orgsApp.ts, notifications/notificationsApp.ts,
    rbac/routes.ts, audit/auditApp.ts, configurationApp.ts, versionCheckPlugin.ts,
    browserLogsRoute.ts, accountSecurity/accountSecurityApp.ts, webhooks/webhooksApp.ts,
    authRecovery.ts (routes only), api/src/http/parity.test.ts
  - Criteria:
    - Each plugin defines its routes with `defineRoutes`, and no `router.get/post` remains in
      these files.
    - Webhooks read the raw body from `ctx.request` for signature checks.
  - Seam: HTTP via both adapters.
  - Interface: unchanged routes and bodies.
  - Cases:
    - each plugin's existing suite unedited → green
    - parity: one request per plugin through `toFetch`
    - a webhook with a valid HMAC → 200, a tampered body → 401, on both adapters
  - Blast radius: admin-frontend and example-frontend call these routes → covered by
    unchanged contracts and the `bun run frontend:e2e` run in T23.
  - Test skills: terreno-backend-tests
  - Verify: `bun run --cwd api test:ci`
  - Docs: docs/reference/api.md
  - Skills: terreno-backend-api

- [x] **T8** — Serve auth, OpenAPI, sync, and MCP from the fetch core
  - Depends on: T6
  - Files: api/src/betterAuthApp.ts, api/src/openApiBuilder.ts, api/src/openApiValidator.ts,
    api/src/sync/routes.ts, api/src/mcp/oauth.ts, api/src/mcp/serviceTokens.ts,
    api/src/mcp/oauthConsentPage.ts, api/src/mcp/server.ts (transport), api/src/auth.ts
    (`addMeRoutes` GET/PATCH `/auth/me` as fetch routes; bearer verify), api/src/terrenoApp.ts
    (mount `/auth/me` from the route table)
  - Criteria:
    - Better Auth's handler mounts as a fetch route.
    - `/openapi.json` is served from the route table.
    - The sync pull/push routes are fetch routes.
    - `GET` and `PATCH /auth/me` are fetch routes for every app (`terrenoApp.ts:682`).
    - MCP uses the web-standard streamable HTTP transport.
    - The fetch pipeline verifies legacy bearer JWTs. The legacy Passport login routes stay
      Express-only.
  - Seam: HTTP via both adapters.
  - Interface: unchanged routes and bodies.
  - Cases:
    - existing auth, betterAuth*, sync, and mcp suites unedited → green
    - `toFetch`: sign up, sign in, then `/auth/me` → 200
    - MCP `tools/list` over `toFetch` → includes `todos_bulk_complete`
    - sync pull over `toFetch` → same payload as Express
  - Blast radius: syncdb clients and MCP clients → syncdb and mcp-server suites in Verify.
  - Test skills: terreno-backend-tests
  - Verify: `bun run --cwd api test:ci`; `bun run --cwd syncdb test:ci`;
    `bun run --cwd mcp-server test:ci`
  - Docs: docs/explanation/authentication.md, docs/reference/api.md
  - Skills: terreno-backend-api

- [x] **T25** — Run the app middleware stack inside the fetch pipeline
  - Depends on: T1, T2, T3
  - Files: api/src/http/pipeline.ts, api/src/http/stack.ts, api/src/http/stack.test.ts,
    api/src/http/toExpress.ts (marks the stages Express already ran),
    api/src/rateLimit/* (a fetch-callable check alongside the Express middleware)
  - Criteria:
    - Under `toFetch`, every request passes through the same stages TerrenoApp mounts on
      Express today, as plain functions:
      - request context and id
      - CORS (with preflight)
      - JSON and urlencoded body parsing, with the same size limit
      - user resolution (T1)
      - the `isDisabledPlugin` 401
      - rate limit (the same buckets and stores)
      - request logging
      - Sentry capture of 5xx
    - Under `toExpress`, the existing Express middleware still runs, and the pipeline skips
      the stages Express already ran, so nothing runs twice.
    - A memory rate-limit store under `toFetch` is reported by doctor (T19) as
      `rate-limit-store-per-instance`, a warning, because Workers and Cloud Functions
      instances don't share memory.
  - Seam: `toFetch` app on Bun.serve, plus the stack stages called directly.
  - Interface: `createStack(options) → Stage[]`, where `Stage = (ctx, next) => Promise<Response>`.
  - Cases:
    - 21 `POST /api/auth/sign-in/email` requests in one window → the 21st returns 429 on
      `toFetch` and on `toExpress`
    - `OPTIONS /todos` from an allowed origin → 204 with `Access-Control-Allow-Origin`; from a
      disallowed origin → no ACAO header
    - a disabled user's bearer token → 401 on `toFetch`
    - a 2 MB JSON body over the configured 1 MB limit → 413
    - a thrown non-APIError → 500 and one Sentry capture (mocked) with `request_id`
    - under `toExpress`, one request → one rate-limit hit counted, not two
  - Blast radius: every route served by `toFetch`; under `toExpress`, every route → the full
    api suite in Verify.
  - Test skills: terreno-backend-tests
  - Verify: `bun test api/src/http/stack.test.ts && bun run --cwd api test:ci`
  - Docs: docs/explanation/function-handlers.md (pipeline), docs/how-to/rate-limiting.md
    (fetch runtimes)
  - Skills: terreno-backend-api

- [x] **T35** — Portable fetch core: no Node-only libraries on the `toFetch` import path
  - Depends on: T7, T8, T16, T25
  - Files: api/src/errors.ts, api/src/logger.ts, api/src/permissions.ts, api/src/http/pipeline.ts,
    api/src/docLoader.ts, api/src/orgs/orgPermissions.ts, api/src/http/portableImports.test.ts,
    docs/explanation/deployment-baseline.md
  - Criteria:
    - Importing `defineRoutes`, `toFetch`, `APIError`, and `Permissions` loads none of
      mongoose, mongodb, ioredis, winston file/stream transports, `@sentry/bun`/`@sentry/node`,
      or better-auth at module evaluation. Those load lazily, on first use, only when the app
      configures them.
    - Error capture goes through `@sentry/core` APIs on the fetch path; Bun/Node apps keep
      today's Sentry behavior unchanged.
    - The logger works with no Node streams (console transport) and keeps today's Winston
      output under Express.
    - Every existing api, ai, admin-backend, and example-backend suite stays green unedited.
  - Seam: module graph plus HTTP via both adapters.
  - Interface: unchanged public exports.
  - Cases:
    - bundling a db-free `defineRoutes` fixture for workerd (esbuild, `platform: "neutral"`)
      contains none of the listed packages
    - an app that uses Mongo routes still loads mongoose on first request and serves them
    - Sentry capture under Express still records the same event as before
  - Blast radius: every package importing `@terreno/api` → covered by their unchanged suites
    and `bun run analyze:full` (no new cycles).
  - Test skills: terreno-backend-tests
  - Verify: `bun test api/src/http/portableImports.test.ts && bun run --cwd api test:ci`
  - Docs: docs/explanation/deployment-baseline.md (what runs on Workers today)
  - Skills: terreno-backend-api

- [x] **T9** — Portable app: `terrenoApp.fetch` with a Workers harness
  - Depends on: T7, T8, T16, T25, T35
  - Files: api/src/terrenoApp.ts, api/src/http/workers.test.ts, api/e2e/fetchSmoke.ts,
    api/package.json (smoke script, miniflare devDependency), docs/how-to/run-on-fetch-runtimes.md
  - Criteria:
    - `new TerrenoApp(...).fetch` (or `toFetch(app)`) serves the whole app.
    - `export default {fetch}` works on Bun.serve and on workerd for an app whose routes
      don't touch Mongo.
    - Express-only pieces are listed, not dropped: realtime, legacy login, `endpoints`,
      Express-registering plugins, `configureApp`, and `addMiddleware`.
  - Seam: real process on Bun.serve (E1), plus a workerd test.
  - Interface: as E1.
  - Cases:
    - E1 checks pass
    - workerd: a `defineRoutes` app with `GET /ping` → 200 `{data: "pong"}`, and a POST with
      an invalid zod body → 400 with code `validation-failed`
  - Blast radius: none (new entry point)
  - Test skills: terreno-backend-tests
  - Verify: `bun run --cwd api compile && bun api/e2e/fetchSmoke.ts`;
    `bun test api/src/http/workers.test.ts`
  - Docs: docs/how-to/run-on-fetch-runtimes.md (new), docs/explanation/deployment-baseline.md
  - Skills: terreno-backend-api

- [x] **T10** — Convert ai observability routes
  - Depends on: T3, T6
  - Files: ai/src/observability/routes/{traces,datasets,prompts,experiments,review,
    reviewBatches,evaluators,status,testMultiStage}.ts and their registration,
    ai/src/registrarCompat.test.ts (created here; T11 extends it)
  - Criteria:
    - Every route is a `defineRoutes` entry with zod query and body schemas, and no
      `router.*` or `asyncHandler` remains.
    - Handlers read only `ctx`.
  - Seam: HTTP via `toExpress` (existing suites).
  - Interface: unchanged routes and bodies.
  - Cases: existing ai observability suites unedited → green; one parity request per file
    through `toFetch`; the registrar fixture (`ai/src/registrarCompat.test.ts`) mounts every
    observability registrar on a bare `express.Router` and one GET per registrar answers 200
    for an admin.
  - Blast radius: the admin AI observability screens read these → unchanged contract, plus
    the admin-frontend suites in Verify.
  - Test skills: terreno-backend-tests
  - Verify: `bun run --cwd ai test:ci`; `bun run --cwd admin-frontend test:ci`
  - Docs: docs/reference/ai.md
  - Skills: terreno-backend-api

- [x] **T11** — Convert ai chat, files, skills, MCP, and harness routes
  - Depends on: T3, T6, T10
  - Files: ai/src/routes/{gpt,gptActions,gptDatasets,gptHistories,files,skills,mcp,projects,
    aiRequestsExplorer}.ts, ai/src/harness/routes/{events,approvals,conversations,tasks}.ts,
    ai/src/service/chatTurn.ts, ai/src/registrarCompat.test.ts
  - Criteria:
    - Chat streaming uses `stream(...)`, uploads use `multipart`, and no `req`/`res` remains in
      handler bodies.
    - The exported registrars keep their `(router: express.Router, options)` signatures
      (Assumption: no-break rule).
    - `chatTurn` takes ctx fields, not `req`.
  - Seam: HTTP via both adapters.
  - Interface: unchanged routes and SSE frame format.
  - Cases:
    - existing ai suites unedited → green
    - over `toFetch`, a mocked-provider chat stream yields the same frames as Express
    - skill upload over `toFetch` → stored
    - `ai/src/registrarCompat.test.ts`: `addGptRoutes(express.Router(), opts)`,
      `addGptHistoryRoutes`, `addAiRequestsExplorerRoutes`, `addGptActionRoutes`,
      `addFileRoutes`, `addProjectRoutes`, `addGptDatasetRoutes`, `addSkillRoutes`, and
      `addMcpRoutes` typecheck and their mounted routes answer (one request each)
  - Blast radius: example-frontend chat screen → `frontend:e2e` in T23.
  - Test skills: terreno-backend-tests
  - Verify: `bun run --cwd ai test:ci`
  - Docs: docs/reference/ai.md, docs/explanation/ai-workflows.md
  - Skills: terreno-backend-api

- [x] **T12** — Convert admin-backend and admin-spa serve routes
  - Depends on: T3, T6
  - Files: admin-backend/src/adminApp.ts, adminMigrations.ts, documentStorageApp.ts, and their
    hooks that take `req`; admin-spa/src/serve.ts
  - Criteria: no `router.*` or `asyncHandler` remains. Document upload and download use
    `multipart` and `file`. The admin SPA's static and index fallback are served with `file`.
  - Seam: HTTP via both adapters.
  - Interface: unchanged.
  - Cases: existing admin-backend suites unedited → green; a document download over
    `toFetch` has the same bytes and headers; `GET /admin/some/deep/link` over `toFetch`
    returns the SPA index.html with 200.
  - Blast radius: admin-spa and admin-frontend → admin-frontend suites plus admin-spa smoke
    in Verify.
  - Test skills: terreno-backend-tests
  - Verify: `bun run --cwd admin-backend test:ci`; `bun run --cwd admin-spa smoke`
  - Docs: docs/reference/admin-backend.md
  - Skills: terreno-backend-api, terreno:building-admin-interfaces

- [x] **T13** — Convert jobs, feature-flags, announcements, and api-health routes
  - Depends on: T3, T6
  - Files: jobs/src/routes/{jobsAdmin,jobsExecute}.ts, feature-flags/src/featureFlagsApp.ts,
    announcements/src/{announcementsApp,helpRoutes,releaseImport}.ts,
    api-health/src/healthApp.ts
  - Criteria: no `router.*` or `asyncHandler` remains; handlers read only ctx.
  - Seam: HTTP via both adapters.
  - Interface: unchanged.
  - Cases: each package's suites unedited → green; `/health` over `toFetch` → healthy.
  - Blast radius: none beyond those suites
  - Test skills: terreno-backend-tests
  - Verify: `bun run --cwd jobs test:ci && bun run --cwd feature-flags test:ci &&
    bun run --cwd announcements test:ci && bun run --cwd api-health test:ci`
  - Docs: docs/reference/{jobs,feature-flags,announcements,api-health}.md
  - Skills: terreno-backend-api

- [x] **T14** — Convert example-backend routes and drop handler casts
  - Depends on: T6, T11
  - Files: example-backend/src/api/{ai,projects,notificationsDev,users,todos,commsDev,loadtest,
    settings,fileUploads,photoLibrary}.ts,
    example-backend/src/webhooksExample.ts, example-backend/src/noUserCasts.test.ts
  - Criteria:
    - No raw routes remain.
    - No file in `example-backend/src/api/` has `body as`, `doc as`, or a user cast
      (`settings.ts:91`, `ai.ts:589`, `commsDev.ts:45`, and `loadtest.ts:156,211` included).
      `fileUploads.ts` takes ctx.
    - `users.ts` uses `ctx.app`.
    - `noUserCasts.test.ts` also bans `body as` and `doc as` in api/.
  - Seam: HTTP plus typecheck.
  - Interface: unchanged.
  - Cases: example-backend suites green; `bun run --cwd example-backend typecheck` clean; the
    ban test fails on a planted `body as X`.
  - Blast radius: example-frontend → `frontend:e2e` in T23.
  - Test skills: terreno-backend-tests
  - Verify: `bun run --cwd example-backend test:ci && bun run --cwd example-backend typecheck`
  - Docs: none beyond the example code
  - Skills: terreno-backend-api, model-router-actions

- [x] **T15** — Error code catalog with hints and docs links
  - Depends on: T1
  - Files: api/src/errorCatalog.ts, api/src/errorCatalog.test.ts, api/src/errors.ts,
    api/src/errors.test.ts, scripts/generateErrorDocs.ts, docs/reference/errors.md,
    package.json (`check:error-catalog`)
  - Criteria:
    - `code` stays `string`. Apps' own codes (for example `todo-sync-failed`) keep working
      unchanged.
    - Catalog keys use the existing kebab-case style. Every code the framework throws today
      becomes a catalog key with its spelling unchanged (`bulk-invalid-request`,
      `action-access-denied`, `email-not-verified`, `invalid-cursor`, and the rest), so
      Sentry fingerprints (`name + code + status`) and client matches don't change.
    - When `code` is a catalog key, `APIError` fills the default status and title (unless
      given), `meta.hint`, and `links.about`. An explicit `hint` overrides the catalog hint.
      `catalogCode()` gives autocomplete over the keys.
    - `docs/reference/errors.md` is generated, and the check fails when it is stale.
    - Errors without a code serialize as today.
    - Per Q13, response bodies include `meta.hint` only when `NODE_ENV !== "production"` or
      `TerrenoApp({exposeErrorHints: true})`. Code, title, `links.about`, and `requestId` are
      always sent. The server log line always carries the hint.
  - Seam: `APIError` serialization (exported function), plus the check script.
  - Interface:
    `{status, title, code, detail?, meta: {hint?, fields?}, links: {about}, requestId}`.
  - Cases:
    - `{code: "permission-denied-owner"}` → 403, the catalog hint, and `links.about` ending
      `#permission-denied-owner`
    - same code with `hint: "x"` → `meta.hint` is `"x"`
    - `{status: 502, title: "Todo sync failed", code: "my-own-code"}` → typechecks; body
      `code: "my-own-code"`, no `links`, no `meta.hint`
    - a test that lists every literal `code:` in `api/src` (excluding tests) shows each one
      is a catalog key
    - `{status: 400, title: "t"}` → no `links`, no `meta.hint`
    - stale docs → `check:error-catalog` exits 1
    - `NODE_ENV=production` → the body has `code` and `links.about` but no `meta.hint`; the
      logged line has the hint
    - production with `exposeErrorHints: true` → the body has `meta.hint`
  - Blast radius: syncdb `ApiError` parsing reads the body → T17 case.
  - Test skills: terreno-backend-tests
  - Verify: `bun test api/src/errorCatalog.test.ts api/src/errors.test.ts &&
    bun run check:error-catalog`
  - Docs: docs/reference/errors.md (generated), docs/reference/api.md (errors section)
  - Skills: terreno-backend-api

- [x] **T16** — Framework throw sites use catalog codes
  - Depends on: T6, T15, T25
  - Files: api/src/permissions.ts, api/src/api.ts, api/src/actions.ts,
    api/src/http/pipeline.ts, api/src/sync/executors.ts, api/src/errorCatalog.ts,
    changelog/unreleased/error-codes.md
  - Criteria:
    - Each of these carries a code and a hint that names the config to change:
      - unauthenticated
      - method not permitted
      - object permission denied (which permission, and on which field for owner checks)
      - not found
      - validation failed
      - query field not allowed (names the `queryFields` option)
      - sort not allowed
      - updateMany on a synced model
      - stale write conflict
  - Seam: HTTP.
  - Interface: as T15.
  - Cases:
    - GET `/todos?foo=1` → 400 `query-field-not-allowed`, hint mentions `queryFields`
    - PATCH another user's todo → 403 `permission-denied-owner`
    - DELETE with an empty permission list → 405 `method-disabled`
    - no token → 401 `unauthenticated`
    - a throw site that already had a code keeps that code (`invalid-cursor` stays)
  - Blast radius: tests asserting exact error bodies → updated in the same task. They gain
    `code` where there was none, plus `links`. Status and title are unchanged, and existing
    codes are unchanged. Sentry grouping changes only for errors that had no code before,
    which is listed in the changelog fragment.
  - Test skills: terreno-backend-tests
  - Verify: `bun run --cwd api test:ci`
  - Docs: docs/reference/errors.md (regenerated)
  - Skills: terreno-backend-api

- [x] **T17** — Request id from browser to backend, with joined logs
  - Depends on: T15
  - Files: syncdb/src/api/apiFetch.ts, syncdb/src/api/apiError.ts, syncdb/src/api/*.test.ts,
    syncdb browser log reporter, cli/src/commands/project.ts,
    mcp-server/src/local/localTools.ts and tests, docs/how-to/debug-with-mcp.md
  - Criteria:
    - Every syncdb request sends `x-request-id`. `ApiError` exposes `code`, `hint`,
      `aboutUrl`, and `requestId`.
    - Browser log lines carry `requestId`.
    - `terreno logs --request <id>` and `read_logs({requestId})` return the browser and
      backend lines for that id, in time order.
    - `last_error` output includes the code and hint.
  - Seam: syncdb `apiFetch` (unit), plus the CLI command against fixture log files.
  - Interface: `terreno logs --request <id> [--json]`.
  - Cases:
    - fetch mock sees `x-request-id` as a uuid
    - a server error body with code and hint → `ApiError.code` and `.hint` are set
    - fixture app.log and browser.log with ids a and b → `--request a` prints only the 3 `a`
      lines, sorted
    - unknown id → exit 0 with "no lines for request <id>"
  - Blast radius: the frontend error display reads `ApiError` → T18.
  - Test skills: terreno-frontend-tests, terreno-backend-tests
  - Verify: `bun run --cwd syncdb test:ci && bun run --cwd cli test:ci &&
    bun run --cwd mcp-server test:ci`
  - Docs: docs/how-to/debug-with-mcp.md, docs/reference/cli.md, docs/reference/syncdb.md
  - Skills: debug-with-mcp, terreno-data-fetching

- [x] **T18** — Show error code, hint, and request id in the example app
  - Depends on: T17
  - Files: example-frontend/store/errorToast.ts, example-frontend/store/errorToast.test.ts,
    example-frontend/store/apiClient.ts (`onError` calls `reportApiError`, then `showErrorToast`),
    example-frontend/e2e/errorDetails.spec.ts, docs/user-guide/account/error-codes.md
  - Criteria:
    - Today the example app reports API errors only to Sentry (`store/errors.ts`), so this
      adds the toast.
    - For a 4xx or 5xx `ApiError` from the request client, it shows a toast with the error
      title, and the existing Toast `subtitle` prop holds `<code> · <requestId>` in every
      build (Q15). No ui package change.
    - In dev builds, when the body carries `meta.hint`, the subtitle adds the hint on a second
      line. Production bodies never carry it (T15).
    - Sync nacks don't toast. They keep the existing conflict UI, and they're logged with
      their code.
    - testIDs: `error-toast`, plus the subtitle text asserted inside it.
  - Seam: `showErrorToast` (unit, with a mocked toast) plus the browser flow (E2).
  - Interface: `showErrorToast(error: ApiError, {isDev}) → void`. It calls
    `toast.error(title, {subtitle})`.
  - Cases:
    - `ApiError{status: 403, code: "permission-denied-owner", requestId: "r1", hint: "h"}` with
      `isDev: true` → subtitle `"permission-denied-owner · r1\nh"`; with `isDev: false` →
      `"permission-denied-owner · r1"`
    - an error with no code → subtitle `"error · <requestId>"`
    - E2: logged-in user on Profile changes the email with a wrong value in
      `profile-current-password-input` and saves. That is a non-synced `PATCH /auth/me`, and
      the backend rejects it. The toast `error-toast` shows a code matching `^[a-z0-9-]+$` and
      a uuid. `terreno logs --request <uuid>` (run from the spec) prints the backend line.
  - Blast radius: every `apiClient` error now also toasts → `errorToast.test.ts` plus the
    existing `example-frontend` e2e suite in Verify, which catches unexpected toasts that
    cover controls.
  - Test skills: terreno-frontend-tests
  - Verify: `bun run frontend:test && bun run frontend:e2e`
  - Docs: docs/how-to/debug-with-mcp.md,
    docs/user-guide/account/error-codes.md (G1)
  - Skills: terreno-ui, terreno:verify-ui-changes

- [x] **T19** — `terreno doctor` and aggregated boot checks
  - Depends on: T9, T15
  - Files: api/src/doctor.ts, api/src/doctor.test.ts, api/src/terrenoApp.ts,
    cli/src/commands/doctor.ts, cli/src/help.ts, cli/e2e/smoke.ts
  - Criteria:
    - `runDoctor(app)` returns every problem at once, each as `{code, message, fix}`. Doctor
      codes are catalog keys (T15), so one docs lookup explains both runtime errors and boot
      problems.
    - It checks:
      - missing env vars, all of them at once (error)
      - Mongo reachability, through the existing `mongoDiagnosis.ts` result, as one problem
        with its docs link (error)
      - models that are not strict, through `checkModelsStrict` collecting rather than
        throwing (error)
      - sync collections registered on the backend but missing from `syncDbSdk.ts` (warning)
      - Express-only pieces under `toFetch`: realtime, legacy auth, `endpoints`, and
        Express-registering plugins (error)
      - `ctx.raw` read under `toFetch`. `ctx.raw` is a getter that records the hook or route
        name on first access when no Express request exists. Doctor reports
        `raw-unavailable` as a warning naming it. It is never reported under `toExpress`.
      - a missing `publicAppUrl` when mail is configured (warning)
      - `configureApp` or `addMiddleware` set under `toFetch`: `express-only-hook` (error)
      - a memory rate-limit store under `toFetch`: `rate-limit-store-per-instance` (warning)
    - TerrenoApp boot logs the report. Errors fail boot with the whole list.
    - No new boot failures under `toExpress` (Q17). There, every new check is a warning. Boot
      fails only for what fails boot today (missing required env, Mongo, non-strict models),
      now reported together. Errors that fail boot apply only under `toFetch`.
    - `terreno doctor` prints it and exits 1 on errors.
  - Seam: `runDoctor` (unit), plus the CLI process (E3).
  - Interface: `terreno doctor [--json]`.
  - Cases:
    - with `TOKEN_SECRET` and `SESSION_SECRET` both missing, plus one non-strict model →
      3 problems in a single report
    - a clean example app → exit 0, "no problems"
    - under `toExpress`, an app with a stale `syncDbSdk.ts`, `configureApp` set, and a memory
      rate-limit store boots, and logs 1 warning (`sync-sdk-stale`); the toFetch-only codes
      are not reported
    - realtime registered under `toFetch` → `realtime-node-only` with a fix
    - unreachable `MONGO_URI` → one `mongo-unreachable` error whose fix links
      deployment-baseline.md
    - a preCreate that reads `ctx.raw.req.ip`, called once via `toFetch` → `raw-unavailable`
      warning naming `todos.preCreate`; the same call via `toExpress` → an
      `express-only-member` warning naming `todos.preCreate` (it works now and would break
      under `toFetch`)
    - backend sync collection `comments` missing from the fixture `syncDbSdk.ts` →
      `sync-sdk-stale` warning, fix `bun run sync-sdk`
  - Blast radius: boot of example-backend and the create-terreno-app template → their smokes
    in Verify.
  - Test skills: terreno-backend-tests
  - Verify: `bun test api/src/doctor.test.ts && bun run --cwd cli smoke &&
    bun run --cwd example-backend smoke`
  - Docs: docs/reference/cli.md, docs/how-to/debug-with-mcp.md
  - Skills: terreno-backend-api

- [x] **T26** — Plan a resource's model and types as a typed file plan (generator IP T1)
  - Depends on: none
  - Files: mcp-server/src/scaffold/planResource.ts, mcp-server/src/scaffold/types.ts, mcp-server/src/scaffold/naming.ts, mcp-server/src/scaffold/applyResourcePlan.ts, mcp-server/src/scaffold/parts/model.ts, mcp-server/src/scaffold/parts/route.ts, mcp-server/src/scaffold/parts/backendTest.ts, mcp-server/src/scaffold/parts/screens.ts, mcp-server/src/__tests__/scaffoldModel.test.ts, mcp-server/src/__tests__/scaffoldApply.test.ts, mcp-server/package.json, docs/reference/mcp-server.md
  - Spec: `docs/plans/2026-11-13-resource-generator.md` task T1. Its Criteria, Seam, Interface,
    Cases, Blast radius, Test skills, Docs, and Verify apply verbatim, using its paths
    (`mcp-server/src/scaffold/*`, export `@terreno/mcp/scaffold`), its flag syntax, and its
    testIDs. Where it names generator tasks T1–T9, read them as T26–T34 here.
  - Delta (Q16, Q17): none.
  - Skills: terreno-backend-api, terreno-ui, mongoose-schema-safety, update-docs

- [x] **T27** — Plan the synced, admin-visible route and its registration (generator IP T2)
  - Depends on: T26, T4, T14
  - Files: mcp-server/src/scaffold/parts/route.ts, mcp-server/src/__tests__/scaffoldRoute.test.ts
  - Spec: `docs/plans/2026-11-13-resource-generator.md` task T2. Its Criteria, Seam, Interface,
    Cases, Blast radius, Test skills, Docs, and Verify apply verbatim, using its paths
    (`mcp-server/src/scaffold/*`, export `@terreno/mcp/scaffold`), its flag syntax, and its
    testIDs. Where it names generator tasks T1–T9, read them as T26–T34 here.
  - Delta (Q16, Q17): the planned route uses ctx hooks (`preCreate: (body, ctx) => ({...body, ownerId: ctx.user._id})`) and no casts. Added case: the planned route file contains no ` as ` cast and typechecks against the T4 hook types.
  - Skills: terreno-backend-api, terreno-ui, mongoose-schema-safety, update-docs

- [x] **T28** — Plan a backend test for the resource (generator IP T3)
  - Depends on: T27, T6
  - Files: mcp-server/src/scaffold/parts/backendTest.ts, mcp-server/src/__tests__/scaffoldBackendTest.test.ts, mcp-server/src/__tests__/scaffoldGeneratedRun.test.ts, mcp-server/src/__tests__/fixtures/scaffoldApp/** (a minimal backend: `src/models/user.ts`, `src/models/modelPlugins.ts`, `src/types/models/userTypes.ts`, a test preload)
  - Spec: `docs/plans/2026-11-13-resource-generator.md` task T3. Its Criteria, Seam, Interface,
    Cases, Blast radius, Test skills, Docs, and Verify apply verbatim, using its paths
    (`mcp-server/src/scaffold/*`, export `@terreno/mcp/scaffold`), its flag syntax, and its
    testIDs. Where it names generator tasks T1–T9, read them as T26–T34 here.
  - Delta (Q16, Q17): added case: the planned test also calls one CRUD route through `toFetch` and gets the same status as through supertest.
  - Skills: terreno-backend-api, terreno-ui, mongoose-schema-safety, update-docs

- [x] **T29** — Plan list, detail and form screens and the tab entry (generator IP T4)
  - Depends on: T26
  - Files: mcp-server/src/scaffold/parts/screens.ts, mcp-server/src/__tests__/scaffoldScreens.test.ts
  - Spec: `docs/plans/2026-11-13-resource-generator.md` task T4. Its Criteria, Seam, Interface,
    Cases, Blast radius, Test skills, Docs, and Verify apply verbatim, using its paths
    (`mcp-server/src/scaffold/*`, export `@terreno/mcp/scaffold`), its flag syntax, and its
    testIDs. Where it names generator tasks T1–T9, read them as T26–T34 here.
  - Delta (Q16, Q17): none.
  - Skills: terreno-backend-api, terreno-ui, mongoose-schema-safety, update-docs

- [x] **T30** — `terreno generate resource <Name>` applies the plan and regenerates the SDK (generator IP T5)
  - Depends on: T27, T28, T29
  - Files: cli/src/commands/resource.ts, cli/src/commands/generate.ts, cli/src/help.ts, cli/src/resource.test.ts, cli/e2e/smoke.ts, docs/reference/cli.md, docs/how-to/add-a-resource.md, docs/how-to/create-a-model.md, docs/tutorials/getting-started.md, docs/testing/e2e/cli.md, changelog/unreleased/generate-resource.md
  - Spec: `docs/plans/2026-11-13-resource-generator.md` task T5. Its Criteria, Seam, Interface,
    Cases, Blast radius, Test skills, Docs, and Verify apply verbatim, using its paths
    (`mcp-server/src/scaffold/*`, export `@terreno/mcp/scaffold`), its flag syntax, and its
    testIDs. Where it names generator tasks T1–T9, read them as T26–T34 here.
  - Delta (Q16, Q17): no dependency on offline-sdk T6. `postSteps` regenerate the SDK online with `bun run sdk && bun run sync-sdk` against the running dev backend (`terreno dev`). When no backend answers on the OpenAPI URL, the command writes the files, prints both commands to run next, and exits 0. Added case: no backend → stdout names both commands. This task edits `cli/src/help.ts` itself, because offline-sdk T6 does not land first.
  - Skills: terreno-backend-api, terreno-ui, mongoose-schema-safety, update-docs

- [x] **T31** — Make `generate model`, `route` and `screen` emit the new templates (generator IP T6)
  - Depends on: T27, T29
  - Files: mcp-server/src/tools.ts, mcp-server/src/__tests__/tools.test.ts, cli/src/generate.test.ts, docs/reference/mcp-server.md, changelog/unreleased/generators-current-templates.md
  - Spec: `docs/plans/2026-11-13-resource-generator.md` task T6. Its Criteria, Seam, Interface,
    Cases, Blast radius, Test skills, Docs, and Verify apply verbatim, using its paths
    (`mcp-server/src/scaffold/*`, export `@terreno/mcp/scaffold`), its flag syntax, and its
    testIDs. Where it names generator tasks T1–T9, read them as T26–T34 here.
  - Delta (Q16, Q17): none.
  - Skills: terreno-backend-api, terreno-ui, mongoose-schema-safety, update-docs

- [x] **T32** — Add the local MCP tool `scaffold_resource` with a dry run and apply (generator IP T7)
  - Depends on: T28, T31
  - Files: mcp-server/src/local/tools/scaffoldResource.ts, mcp-server/src/local/localTools.ts, mcp-server/src/local/localTools.test.ts, docs/reference/mcp-server.md, docs/how-to/debug-with-mcp.md, changelog/unreleased/mcp-scaffold-resource.md, mcp-server/src/local/localToolNames.ts, cli/src/mcpParity.test.ts
  - Spec: `docs/plans/2026-11-13-resource-generator.md` task T7. Its Criteria, Seam, Interface,
    Cases, Blast radius, Test skills, Docs, and Verify apply verbatim, using its paths
    (`mcp-server/src/scaffold/*`, export `@terreno/mcp/scaffold`), its flag syntax, and its
    testIDs. Where it names generator tasks T1–T9, read them as T26–T34 here.
  - Delta (Q16, Q17): Files add `mcp-server/src/local/localToolNames.ts` (`scaffold_resource` in `LOCAL_TOOL_NAMES`), the CLI command file for it, and `cli/src/mcpParity.test.ts` (a `COMMAND_FOR_TOOL` row).
  - Skills: terreno-backend-api, terreno-ui, mongoose-schema-safety, update-docs

- [x] **T33** — Add the hosted MCP tool `terreno_scaffold_resource` that returns the plan (generator IP T8)
  - Depends on: T31, T32
  - Files: mcp-server/src/tools.ts, mcp-server/src/__tests__/tools.test.ts, mcp-server/src/prompts.ts, mcp-server/src/__tests__/prompts.test.ts, docs/reference/mcp-server.md, .rulesync/rules/mcp-server/00-mcp-server.md
  - Spec: `docs/plans/2026-11-13-resource-generator.md` task T8. Its Criteria, Seam, Interface,
    Cases, Blast radius, Test skills, Docs, and Verify apply verbatim, using its paths
    (`mcp-server/src/scaffold/*`, export `@terreno/mcp/scaffold`), its flag syntax, and its
    testIDs. Where it names generator tasks T1–T9, read them as T26–T34 here.
  - Delta (Q16, Q17): none.
  - Skills: terreno-backend-api, terreno-ui, mongoose-schema-safety, update-docs

- [x] **T34** — Prove `generate resource` end to end in a scaffolded app, in a browser (generator IP T9)
  - Depends on: T30
  - Files: create-terreno-app/template/frontend/app/(tabs)/_layout.tsx, create-terreno-app/template/root/README.md, create-terreno-app/template/root/CLAUDE.md, create-terreno-app/src/__tests__/generate.test.ts, create-terreno-app/e2e/smoke.ts, create-terreno-app/e2e/generated/notes.spec.ts, scripts/ci/check-bootstrap-app.sh, .github/workflows/bootstrap-app-check.yml, .circleci/config.yml, scripts/ci/prepush/plan.ts, docs/how-to/create-a-terreno-app.md, docs/reference/create-terreno-app.md, docs/testing/e2e/create-terreno-app.md, changelog/unreleased/scaffold-generate-resource.md
  - Spec: `docs/plans/2026-11-13-resource-generator.md` task T9. Its Criteria, Seam, Interface,
    Cases, Blast radius, Test skills, Docs, and Verify apply verbatim, using its paths
    (`mcp-server/src/scaffold/*`, export `@terreno/mcp/scaffold`), its flag syntax, and its
    testIDs. Where it names generator tasks T1–T9, read them as T26–T34 here.
  - Delta (Q16, Q17): no dependency on offline-sdk T9. `one-command-dev T14` is complete (#1780). The scaffolded app regenerates its SDK online per T30 before the browser check.
  - Skills: terreno-backend-api, terreno-ui, mongoose-schema-safety, update-docs

- [x] **T22** — `bun run eval:oneshot` with five prompts and a manual CircleCI job
  - Depends on: T15
  - Files: scripts/bootstrapLoop/commands/oneshot.ts, scripts/bootstrapLoop/oneshot/prompts.ts,
    scripts/bootstrapLoop/oneshot/checks.ts, scripts/bootstrapLoop/oneshot/*.test.ts,
    package.json (`eval:oneshot`), .circleci/config.yml (manual job with secret validation),
    docs/reference/bootstrap-loop.md
  - Criteria:
    - Five prompts run against a fresh copy of the example app, each in a fresh agent
      session:
      - P1: add comments to todos
      - P2: a "duplicate todo" action
      - P3: projects with members, with owner-only access
      - P4: a due-date filter on the todo list
      - P5: a planted bad permission, where the agent must fix it from `terreno logs` alone
    - P1–P4 each pass on one of two branches (the human's done bar):
      - works: on the first attempt, compile and typecheck are clean, the agent's new tests
        pass, and a deterministic HTTP or browser probe of the feature passes; or
      - diagnosable: the first failure's cause appears in `terreno logs last-error` (or
        `terreno doctor`) with a catalog code and a hint that names the fault. The scorer
        checks the named fault against the probe's failure.
    - P5 (a planted bad permission) passes when `terreno logs last-error` shows the catalog
      code and a hint naming the misconfigured permission. The agent's transcript must show
      it reached the cause from CLI output. Fixing it is recorded but not required.
    - Each run pins the agent model id and Terreno commit in SCORE.md. One run per prompt
      counts. A rerun is allowed only for an infrastructure failure (agent crash, timeout,
      API error), and it is recorded as such.
    - The run writes `SCORE.md` with per-prompt status, minutes, and the failure cause.
    - The CircleCI job is manual only (`when` on pipeline parameter) and validates
      `ANTHROPIC_API_KEY` first.
  - Seam: the oneshot command with an injected fake agent (unit), and checks against fixture
    app states.
  - Interface: `bun run eval:oneshot [--prompt P3] [--dry-run]`.
  - Cases:
    - a fake agent that writes a correct P2 → PASS
    - one that leaves a typecheck error → FAIL, with the error in SCORE.md
    - P5 transcript without a `terreno logs` call → FAIL "not diagnosed"
    - a fake agent whose P4 probe fails but whose `last-error` names the failing filter with a
      catalog code → PASS (diagnosable)
    - a fake agent crash → recorded as INFRA and rerun once
    - `--dry-run` lists 5 prompts and runs nothing
  - Blast radius: none (new harness command)
  - Test skills: terreno-backend-tests
  - Verify: `bun test scripts/bootstrapLoop/oneshot`
  - Docs: docs/reference/bootstrap-loop.md
  - Skills: bootstrap-todo-loop

- [x] **T24** — Convert comms routes
  - Depends on: T3, T6
  - Files: comms/src/routes/commsDashboard.ts, comms/src/routes/pushTokens.ts
  - Criteria: both files define routes with `defineRoutes`; no `router.*` remains.
  - Seam: HTTP via both adapters.
  - Interface: unchanged routes and bodies.
  - Cases: existing comms suites unedited → green; registering a push token over `toFetch` →
    same status and body as Express; no token → 401.
  - Blast radius: example-frontend push registration → unchanged contract; the comms suite
    covers it.
  - Test skills: terreno-backend-tests
  - Verify: `bun run comms:test`
  - Docs: docs/reference/comms.md
  - Skills: terreno-backend-api

- [ ] **T23** — Run the eval and gate the PR on 5/5
  - Depends on: T1, T2, T3, T4, T5, T6, T7, T8, T9, T10, T11, T12, T13, T14, T15, T16, T17, T18, T19, T22, T24, T25, T26, T27, T28, T29, T30, T31, T32, T33, T34, T35
  - Files: none committed (SCORE.md attached to the PR via the shared media gist)
  - Criteria: `bun run eval:oneshot` scores 5/5, where each prompt passes on either branch from
    T22. `bun run prepush`, `bun run smoke:local`, and `bun run frontend:e2e` pass.
  - Seam: whole system.
  - Interface: n/a
  - Cases: none (untestable as a unit: this is the acceptance run itself)
  - Blast radius: n/a
  - Test skills: none
  - Verify: the commands above; SCORE.md linked in the PR body
  - Docs: none
  - Skills: terreno:attach-pr-media

## Open questions (recommendation assumed)

None.

## Expansions (follow up later)

| ID | Idea | Why it came up | Rough size | Depends on |
| --- | --- | --- | --- | --- |
| X1 | Run Mongo-backed routes on Workers (Atlas HTTP, a driver shim, or SQLite driver) | Workers lens; Mongoose needs Node TCP | L | T9 |
| X2 | Realtime over a fetch-compatible transport (WebSocketPair / SSE) | Socket.IO stays Node-only | M | T9 |
| X3 | Composable `resource(Model, [owned(), sync()])` API | Rejected option in Q1 | L | T6 |
| X4 | Nightly scheduled eval on master that files issues on regression | Q10 alternative | S | T22 |
| X5 | Remove `ctx.raw` and Express-only plugin support in the next major | Keeps compat now | M | T19 |
| X6 | Serve the standalone docs MCP server (`mcp-server/src/httpApp.ts`) from the fetch core | Not an `@terreno/api` app; cut finding C1 | S | T9 |
| X7 | Legacy Passport login and GitHub OAuth on the fetch core | Q14 kept them Express-only | M | T8 |
| X8 | Offline SDK (`terreno openapi`, `terreno sdk --check`), then switch the generator's SDK step to it | Q16 | M | T30 |

## Decisions

| ID | Question asked | Answer | What it changes |
| --- | --- | --- | --- |
| Q1 | What shape should "HTTP handling as functions" take? | Ctx-in, value-out functions; modelRouter config keeps its shape | Hooks, actions, and routes are `(ctx) => value`; no resource DSL |
| Q2 | How do the old hook signatures go away? | They don't: same names and argument order, with "comparable context" passed in place of req | T4 keeps every signature; ctx is req-compatible |
| Q3 | Which one-shot pillars are in scope? | Function handlers, actionable errors, generate resource, eval gate | T1–T23 |
| Q4 | What counts as done? | A feature-prompt eval: 5 prompts pass first try, or the failure is diagnosed from CLI output | T22, T23 |
| Q5 | Is it "same names, req→ctx"? | Yes | T4 interface |
| Q6 | Do the ~93 raw routes convert too? | Yes, all of them | T7, T8, T10–T14 |
| Q7 | How does it ship? | One big PR | Single delivery |
| Q8 | Escape hatch for Express-only fields? | `ctx.raw` on REST only | T2, T4; doctor reports raw use |
| Q9 | Runtime core, under the "could this run on Cloud Functions or a Worker" lens? | Fetch core with an Express adapter; Mongo on Workers out of scope | T1, T2, T9; X1 |
| Q10 | Where does the eval run? | A local script, plus a manual CircleCI job; the PR is gated on an attached 5/5 run | T22, T23 |
| Q11 | Where do error hints come from? | A catalog plus a free-text override at the throw site | T15, T16 |
| Q12 | Which eval prompts? | 5 mixed prompts (comments, duplicate action, projects with members, due-date filter, broken permission) | T22 |
| Q13 | Should production API responses include error hints? | Hints dev-only; code, links, and requestId always | T15 gates `meta.hint`; T18 hint line dev-only |
| Q14 | Convert legacy Passport login and GitHub legacy OAuth to the fetch core? | Keep them Express-only | Doctor error under `toFetch`; X7 |
| Q15 | Show `<code> · <requestId>` to end users in production? | Show it, and add a user-guide page | T18, G1 |
| Q16 | The generator IP needs offline-SDK commands that aren't built. How does this PR handle it? | Build the generator IP's tasks as written, with an online SDK step; the offline SDK stays a follow-up | T26–T34 deltas; X8 |
| Q17 | What breaking changes are included? Close the gaps? | None intended. Added criteria: exported registrars keep their signatures, action ctx keeps `req`/`res`, hook writes to `req` persist, and there are no new boot failures under `toExpress` | Assumptions no-break rule; T1, T4, T10, T11, T19 |
| Q18 | T9 found the `toFetch` import graph pulls mongoose, winston, @sentry/bun, and better-auth, so the workerd test cannot pass. Add a task, defer workerd, or stub? | Add a portable-core task before T9 (decided 2026-12-09, during build) | T35, T9 |
| Q19 | `legacyAuth` is on by default and cannot run on the fetch core. Does `legacy-auth-node-only` block a `toFetch` boot? | Block only when `legacyAuth: true` is set explicitly; a default (unset) app logs the doctor warning and boots without legacy login routes (decided 2026-12-10, during build) | T19 |

## Sign-off

IP: one-shot-functions
Status: approved 2026-12-07
Cut: 2 rounds, 19 findings: 15 fixed, 4 grilled (round 1: Q13, Q14, Q15; round 2: Q16), 0 moved,
0 rebutted. Not cut: T25 (the middleware stack inside fetch) and the T26–T34 deltas, which were
written after round 2. They were self-checked against the repo and an advisor review. Round 2 blocking findings: rate limit and the
middleware stack on toFetch (T25 added), `/auth/me` (T8), `APIError.code` compatibility (T15
keeps `code: string` and existing codes), generator fidelity (T26–T34, Q16). All are resolved.
