---
category: Fixed
---

`toFetch` and MCP actions now get the real app handle (so `changeUserPassword` reaches Better Auth), model routers that inherit the app's `accessControl` keep their CRUD routes under `app.fetch`, function routes receive `app`, `get`, `ip`, `log`, `request`, `requestId` and `transport`, a chunked over-limit upload answers 413 without touching a cancelled stream, and the full scaffold's `sync-sdk` script discovers every synced collection instead of an allowlist.
