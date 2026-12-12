---
category: Changed
---

`@terreno/jobs`, `@terreno/feature-flags`, `@terreno/announcements`, and `@terreno/api-health` serve their routes from the fetch core, so `JobsApp`, `FeatureFlagsApp`, `AnnouncementsApp`, and `HealthApp` run under `toFetch` as well as Express through a new `fetchRoutes()`. Paths, permissions, and response bodies are unchanged. `ExecuteAuthVerifier` receives a `HookContext` in place of an Express `Request`. `@terreno/api` adds `mountRouteTable` and `mountRouter` to mount a route table or router on Express, and `reply(status, body, headers, {omitRequestId: true})` to send a body without the `requestId` field.
