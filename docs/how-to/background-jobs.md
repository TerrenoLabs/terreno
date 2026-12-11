# Durable background jobs

Use `@terreno/jobs` when work must survive process restarts, retry with backoff, run on a
schedule, or dispatch through Cloud Tasks / Vercel Queues. Register `JobsApp`, define
handlers, enqueue rows in MongoDB, then start a worker explicitly.

For one-off **CLI** scripts or in-process timers, keep `@terreno/api` [`wrapScript` / `cronjob`](../reference/api.md#wrapscript) — they are process-local. Admin panel **HTTP** script runs go through `admin/script` when `JobsApp` is registered (see below). See [Jobs reference](../reference/jobs.md) for exports, routes, and defaults.

## Install and register

```bash
bun add @terreno/jobs
```

Peer dependency: `mongoose ^8.0.0 || ^9.0.0`.

```typescript
import {TerrenoApp} from "@terreno/api";
import {defineJob, JobsApp, MongoJobRunner} from "@terreno/jobs";

export const captureInvoice = defineJob<{invoiceId: string}>({
  name: "billing/capture",
  handler: async (payload, ctx) => {
    ctx.log.info("capturing", {invoiceId: payload.invoiceId});
    // business logic
  },
  retry: {maxAttempts: 5, backoff: "1s", maxBackoff: "15m"},
});

const jobsApp = new JobsApp({
  accessControl, // optional — requires admin:access AND admin:jobs when set
  runner: new MongoJobRunner(),
  timezone: "UTC",
});

jobsApp.define(captureInvoice);

new TerrenoApp({userModel: User})
  .register(jobsApp)
  .start();

await captureInvoice.dispatch({invoiceId: "inv_123"});
```

`defineJob` types the payload at both ends, so a wrong payload fails to compile. The string
API, `jobsApp.define("billing/capture", {handler, retry})` with
`getJobsService().enqueue({name, payload})`, is also supported and unchanged.

`JobsApp.register()` wires admin routes and optional `POST /jobs/execute`. It does **not**
start a worker. Call `jobsApp.startWorker()` from the API process or a dedicated worker
entrypoint.

## Typed jobs

Options go on `defineJob` as defaults and on `dispatch` per call:

```typescript
export const sendReport = defineJob<{account: AccountDocument; month: string}>({
  name: "reports/send",
  queue: "reports",
  priority: -5,
  timeout: "2m",
  retry: {backoff: ["30s", "5m", "30m"], maxAttempts: 4},
  unique: {for: "1d", key: (payload) => `${payload.account.id}:${payload.month}`},
  handler: async (payload, ctx) => {
    // payload.account is a fresh AccountDocument, loaded when the job runs
  },
});

await sendReport.dispatch({account, month: "2026-11"}, {delay: "10m", queue: "reports"});
```

- **Documents in payloads.** A top-level Mongoose document (or array of them) is stored as a
  `{model, id}` ref and loaded fresh before the handler runs. A document nested **below** the
  top level, such as `{meta: {account}}`, is rejected with a 400 and writes no row, so whole
  documents never land in `Job.payload`. A deleted document fails the attempt with
  `JobModelNotFound` and follows the normal retry path.
- **Uniqueness.** `unique` returns the existing row for a second dispatch with the same key
  until the first job finishes or `for` elapses. The key is stored hashed, so it is not
  readable from the `jobs` collection.
- **Timeouts.** `timeout` aborts `ctx.signal` and fails the attempt. Handlers must watch the
  signal to stop their work.
- **Backoff.** `backoff` as an array is a per-attempt schedule with no jitter; a single
  duration is the exponential base.

## Queues and workers

Give jobs a `queue` and start workers for the queues they should serve:

```typescript
// emails: 2 jobs at a time; reports: 1 at a time. Other queues are not claimed.
await jobsApp.startWorker({queues: {emails: 2, reports: 1}});
```

Each queue has its own claim loop, so a slow `reports` job never delays `emails`. Omit
`queues` and one loop claims every queue. Within a queue, higher `priority` claims first.

Limits to know:

- **Push runners ignore `queue` and `priority`.** Cloud Tasks and Vercel Queues deliver in the
  provider's order; the fields are stored on the row only.
- **Legacy rows run after rows with an explicit priority.** Rows enqueued before an upgrade
  have no `queue` or `priority`. They claim as `default` with priority 0, and sort after
  explicit priorities in that queue.

## Dispatch inside a transaction

Pass the transaction's session, or dispatch inside `connection.transaction`, and the job row
commits or rolls back with your data:

```typescript
await mongoose.connection.transaction(async (session) => {
  const invoice = await Invoice.create([{total: 10}], {session});
  await captureInvoice.dispatch({invoiceId: invoice[0].id}, {session});
});
```

Push runners (Cloud Tasks, Vercel Queues) and `InlineRunner` are now called only **after** the
transaction commits. Before, they were called as soon as the row was created, which could
deliver a job whose transaction later aborted. Apps that use a push runner and dispatch inside
a transaction will see jobs sent later than before. That is the fix, but it is a behaviour
change; check any code that assumed the task existed before commit.

## Testing

Use `fakeJobs()` from `@terreno/jobs/testing` to assert dispatches without a database:

```typescript
import {fakeJobs} from "@terreno/jobs/testing";

const fake = fakeJobs();
afterEach(() => fake.restore());

it("captures the invoice", async () => {
  await checkout(invoice);
  fake.assertDispatched(captureInvoice, (payload) => payload.invoiceId === invoice.id);
});
```

`fakeJobs()` intercepts both typed `dispatch` and string `enqueue`, and cron ticks, and
records them instead of writing rows. For tests that should run the handler, use
`new JobsApp({runner: new InlineRunner()})`: it runs one attempt inside `dispatch`. Schedules
do not tick under `InlineRunner`.

## Roll out the new indexes

This release adds a claim index `(status, queue, priority, runAt)`, a priority index, and a
partial unique index for `unique` keys on the `jobs` collection. Mongoose builds missing
indexes at startup, which on a large `jobs` collection can be slow and compete with live
traffic. Build them **before** deploying:

1. From a one-off script with the new `@terreno/jobs` installed, connect to the production
   database and run `await Job.createIndexes()`. Or create the same indexes in Atlas.
2. Deploy the new version.

If your app sets `autoIndex: false`, Mongoose never builds them, so you must create the claim
and unique indexes yourself. Without the unique index, `unique` does not block concurrent
duplicates. The `jobs` collection has no retention, so it holds all history; expect index
builds and uniqueness lookups to scale with it. The index list is in the
[Job model reference](../reference/jobs.md#job-model-job).

## Admin scripts

When `JobsApp` is registered **before** `AdminApp`, `POST {adminBase}/scripts/:name/run`
enqueues job `admin/script` (`maxAttempts: 1`) and still returns `{taskId}` for the existing
Scripts poll UI (`BackgroundTask`). Progress, logs, dry/wet, and cancel stay on that row.
Cancel also cancels the job so `ctx.signal` aborts. The job handler starts the script only
when it moves the task from `pending` to `running`; a delivery for a task that already
started fails with 409 and the script is not run again. Start a new run instead of retrying
a dead `admin/script` job.

Apps without `JobsApp` keep the previous in-process `void` runner. The CLI
(`runScriptCli` / `bun run script`) stays process-local.

Register the same script catalog on the worker:

```typescript
import {defineAdminScriptJob} from "@terreno/admin-backend";

defineAdminScriptJob(jobsApp, (name) => adminScripts.find((script) => script.name === name));
```

`AdminApp` also binds `admin/script` from its `scripts` list at register time. Cloud Tasks
uses this path automatically when `JobsApp` is constructed with `GcpCloudTasksRunner` — the
worker/execute process must load the same script definitions. If runner `enqueue` throws,
the HTTP handler marks the `BackgroundTask` failed and returns 500 instead of leaving it
`pending`.

## Enqueue

```typescript
import {getJobsService} from "@terreno/jobs";
import {DateTime} from "luxon";

await getJobsService().enqueue({
  name: "billing/capture",
  payload: {invoiceId: "inv_123"},
});

await getJobsService().enqueue({
  name: "billing/capture",
  payload: {invoiceId: "inv_123"},
  idempotencyKey: "capture:inv_123",
});

await getJobsService().enqueue({
  name: "billing/capture",
  payload: {invoiceId: "inv_123"},
  runAt: DateTime.utc().plus({hours: 1}).toJSDate(),
});
```

- Unknown `name` → `APIError` 400.
- Duplicate `(name, idempotencyKey)` returns the existing row and does **not** redispatch.
- `enqueue` persists first; the injected `JobRunner.enqueue` runs only for **new** rows.

## In-process worker vs standalone worker

| Mode | When | Steps |
| --- | --- | --- |
| In-process | Local dev, single replica | After `TerrenoApp.start()`, call `jobsApp.startWorker()`. |
| Standalone | Production API + worker split | API: `JOBS_START_WORKER=false`. Run `bun run jobs:worker` (example-backend) in a second process with the same job definitions and Mongo URI. |

Example-backend gates the API-process worker with `JOBS_START_WORKER` (unset → `true`):

```bash
# API only — no poll loop in the web process
JOBS_START_WORKER=false bun run backend:dev

# Dedicated worker (same env + Mongo as API)
bun run jobs:worker
```

On shutdown, call `jobsApp.stopWorker()` so in-flight handlers receive `ctx.signal` abort.

## Mongo runner: restart, retry, idempotency, schedules

**Lease:** A claimed job holds a lease on its row (`lockedAt` / `lockedBy`). While the
handler runs, the worker renews `lockedAt` every `lockTtlMs / 3`, so a long handler keeps its
claim and no other worker or execute dispatch runs it at the same time. If a renewal finds
that another consumer owns the row, the worker aborts `ctx.signal` and discards its own
result. A finalize failure on one job is logged and does not stop the poll loop.

**Restart:** Jobs are Mongo documents. A crashed worker leaves `running` rows; once their
lease is older than `lockTtlMs` (default 15 minutes) another worker reclaims them. A reclaim
counts as an attempt (`attemptCount++`, `attempts[]` entry with `errorClass: "LeaseExpired"`).
When that exhausts `maxAttempts`, the job goes to `status: "dead"` instead of running again,
so a `maxAttempts: 1` job never runs twice.

**Retry:** Handler throws → `attemptCount++`, `attempts[]` entry, exponential backoff with
equal jitter, `status: "pending"` and future `runAt`. At `maxAttempts` (default 5) →
`status: "dead"`. Missing handler → `status: "failed"` (no automatic retry).

**Idempotency:** Optional `idempotencyKey` per `name` with a partial unique index. Use for
“enqueue once” semantics, not handler-side dedupe.

**Schedules:** Pass `schedule: {cron, timezone?}` on `define`. Worker `startWorker()` calls
`reconcileSchedules()`; the poll loop ticks due schedules, enqueues a child job, and skips a
tick when a child for that schedule is still `pending` / `running` / `scheduled`.

## At-least-once handlers

Delivery is **at-least-once**: a reclaim after a worker crash (within `maxAttempts`),
Cloud Task retries, or Vercel queue redelivery can run a handler more than once. A live
handler is never run concurrently by a second consumer while its lease renews.

- Make handlers idempotent (stable keys, upserts, “already processed” checks).
- Use `idempotencyKey` on enqueue to prevent duplicate **rows**, not duplicate execution after admin retry/requeue.
- Respect `ctx.signal` for cooperative cancellation.
- Use `ctx.log` (scoped logger) — `jobId` is in request context for log correlation.

## Admin

`JobsApp.adminContribution()` registers:

- Custom screen `jobs` (dashboard)
- Home widget `jobs` (dead / running counts)

When `accessControl` is configured, callers need **both** `admin:access` and `admin:jobs`
(default `terrenoStatements.admin` includes both). When `accessControl` is omitted, routes
use legacy `user.admin === true`.

Frontend routes (example): `/admin/jobs`, `/admin/jobs/[id]`. Widgets ship in
`@terreno/admin-frontend` (`JOBS_ADMIN_WIDGETS`, `JOBS_HOME_WIDGETS`) — no host remap.
See [Import pre-built admins](admin-import-prebuilt.md).

Admin payloads are **hidden by default** (omit `redactPayload`). Opt in with a projection —
do not pass through the raw payload unless every field is safe for operators:

```typescript
// Default — no hook; payload omitted from admin API responses
new JobsApp({accessControl});

// Opt-in — expose only non-sensitive fields
new JobsApp({
  accessControl,
  redactPayload: ({name, payload}) => {
    if (name === "billing/capture") {
      return {invoiceId: (payload as {invoiceId?: string}).invoiceId};
    }
    return undefined;
  },
});
```

## GCP Cloud Tasks runner

Optional peer: `@google-cloud/tasks`.

```typescript
import {GcpCloudTasksRunner} from "@terreno/jobs/runners/gcpCloudTasks";

const jobsApp = new JobsApp({
  executeAuth: async (req) => {
    // Verify OIDC token on POST /jobs/execute — your responsibility
    return verifyGcpOidc(req);
  },
  runner: new GcpCloudTasksRunner({
    project: "my-project",
    location: "us-central1",
    queue: "background-jobs",
    publicUrl: "https://api.example.com",
    serviceAccountEmail: "tasks-invoker@my-project.iam.gserviceaccount.com",
    oidcAudience: "https://api.example.com/jobs/execute", // optional; defaults to execute URL
  }),
});
```

`GcpCloudTasksRunner` sets `requiresExecuteRoute: true`. Each enqueue creates an HTTP POST
to `{publicUrl}/jobs/execute` with body `{jobId}` (base64) and an OIDC token. Delayed jobs
use Cloud Tasks `scheduleTime`. HTTP tasks set `dispatchDeadline` to `{seconds: 1800}`
(REST JSON `"1800s"`) by default so Cloud Tasks does not retry at 10 minutes while a
30-minute Cloud Run handler is still running. Override with `dispatchDeadlineSeconds`
(15–1800).
`@terreno/jobs` does **not** read `GCP_TASK_*` env vars —
pass explicit constructor config. Compiled `bun build --compile` binaries must pass a
`client` that does not load `@google-cloud/tasks` (that package reads
`cloud_tasks_client_config.json` from disk and is omitted from `$bunfs`). The example
backend POSTs to the Cloud Tasks REST API with `google-auth-library`.

The deployed example backend selects this runner with `JOBS_RUNNER=gcp-cloud-tasks`.
Infra Manager creates one queue, the API Cloud Run identity
`terreno-backend-runtime` (queue enqueuer + `actAs` on the callback SA), and a
callback-only `terreno-jobs-invoker` service account. The CD script supplies
the remaining `GCP_TASKS_*` values. Do not grant enqueue or `actAs` to the
project default Compute Engine SA. Both GitHub Actions and CircleCI deploy the same
runner configuration so either deploy path preserves Cloud Tasks execution. The API
process starts the worker so cron schedules
enqueue Cloud Tasks (`GcpCloudTasksRunner.start()` ticks Mongo schedules only). The tasks
Cloud Run service is the execution pool: Cloud Tasks pushes authenticated callbacks to it,
and queue rate limits bound concurrency. Keep `JOBS_START_WORKER=false` on the tasks
service so it does not double-tick schedules. Do not run `jobs:worker` in this mode —
that process would also tick schedules.

PR previews use the same queue but different callback URLs and databases. GitHub Actions
and CircleCI both deploy the `pr-<number>` tag on the tasks Cloud Run service before the
API preview starts enqueueing. GitHub Actions uses `env_vars_update_strategy: overwrite`
and `secrets_update_strategy: overwrite` (CircleCI `--set-env-vars`) so `MONGO_DB_NAME` /
`PR_NUMBER` and leftover secrets on a tagged revision do not merge into the next production
or preview deploy. The preview smoke container receives the same `JOBS_*` env as Cloud Run.
A task created by PR 123 targets that tag and reads
`terreno-example-pr-123`; it cannot execute against another PR or production.

## Vercel Queues runner

Optional peer: `@vercel/queue`.

```typescript
import {
  createVercelQueuesConsumer,
  VercelQueuesRunner,
} from "@terreno/jobs/runners/vercelQueues";

const jobsApp = new JobsApp({
  runner: new VercelQueuesRunner({topic: "terreno-jobs"}),
});

// Private consumer route (platform auth via handleCallback — not Express execute route)
export const POST = createVercelQueuesConsumer({host: jobsApp});
```

`vercel.json` must declare the queue trigger (private route):

```json
{
  "experimentalTriggers": [
    {"type": "queue/v2beta", "topic": "terreno-jobs"}
  ]
}
```

**7-day limit:** `delaySeconds` and retention are capped at 604_800 seconds (7 days). `runAt`
beyond that window throws `VercelQueueRunAtBeyondLimitError` at enqueue — use a shorter delay
or a different runner for longer deferrals. Retention is bumped to cover `delaySeconds` when
needed.

`VercelQueuesRunner` does **not** mount `POST /jobs/execute`; the consumer calls
`executeJobById` through `createVercelQueuesConsumer`.

## Custom runner

Implement `JobRunner`:

```typescript
import type {JobRunner} from "@terreno/jobs";

const runner: JobRunner = {
  id: "my-bus",
  requiresExecuteRoute: false, // set true if you use POST /jobs/execute
  async enqueue(job) {
    await myBus.publish({jobId: job._id.toString()});
  },
  async start({jobs, signal, pollIntervalMs}) {
    // optional — MongoJobRunner implements start; dispatch-only runners omit it
  },
};
```

Inject with `new JobsApp({runner})`. Dispatch failures on untouched `pending` rows roll back
the insert when possible (`JobDispatchError`).

## Related

- [Jobs reference](../reference/jobs.md)
- [Environment variables — jobs](../reference/environment-variables.md#background-jobs)
- [Import pre-built admins](admin-import-prebuilt.md)
- Implementation plan: [job-queues.md](https://github.com/TerrenoLabs/terreno/blob/master/docs/implementationPlans/job-queues.md)
