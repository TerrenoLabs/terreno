# How to run on fetch runtimes

`TerrenoApp` exposes the whole app as a standard `(Request) => Promise<Response>` handler, so it
runs on Bun.serve and on Workers-style runtimes without Express.

## 1. Export the handler

```typescript
import {TerrenoApp} from "@terreno/api";

const app = new TerrenoApp({userModel: User}).register(todoRouter);

// Bun.serve
Bun.serve({fetch: app.fetch, port: 4000});

// Workers
export default {fetch: app.fetch};
```

`toFetch(app)` returns the same handler. The app builds once, on the first request.

## 2. Check it

```bash
cd api && bun run compile && bun e2e/fetchSmoke.ts   # Bun.serve smoke
cd api && bun test --timeout=60000 src/http/workers.test.ts   # real workerd via miniflare
```

## What does not run on the fetch adapter

These are Express-only. They are listed, not silently dropped:

- Realtime (Socket.IO) and `RealtimeApp`.
- Legacy Passport login and GitHub legacy OAuth (`legacyAuth: true`).
- modelRouter `endpoints` (use `collectionActions` / `instanceActions`, which do run).
- Plugins that register through `register(app: express.Application)` only.
- `configureApp`.
- `addMiddleware`.

## Database

`modelRouter` routes need MongoDB, which does not run on Workers. For Workers, use
`defineRoutes` handlers that do not touch Mongo. See
[Deployment baseline](../explanation/deployment-baseline.md#what-runs-on-workers-today).
