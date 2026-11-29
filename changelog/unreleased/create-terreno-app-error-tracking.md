---
category: Added
---

`create-terreno-app` now wires error tracking: the backend calls `initErrorTracking` from `@terreno/api/sentry` (`backend/src/instrument.ts`, loaded first), the frontend calls `initErrorTracking` from `@terreno/syncdb/errorTracking`, `backend/.env.example` documents `SENTRY_DSN`, and a generated `pier.toml` carries a `public_env` stanza for the web DSN.
