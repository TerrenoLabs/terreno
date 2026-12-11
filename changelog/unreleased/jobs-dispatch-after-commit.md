---
category: Changed
---

`@terreno/jobs` dispatch inside a Mongoose transaction (a `session` option, or `connection.transaction()` with `transactionAsyncLocalStorage`) writes the job row in that transaction and calls a push runner (Cloud Tasks, Vercel Queues, `InlineRunner`) only after the transaction commits; a rolled-back or retried attempt never reaches the runner. The worker now claims by priority, then `runAt`, so legacy rows with no priority run after rows with an explicit higher priority. The `Job` collection gains indexes on `queue`, `priority`, and unique keys; apps that set `autoIndex: false` must build them before deploying.
