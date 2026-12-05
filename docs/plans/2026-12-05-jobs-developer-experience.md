# Typed jobs, test fakes, named queues, and safe uniqueness for `@terreno/jobs`

`@terreno/jobs` already does the hard parts. It stores jobs in MongoDB, retries them with
backoff, runs cron schedules, dead-letters failures, has an admin screen, takes idempotency
keys, and can hand work to Cloud Tasks or Vercel Queues. Writing and calling a job is the
weak part. Payloads are `unknown` and jobs are enqueued by a string name. There is no way
to run a job inline or fake the queue in tests. Each worker has one queue and runs one job
at a time. A key blocks duplicates forever, never for a window. This plan adds a typed,
Laravel-style job API with a test fake, named queues with priority and per-queue
concurrency, uniqueness for a time window, and dispatch that is safe inside a transaction.
Mongo stays the default queue. Developers on Terreno apps, Flourish included, feel the
change.

## The idea

A job is a typed object made by `defineJob({name, handler, queue, priority, retry,
unique})`. It is registered with `jobsApp.define(job)` and started with
`job.dispatch(payload, {delay, runAt, queue, priority, idempotencyKey, session})`. If the
payload holds Mongoose documents, only their model name and `_id` are stored, and the
handler gets fresh copies. `InlineRunner` runs a job inside `dispatch`, and `fakeJobs()`
(from `@terreno/jobs/testing`) records dispatches without writing rows. The `Job` row
gains `queue`, `priority`, `backoffScheduleMs`, and the uniqueness fields `uniqueKey`,
`uniqueUntil` and `uniqueActive`. `startWorker({queues: {critical: 5, default: 10}})`
runs a separate claim loop for each queue, with that many slots.

All of this is additive. `jobsApp.define(name, definition)`,
`getJobsService().enqueue(...)`, `idempotencyKey` and its permanent index, and
`startWorker()` with no arguments all keep working as they do today. A Redis broker was
considered and rejected: Rails' Solid Queue and Elixir's Oban both keep jobs in the
primary database, and keeping them there means no new system can hold PHI.

Research corrected one claim in the request. Once any bulk route has run,
`api/src/bulkTransaction.ts` turns on Mongoose's `transactionAsyncLocalStorage` for the whole app. After that, a job
row written inside a transaction joins it, and a rollback already removes the row under
`MongoJobRunner`. The real gap is in three places:

- **Push runners** (Cloud Tasks, Vercel). `dispatchJobToRunner` sends the job before the
  transaction commits.
- **Calls before that flag is on.** Without it, an enqueue doesn't join the caller's
  transaction.
- **Explicit sessions.** Neither `enqueue` nor `dispatch` takes a `session` option.

T8 closes all three. A dispatch joins the caller's transaction, and push runners and
`InlineRunner` get the job only after the commit.

| # | Task | Depends on | Lands in | Proves it |
| --- | --- | --- | --- | --- |
| T0 | Jobs tests run on an in-memory replica set | none | jobs/src/tests/bunSetup.ts | existing suites + 1 transaction check |
| T1 | Tracer: `defineJob` + typed `dispatch` | none | jobs/src/defineJob.ts | defineJob.test.ts |
| T2 | Store Mongoose docs as refs, hydrate at run | T1 | jobs/src/modelRefs.ts | modelRefs.test.ts |
| T3 | `InlineRunner` | T1 | jobs/src/runners/inlineRunner.ts | inlineRunner.test.ts |
| T4 | `fakeJobs()` for typed and string dispatch | T2 | jobs/src/testing.ts | fakeJobs.test.ts |
| T5 | New job contract: queue, priority, backoff schedule, unique fields | T3, T4 | jobs/src/models/job.ts | jobsQueues.test.ts |
| T6 | Per-queue worker loops with concurrency | T5 | jobs/src/runners/mongoRunner.ts | jobsWorkerQueues.test.ts |
| T7 | Uniqueness for a time window | T5 | jobs/src/jobsService.ts | jobsUnique.test.ts |
| T8 | Dispatch to runners only after commit | T0, T7 | jobs/src/jobsService.ts | jobsTransaction.test.ts |
| T9 | Per-attempt backoff schedule | T6 | jobs/src/retryBackoff.ts | jobsRetry.test.ts |
| T12 | Per-job `timeout` aborts `ctx.signal` | T9 | jobs/src/jobExecutor.ts | jobsTimeout.test.ts |
| T10 | Port example jobs + extend jobs smoke | T8, T12 | example-backend, jobs/e2e | smoke.ts |
| T11 | Docs: reference, how-to, e2e page | T10 | docs/ | docs check, Roast read |

Tracer: `defineJob` → `jobsApp.define(job)` → `job.dispatch(payload)` →
`JobsService.enqueue` → Mongo worker → typed handler
Chain: the longest path is T1→T2→T4→T5→T7→T8→T10→T11. Each link is a shared file, not
a habit:
- T2, T4 and T5 each write `defineJob.ts`.
- T4, T5, T7 and T8 each write `jobsService.ts`.
- T10 ports the example once the API is final, and T11 documents it.

T3, T6, T9 and T12 fan out beside that chain. T6, T9 and T12 each write
`jobExecutor.ts`, so they are ordered.
E2E: 1 spec change: `jobs/e2e/smoke.ts` (`http`) proves typed dispatch and queue routing across processes
Regression: None. Nothing here is hard to automate.
User guide: None. This is a developer library with no end-user screens, and the admin UI is unchanged.
Design: None. Nothing user-facing changes.
Out of scope: middleware, chains/batches, job generator, admin queue filter, retention, outbox sweeper, encrypted payloads, debounce (see Expansions)
Open risks:
- Push runners ignore `queue` and `priority` (Q6).
- Legacy rows have no `queue` or `priority`. They claim as `default`, but they run after
  rows that have an explicit priority (T6).
- Push-runner apps that dispatch inside bulk transactions will now send jobs after commit
  instead of before it. That is the fix, but it is a behaviour change (T8).
- Apps with `autoIndex` off must create the new indexes themselves (T11 rollout note).
Elephant: the `jobs` collection has no TTL or retention, so every app already on `@terreno/jobs` keeps its full history. On deploy, the new claim and unique indexes build over all of it. Uniqueness lookups also run against it. On a large production collection that can be slow, and nobody has measured it.

## E2E tests

| ID | Spec or flow | Layer | Proves | Written in |
| --- | --- | --- | --- | --- |
| E1 | `jobs/e2e/smoke.ts` | http | Two checks across processes. A job sent with `defineJob().dispatch` to queue `emails` is completed by a worker started with `startWorker({queues: {emails: 1}})`, and the handler gets the typed payload. A job sent to queue `reports` stays `pending`, because that worker does not claim `reports`. | T10 |

The other criteria are in-process library behaviour, proved by `jobs/src/tests/*.test.ts`
against the in-memory replica set that T0 sets up. That is the "Unit and integration" tier in
`docs/testing/e2e/jobs.md`.

## Regression cases

None. Nothing here is hard to automate: every behaviour is covered by bun tests or the
jobs smoke.

## User guide

None. `@terreno/jobs` is a developer library with no end-user screens, and the admin jobs
screen does not change. The admin queue filter is parked as X4. Developer docs are
updated in T11.

## Design

None. Nothing user-facing changes.

## Tasks

Every task's tests live in `jobs/src/tests/` and run with
`bun test --only-failures <file>` from `jobs/`. The preload is
`jobs/src/tests/bunSetup.ts`. Today it starts a standalone in-memory Mongo
(`registerSimpleMongoPreload`), which cannot run transactions. T0 switches it to
`registerBackendPreload` with a replica set.
Every task keeps the existing suites in `jobs/src/tests/` green, plus the blast-radius
suites:

- `admin-backend` tests for `adminScriptJob.ts`
- `ai` tests for `harness/runners/jobsRunner.ts`
- `example-backend` tests

- [ ] **T0** — Run the jobs test suite on an in-memory replica set
  - Depends on: none
  - Files: jobs/src/tests/bunSetup.ts, jobs/src/tests/replicaSet.test.ts
  - Criteria:
    - `jobs/src/tests/bunSetup.ts` switches from `registerSimpleMongoPreload` to
      `registerBackendPreload({mongo: {useReplSet: true}, testEnv: {tokenIssuer: "terreno-jobs.test"}})`.
      This is the same call `test/src/preload/defaultBackendPreload.ts` makes. The simple
      preload ignores `mongo` and always starts a standalone `MongoMemoryServer`. The
      shared `@terreno/test` package does not change.
    - Every existing `jobs/src/tests` suite stays green. If a suite relied on the simple
      preload's lifecycle (who connects, and when), it is adjusted in this task.
  - Seam: the jobs bun preload
  - Interface: none new
  - Cases:
    - **Transaction works.** `mongoose.connection.transaction(async (session) => {await Job.create([row], {session}); throw new Error("x")})`
      rejects with `"x"`, and `Job.countDocuments()` is 0 afterwards.
    - **Suite still passes.** `bun run --cwd jobs test` passes, and its time is recorded
      in the task's commit message, because a replica set starts slower.
  - Blast radius: only the jobs suite. Other packages keep their own preloads.
  - Test skills: terreno-test-setup, terreno-backend-tests
- [ ] **T1** — Add defineJob with typed dispatch
  - Depends on: none
  - Files: jobs/src/defineJob.ts, jobs/src/duration.ts, jobs/src/jobsApp.ts, jobs/src/index.ts, jobs/src/tests/defineJob.test.ts, jobs/src/tests/duration.test.ts
  - Criteria:
    - `defineJob<P>({name, handler, retry?, schedule?})` returns a `TerrenoJob<P>`, and
      `jobsApp.define(job)` registers it.
    - `job.dispatch(payload, opts?)` writes a pending row through the registered
      `JobsService`, and the worker calls `handler(payload, ctx)` with the payload typed
      as `P`.
    - `jobsApp.define(name, definition)` still works unchanged.
  - Seam: exported `defineJob`, `JobsApp.define`, and `TerrenoJob.dispatch` (package root `@terreno/jobs`)
  - Interface:
    - `defineJob<P extends Record<string, unknown>>(def: {name: string; handler: (payload: P, ctx: JobHandlerContext) => Promise<void>; retry?: {maxAttempts?: number; backoff?: Duration; maxBackoff?: Duration}; schedule?: JobScheduleDefinition}): TerrenoJob<P>`
    - `TerrenoJob<P>` is `{readonly name: string; dispatch(payload: P, opts?: DispatchOptions): Promise<JobDocument>}`.
    - `DispatchOptions` is `{delay?: Duration; runAt?: Date; idempotencyKey?: string}`.
      Later tasks add `queue`, `priority` and `session`. Give either `delay` or `runAt`,
      not both.
    - `Duration` is `number` (ms) or a string matching `/^\d+(ms|s|m|h|d)$/`.
      `parseDuration(d): number` is exported.
    - `jobsApp.define(job: TerrenoJob<any>): this` is an overload. The string form is unchanged.
  - Cases:
    - **Typed payload.** `defineJob({name: "t/echo", handler})`, registered and
      dispatched with `{message: "hi"}`, then one `MongoJobRunner` poll. The handler
      receives `{message: "hi"}` and the row's status is `completed`.
    - **Delay.** `dispatch(p, {delay: "5m"})` makes `runAt` now + 300 000 ms (±1 s). A
      worker poll right after does not claim the row.
    - **runAt.** `dispatch(p, {runAt: X})` makes `runAt` equal X.
    - **delay and runAt together.** Throws APIError 400 `"Use delay or runAt, not both"`
      and writes no row.
    - **Retry options.** `retry: {maxAttempts: 3, backoff: "10s", maxBackoff: "1h"}`
      makes the row `maxAttempts: 3`, `backoffMs: 10000`, `maxBackoffMs: 3600000`.
    - **idempotencyKey.** Dispatching twice with `{idempotencyKey: "k"}` returns the same
      `_id` and leaves one row.
    - **Unregistered job.** Dispatching a job that was defined but never passed to
      `jobsApp.define` throws APIError 400 `"Unknown job name"`.
    - **No JobsApp.** Dispatching with no `JobsApp` registered throws APIError 500
      `"JobsApp is not registered"`.
    - **parseDuration.** `"250ms"` gives 250, `"10s"` 10000, `"1m"` 60000, `"2h"` 7200000,
      `"1d"` 86400000, and `500` gives 500. `"10x"`, `""` and `-1` throw
      `"Invalid duration"`.
    - **Type check.** In a `// @ts-expect-error` test, `dispatch({wrong: 1})` fails type
      checking.
    - **String API unchanged.** `jobsApp.define("t/legacy", {handler})` plus
      `getJobsService().enqueue({name: "t/legacy", payload: {}})` still completes.
  - Blast radius: `JobsApp.define` is shared with `admin-backend/src/adminScriptJob.ts`
    and `ai/src/harness/runners/jobsRunner.ts`. The existing suites of both packages must
    stay green.
  - Test skills: terreno-backend-tests
  - Docs: deferred to T11
- [ ] **T2** — Store Mongoose documents in payloads as refs and hydrate them at run time
  - Depends on: T1
  - Files: jobs/src/modelRefs.ts, jobs/src/defineJob.ts, jobs/src/tests/modelRefs.test.ts, jobs/src/tests/jobsAdmin.test.ts
  - Criteria:
    - `dispatch` replaces each top-level payload value that is a Mongoose document, or an
      array of them, with `{$jobModelRef: {model, id}}`.
    - Before the handler runs, each ref is replaced with a fresh document from
      `connection.model(model).findById(id)`.
    - The stored row holds no other document fields.
  - Seam: `TerrenoJob.dispatch`, the stored `Job.payload`, and the handler argument
  - Interface:
    - Ref shape: `{$jobModelRef: {model: string; id: string}}`.
    - A ref whose document is gone throws `JobModelNotFoundError` (`name`
      `"JobModelNotFound"`, message `"<model> <id> not found"`), which goes down the
      normal retry/dead path.
    - Non-document values pass through unchanged.
  - Cases:
    - **Single doc.** Dispatching `{user, note: "x"}` stores
      `payload.user = {$jobModelRef: {model: "User", id: user._id.toString()}}` and
      `payload.note = "x"`, and the stored payload has no `email` key.
    - **Fresh copy.** Update the user's name after dispatch, then run. The handler's
      `payload.user` is a Mongoose document with the new name, and
      `payload.user instanceof User` is true.
    - **Array of docs.** `{users: [u1, u2]}` stores 2 refs and hydrates 2 docs in order.
    - **Deleted doc.** Delete the user before running. The attempt records
      `errorClass: "JobModelNotFound"`, and after `maxAttempts` the row is `dead`.
    - **Nested doc rejected.** `dispatch({meta: {user}})` throws APIError 400
      `"Mongoose documents must be top-level payload fields"` and writes no row. This
      keeps whole documents, which may hold PHI or password hashes, out of `Job.payload`.
  - Blast radius: the admin payload view (`routes/jobsAdmin.ts`, `redactPayload`) shows
    refs, not document fields. Add a case to `jobsAdmin.test.ts` where a ref payload goes
    through the default redaction. The payload stays omitted.
  - Test skills: terreno-backend-tests
- [ ] **T3** — Add InlineRunner that runs jobs inside dispatch
  - Depends on: T1
  - Files: jobs/src/runners/inlineRunner.ts, jobs/src/types.ts, jobs/src/jobsApp.ts, jobs/src/index.ts, jobs/src/tests/inlineRunner.test.ts
  - Criteria:
    - With `new JobsApp({runner: new InlineRunner()})`, `dispatch` and `enqueue` resolve
      only after one attempt of the handler has run.
    - The row records that attempt through the normal executor.
    - A handler failure never deletes the row, because `dispatchCompensation` is not
      triggered.
  - Seam: `JobsApp` with `InlineRunner`, through `TerrenoJob.dispatch`
  - Interface:
    - `class InlineRunner implements JobRunner` with `id = "inline"`.
    - `JobRunner` gains an optional `attach?(host: JobsRunnerHost): void`, which
      `JobsApp` calls in its constructor.
    - `InlineRunner.enqueue` claims and runs the job by id with the attached host. It
      catches handler errors, so `enqueue` never rejects for a handler failure.
  - Cases:
    - **Success.** Dispatch resolves with the row `completed`, and the handler ran
      exactly once, before dispatch resolved.
    - **Failure with retries left.** `maxAttempts: 3`: dispatch resolves without
      throwing. The row is `pending` with `attemptCount: 1`, the error in `lastError`,
      and `runAt` in the future. The row still exists.
    - **Failure with no retries.** `maxAttempts: 1`: the row is `dead`.
    - **Delayed job.** `dispatch(p, {delay: "1m"})` does not run the handler, because the
      job isn't due. The row is `pending`.
    - **No poll loop.** `startWorker()` with `InlineRunner` resolves without starting a
      poll loop.
    - **Schedules do not tick.** Defining a job with a `schedule` under `InlineRunner`
      logs one `logger.warn` naming the job: `"Schedules do not run under InlineRunner"`.
  - Blast radius: none. This is a new runner, and existing runners are unchanged.
  - Test skills: terreno-backend-tests
- [ ] **T4** — Add fakeJobs test helper at @terreno/jobs/testing
  - Depends on: T2 (both write `defineJob.ts`)
  - Files: jobs/src/testing.ts, jobs/src/dispatchInterceptor.ts, jobs/src/defineJob.ts, jobs/src/jobsService.ts, jobs/package.json, jobs/src/tests/fakeJobs.test.ts, jobs/src/tests/packageExports.test.ts
  - Criteria:
    - While a fake is active, a typed `dispatch` records `{name, payload, options}` with
      the payload exactly as passed. A string `getJobsService().enqueue(...)` records
      `{name, payload, options}` too. Neither writes a row, and both return a stub
      `JobDocument`.
    - `restore()` puts real dispatch back.
  - Seam: the exported `fakeJobs` from `@terreno/jobs/testing`
  - Interface:
    - `fakeJobs(): {dispatched(job?: TerrenoJob<any> | string): Array<{name; payload; options}>; assertDispatched(job, predicate?): void; assertNotDispatched(job, predicate?): void; assertDispatchedTimes(job, n): void; restore(): void}`.
    - `job` is a `TerrenoJob` or a job name string. The assertions throw an `Error` whose
      message names the job and the count.
    - Both `defineJob.dispatch` and `JobsService.enqueue` consult one interceptor
      (`dispatchInterceptor.ts`). When both paths run for one typed dispatch, it records a
      single entry.
  - Cases:
    - **Records instead of writing.** With a fake active, `sendWelcome.dispatch({user})`
      leaves `Job.countDocuments()` at 0, and `assertDispatched(sendWelcome, (p) => p.user._id.equals(user._id))`
      passes. `dispatched(sendWelcome)` has length 1, not 2.
    - **String API.** `getJobsService().enqueue({name: "t/legacy", payload: {a: 1}})`
      under a fake writes no row, and `assertDispatched("t/legacy", (p) => p.a === 1)`
      passes.
    - **assertNotDispatched.** It passes for a job that was never dispatched. It throws
      `"Expected t/b not to be dispatched, but it was dispatched 1 time"` after one
      dispatch.
    - **assertDispatchedTimes.** After 2 dispatches, `(job, 2)` passes and `(job, 1)`
      throws.
    - **Predicate miss.** `assertDispatched` with a predicate that matches nothing throws.
    - **Restore.** After `restore()`, both a typed dispatch and a string enqueue write rows
      again.
    - **Second fake.** `fakeJobs()` while a fake is already active throws
      `"fakeJobs is already active"`.
    - **No JobsApp.** With no `JobsApp` registered, a dispatch under a fake records the
      dispatch and does not throw.
    - **Unregistered job.** A job that was defined but never passed to `jobsApp.define`
      is recorded under a fake. The fake does not validate registration.
    - **Exports.** `packageExports.test.ts` resolves `@terreno/jobs/testing`.
  - Blast radius: `jobs/package.json` exports, and knip must still report zero findings.
    `JobsService.enqueue` is also called by the scheduler tick (`scheduler.ts`), so add
    one case: a cron tick under a fake is recorded and writes no row.
  - Test skills: terreno-backend-tests
- [ ] **T5** — Add the new job contract: queue, priority, backoff schedule, and unique fields
  - Depends on: T3 (both write `types.ts`), T4 (both write `jobsService.ts` and `defineJob.ts`)
  - Files: jobs/src/models/job.ts, jobs/src/modelTypes.ts, jobs/src/types.ts, jobs/src/jobsService.ts, jobs/src/defineJob.ts, jobs/src/routes/jobsAdmin.ts, jobs/src/tests/jobsQueues.test.ts, jobs/src/tests/jobModel.test.ts, jobs/src/tests/jobsAdmin.test.ts
  - Criteria:
    - `Job` gains these fields, each with a `description`:
      - `queue` (String, default `"default"`)
      - `priority` (Number, default 0, higher runs first)
      - `backoffScheduleMs` ([Number], optional)
      - `uniqueKey` (String), `uniqueUntil` (Date) and `uniqueActive` (Boolean)
    - Two claim indexes are added: `{status: 1, queue: 1, priority: -1, runAt: 1}` for
      per-queue loops, and `{status: 1, priority: -1, runAt: 1}` for the no-argument
      worker. This task writes the row fields, and T7 adds the unique index.
    - `JobDefinition` gains `timeoutMs?`, and `defineJob` accepts `timeout: Duration` (type
      and conversion only; T12 gives it behaviour).
    - The types change to match:
      - `JobDefinition`, `EnqueueJobParams`, the `defineJob` definition and
        `DispatchOptions` gain `queue?` and `priority?`. A dispatch option overrides the
        definition's value.
      - `defineJob`'s `retry.backoff` also accepts `Duration[]`, which converts to
        `backoffScheduleMs`.
      - `EnqueueJobParams` gains `unique?: {key: string; forMs: number}` and
        `session?: ClientSession` (type only; T7 and T8 give them behaviour).
      - `JobRunnerStartOptions` gains `queues?: Record<string, number>` (type only; T6
        gives it behaviour).
    - `adminRetryJob` copies `queue`, `priority` and `backoffScheduleMs` onto the retry
      row.
    - Rows written before this change, with none of the new fields, still read and claim
      normally.
  - Seam: `getJobsService().enqueue`, `TerrenoJob.dispatch`, and the `Job` model
  - Interface:
    - `queue` must match `/^[a-z0-9][a-z0-9_-]{0,63}$/`. Anything else gets APIError 400
      `"Invalid queue name"`.
    - `priority` is an integer from -100 to 100. Anything else gets APIError 400
      `"Invalid priority"`.
    - `retry.backoff: []`, or any entry ≤ 0, gets APIError 400
      `"Invalid backoff schedule"` when `jobsApp.define` is called.
  - Cases:
    - **Defaults.** An enqueue with no queue gives the row `queue: "default"` and
      `priority: 0`.
    - **From the definition.** `defineJob({queue: "emails", priority: 5})` gives the row
      `emails` and 5.
    - **Dispatch overrides.** `dispatch(p, {queue: "critical", priority: 10})` gives the
      row `critical` and 10.
    - **Bad values.** Queue `"Bad Name"` gets 400 and no row is written. Priority 101 or
      1.5 gets 400.
    - **Backoff schedule.** `retry: {backoff: ["10s", "1m", "5m"]}` stores
      `backoffScheduleMs: [10000, 60000, 300000]`. `backoff: []` gets 400 at define time.
    - **Admin retry.** `adminRetryJob` on a dead row with `queue: "emails"`,
      `priority: 3` and a schedule copies all three.
    - **Legacy row.** A row inserted with the raw driver, with no new fields, is claimed
      and completed by `startWorker()` with no arguments.
    - **Index.** `Job.listIndexes()` includes both claim indexes.
    - **Timeout conversion.** `defineJob({timeout: "30s"})` registers `timeoutMs: 30000`.
      `timeout: 0` gets APIError 400 `"Invalid timeout"`.
    - **Strict schema.** A `strict: "throw"` round-trip of a row with every new field
      passes.
  - Blast radius: the admin list and detail routes (`jobsAdmin.ts`) serialize the row.
    Add a case that the detail response includes `queue` and `priority`.
  - Test skills: terreno-backend-tests
  - Supporting skills: mongoose-schema-safety, mongo-index-review
- [ ] **T6** — Run one claim loop per named queue with per-queue concurrency
  - Depends on: T5 (reads the `queue` and `priority` fields and the `queues` option type)
  - Files: jobs/src/runners/mongoRunner.ts, jobs/src/jobExecutor.ts, jobs/src/jobsApp.ts, jobs/src/tests/jobsWorkerQueues.test.ts, jobs/src/tests/jobsLease.test.ts
  - Criteria:
    - `jobsApp.startWorker({queues: {critical: 5, default: 10}})` runs a separate claim
      loop for each listed queue, and each loop has at most N jobs in flight.
    - Each loop claims only its own queue. The reclaim branch for expired leases is
      scoped to that queue too.
    - Within a queue, jobs are claimed by `priority` (highest first), then by `runAt`.
    - Schedule reconcile and tick run once per poll interval per process, not once per
      queue loop. Cron-created jobs take their definition's `queue` and `priority`.
    - `startWorker()` with no arguments claims every queue, one job at a time. It sorts by
      `{priority: -1, runAt: 1}` across all queues, using the second claim index from T5.
      Today's sort is `runAt` only.
    - `stopWorker()` aborts every in-flight job and waits for all of them to finish.
  - Seam: `JobsApp.startWorker` / `stopWorker` with `MongoJobRunner`
  - Interface:
    - `startWorker(options?: {queues?: Record<string, number>}): Promise<void>`.
    - A concurrency below 1 or above 100, or an empty `queues` object, gets APIError 400
      `"Invalid worker queues"`.
    - The `default` queue's claim filter also matches rows with no `queue` field.
  - Cases:
    - **Concurrency limit.** With `{emails: 2}` and 4 `emails` jobs whose handlers wait
      on a latch, exactly 2 are `running` at once. When the latch releases, all 4
      complete.
    - **Unlisted queue.** With `{emails: 1}`, a `reports` job stays `pending` after
      several polls.
    - **Priority order.** In queue `default` with concurrency 1, jobs with priority
      0, 10 and 5, all due, run in the order 10, 5, 0.
    - **Same priority.** Equal priorities run in `runAt` order.
    - **Legacy row ordering.** A legacy `default` row with no `priority`, next to a due
      row with priority -5, runs after it. Legacy rows run last; this is documented in T11.
    - **Expired lease.** An expired-lease `running` row in queue `reports` is not
      reclaimed by a worker listening only on `emails`.
    - **Schedules tick once.** With `{a: 1, b: 1, c: 1}` and one `*/1 * * * *` schedule
      due, a single tick makes exactly 1 cron job. That job's `queue` is its
      definition's queue.
    - **Shutdown.** With 3 in-flight handlers, `stopWorker()` aborts all 3 `ctx.signal`s
      and resolves only after all 3 handlers have returned.
    - **Default arguments.** `startWorker()` with no arguments completes jobs from the
      `emails` and `default` queues. A due priority-10 `emails` job runs before an older
      priority-0 `default` job.
    - **Invalid options.** `{emails: 0}` and `{}` each get 400.
  - Blast radius: `ai/src/harness/runners/jobsRunner.ts` and the example worker entry
    call `startWorker()`, so their existing tests must stay green. Add one case to
    `jobsLease.test.ts`: 2 concurrent long handlers both keep their leases.
  - Test skills: terreno-backend-tests
- [ ] **T7** — Add uniqueness for a time window
  - Depends on: T5 (reads the unique fields; both write `jobsService.ts`, `defineJob.ts` and `jobsAdmin.test.ts`)
  - Files: jobs/src/jobsService.ts, jobs/src/models/job.ts, jobs/src/defineJob.ts, jobs/src/tests/jobsUnique.test.ts, jobs/src/tests/jobsAdmin.test.ts
  - Criteria:
    - `defineJob({unique: {key: (p) => string, for: Duration}})` blocks a second dispatch
      with the same name and key while the first job is still in flight (`pending`,
      `scheduled` or `running`) and its window has not passed. A blocked dispatch returns
      the existing row.
    - Once the first job has finished or its window has passed, a dispatch makes a new
      row.
    - `idempotencyKey` behaviour and its index are unchanged.
  - Seam: `TerrenoJob.dispatch` and `JobsService.enqueue`
  - Interface:
    - `uniqueKey` stores the SHA-256 hex of `key(payload)`, never the raw key. A key is
      often a user id or email, and the admin serializer (`routes/jobsAdmin.ts`,
      `serializeJob`) returns every row field except `payload`.
    - A partial unique index is added on `{name: 1, uniqueKey: 1}`, filtered to
      `uniqueActive: true`.
    - Before inserting, enqueue clears `uniqueActive` on that name and key wherever
      `uniqueUntil <= now` or the status is not in flight.
    - When the insert hits a duplicate key (E11000), enqueue returns the active row.
    - `key` receives the payload as dispatched, before any refs are made.
  - Cases:
    - **Duplicate blocked.** `unique: {key: (p) => p.userId, for: "10m"}`. Two dispatches
      of `{userId: "u1"}` return the same `_id`, and the count is 1.
    - **Different key.** `u1` then `u2` makes 2 rows.
    - **First job finished.** Complete the first job, then dispatch `u1` again. That
      makes a second row, and the first row's `uniqueActive` is now unset.
    - **Window passed.** Set the first row's `uniqueUntil` to the past while it is still
      `pending`, then dispatch. That makes a second row.
    - **Race.** 10 dispatches of `u1` at once with `Promise.all` leave 1 row.
    - **idempotencyKey unchanged.** A completed row with `idempotencyKey: "k"` still
      blocks a new dispatch with `"k"`.
    - **Bad key.** A `key` that returns `""` gets APIError 400 `"Invalid unique key"`.
    - **Key is hashed.** With key `"a@example.com"`, the row's `uniqueKey` matches
      `/^[0-9a-f]{64}$/` and does not equal the raw key. The admin detail response
      contains no `"a@example.com"` anywhere.
  - Blast radius: admin retry and requeue create or reset rows. A retry row does not copy
    `uniqueActive`. Add a case to `jobsAdmin.test.ts`.
  - Test skills: terreno-backend-tests
  - Supporting skills: mongoose-schema-safety, mongo-index-review
- [ ] **T8** — Dispatch to the runner only after the transaction commits
  - Depends on: T0 (needs a replica set to test transactions), T7 (both write `jobsService.ts`)
  - Files: jobs/src/jobsService.ts, jobs/src/dispatchCompensation.ts, jobs/src/afterCommit.ts, jobs/src/tests/jobsTransaction.test.ts
  - Criteria:
    - A dispatch inside a transaction joins it. The transaction comes from
      `dispatch(p, {session})`, `enqueue({..., session})`, or Mongoose's active
      transaction AsyncLocalStorage store. The row, and the idempotency and uniqueness
      lookups, are written in that session. A rollback leaves no row.
    - `MongoJobRunner`: the poller never claims the row before commit.
    - Push runners (Cloud Tasks, Vercel, custom) and `InlineRunner`: `runner.enqueue` is
      called only after the transaction commits, and never if it aborts. For
      `InlineRunner`, the handler therefore runs after commit, outside the caller's
      transaction.
    - If a dispatch after commit fails, the row stays `pending`, and `logger.error`
      names the job id. The caller's commit has already succeeded, so it cannot be told,
      and the existing dispatch compensation (deleting the row) does not run.
  - Seam: `TerrenoJob.dispatch` and `JobsService.enqueue` inside
    `mongoose.connection.transaction(...)`, with a stub push runner and with
    `InlineRunner`
  - Interface:
    - `afterCommit(session, fn)` is an internal helper. It queues `fn` against the
      session's current transaction number. The first time it sees a session, it wraps
      that instance's `commitTransaction`. Once the original resolves, it runs the
      queued callbacks for the committed transaction number only. Callbacks queued
      under an earlier, aborted attempt are dropped, and `abortTransaction` drops
      the queue too. The driver's `withTransaction`, which Mongoose's
      `connection.transaction` uses, commits through the session's public
      `commitTransaction`, so the wrapper sees every commit.
    - The ALS switch lives in `api/src/bulkTransaction.ts`.
  - Cases:
    - **Rollback.** Inside `connection.transaction`, dispatch with the session, then
      throw. Afterwards the `Job` count is 0, and the stub push runner's `enqueue` was
      never called.
    - **Commit, push runner.** In a transaction that commits, the stub's `enqueue` is
      called exactly once, after commit. Inside the callback before commit it has been
      called 0 times.
    - **Commit, Mongo runner.** With the commit held on a latch, a worker poll during the
      transaction does not claim the row. After commit, the row completes.
    - **InlineRunner.** In a transaction, the handler has not run when `dispatch`
      resolves. After commit, it runs once, and its row is `completed`. On rollback, it
      never runs.
    - **Implicit ALS transaction.** With the ALS store active (a bulk route enabled it)
      and no explicit session, a push-runner dispatch is deferred to commit, exactly as
      with an explicit session.
    - **Dispatch fails after commit.** The stub's `enqueue` throws after commit. The row
      still exists as `pending`, and `logger.error` was called with its id.
    - **Duplicate in a transaction.** With `unique` set, a second dispatch in the same
      transaction returns the first row.
    - **Retried transaction.** In the first attempt of `connection.transaction`, dispatch,
      then throw a `MongoServerError` labelled `TransientTransactionError`. The second
      attempt dispatches again and commits. The stub's `enqueue` is called exactly once,
      with the row from the second attempt, and that row is the only one in `Job`.
    - **No transaction.** Dispatching outside any transaction behaves as today, including
      compensation when `runner.enqueue` throws.
  - Blast radius: `api/src/bulkTransaction.ts` turns on the ALS store app-wide. Admin
    scripts enqueued from bulk hooks (`admin-backend`) now reach push runners after
    commit, so their suites must stay green. This also changes behaviour for existing
    push-runner apps that dispatch inside bulk transactions: their jobs now go out after
    commit. That is the fix; T11 documents it.
  - Test skills: terreno-backend-tests
- [ ] **T9** — Use the per-attempt backoff schedule on retry
  - Depends on: T6 (both write `jobExecutor.ts`)
  - Files: jobs/src/retryBackoff.ts, jobs/src/jobExecutor.ts, jobs/src/tests/jobsRetry.test.ts, jobs/src/tests/retryBackoff.test.ts
  - Criteria:
    - When a row has `backoffScheduleMs`, retry n waits `schedule[min(n-1, len-1)]` ms,
      with no jitter, and `maxBackoffMs` does not cap it.
    - Rows without a schedule keep today's exponential backoff with jitter.
  - Seam: the exported `computeRetryDelayMs` and the retry path of `runClaimedJob`
  - Interface: `computeRetryDelayMs({attemptCount, backoffMs, maxBackoffMs, backoffScheduleMs?, random?}): number`
  - Cases:
    - **Schedule values.** With the schedule `[10000, 60000, 300000]`, attempts 1 to 4
      wait 10000, 60000, 300000 and 300000.
    - **No schedule.** Delays match today's exponential formula with a fixed `random`.
    - **End to end.** A failing handler defined with `backoff: ["10s"]` and
      `maxAttempts: 3`. After the first failure, `runAt` is now + 10 s (±1 s) and the
      status is `pending`.
  - Blast radius: none beyond the retry path. Rows without a schedule are covered by the
    existing `jobsRetry.test.ts` cases, which must stay green.
  - Test skills: terreno-backend-tests
- [ ] **T12** — Abort a job that runs past its timeout
  - Depends on: T9 (both write `jobExecutor.ts`)
  - Files: jobs/src/jobExecutor.ts, jobs/src/tests/jobsTimeout.test.ts
  - Criteria:
    - When a definition has `timeoutMs`, the executor aborts `ctx.signal` after that many
      ms. The attempt is recorded as a failure with `errorClass: "JobTimeout"`, and the
      normal retry or dead path follows.
    - Jobs without `timeoutMs` behave as today.
  - Seam: `defineJob({timeout})` and the Mongo worker
  - Interface: the abort reason is an `Error` with `name` `"JobTimeout"` and message
    `"Job exceeded timeout of <n> ms"`.
  - Cases:
    - **Timed out.** `timeout: "100ms"`, and a handler that awaits `ctx.signal`. The
      signal aborts within 100–600 ms. The attempt's `errorClass` is `"JobTimeout"`, and
      with `maxAttempts: 1` the row is `dead`.
    - **Fast handler.** `timeout: "1s"` with a handler that returns in 10 ms gives
      `completed`, with no abort.
    - **No timeout.** A 300 ms handler with no timeout completes.
  - Blast radius: lease heartbeat and cancel share `ctx.signal`. `jobsLease.test.ts` and
    the admin-cancel cases in `jobsAdmin.test.ts` must stay green.
  - Test skills: terreno-backend-tests
- [ ] **T10** — Port example jobs to defineJob and extend the jobs smoke
  - Depends on: T8, T12 (it ports onto the final API)
  - Files: example-backend/src/jobs/defineExampleJobs.ts, example-backend/src/adminScripts.ts, jobs/e2e/smoke.ts
  - Criteria:
    - The three example jobs use `defineJob`, and `adminScripts.ts` dispatches through
      the typed job. The example backend's tests stay green.
    - The jobs smoke (E1) proves typed dispatch and queue routing across processes.
  - Seam: the `jobs/e2e/smoke.ts` parent and worker processes (`http` layer)
  - Interface: the worker starts with `startWorker({queues: {emails: 1}})`. The parent
    sends one `emails` job and one `reports` job with `defineJob().dispatch`.
  - Cases:
    - **emails job.** It becomes `completed` within 15 s, in the worker's pid, and the
      handler records the typed run id.
    - **reports job.** It is still `pending` when the smoke finishes.
    - Each check prints a `✅` line. The smoke stays within its 30 s budget.
  - Blast radius: the example `jobs:worker` entry and the API-process worker. Their
    existing example-backend tests must stay green.
  - Test skills: terreno-backend-tests
- [ ] **T11** — Document typed jobs, queues, uniqueness, and test helpers
  - Depends on: T10 (it documents the final API and the extended smoke)
  - Files: docs/reference/jobs.md, docs/how-to/background-jobs.md, docs/testing/e2e/jobs.md
  - Criteria:
    - The reference documents everything this plan adds:
      - `defineJob`, `TerrenoJob`, `DispatchOptions` and `Duration`
      - model refs and `InlineRunner`
      - `@terreno/jobs/testing` and the new `Job` fields and indexes
      - `startWorker({queues})`, the `unique` and `session` rules, and the backoff schedule
    - The how-to opens with `defineJob` and keeps the string API as "also supported".
    - The how-to states several limits and behaviours:
      - push runners ignore `queue` and `priority`
      - dispatch inside a transaction reaches push runners and `InlineRunner` only after
        commit, which changes behaviour for existing push-runner apps
      - legacy rows run after rows with an explicit priority
      - `fakeJobs()` intercepts both typed and string dispatch
      - `timeout` aborts `ctx.signal`, and schedules do not tick under `InlineRunner`
      - `uniqueKey` is stored hashed
      - a Mongoose document nested below the top level of a payload is rejected
    - A rollout note in the how-to tells apps to build the new indexes before deploying.
      For a large `jobs` collection, that means running `Job.createIndexes()` from a
      one-off script, or creating them in Atlas. It also tells apps with `autoIndex: false`
      that they must create the claim and unique indexes themselves.
    - The e2e page describes the extended smoke.
  - Seam: docs
  - Cases: none. This is prose, which no test can observe. Roast checks each documented
    signature against `jobs/src/index.ts`, and `bun run analyze:full` passes.
  - Blast radius: none
  - Test skills: none
  - Supporting skills: update-docs

## Assumptions

- Docs go in one final task (T11) rather than in every task. Every task touches
  `docs/reference/jobs.md`, so updating it per task would force a strict order on all 13
  tasks. CLAUDE.md asks for docs "in the same slice", and the slice is this IP's single
  PR. So Roast does not fail T0–T10 for missing docs; Roast and Brew check them at T11
  (Q8).
- No data migration is needed. Legacy rows have no `queue` or `priority`. The `default`
  claim filter matches a missing `queue`. A missing `priority` sorts last under the
  descending sort, so legacy rows run after rows with an explicit priority. They drain
  shortly after deploy, so this is accepted and documented rather than backfilled.
- The new indexes come from Mongoose `autoIndex` or the T11 rollout step. Building them on
  a large unretained collection is the Elephant.
- `unique.key` gets the raw payload, so the docs use `p.user._id.toString()`. They don't
  use `String(p.user)`, because that prints the whole document.
- Only top-level values (and top-level arrays) become refs. A Mongoose document nested
  deeper is rejected with a 400, so no document body can reach `Job.payload`.
- Supporting skills are terreno-backend-tests, mongoose-schema-safety, mongo-index-review
  and update-docs.

## Open questions (recommendation assumed)

| ID | Question | Recommendation | Why | If answered differently | Tasks affected |
| --- | --- | --- | --- | --- | --- |
| Q1 | How does a typed job bind to an app? | `defineJob` lives at module level and is registered with `jobsApp.define(job)`. `dispatch` goes through the process `JobsService` singleton. | `getJobsService()` already works this way, and admin scripts and the ai harness depend on it | Binding jobs to the app with `jobsApp.job({...})` and dropping the singleton changes T1's interface and the example port | T1, T4, T10 |
| Q2 | What happens when a hydrated document has been deleted? | Throw `JobModelNotFoundError` and take the normal retry path, so the job ends `dead`. | It's visible in the admin DLQ and needs no executor change | A Laravel-style `deleteWhenMissingModels` (silently complete) adds an executor change to T2 | T2 |
| Q3 | Which way does priority run? | Higher number runs first, the default is 0, and the range is -100 to 100. | It's what TS developers expect, and it lets you raise or lower priority | Oban-style (0 is highest) flips the sort and the docs | T5, T6, T11 |
| Q4 | How long does uniqueness hold? | Until the first job leaves in-flight status or the window passes, whichever comes first (Laravel's `ShouldBeUnique` + `uniqueFor`). | It's the common intent: "don't queue another while this one is pending" | Window-only (Oban `period`) also blocks after completion, which changes T7's release rule | T7 |
| Q5 | How do push runners and `InlineRunner` handle transactions? | Defer `runner.enqueue` until commit, through an in-process after-commit hook on the session. This covers both an explicit `session` and the ALS store. If the dispatch after commit fails, the row stays `pending` and an error is logged. | The request calls waiting for commit a HIPAA correctness fix, and Cloud Tasks is a real production runner (`example-backend/src/jobs/createExampleJobsRuntime.ts`). | Throwing 400 for push runners in a transaction is smaller, but leaves Cloud Tasks apps unfixed. A durable outbox sweeper (X6) also covers a process crash between commit and dispatch, at the cost of about 2 more tasks. | T8 |
| Q6 | What do push runners do with `queue` and `priority`? | They ignore both and the docs say so. Cloud Tasks and Vercel keep their single configured queue. | Mapping queues to Cloud Tasks queues is separate infrastructure work | Mapping queues per runner adds a config change and tests in both runners (X9) | T11 |
| Q7 | What does `InlineRunner` do when a handler fails? | `dispatch` resolves, and the row follows normal retry bookkeeping without waiting for a retry. | A thrown error would trigger dispatch compensation and delete the row | Rethrowing to the caller, the way Laravel's `sync` driver does, needs a channel around compensation in T3 | T3 |
| Q8 | Do docs land per task or in one final task? | One final task (T11), still in the same PR | Every task edits `docs/reference/jobs.md`. Per-task docs would serialize all 13 tasks. | Per-task docs add a docs criterion to every task and a dependency on every earlier task that wrote the reference page | T0–T12 |

## Expansions (follow up later)

| ID | Idea | Why it came up | Rough size | Depends on |
| --- | --- | --- | --- | --- |
| X1 | Job middleware: `rateLimit`, `withoutOverlapping`, `throttleExceptions` | Laravel ships these; the request listed them as "later" | M | T1 |
| X2 | Chains and batches with progress and callbacks | Laravel and Oban Pro have them; the request listed them as "later" | L | T1, T5 |
| X3 | `terreno_generate_job` MCP/CLI generator | Laravel's `make:job`; the request listed it as "later" | S | T1 |
| X4 | Admin jobs screen: queue and priority columns, a queue filter, throughput | Laravel Horizon | M | T5 |
| X5 | Retention / TTL for finished jobs | The Elephant: there is no retention today | S | none |
| X6 | Durable outbox sweeper, so a crash between commit and push dispatch cannot strand a row | Q5 and the T8 after-commit gap | M | T8 |
| X8 | Concurrency limits shared across all workers | Oban Pro global limits | M | T6 |
| X9 | Map named queues to Cloud Tasks / Vercel queues | Q6 | M | T5 |
| X10 | Encrypted job payloads at rest | Laravel encrypted jobs; matters for HIPAA, though model refs (T2) already keep document bodies out of payloads | M | T2 |
| X11 | Debounced jobs (the last dispatch in a window wins) | Laravel debounced jobs | S | T7 |

## Decisions

| ID | Question asked | Answer | What it changes |
| --- | --- | --- | --- |
| D1 | Which tiers does this IP cover? | All four: typed dispatch, inline runner and fake, named queues/priority/concurrency, and windowed uniqueness with transaction-safe dispatch. Middleware, chains, batches and the generator are expansions. | Task list T0–T12 (the per-job timeout from "rules on the job class" is in scope as T12) |
| D2 (durable) | How is windowed uniqueness added? | With new fields (`uniqueKey`, `uniqueUntil`, `uniqueActive`) and their own index. `idempotencyKey` and its permanent unique index are never redefined. | T7, and no production index migration |

## Sign-off

Status: awaiting sign-off (sent 2026-12-05 via chat)
Cut: 2 rounds, 21 findings: 21 fixed. Round 1: 10, of which 2 were blocking. Round 2: 11, of which 4 were blocking. 0 moved to questions or expansions; 0 rebutted. A docs-timing finding is also kept as Q8.
