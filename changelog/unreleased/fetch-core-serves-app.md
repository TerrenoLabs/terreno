---
category: Changed
---

`toFetch(app)` serves a whole `TerrenoApp` from the fetch core: Better Auth's handler, `GET` and
`PATCH /auth/me`, `/openapi.json` (with ETag and 304), the sync routes, and `/mcp` over the SDK's
web-standard streamable HTTP transport, plus every model router. The pipeline verifies legacy
bearer JWTs unless `legacyAuth` is `false`. Plugins opt in with `fetchRoutes()`; `SyncApp` and
`BetterAuthApp` do, and others are logged as Express-only. Express routes and bodies are unchanged.
MCP OAuth endpoints, service-token routes, and the consent page remain Express-only.
