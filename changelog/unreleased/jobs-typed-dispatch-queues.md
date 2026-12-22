---
category: Added
---

`@terreno/jobs` gains typed job definitions and dispatch. `defineJob` returns a job with a typed `dispatch(payload, opts)`; `JobsApp.define` accepts it. Jobs support named queues with per-queue worker concurrency (`startWorker({queues})`), `priority`, `delay`/`runAt`, `unique` dispatch, per-attempt `retry.backoff` schedules, and a `timeout` that aborts `ctx.signal`. Mongoose documents in a payload are stored as refs and loaded fresh when the job runs. `InlineRunner` runs each job inside `dispatch` for local development and tests, and `@terreno/jobs/testing` exports `fakeJobs()` to record dispatches without writing rows.
