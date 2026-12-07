# @terreno/test

Shared Bun test helpers for Terreno packages: in-memory MongoDB lifecycle, auth env defaults, HTTP fixtures, log silencing, and real-process smoke helpers.

## Install

```bash
bun add -d @terreno/test mongoose
```

`mongoose` is a peer dependency (>= 8.0.0). `@terreno/api` lists `@terreno/test` as an optional peer, so
a package that imports `@terreno/api/testing` installs `@terreno/test` itself (as above) instead of
receiving it transitively. `mongodb-memory-server` and `mongodb-memory-server-global` declare a
`postinstall` script that downloads the MongoDB binary, so installing `@terreno/test` triggers that download. The Expo/React Native setup under
`@terreno/test/expo/*` adds optional peers; see [Expo / React Native](#expo--react-native).

## Commands

From the `@terreno/test` package directory:

```bash
bun run compile    # Compile TypeScript
bun run test       # Run package tests
bun run lint       # Lint code
```

Consumers typically run `bun test` in their own package with a `bunfig.toml` preload (see below).

## Preload pattern

Add a `bunfig.toml` preload that wires MongoDB and test env before any test file runs. Example from `admin-backend/bunfig.toml`:

```toml
[test]
preload = ["./src/tests/bunSetup.ts"]
root = "./src"
```

Example preload (`admin-backend/src/tests/bunSetup.ts`):

```typescript
import {registerSimpleMongoPreload} from "@terreno/test";

process.env.TERRENO_TEST_USE_MEMORY_MONGO = "true";

registerSimpleMongoPreload({
  testEnv: {
    tokenIssuer: "terreno-admin-backend.test",
  },
});
```

The `@terreno/api` package uses a two-file preload (`api/bunfig.toml`): `./src/tests/testEnv.ts` then `./src/tests/bunSetup.ts`, which calls `registerBackendPreload` or `registerSimpleMongoPreload` depending on fixture-cache settings.

Import the memory-Mongo flag alone when you only need the env var:

```typescript
import "@terreno/test/preload/memoryMongo";
```

That sets `TERRENO_TEST_USE_MEMORY_MONGO=true` before other preload logic runs.

## Test environment

Call `setTerrenoTestEnv()` from a preload or `beforeEach` to apply canonical auth secrets and validate required vars (via internal `setupTestEnvironment()`):

```typescript
import {setTerrenoTestEnv} from "@terreno/test";

setTerrenoTestEnv({
  tokenIssuer: "my-package.test",
  tokenSecret: "secret",
  refreshTokenSecret: "refresh",
  sessionSecret: "session",
});
```

Defaults: `TOKEN_SECRET`, `TOKEN_ISSUER`, `REFRESH_TOKEN_SECRET`, `SESSION_SECRET`, `NODE_ENV=test`, `TZ=UTC`.

`registerBackendPreload` and `registerSimpleMongoPreload` apply `testEnv` as soon as they are
called, then again before and after each test. A test file's `beforeAll` runs before any
`beforeEach`, so an app built there (where `TerrenoApp` registers the JWT strategy only if
`TOKEN_SECRET` is set) sees the test env too.

## Environment variables

| Variable | Effect |
|----------|--------|
| `TERRENO_TEST_USE_MEMORY_MONGO` | When `"true"`, `registerSimpleMongoPreload` starts `mongodb-memory-server` if `TERRENO_TEST_MONGODB_URI` is unset. |
| `TERRENO_TEST_MONGODB_URI` | External MongoDB URI. Takes priority over in-memory server in `startMongoServer`, `registerSimpleMongoPreload`, and `smokeMongoUri`. |
| `TERRENO_TEST_MONGO_LAUNCH_TIMEOUT_MS` | Per-mongod start timeout for in-memory servers started by `startMongoServer`. Default `60000` (mongodb-memory-server's own default is 10s). Startup is tried twice. |
| `BUN_TEST_DISABLE_DB` | When `"true"`, `registerBackendPreload` skips all Mongo `beforeAll`/`afterAll` hooks (no DB startup). |

`startMongoServer` also publishes the resolved URI to `TERRENO_TEST_MONGO_URI` and honors `TERRENO_TEST_USE_REPLSET=true` for replica-set memory servers.

If `registerBackendPreload` cannot start Mongo, every later test fails at once with
`MongoDB test server failed to start` instead of waiting on mongoose command buffering.

## Exported helpers

| Export | Description |
|--------|-------------|
| `registerBackendPreload` | Full lifecycle: memory/external Mongo, optional transactions, Sentry mock, log silencing. |
| `registerSimpleMongoPreload` | Lightweight connect-once pattern (used by most packages). |
| `setTerrenoTestEnv` | Apply and validate auth test env vars. |
| `startMongoServer` / `stopMongoServer` | Start or stop shared in-memory Mongo and connect mongoose. |
| `getMongoServerUri` | Resolved URI after `startMongoServer`. |
| `resolveMongoLaunchTimeoutMs` | In-memory mongod launch timeout from `TERRENO_TEST_MONGO_LAUNCH_TIMEOUT_MS` (integer ≥ 1000), default 60000. |
| `getBaseServer` | Build an Express app for supertest from route registrars. |
| `testRequest` / `createLoopbackServer` | `supertest(app)` bound to 127.0.0.1, closing its server after each request under Bun. |
| `authAsUser` | Login helper returning auth headers for supertest. |
| `createMongoTestCache` | Fixture-cache controller for fast `@terreno/api` tests. |
| `registerLogSilencing` / `createLogSilencer` | Suppress Winston noise in tests. |
| `registerSentryBunMock` | Mock `@sentry/bun` in preload. |
| `ensureTestMongooseConnected` | Connect mongoose to test URI with retries. |
| `waitForDocument` / `waitForDocuments` | Poll until documents match a query. |
| `startTestTransaction` / `abortTestTransaction` | Per-test mongoose transactions when enabled. |
| `TestTransactionOperationCancelledError` / `isTestTransactionOperationCancelled` | Error a queued DB operation rejects with when a test ends before it runs; the check follows `cause` chains. |
| `waitUntil` / `waitForCalls` | Poll a predicate or a mock's call count instead of sleeping. |
| `freezeTime` | Freeze `Date.now()`, `new Date()`, and Luxon at one instant for the current test. |
| `authWithToken` | Supertest agent with a pre-minted bearer token (skips `POST /auth/login`). |
| `expectAPIError` | Assert a response is the JSONAPI error body `APIError` produces. |
| `assertStrictResponseProperties` | Fail when a response exposes a field outside an allowlist. |
| `register*Mock` / `createMockLanguageModel` | Opt-in mocks for Cloud Tasks, SendGrid, Twilio, Expo push, GCS, Google auth, the AI SDK, and `@terreno/api` notifiers. |

## Per-test transactions

With `registerBackendPreload({useTransactions: true})`, each test runs inside a Mongo
transaction that is aborted afterwards, and DB operations are serialized through one session.
`abortTestTransaction({drainTimeoutMs = 3000})` first waits for in-flight operations, including
fire-and-forget writes the test did not await, so they cannot run against the aborted
transaction or commit for real. If they do not settle in time, the session is quarantined, the
operations still queued reject with `TestTransactionOperationCancelledError`, and the test fails
with `Timed out waiting for N serialized operation(s) to drain`.

`bun test` reports an unawaited rejection itself and does not call
`process.on("unhandledRejection")` listeners, so a fire-and-forget write that hits the
cancellation fails the test. Await such writes in tests, or catch and check
`isTestTransactionOperationCancelled(error)`.

## Async and time helpers

Poll the condition a test is waiting for instead of sleeping a fixed time:

```typescript
import {freezeTime, waitForCalls, waitUntil} from "@terreno/test";

await waitUntil(() => socket.connected, {label: "socket connect", timeoutMs: 2000});
await waitForCalls(sendMock, 2);
```

`waitUntil(predicate, {timeoutMs = 1000, intervalMs = 10, label})` throws
`waitUntil timed out after <n>ms waiting for: <label>`. It measures elapsed time with
`performance.now()`, so it keeps working while the clock is frozen. For rendered output in
React Native tests, use `waitFor` from `@testing-library/react-native` instead.

`freezeTime(isoOrDateTime, {restoreAfterEach = true})` freezes `Date.now()`, `new Date()`, and
Luxon's `DateTime.now()` (Bun `setSystemTime` plus a `Date.now` override, so it still wins over
a preload that replaced `Date.now`). Call it in `beforeEach` or inside a test; it restores the
previous clock after that test. Nested freezes unwind to the outer instant. The returned
function un-freezes early. Do not mix it with direct `setSystemTime` calls in the same test.

## HTTP and assertion helpers

Use `testRequest(app)` in place of `supertest(app)` in Bun tests:

```typescript
import {testRequest} from "@terreno/test";

const res = await testRequest(app).get("/todos").set("Authorization", `Bearer ${token}`);
```

`supertest(app)` listens on port 0 with no host, which under Bun binds only the IPv6
wildcard, then sends the request to `127.0.0.1`. On macOS another process can hold that
port on 127.0.0.1 at the same time and answer instead, so a random test fails with that
process's 404 or 401. Bun also leaves supertest's per-request servers open. `testRequest`
binds 127.0.0.1 and closes the server after the request. `authAsUser` and `authWithToken`
agents use the same server. For a server of your own, `createLoopbackServer(app)` returns it.

`authAsUser` logs in through `POST /auth/login`, which pays the password-hash cost on every
call. When the test is not about login, mint the token and use `authWithToken`:

```typescript
import {generateTokens} from "@terreno/api";
import {authWithToken, expectAPIError, assertStrictResponseProperties} from "@terreno/test";

const {token} = await generateTokens(user, authOptions);
const agent = await authWithToken(app, {headers: {"app-version": "1.10.0"}, token});

const res = await agent.post("/todos").send({});
expectAPIError(res, {fields: {title: "Required"}, status: 400, title: "Validation failed"});

const list = await agent.get("/users").expect(200);
assertStrictResponseProperties(list.body, ["data._id", "data.name", "limit", "more", "page", "total"]);
```

- `expectAPIError(res, {status, title?, detail?, code?, fields?})` checks the HTTP status and
  `body.status`, plus only the keys you pass. `title` and `detail` accept a string or `RegExp`;
  `fields` is a partial match on `body.meta.fields`.
- `assertStrictResponseProperties(body, allowedPaths)` lists every dot path in the body (array
  items add no segment, so `data.email` covers each list item) and throws naming every path that
  is not listed, an ancestor of a listed path, or under one. Use it on permission-scoped
  endpoints so a new model field or populate cannot leak PHI or secrets unnoticed.

## Service mocks

Each registrar calls `mock.module` for one SDK, returns the mock functions, and has `reset()`
to clear calls and restore defaults. The SDK does not need to be installed. Call the registrar
in the package preload (or at the top of a test file before importing code that loads the SDK);
`mock.module` lasts for the whole process.

| Registrar | Module | Highlights |
|-----------|--------|------------|
| `registerCloudTasksMock()` | `@google-cloud/tasks` | `getEnqueuedTasks()` decodes base64 bodies; `drainTasks({app, path?, headers?, filter?, expectStatus?, maxRounds?})` POSTs each task to the app with supertest. |
| `registerSendGridMock()` | `@sendgrid/mail` | `send`, `setApiKey`, `getSentMessages()`. |
| `registerTwilioMock()` | `twilio` | `messagesCreate`, Verify `verificationsCreate` / `verificationChecksCreate` (approves any code). |
| `registerExpoPushMock()` | `expo-server-sdk` | `sendPushNotificationsAsync`, receipts, `isExpoPushToken`, `getSentMessages()`. |
| `registerGcsMock()` | `@google-cloud/storage` | In-memory buckets; missing files fail with `code: 404`; `putObject` / `getObject` / `listObjects` for setup and assertions. |
| `registerGoogleAuthMock(options?)` | `google-auth-library` | `GoogleAuth` clients and `OAuth2Client.verifyIdToken`. |
| `registerTerrenoNotifierMocks()` | `@terreno/api` | Replaces `sendToSlack`, `sendToZoom`, `sendToGoogleChat`; keeps every other export. Calls made inside `@terreno/api` itself still use the real notifiers. |
| `createMockLanguageModel(options?)` | — | Scripted AI SDK language model (text, tool calls, errors, one response per call) for `AIService` and `generateText` / `streamText`. |

```typescript
import {registerCloudTasksMock} from "@terreno/test";

const tasks = registerCloudTasksMock();

it("runs the reminder task", async () => {
  await agent.post("/reminders").send({}).expect(201);
  await tasks.drainTasks({app, path: "/tasks/process"});
});
```

## Expo / React Native

`@terreno/test/expo/*` is a Bun test setup for Expo apps. It runs from TypeScript source, so it
needs Bun. It needs the optional peers `react`, `react-native`,
`@testing-library/react-native`, and `@terreno/ui` (plus `react-redux` when you pass a store);
the backend entry point never loads them.

```toml
# bunfig.toml
[test]
preload = ["./tests/testPreload.ts"]
```

```typescript
// tests/testPreload.ts
import {registerExpoTestEnvironment} from "@terreno/test/expo/registerExpoTestEnvironment";

registerExpoTestEnvironment({expoConfig: {extra: {}, scheme: "myapp"}});
```

`registerExpoTestEnvironment` mocks `react-native`, the common `expo-*` modules, `expo-router`,
`@expo/vector-icons`, and common RN libraries (reanimated, gesture handler, SVG, AsyncStorage,
NetInfo, SecureStore), serves image and font imports as asset stubs, and sets `__DEV__`, `TZ`,
and `EXPO_OS`. After each test it restores spies, empties stored tokens, and resets `__DEV__`.
Options: `skip`, `overrides`, `platform`, `timeZone`, `locale`, `expoConfig`, `scheme`,
`fixedNow`, `cleanup`, `resolveFrom`, `nestedPackagePrefixes`. It returns
`{mockedModules, restoreModuleMock(specifier)}`.

| Subpath | Exports |
|---------|---------|
| `expo/registerExpoTestEnvironment` | `registerExpoTestEnvironment`, `createDefaultExpoModuleMocks`, `ASSET_FILE_PATTERN` |
| `expo/renderWithTerreno` | `renderWithTerreno(ui, {store?, theme?, wrapper?, ...renderOptions})`, `createTerrenoWrapper` (for `renderHook`) |
| `expo/authTokenStorage` | In-memory SecureStore / AsyncStorage: `setAuthTokens`, `clearAuthTokenStorage`, `TERRENO_AUTH_TOKEN_KEYS` (JWT `AUTH_TOKEN` / `REFRESH_TOKEN` and Better Auth keys) |
| `expo/mockModuleAliases` | `createModuleAliasMocker({aliases, rootDir?})`: mock a module under every cache key Bun may use (alias and resolved path), starting from its real exports |
| `expo/reactNativeMock`, `expo/expoModuleMocks`, `expo/libraryModuleMocks`, `expo/mockHelpers` | The individual mock factories, for apps that build their own set |

`example-frontend/tests/testPreload.ts` is a working example.

## CLIs

Both CLIs need Bun.

`terreno-test-shard` splits test files into balanced shards for parallel CI. Each file weighs
`lines + 50 * testCount`; files are assigned heaviest first.

```bash
terreno-test-shard --shard 2/4 --list            # print this shard's files
terreno-test-shard --shard 2/4 -- --timeout 30000 # run them; args after -- go to bun test
```

Flags: `--pattern`, `--exclude`, `--exclude-dir`, `--lines-per-test`, `--fail-fast`, `--cwd`,
`--isolate <glob>` / `--isolate-file <list>` (run matching files in their own process), and
`--process-per shard|dir|file` with `--dir-depth`. A run that matches no files exits 1.

`terreno-test-hygiene` lints test files for patterns that make Bun suites flaky or leaky:

| Rule | Flags |
|------|-------|
| `no-module-scope-mock-module` | `mock.module` at module scope (it leaks into every later file in the process). |
| `no-direct-barrel-mock` | Mocking a barrel module directly (configure `--barrel-alias` / `--barrel-path`). |
| `no-sleep` | Fixed sleeps (`setTimeout` promises, `Bun.sleep`, `--sleep-callee`); use `waitUntil`. |
| `no-cache-busted-import` | `import("./x?t=...")` cache-busting. |
| `no-late-real-capture` | Capturing a barrel's real exports inside a mock factory, after mocks may already be registered; capture them at module scope first. |
| `no-component-snapshot` | `expect(Component).toMatchSnapshot()` on an imported reference instead of rendered output. |

```bash
terreno-test-hygiene --root src --baseline test-hygiene-baseline.json
terreno-test-hygiene --update-baseline   # record current counts
```

Settings come from `--config` or `./test-hygiene.config.json` plus flags. A baseline holds
per-file, per-rule counts so CI fails only on new violations. Suppress one line with a
`test-hygiene-disable-next-line <rule>[, <rule>]` comment. Exit codes: 0 clean, 1 new
violations, 2 usage error.

### Documented-response checks (`@terreno/api/testing`)

`expectDocumentedResponse({spec, path, method, response})` validates a real response body
against the schema `/openapi.json` documents for that path, method, and status (AJV, with
`#/components/...` refs and `nullable` resolved). It throws listing every violation, or when
the route, status, or media type is not documented. `validateDocumentedResponse` returns
`{valid, errors}` instead of throwing. `path` is the OpenAPI template
(`/announcements/{id}/click`); pass the supertest response as `response`.

`@terreno/api/testing` also registers api's own test models (including `User`). A package
that defines its own `User` model imports the same two functions from the side-effect-free
`@terreno/api/testing/openApi` entry instead, so one test process never compiles `User` twice.

```typescript
import {authAsUser, expectDocumentedResponse} from "@terreno/api/testing";

const spec = (await supertest(app).get("/openapi.json")).body;
const agent = await authAsUser(app, "notAdmin");
const res = await agent.get("/auth/me").expect(200);
expectDocumentedResponse({method: "get", path: "/auth/me", response: res, spec});
```

## Smoke helpers

A package smoke is a real-process check of the package's built output. It lives in
`<package>/e2e/smoke.ts` (`e2e/smoke.spec.ts` for browser packages), runs with the package's
`smoke` script after `bun run compile`, and takes 30 s or less. It starts a server on a real
port, runs the compiled binary, or opens a page, then walks one happy path. It exits non-zero on
the first failed check. These helpers do the process work:

| Export | Description |
|--------|-------------|
| `freePort()` | An unused TCP port on `127.0.0.1`. |
| `smokeMongoUri({databaseName?})` | MongoDB URI with the database name (default `terrenoSmoke`). Uses `TERRENO_TEST_MONGODB_URI` when set (the CI sidecar). Otherwise it starts one single-node in-memory replica set per process, so change streams work. `stopSmokeMongo()` stops it. |
| `spawnUntilReady({cmd, url, timeoutMs?, cwd?, env?, stopGraceMs?})` | Starts a long-running child and resolves once `url` answers 2xx (default timeout 20 s). Returns `{pid, output, stop}`. It rejects with the child's output when the child exits first or is not ready in time. `stop()` sends SIGTERM, then SIGKILL after `stopGraceMs` (default 5 s). |
| `spawnExampleBackend({mongoUri, port?, env?, timeoutMs?, backendDir?})` | Starts the monorepo's `example-backend` by path with dev auth secrets and the demo AI model, then waits for `/health` (default timeout 60 s). `env` overrides the defaults; `backendDir` points at another directory holding `src/index.ts`. Returns `{baseUrl, port, pid, output, stop}`. Client smokes (rtk, syncdb, admin-frontend, example-frontend) use it, so they never import `@terreno/api`. Its `stop()` waits only 0.5 s after SIGTERM: example-backend's SIGTERM hook stops the jobs worker but keeps serving, so a longer grace only adds time. |
| `runBin({bin, args?, cwd?, env?, timeoutMs?})` | Runs a binary to completion and resolves `{exitCode, stdout, stderr}`. A `.js`, `.mjs`, `.cjs`, or `.ts` path runs with Bun. Running past `timeoutMs` (default 30 s) rejects. Background processes the binary leaves behind are killed when it exits. |

Each child that `spawnUntilReady`, `spawnExampleBackend`, or `runBin` starts runs in its own
process group. `stop()`, a timeout, and the smoke process exiting, crashing, or receiving
`SIGINT` or `SIGTERM` kill the whole group, so a wrapper command (`sh -c`, `bun run`) and the
server it started both die and no server is left on a port. A smoke killed with `SIGKILL`
cannot clean up.

A server smoke can host its own server by re-running its file with an argument, which keeps
one file per package. `api/e2e/smoke.ts` is the reference:

```typescript
import {freePort, smokeMongoUri, spawnUntilReady, stopSmokeMongo} from "@terreno/test";

const port = await freePort();
const server = await spawnUntilReady({
  cmd: [process.execPath, __filename, "serve"],
  env: {MONGO_URI: await smokeMongoUri({databaseName: "apiSmoke"}), PORT: String(port)},
  url: `http://127.0.0.1:${port}/health`,
});
try {
  // fetch() the happy path and throw on the first unexpected response
} finally {
  await server.stop();
  await stopSmokeMongo();
}
```

Run one package's smoke with `bun run --cwd <package> smoke`. From the repo root,
`bun run smoke` runs every workspace's `smoke` script one at a time and prints each package's
time. It keeps going after a failure and exits 1 if any package failed. Pass workspace
directory names to run a subset: `bun run smoke api rtk`. Naming a workspace that does not
exist or has no `smoke` script is an error.

## Conventions

- Preload once per package via `bunfig.toml`; do not start Mongo in individual test files.
- Prefer `registerSimpleMongoPreload` unless you need transactions or fixture caching (`registerBackendPreload`).
- Never mock `@terreno/api` or Mongoose models in package tests — use the real stack against memory Mongo.

## Coverage gates

Package CI uses `scripts/check-coverage.ts` (`bun run test:coverage`, default 95%
functions and lines) as the live gate. It runs the suite as concurrent
`bun test --shard` processes and gates the merged LCOV; a sharded run below the
threshold is confirmed with one unsplit pass
([Test sharding](../explanation/test-sharding.md)). Bun 1.4.2+ may exit 1 on bunfig
`coverageThreshold` before isolated LCOV merges; the script continues when tests
reported `0 fail` and then enforces 95% on the merged report. The blocks
coverage pass sets `--max-concurrency=1`, because Bun's default 20-way run
exits 0 on a 2-vCPU worker before it prints the `All files` row. When that
row is still missing after one retry, the script uses `coverage/lcov.info`
only if it lists every non-test source file under `src/`. Dedicated CircleCI
jobs (`api-ci`, `ai-ci`, `blocks-ci`,
`ui-ci`, `syncdb-ci`, `comms-ci`, `mcp-server-ci`, `admin-spa-ci`) run
that script; `api-ci` merges per-node reports from `api-tests` with its `--merge` mode. Published packages without a dedicated workflow
(`admin-backend`, `admin-frontend`, `api-health`, `feature-flags`, `@terreno/test`)
run the same lint, compile, and coverage commands via the parameterized
`packages-ci` job. Retained GitHub Actions twins stay in lockstep (`push.branches-ignore: ["**"]`),
including `.github/workflows/packages-ci.yml`. Those twins run
`scripts/ci/check-new-file-coverage-lcov.sh` with `working-directory: .` and
pass `secrets.CODECOV_TOKEN` into `upload-codecov`.

Each of those jobs then uploads `coverage/lcov.info` to Codecov with a distinct
flag (`api`, `ui`, `syncdb`, …) via `scripts/upload-codecov.sh`. The script
downloads the linux uploader over HTTPS and refuses to run it unless the
SHA-256 digest matches the pin in the script (`CODECOV_UPLOADER_SHA256`).
`codecov.yml` sets per-package flags, `target: auto` with a 1% threshold so
trivial deltas do not fail PRs, and PR comments for the coverage diff. Uploads
skip when `CODECOV_TOKEN` is unset. Maintainers set that token in CircleCI
project env and as a GitHub Actions secret. For a public repo, Codecov still
requires a token unless the org disables token authentication for public
repositories (see [Codecov tokens](https://docs.codecov.com/docs/codecov-tokens)).

Demo CI uses `scripts/check-demo-coverage.ts` to fail when a PascalCase component
exported from `ui/src/index.tsx` has neither a `demo/story-config` registration nor
an allowlist reason in `DEMO_COVERAGE_ALLOWLIST`. Run it from the repo root:

```bash
bun run check:demo-coverage
```

The `demo_lint_and_typecheck` CircleCI command (and the retained
`.github/workflows/ui-demo-ci.yml` job) runs the unit tests and this check after
the demo compiles. Add a story plus `demoConfig.tsx` registration for new
components, or an allowlist entry with a specific reason — not "hard to demo".
The allowlist is limited to shell/providers, React context objects, thin RN
list wrappers, subcomponents already exercised by a parent story
(DropdownPanel, Table, DateTimeField, HeightField, ConsentFormScreen), and
product surfaces that belong in `example-frontend` rather than the isolated
UI demo (announcements and in-app notifications).
Standalone picker sheets (`NumberPickerActionSheet`, `DecimalRangeActionSheet`)
have their own demo stories.

`demo/package.json` `test:ci` runs Bun tests, including a smoke suite that mounts every
registered `DemoConfig` demo and story through `renderWithTheme` from
`@terreno/ui`'s test utilities (`demo/storiesSmoke.test.tsx`).

### Demo web checks

`bun run demo:web-checks [--only=<Component>] [--shard=<i>/<n>] [--concurrency=<n>] [--base-url=<url>]`
(`scripts/demo/runWebStoryChecks.ts`) checks every stable registered demo story in Chromium
against a demo web build. The CircleCI `demo-web-checks` job runs it, with no `--only`, for
`ui/**` and `demo/**` pull requests. How to run it: [Run Terreno tests locally](../how-to/run-tests-locally.md#demo-web-checks-demo-web-checks).

- **Catalog.** The `/dev` layout publishes `buildStoryManifest(DemoConfig)`
  (`demo/storyManifest.ts`) on `globalThis.__TERRENO_DEMO_STORY_MANIFEST__` on web. Each row is
  `{component, story, id, stability, excludeReason?, interactions}`. A story with no `stability`
  is stable. Stories hidden from demo mode (`showInDemo: false`) are still checked. The
  `<Component> / demo` entry is not a story and is not checked.
- **Story selection.** Stable stories run. `stability: "exclude"` stories are skipped and
  reported with their `excludeReason`. `--only` matches a component name, ignoring case, and
  fails when nothing matches.
- **Every stable story needs steps.** A stable story with an empty `interactions` list fails
  the command, and `catalogIssues` (`demo/catalogContract.ts`) reports it as
  `<Component> / <story> is stable but has no interaction steps`. `demo/catalogProof.test.ts`
  fails while the real catalog has any such story or an exclusion with no reason. Give each
  story at least one `expectText` or `expectRole` that proves it rendered meaningful content,
  plus `press` and `type` steps when the story is interactive. Otherwise set
  `stability: "exclude"` with a specific `excludeReason` (for example the axe rule it breaks,
  a live network call, a native-only module, or random data).
- **Speed and sharding.** One Chromium checks `--concurrency` stories at once (default 4), each
  on a fresh page in a per-lane browser context that keeps the bundle in its HTTP cache.
  `--shard=<i>/<n>` (1-based) checks the i-th of n slices: the selected stories are sorted by
  id and dealt round-robin, so shard sizes differ by at most one and the split does not depend
  on registration order. `--only` filters before the shard. The CircleCI job sets
  `parallelism` and passes `--shard=$((CIRCLE_NODE_INDEX + 1))/$CIRCLE_NODE_TOTAL`.
  `demo:snapshots:compare` takes the same `--shard` and `--concurrency` flags.
- **Steps.** Each `interactions` step maps to one browser action. Targets are `targetTestID`
  (`getByTestId`) or `role` plus optional `name` (`getByRole`, exact name). Steps search the
  whole page, so modals opened through a portal are reachable.

  | `action` | Needs | Browser action |
  | --- | --- | --- |
  | `press` | `targetTestID` or `role` | Click the first match |
  | `type` | a target and `value` | Fill the first match |
  | `expectText` | `value`; optional target to scope the search | The text is visible |
  | `expectRole` | `role`; plus `targetTestID` or `name` | The testID element has that `role` attribute, or an element with that role and name is visible |
  | `expectVisible` | `targetTestID` | The testID element is visible (for icons, images, and other content with no text or role) |

- **Accessibility.** axe runs on the story root (`demo-preview-root`) before the steps, with
  `wcag2a`, `wcag2aa`, `wcag21a`, `wcag21aa`, and `wcag22aa`. `critical` and `serious` fail,
  `moderate` and violations with no impact warn, and `minor` is ignored. Iframe content is not
  scanned (`.exclude("iframe")`): axe cannot inject into the sandboxed `srcdoc` frame that
  `HtmlFrame` renders and would wait forever. A story that does not finish within 90 seconds
  fails with `story timed out`, so one hung story cannot stall a lane.
- **Result.** The command exits 1 when any story fails or no stable story ran. Uncaught page
  errors fail a story, except React's recoverable hydration errors. Output goes to
  `demo/web-checks-output/` (git-ignored): `report.json` (`report-<i>-of-<n>.json` with
  `--shard`) and one screenshot per failing story. Each result carries per-check verdicts
  (`checks: {render, interaction, accessibility}`, each `pass`, `fail`, or `not-run`) for the
  story health file.

### Demo story health

`bun run demo:story-health [--web-dir=<dir>] [--snapshots-dir=<dir>] [--android-dir=<dir>] [--out=<file>] [--junit=<file>] [--summary=<file>]`
(`scripts/demo/writeStoryHealth.ts`, logic in `scripts/demo/storyHealthReport.ts`) merges every
`report.json` and `report-<i>-of-<n>.json` in `demo/web-checks-output/`,
`demo/demo-snapshots-output/`, and `demo/android-checks-output/` into `demo/story-health.json`. The component page
(`demo/app/demo/[component].tsx`, `demo/components/StoryHealth.tsx`) shows that file as one row
per story: the four checks on web and Android, each `pass`, `fail`, or `not-run`.

- **Schema** (`demo/storyHealth.ts`). `{version: 1, commit?, stories}`. `stories` maps a story id
  (`<Component> / <story>`) to a platform (`web`, `android`) to
  `{render, interaction, accessibility, visual, axeWarnings?, excludedReason?, failures?}`.
  A missing file, story, or platform reads as `not-run`. A run with no Android report leaves
  every Android cell `not-run`.
  A gap in sharded reports is different: when a folder holds `report-1-of-10.json` but not
  `report-7-of-10.json`, that shard died before writing its report, and the command exits 1 and
  names the missing files.
- **Web sources.**

  | Check | Source | Pass | Fail | Not-run |
  | --- | --- | --- | --- | --- |
  | Render | `demo:web-checks` | The story root (`demo-preview-root`) appeared in Chromium and no unexpected page error fired | The root never appeared, or a page error fired | The stable story has no steps |
  | Accessibility | `demo:web-checks` | axe found no `serious` or `critical` violation | axe found one, or did not finish | The story did not render |
  | Interaction | `demo:web-checks` | Every step ran | A step failed or timed out, or the stable story has no steps | The story did not render |
  | Visual | `demo:snapshots:compare` | `match` or `updated` | `missing`, `mismatch`, or `error` | No snapshot report has the story |

  Render comes from the browser run, not from `demo/storiesSmoke.test.tsx`. That test mounts
  every story in the Bun renderer but writes no per-story results, so it cannot feed the file.
  `axeWarnings` counts moderate and no-impact axe findings. An excluded story has every check
  `not-run` and its `excludedReason`.
- **Android sources.** Every Android check comes from `demo:android-checks`
  ([Android report](#android-report)). `failures` holds the story's report `errors`.

  | Check | Pass | Fail | Not-run |
  | --- | --- | --- | --- |
  | Render | The story root showed: the flow passed, or it wrote its story root screenshot | The flow stopped before the story root showed | The story is excluded, its run threw, or the report has no `render` |
  | Accessibility | Every tree-checked `expectRole` has its Android class | A role check failed, or the story never opened | The story has no tree-checked `expectRole`, or is excluded |
  | Interaction | The Maestro flow exited 0 | The flow failed, or the story's run threw (Maestro or adb could not start) | The story is excluded |
  | Visual | The cropped PNG matches its golden | Missing screenshot or golden, or a mismatch | The story is excluded, or its run threw |

  Render reads the screenshot because every generated flow waits for `demo-preview-root` and
  then takes the cropped screenshot before its first step. A PNG on disk means the root
  rendered. An Android-excluded story (`androidExcludeReason`) has its reason only on the
  Android cells; its web cells come from the web reports.
- **Exit code.** 1 when any check failed or there is neither a web nor an Android report, after
  writing every file.
  The writer uses only Node built-ins, so CI runs it without `bun install`.
- **Committed stub.** `demo/story-health.json` is committed as `{"stories": {}, "version": 1}`,
  so a build without CI results shows every check as `not-run`. Running the writer locally
  overwrites it; restore the stub before you commit.
- **CircleCI.** Each `demo-web-checks` shard copies its reports, failure screenshots, and PNG
  diffs to `/tmp/demo-health` and persists them to the workspace, then fails at the end if its
  checks failed. `demo-story-health` requires `demo-web-checks` with `[success, failed]`, so it
  runs after failing shards too. It attaches the workspace, runs `demo:story-health`, and stores
  `story-health.json`, `story-health/summary.md`, and the PNG diffs as artifacts. The check
  summary is JUnit (`store_test_results`), one testcase per story and check: the job's Tests tab
  lists each failed story id and check. The job does not comment on the pull request
  (`scripts/ci/demoStoryHealth.test.ts` asserts the config has no `gh pr comment`).
- **Android fan-in.** `demo-story-health` cannot require `demo-android-checks`: CircleCI
  `requires` only names jobs in the same workflow. `demo-story-health` is in the `ui` workflow
  (`run-ui`). `demo-android-checks` is in `maestro-demo` (`run-maestro-demo`), and the two
  start on different paths (`blocks/**` only starts `ui`, `.maestro/flows/demo/**` only starts
  `maestro-demo`). So `maestro-demo` has its own fan-in, `demo-android-story-health`. It requires
  `demo-android-checks` with `[success, failed]` and runs the same writer with `--android-dir`.
  It stores the same three outputs under `story-health-android/` and JUnit with an `android`
  testsuite. Each file fills its own platform and leaves the other `not-run`. For both in one
  file, download both jobs' report folders and run `demo:story-health` with `--web-dir`,
  `--snapshots-dir`, and `--android-dir`. A shard that fails before its checks run (emulator
  boot, APK install) persists no report, so its stories are missing from the Android file and
  read as `not-run` while the shard is red.
- **Production.** `deploy-demo` runs in a separate master pipeline and cannot reach the pull
  request workspace, so the production demo builds with the committed stub and shows every
  check as `not-run` until a deploy job writes the health file before its export.

### Demo Android checks

`bun run demo:android-checks [--only=<Component>] [--shard=<i>/<n>] [--update] [--device=<serial>]`
(`scripts/demo/runAndroidStoryChecks.ts`) runs the stable demo stories on an Android device
that has the standalone demo APK installed (`scripts/ci/build-demo-android-apk.sh`). For
`ui/**` and `demo/**` pull requests, CircleCI's `demo-android-build` job builds the APK once.
The `demo-android-checks` job then installs it on a Pixel 6 API 34 emulator in each `parallelism`
container and runs the whole catalog, one `--shard` per container. How to run it:
[Run Terreno tests locally](../how-to/run-tests-locally.md#demo-android-checks-demo-android-checks).

| Flag | Effect |
| --- | --- |
| `--only=<Component>` | Run one component's stories (case-insensitive). |
| `--shard=<i>/<n>` | Run the i-th of n slices. Runnable and skipped stories are each sorted by id and dealt round-robin, so every story and every skip reason lands in exactly one shard. This is the same split as `demo:web-checks`. |
| `--update` | Write a missing or changed golden from this device. Use it only to bootstrap; goldens come from CI. |
| `--device=<serial>` | adb serial. Defaults to `ANDROID_SERIAL`. |
| `--seed-from=<dir>` | Needs no device. Copies `actual/<Component>/<story-slug>.png` from a downloaded `demo-android-checks` artifact folder into `demo/rendered-snapshots/android/`. It only copies PNGs whose story has a generated flow, and copies each golden once (first path in sorted order) when several containers' artifacts sit in the folder. It ignores `diff/` and Maestro's copies, and exits 1 when it copies nothing. |

- **Flows.** `bun run demo:maestro:generate [--check]` writes one flow per stable story to
  `.maestro/flows/demo/generated/<Component>/<story-slug>.yaml`, except stories with an
  `androidExcludeReason`. It also writes `manifest.json`, which lists each story's flow, golden,
  role checks, and warnings, plus the skipped stories. It deletes flows of removed stories.
  `demo/generatedMaestroFlows.test.ts` builds the same files from `DemoConfig` in the Bun test
  runner. It fails when a committed file differs, a stable story has no flow, or a flow is left
  over from a removed story.
- **Story.** Each flow stops the app and opens
  `terreno://dev/<Component>?story=<name>&theme=light&reducedMotion=1`. This is the native twin
  of the web `/dev` route. The flow waits for `demo-preview-root` and takes the cropped
  screenshot (`takeScreenshot` with `cropOn`) *before* any step runs. That is the same state the
  web golden records. A screenshot taken after the steps would catch spinners, pressed states,
  and open modals. On native, `DemoPreviewFrame` mounts `demo-preview-root` only after the
  Nunito, Titillium Web, and signature fonts load (`TERRENO_FONTS` from `@terreno/ui`, the same
  map the components load). Otherwise the first
  frame can paint in the system font and the golden flakes. The test APK (`APPIUM_CI=true`)
  turns off Android's default focus highlight, which would otherwise outline the first
  focusable view of any story that runs after a `type` step. When a flow fails before
  `demo-preview-root` appears (the app crashed while starting, the link never opened it, or
  Maestro exited before reporting any step),
  the runner launches it once more and records a warning on the story.
- **Steps.** React Native exposes `testID` as the Android `resource-id` and `accessibilityLabel`
  as `content-desc`. Maestro `text` selectors match either text or `content-desc`, and they are
  full-match regexes, so catalog text is regex-escaped.

  | `action` | Maestro commands |
  | --- | --- |
  | `press` | `tapOn` the `targetTestID` as `id`, or the role `name` as exact `text` |
  | `type` | `tapOn` the target, then `inputText` with `value` |
  | `expectText` | `assertVisible` with `text: ".*<value>.*"`, which is a substring match like Playwright `getByText`; a target first asserts the target is visible |
  | `expectRole` | `assertVisible` on the target (`id` or exact `text`), plus the tree check below |

- **Roles.** Maestro selectors cannot match a class, so the runner opens the story by deep link,
  reads `maestro hierarchy`, and checks the class that React Native's accessibility delegate
  reports for the role. A `targetTestID` must have that class. A `name` must be on a node of
  that class, either as its own text or label or as its joined descendant text. Only
  `expectRole` steps before the first `press` or `type` are tree-checked. Later steps, and roles
  with no Android class, assert visibility and print a `WARN`.

  | Web role | Android class |
  | --- | --- |
  | `button` | `android.widget.Button` |
  | `checkbox` | `android.widget.CheckBox` |
  | `radio` | `android.widget.RadioButton` |
  | `switch` | `android.widget.Switch` |
  | `slider` | `android.widget.SeekBar` |
  | `textbox` | `android.widget.EditText` |
  | `img` | `android.widget.ImageView` |
  | any other (`heading`, `link`, ...) | none; visibility only |

- **Snapshots.** The cropped PNG is compared with
  `demo/rendered-snapshots/android/<Component>/<story-slug>.png` using the chart matcher and the
  same tolerance as web. A missing golden fails unless `--update` writes it. Goldens must come
  from the CI emulator: seed them with `--seed-from`.
- **Screenshot location.** Maestro 2.11 writes a `takeScreenshot` with
  `path: "<Component>/<slug>"` to
  `<test-output-dir>/<session>/<flow name, "/" as "_">/takeScreenshot/<Component>/<slug>.png`.
  `--flatten-debug-output` drops `<session>`, and a repeated flow name adds `-2` to the folder.
  Without an artifacts bundle, Maestro writes `<Component>/<slug>.png` relative to its working
  directory. The runner starts Maestro inside the story's output folder and takes the
  `takeScreenshot/<Component>/<slug>.png` match, or else any `<Component>/<slug>.png`
  (`findScreenshot` in `scripts/demo/androidReport.ts`).
- **Result.** The command exits 1 when any story fails or no stable story ran. Stories with
  `stability: "exclude"` print as `SKIP <id>: <reason>`. Stories with an `androidExcludeReason`
  print as `SKIP <id>: Android only: <reason>`. Neither is ever in the failure list. When a story's
  run throws (Maestro or adb cannot start, or a later step throws), that story fails with
  `runner error: <message>` (interaction `fail`, the other checks `not-run`) and the run goes
  on, so the report is always written (`checkStoriesSafely` in `scripts/demo/androidReport.ts`). Output goes to `demo/android-checks-output/`
  (git-ignored): `actual/`, `diff/`, `maestro/` logs, and `report.json`
  (`report-<i>-of-<n>.json` with `--shard`, the same naming as the web reports).
- **CircleCI.** Each `demo-android-checks` container runs its shard with `|| status=$?` and
  writes the exit code to `/tmp/demo-android-checks.status`, so a story failure does not stop
  the job. It then copies its report to `/tmp/demo-health/android-checks-output/`, persists it
  to the workspace, and uploads `demo/android-checks-output` as the `demo-android-checks`
  artifact. A last step (`when: always`) fails the container when the status is not 0, or when
  the file is missing because an earlier step failed. `persist_to_workspace` and
  `store_artifacts` take no `when` key: CircleCI only allows it on `run` steps, so they run
  only when every step before them passed.

#### Android exclusions

A stable story that cannot run on Android sets `androidExcludeReason` next to its
`interactions`. Use it for a web-only component or markup, a step whose target exists only on
web, or a native module the emulator lacks. Name the code that differs:

```tsx
Invoice: {
  androidExcludeReason:
    "the step checks testID html-frame-web, the web iframe; Android renders a WebView under html-frame-native (ui/src/HtmlFrame.tsx)",
  interactions: [{action: "expectVisible", targetTestID: "html-frame-web"}],
  render: () => <HtmlFrameDemo />,
},
```

The story stays `stable`, so `demo:web-checks` and `demo:snapshots:compare` still run it. The
generator writes no flow for it and lists it in `manifest.json` `skipped` with
`platform: "android"`. A blank reason is a catalog issue (`demo/catalogContract.ts`). Stories
excluded today: `HtmlFrame / Invoice`, and `Sidebar navigation (non-expo) / Default`,
`Minimal`, and `ManyItems`. The native sidebar keeps its items in a sheet behind
"Open navigation menu".

#### Android report

`demo/android-checks-output/report.json` (schema version 1, `scripts/demo/androidReport.ts`) is
the per-run input for story health. Shards write one report each, `report-<i>-of-<n>.json`:

```json
{
  "platform": "android",
  "schemaVersion": 1,
  "device": "emulator-5554",
  "shard": {"index": 1, "total": 10},
  "update": false,
  "failedIds": ["Button / Sizes"],
  "summary": {"passed": 27, "failed": 1, "skipped": 8},
  "stories": {
    "Button / Variants": {
      "accessibility": "pass",
      "interaction": "pass",
      "render": "pass",
      "visual": "pass",
      "errors": [],
      "warnings": []
    },
    "HtmlFrame / Invoice": {
      "accessibility": "not-run",
      "interaction": "not-run",
      "render": "not-run",
      "visual": "not-run",
      "excludePlatform": "android",
      "excludeReason": "the step checks testID html-frame-web, ..."
    }
  }
}
```

`only` and `device` are left out of the JSON when unset. `shard` is `null` without `--shard`.

| Field | Meaning |
| --- | --- |
| `stories` | Keyed by catalog story id, `<Component> / <story>`. It covers every story the run selected, ran or skipped. |
| `accessibility` | `pass` or `fail` from the `maestro hierarchy` role checks; `not-run` when the story has no tree-checked `expectRole` step. |
| `render` | `pass` when the flow passed or wrote its story root screenshot, `fail` when it stopped before the story root showed, `not-run` for skipped stories and runner errors. The health writer reads a row without it as `not-run`. |
| `interaction` | `pass` or `fail` from the Maestro flow's exit code: deep link, story root, and every step. A runner error (the story's run threw) is `fail`. |
| `visual` | `pass`, or `fail` on a missing screenshot, a missing golden, or a pixel or size mismatch. |
| `excludeReason`, `excludePlatform` | Present only on skipped stories, where all four checks are `not-run`. `excludePlatform` is `android` for `androidExcludeReason` and `all` for `stability: "exclude"`. |
| `errors`, `warnings` | The messages printed under `FAIL` and `WARN` for a story that ran. |
| `failedIds` | Story ids with any error. It never contains a skipped story. |

Pull requests also run the `New file coverage` workflow. Every newly added workspace
`.ts` or `.tsx` implementation file must have at least 90% function coverage and 90%
line coverage. Test, spec, story, generated OpenAPI SDK, `dist`, isolated-test,
`src/types` type modules, modules whose only exports are `interface` and `type`
aliases (comments and string literals do not count; TypeScript erases them, so
Bun writes no LCOV record), demo
`story-config/*.config.tsx`, and Expo Router route
files (`index`, `_layout`, `+not-found`, `[param]`, plus example recovery screens
`forgotPassword` / `resetPassword` / `verifyEmail`) are excluded. A new implementation
file that is absent from LCOV is treated as 0% covered, except files listed in
that package's `bunfig.toml` `coveragePathIgnorePatterns` (the same paths the
95% package gate already omits). Package CI jobs that
already produced `coverage/lcov.info` run the 90% check against that report
(`--package` + `--lcov`) so the dedicated job does not rerun the suite.
When the dedicated job does rerun a package, it prefers colocated
`foo.test.ts` / `foo.test.tsx` next to each new `foo.ts` and falls back to
the package `bun test` paths only when a new file has no sibling test.
It compiles `@terreno/*` workspace dist deps only when the package imports
them. The gate still expands globs before spawn so Playwright `*.spec.ts`
files are not collected. A glob that matches no files is omitted.

Run the same check locally against a base commit:

```bash
bun run check:new-file-coverage --base=origin/master --threshold=90
```
