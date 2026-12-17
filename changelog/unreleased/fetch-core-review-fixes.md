---
category: Fixed
---

A `bun build --compile` binary or a bundled serverless function now boots with a mongo or
redis rate limit store and keeps winston, the Sentry Bun adapter, the organization models and
Better Auth session lookup: `TerrenoApp` hands `lazyRequire` those modules through static
imports (`provideLazyModule`). `AnnouncementsApp.fetchRoutes()` serves the announcement,
acknowledgement, impression and click-event CRUD routes, and `defineRoutes` orders a table's literal
paths before `:param` paths, so `/help/search` is no longer routed to `/help/:id` under `toFetch`. The harness approve, submit, abort and resolve 403s
carry `code: "action-access-denied"` again. `OwnerQueryFilter` accepts any registered user
type, including mongoose 9 documents. `terreno generate resource` writes a Better Auth sign-up
test for apps whose User model has no Passport plugin.
