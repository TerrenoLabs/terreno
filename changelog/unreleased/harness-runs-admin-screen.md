---
category: Added
---

Admins can work harness runs from a new **AI Harness → Runs** admin screen (`@terreno/admin-frontend` `HarnessRuns`, custom screen `harness-runs`): a task tree filtered by status, abort with a reason, resolve an interrupted task (retry, abort, or complete with a result), and a link to the run's trace. `@terreno/ai/harness` adds the admin-only task list `GET /harness/tasks` (filters `status`, `rootTaskId`, `name`); the task lease is never returned or published in OpenAPI.
