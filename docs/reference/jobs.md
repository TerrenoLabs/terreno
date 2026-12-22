# @terreno/jobs

Durable background jobs plugin for `@terreno/api`. Persists work in MongoDB, runs handlers
with retries and schedules, and supports pluggable dispatch (`MongoJobRunner`, GCP Cloud
Tasks, Vercel Queues, custom).

Operator guide: [Durable background jobs](../how-to/background-jobs.md).

## Install

```bash
bun add @terreno/jobs
```

Peers: `mongoose ^8.0.0 || ^9.0.0`; optional `@google-cloud/tasks`, `@vercel/queue`.

## Package exports

| Import | Contents |
| --- | --- |
| `@terreno/jobs` | `JobsApp`, `defineJob`, `parseDuration`, `getJobsService`, `tryGetJobsService`, `unregisterJobsService`, `Job`, `JobSchedule`, `MongoJobRunner`, `InlineRunner`, types (`TerrenoJob`, `DefineJobParams`, `DispatchOptions`, `Duration`) |
| `@terreno/jobs/testing` | `fakeJobs`, `FakeJobs`, `RecordedDispatch` |
| `@terreno/jobs/runners/gcpCloudTasks` | `GcpCloudTasksRunner`, client seams |
| `@terreno/jobs/runners/vercelQueues` | `VercelQueuesRunner`, `createVercelQueuesConsumer`, limits/helpers |

## JobsApp

`JobsApp` implements `TerrenoPlugin` and `JobsRunnerHost`.

### Options (`JobsAppOptions`)

| Option | Default | Description |
| --- | --- | --- |
| `basePath` | `"/jobs"` | Admin routes and execute route prefix |
| `runner` | `MongoJobRunner` | Dispatch + optional poll loop |
| `timezone` | `"UTC"` | Default IANA zone for schedules without `schedule.timezone` |
| `lockTtlMs` | `900_000` (15 min) | Claim lease length; renewed every `lockTtlMs / 3` while the handler runs, reclaimable once stale |
| `pollIntervalMs` | `1_000` | Mongo runner idle sleep between polls |
| `accessControl` | — | Terreno RBAC; jobs admin needs `admin:access` **and** `admin:jobs` |
| `redactPayload` | — | Admin payload projection hook (see below) |
| `mountExecuteRoute` | `false` | Force `POST {basePath}/execute` |
| `executeAuth` | — | Required when execute route is mounted |

Execute route mounts when `mountExecuteRoute: true` **or** `runner.requiresExecuteRoute === true`.

### Methods

| Method | Description |
| --- | --- |
| `define(job)` | Register a job made by `defineJob` (name, handler, retry, queue, schedule all come from it) |
| `define(name, definition)` | Register handler, retry, and optional schedule by string name (also supported) |
| `register(app, openApi?)` | Mount admin + execute routes; register `JobsService` |
| `startWorker({queues}?)` | Start runner `start()` (fire-and-forget); reconciles schedules first. See [Worker queues](#worker-queues) |
| `stopWorker()` | Abort signal + `runner.stop()` |
| `executeQueuedJob(jobId, signal?)` | Run by id (queue consumer / tests) |
| `adminContribution()` | Admin screen + home widget metadata |

## JobDefinition

```typescript
interface JobDefinition {
  handler: (payload: unknown, ctx: JobHandlerContext) => Promise<void>;
  retry?: {
    backoffMs?: number;           // default 1_000
    backoffScheduleMs?: number[]; // per-attempt delays; overrides exponential backoff
    maxAttempts?: number;         // default 5
    maxBackoffMs?: number;        // default 900_000
  };
  priority?: number;              // higher claims first within a queue; default 0
  queue?: string;                 // default "default"
  schedule?: {
    cron: string;
    timezone?: string;       // IANA; falls back to JobsApp timezone
  };
  timeoutMs?: number;             // aborts ctx.signal when an attempt runs this long
}
```

`JobHandlerContext`: `{jobId, log: ScopedLogger, signal: AbortSignal}`.

## defineJob

`defineJob` declares a job once: its name, payload type, handler, and options. It returns a
`TerrenoJob<P>`, which you register with `jobsApp.define(job)` and send with
`job.dispatch(payload, opts?)`. The payload type `P` is checked at both ends.

```typescript
import {defineJob} from "@terreno/jobs";

export const sendWelcomeEmail = defineJob<{user: UserDocument; template: string}>({
  name: "email/welcome",
  queue: "emails",
  priority: 5,
  retry: {backoff: ["10s", "1m", "10m"], maxAttempts: 4},
  timeout: "30s",
  unique: {for: "1h", key: (payload) => `${payload.user.id}:${payload.template}`},
  handler: async (payload, ctx) => {
    ctx.log.info(`sending ${payload.template}`);
  },
});

jobsApp.define(sendWelcomeEmail);
await sendWelcomeEmail.dispatch({template: "welcome", user}, {delay: "5m"});
```

### `DefineJobParams<P>`

| Field | Description |
| --- | --- |
| `name` | Required. Handler name stored on the row |
| `handler` | Required. `(payload: P, ctx: JobHandlerContext) => Promise<void>` |
| `queue` | Default queue for dispatches; falls back to `"default"` |
| `priority` | Default priority, an integer from -100 to 100; falls back to `0` |
| `retry` | `{backoff?: Duration \| Duration[]; maxAttempts?: number; maxBackoff?: Duration}`. A single `backoff` is the exponential base; an array is a per-attempt schedule |
| `timeout` | `Duration`. Aborts `ctx.signal` when one attempt runs this long |
| `schedule` | `{cron, timezone?}`, same as `JobDefinition.schedule` |
| `unique` | `{for: Duration; key: (payload: P) => string}`. See [Uniqueness](#uniqueness) |

### `TerrenoJob<P>`

```typescript
interface TerrenoJob<P extends object> {
  dispatch(payload: P, opts?: DispatchOptions): Promise<JobDocument>;
  readonly name: string;
}
```

### `DispatchOptions`

| Field | Description |
| --- | --- |
| `delay` | `Duration`. Run after this long. Use `delay` **or** `runAt`, not both (400) |
| `runAt` | `Date`. Earliest claim time |
| `queue` | Overrides the job's queue for this dispatch |
| `priority` | Overrides the job's priority for this dispatch |
| `idempotencyKey` | Same as on `enqueue` |
| `session` | `ClientSession`. See [Sessions and transactions](#sessions-and-transactions) |

### `Duration`

`number` (milliseconds) or a string `"<n>ms"`, `"<n>s"`, `"<n>m"`, `"<n>h"`, `"<n>d"` (for
example `"250ms"`, `"10s"`, `"5m"`, `"2h"`, `"1d"`). `parseDuration(duration)` converts one
to milliseconds. A negative, non-finite, or malformed value throws `APIError` 400
`Invalid duration`.

### Model refs

A top-level payload value that is a Mongoose document, or an array of documents, is stored as
`{$jobModelRef: {model, id}}` instead of the document. Before the handler runs, each ref is
replaced with a fresh document from `connection.model(model).findById(id)`, so the handler
sees current data and `payload.user instanceof User` is true. The stored row holds no other
document fields, which keeps PHI and password hashes out of `Job.payload`.

- A document nested **below** the top level (`{meta: {user}}`) is rejected: `APIError` 400
  `Mongoose documents must be top-level payload fields`, and no row is written.
- A ref whose document is gone throws `JobModelNotFoundError` (`name`
  `"JobModelNotFound"`, message `"<model> <id> not found"`). It follows the normal retry
  path and the attempt records `errorClass: "JobModelNotFound"`.
- The admin payload view shows refs, not document fields, and `redactPayload` still applies.

### Uniqueness

`unique: {for, key}` blocks a second dispatch of the same job name with the same key. The
second `dispatch` returns the existing row and writes nothing. The block lasts until the
first job reaches a terminal status or `for` elapses, whichever comes first. `key` must return a
non-empty string; otherwise `APIError` 400 `Invalid unique key`.

The key is stored **hashed** (`uniqueKey`), never as plain text, so a key built from an email
or an id is not readable from the `jobs` collection. Uniqueness is separate from
`idempotencyKey`, which dedupes forever per `name`.

### Sessions and transactions

Pass `session` (or dispatch inside `connection.transaction`) to write the job row in the
caller's transaction. If the transaction aborts, the row rolls back. Push runners (GCP Cloud
Tasks, Vercel Queues) and `InlineRunner` are called only **after** the transaction commits,
never before. An abort drops the pending dispatch. With `session` set, a uniqueness check
looks up the holder first, because a duplicate-key error would abort the transaction.

### Worker queues

`startWorker({queues})` takes a map of queue name to concurrency, for example
`{emails: 2, reports: 1}`. Each named queue gets its own claim loop with at most N jobs in
flight, so a slow queue cannot starve a fast one. Omit `queues` and one loop claims every
queue, as before. A queue name is lowercase letters, digits, `_` or `-`, starts with a letter or digit, and is
at most 64 characters (otherwise `APIError` 400 `Invalid queue name`). Concurrency is an
integer from 1 to 100, and the map must not be empty; otherwise `startWorker` throws
`APIError` 400 `Invalid worker queues`.

Within a queue, jobs claim by `priority` descending, then `runAt` ascending. Legacy rows have
no `queue` and are claimed as `default`; they sort **after** rows with an explicit `priority`.
Push runners ignore `queue` and `priority`: the push provider decides delivery order.

### `InlineRunner`

```typescript
new JobsApp({runner: new InlineRunner()});
```

Runs one attempt of each due job inside `dispatch`, for local development and tests. It
resolves after the attempt and never rejects for a handler failure: the executor records the
failure on the row (pending with a later `runAt`, or dead). Jobs with a future `runAt` stay
pending. No poll loop and no scheduler run, so `schedule` never ticks under `InlineRunner`
(a warning is logged at `define`).

### Failure and timeout

`timeout` aborts `ctx.signal` when an attempt runs that long and records the attempt as a
failure with `errorClass: "JobTimeout"`, which retries or dead-letters like any other. The
attempt ends at the timeout even if the handler ignores the signal, but only a handler that
watches `ctx.signal` actually stops its work.
If the runner throws after the row is saved, dispatch compensates (deletes the row if it is
still untouched and pending) and throws `JobDispatchError` with `jobId`, `cause`, and
`compensationSucceeded`.

## Testing helpers (`@terreno/jobs/testing`)

```typescript
import {fakeJobs} from "@terreno/jobs/testing";

const fake = fakeJobs();
await sendWelcomeEmail.dispatch({template: "welcome", user});
fake.assertDispatched(sendWelcomeEmail, (payload) => payload.template === "welcome");
fake.restore();
```

`fakeJobs()` records every dispatch instead of writing a row: typed `dispatch`,
`getJobsService().enqueue` by string name, and cron ticks. It needs no database and no
`JobsApp`. Only one fake may be active at a time (a second call throws
`fakeJobs is already active`). Call `restore()` in `afterEach`.

| Member | Description |
| --- | --- |
| `dispatched(job?)` | `RecordedDispatch[]` (`{name, options, payload}`), all or for one job (a `TerrenoJob` or a name string) |
| `assertDispatched(job, predicate?)` | Throws unless at least one matching dispatch exists |
| `assertDispatchedTimes(job, times)` | Throws unless exactly `times` dispatches exist |
| `assertNotDispatched(job, predicate?)` | Throws if any matching dispatch exists |
| `restore()` | Stops recording |

The returned job document is a stub (`name`, `payload`, no `_id`).

## Enqueue (`EnqueueJobParams`)

| Field | Required | Description |
| --- | --- | --- |
| `name` | yes | Registered handler name |
| `payload` | yes | JSON-serializable mixed |
| `runAt` | no | Earliest claim time (default now, UTC) |
| `idempotencyKey` | no | Dedupes per `name` |
| `queue` | no | Queue name; defaults to the definition's queue, then `"default"` |
| `priority` | no | Higher claims first; defaults to the definition's priority, then `0` |
| `session` | no | Write the row in this transaction; the runner is called after commit |
| `unique` | no | `{forMs, key}`; the key is stored hashed |
| `scheduleId` | no | Set by scheduler for cron children |

`getJobsService().enqueue(...)` after `JobsApp.register()`. `tryGetJobsService()` returns
`undefined` when `JobsApp` is not mounted. `unregisterJobsService()` clears the process
singleton (tests).

### Admin scripts (`admin/script`)

`@terreno/admin-backend` `defineAdminScriptJob` registers handler name `admin/script` with
`retry.maxAttempts: 1`. Payload: `{scriptName, taskId, wetRun, args, createdByName?}`.
The Scripts UI still polls `BackgroundTask` by `taskId`. The handler runs the script only
when it wins the task's `pending` -> `running` transition: a task that already started
throws a 409 `APIError` (the job goes `dead`), and a task cancelled before it started is
skipped. Without `JobsApp`, script HTTP runs stay in-process.

## JobRunner

```typescript
interface JobRunner {
  readonly id: string;
  readonly requiresExecuteRoute?: boolean;
  enqueue(job: JobDocument): Promise<void>;
  start?(options: JobRunnerStartOptions): Promise<void>;
  stop?(): Promise<void>;
}
```

Built-in ids: `mongo`, `gcp-cloud-tasks`, `vercel-queues`.

## Job model (`Job`)

| Field | Default | Description |
| --- | --- | --- |
| `name` | — | Handler name (indexed) |
| `status` | — | See statuses below |
| `payload` | — | Handler input |
| `payloadRedacted` | `false` | Admin omission flag |
| `runAt` | — | Earliest claim (indexed) |
| `attemptCount` | `0` | Failed or lost (lease-expired) attempts so far |
| `attempts` | `[]` | `{at, error?, errorClass?}` |
| `maxAttempts` | `5` | From definition at enqueue |
| `queue` | `"default"` | Queue this row is claimed from |
| `priority` | `0` | Higher claims first within a queue |
| `backoffScheduleMs` | — | Per-attempt retry delays; overrides exponential backoff |
| `uniqueKey` / `uniqueActive` / `uniqueUntil` | — | Hashed uniqueness key, whether the row holds the claim, and when the claim expires |
| `backoffMs` | `1_000` | Retry base |
| `maxBackoffMs` | `900_000` | Retry cap |
| `lastError` | — | Latest failure message; `$unset` when the job completes |
| `lockedAt` / `lockedBy` | — | Claim lease; `lockedAt` is renewed while the handler runs |
| `idempotencyKey` | — | Partial unique with `name` |
| `scheduleId` | — | Parent schedule ref |
| `retriedFromId` / `retriedById` | — | Admin retry linkage |
| `created` / `updated` | plugins | Timestamps |

Indexes: `(name, idempotencyKey)` partial unique; `(name, uniqueKey)` partial unique where
`uniqueActive` is true; `(status, queue, priority desc, runAt)` and
`(status, priority desc, runAt)` for claims; `(status, runAt)`; `(scheduleId, status)`.
Apps with `autoIndex: false` must create these themselves; see the rollout note in
[Durable background jobs](../how-to/background-jobs.md#roll-out-the-new-indexes).

### Statuses

| Status | Meaning |
| --- | --- |
| `pending` | Waiting for `runAt`; claimable |
| `running` | Claimed; handler executing |
| `scheduled` | Reserved in schema / in-flight filter |
| `completed` | Success |
| `dead` | Exhausted `maxAttempts` (handler failures and lease-expired reclaims both count) |
| `failed` | No handler registered at run time |
| `cancelled` | Admin cancel |

### Retry backoff

`computeRetryDelayMs`: `backoffMs * 2^(attemptCount-1)`, capped at `maxBackoffMs`, × equal jitter in `[0.5, 1.0)`.

When the row has `backoffScheduleMs` (from `retry.backoff: [...]`), the delay is
`backoffScheduleMs[attemptCount-1]` exactly, with no jitter. Attempts past the end of the
schedule reuse its last entry.

### Claim / lock

`createClaimLock` sets `lockedAt`, `lockedBy` (worker id). Claims match `status ∈ {pending,running,scheduled}`, `runAt <= now`, and expired or missing lock. `executeJobById` returns `noop` for terminal rows, `409` conflict for live lock or not-due.

## JobSchedule model

| Field | Default | Description |
| --- | --- | --- |
| `name` | — | Unique; matches `define` name |
| `handlerName` | — | Same as `name` |
| `cron` | — | Standard cron expression |
| `timezone` | `UTC` | IANA zone |
| `enabled` | `true` | Pause via admin API |
| `nextRunAt` | — | Next tick (UTC instant) |

## HTTP routes

Base: `{basePath}` (default `/jobs`). All admin routes require auth + jobs admin permission.

| Method | Path | Description |
| --- | --- | --- |
| GET | `/jobs` | Paginated list (`page`, `limit`, `name`, `status`, `scheduleId`, `start`, `end`, `q`) |
| GET | `/jobs/stats` | Counts by status |
| GET | `/jobs/:id` | Detail |
| POST | `/jobs/:id/retry` | New linked row from `dead` / `failed` |
| POST | `/jobs/:id/requeue` | Reset same row from `dead` / `failed` / `cancelled` |
| POST | `/jobs/:id/cancel` | Cancel `pending` / `running` / `scheduled` |
| GET | `/jobs/schedules` | All schedules |
| POST | `/jobs/schedules/:name/pause` | `enabled: false` |
| POST | `/jobs/schedules/:name/resume` | `enabled: true` |
| POST | `/jobs/execute` | Internal dispatch (`{jobId}`); `executeAuth` required |

List defaults: `limit` 50, max 200. Execute uses 30-minute handler timeout.

### RBAC

When `accessControl` is configured, every jobs admin route checks **both**
`admin:access` and `admin:jobs` (`accessControl.can({permissions: {admin: ["access", "jobs"]}})`).
Default `terrenoStatements.admin` includes both actions. When `accessControl` is omitted,
routes fall back to legacy `user.admin === true`.

### Admin payload redaction

`JobsAdminRedactPayload`:

```typescript
type JobsAdminRedactPayload = (input: {
  name: string;
  payload: unknown;
  payloadRedacted: boolean;
}) => unknown | undefined;
```

**Default (omit hook):** `payload` is not included in admin list/detail JSON.

**Opt-in projection** — return only fields operators need; raw identity passthrough is
discouraged:

```typescript
new JobsApp({
  redactPayload: ({name, payload}) => {
    if (name === "billing/capture") {
      return {invoiceId: (payload as {invoiceId?: string}).invoiceId};
    }
    return undefined; // hide unknown job types
  },
});
```

Return `undefined` to hide payload for a row. `payloadRedacted: true` on the document
always hides payload regardless of the hook.

## Admin frontend widgets

`@terreno/admin-frontend` public exports for jobs:

| Export | Role |
| --- | --- |
| `JOBS_ADMIN_WIDGETS`, `JobsDashboardScreenWidget` | Screen widget map (`jobs` → dashboard) |
| `JOBS_HOME_WIDGETS`, `JobsHomeWidget` | Home widget (`dead` / `running` counts) |
| `JobsDashboardScreen`, `JobsJobDetail` | Full screens (Expo admin routes) |
| `JobsStatusBadge` | Status chip |
| `canCancelJob`, `canRequeueJob`, `canRetryJob`, `formatJobTimestamp`, `jobRowId`, `unwrapJobRow` | Row helpers |
| `JobRow`, `JobAttemptRow`, `JobScheduleRow`, `JobsStats` | Row/types for tables |
| `JobsDashboardFilters`, `parseJobsDashboardSearchParams`, `serializeJobsDashboardSearchParams` | URL filter helpers |

Widgets are registered in the built-in registry — enable via `JobsApp.adminContribution()` only.
The admin shell lists Jobs under **Platform** (not Screens). Hosts still contribute
`name: "jobs"`; do not add a second sidebar link.
Custom screens render inside the app's `AdminProvider` (auth binding); jobs screens wire
admin HTTP through its fetch client internally (not via a public `useJobsDashboardApi` export).

## GCP Cloud Tasks (`@terreno/jobs/runners/gcpCloudTasks`)

### `GcpCloudTasksRunnerConfig`

| Field | Required | Description |
| --- | --- | --- |
| `project` | yes | GCP project id |
| `location` | yes | Queue region |
| `queue` | yes | Queue name |
| `publicUrl` | yes | Absolute `http(s)` API origin (no trailing slash) |
| `serviceAccountEmail` | yes | OIDC invoker SA |
| `oidcAudience` | no | Defaults to execute URL |
| `basePath` | no | Default `/jobs` |
| `dispatchDeadlineSeconds` | no | Cloud Tasks HTTP wait before retry. Range 15–1800. Default **1800**. The runner sends protobuf `{seconds}` (what `@google-cloud/tasks` expects); REST encodes `"1800s"` so a 30-minute Cloud Run handler is not retried at the 10-minute HTTP default |
| `client` | no | Injected Cloud Tasks client. Required in `bun build --compile` images (REST + `google-auth-library` in the example app). Optional peer `createRequire` fallback for Node. |

Enqueue: `createTask` POST to `{publicUrl}{basePath}/execute`, body `{jobId}` base64,
`dispatchDeadline` `{seconds: 1800}` by default (REST JSON `"1800s"`), `scheduleTime` when
`runAt` is future.
`requiresExecuteRoute: true`.
`start()` ticks due Mongo schedules into `enqueue`; it does not claim job rows.

**Operator responsibility:** implement `executeAuth` to verify the OIDC token (issuer,
audience, SA email). `@terreno/jobs` does not ship a GCP verifier.

## Vercel Queues (`@terreno/jobs/runners/vercelQueues`)

### `VercelQueuesRunnerConfig`

| Field | Default | Description |
| --- | --- | --- |
| `topic` | required | Queue topic name |
| `region` | — | Optional send region |
| `retentionSeconds` | `86400` | Min 60, max 604800 |
| `send` | — | Test seam |

Constants: `VERCEL_QUEUE_MAX_DELAY_SECONDS` = 604800 (7d); visibility retry clamp 30–3600s.

Enqueue: `send(topic, {jobId}, {delaySeconds?, retentionSeconds?, idempotencyKey})`.
`runAt` beyond 7 days throws `VercelQueueRunAtBeyondLimitError`.

`createVercelQueuesConsumer({host, handleCallback?, signal?, visibilityTimeoutSeconds?})` wraps
`@vercel/queue` `handleCallback` → `executeJobById`. `requiresExecuteRoute: false`.

`vercel.json`: `"experimentalTriggers": [{"type": "queue/v2beta", "topic": "<topic>"}]`.

## Environment variables

`@terreno/jobs` uses **explicit constructor options**, not env readers.

| Variable | Read by | Notes |
| --- | --- | --- |
| `JOBS_START_WORKER` | example-backend only | `true`/`false`; unset → `true`. Disable in API when running `jobs:worker`. |
| `JOB_TRACE_LOGS` | app convention | Gates verbose worker logs via `createFeatureFlaggedLogger` (not read by jobs package) |

Legacy `GCP_TASKS_NOTIFICATIONS_QUEUE` / `GCP_TASK_PROCESSOR_QUEUE` appear in example-backend **test** fixtures only — not used by `@terreno/jobs`. Configure Cloud Tasks via `GcpCloudTasksRunner` constructor args.

## Process-local alternatives

| API | Package | Durable | Use |
| --- | --- | --- | --- |
| `cronjob()` | `@terreno/api` | No | In-process recurring timer |
| `wrapScript()` | `@terreno/api` | No | One-shot CLI / script wrapper |
| `JobsApp` | `@terreno/jobs` | Yes | Retries, DLQ, schedules, admin, cloud dispatch |

## Commands (monorepo)

```bash
bun run jobs:compile
bun run jobs:lint
bun run jobs:test
bun run jobs:worker   # example-backend standalone worker
```

## Related

- [Durable background jobs how-to](../how-to/background-jobs.md)
- [API reference — wrapScript / cronjob](api.md#wrapscript)
- [Environment variables](environment-variables.md#background-jobs)
