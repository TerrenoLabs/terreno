# Deployment baseline

Every Terreno production deployment needs the same seven foundations. Provider guides ([Deploy to GCP](../how-to/deploy-to-gcp.md), [Deploy to Vercel](../how-to/deploy-to-vercel.md)) map these to specific platforms; this page names them once.

See also the [environment variables reference](../reference/environment-variables.md).

## Seven baseline requirements

| # | Requirement | Why Terreno needs it | When missing |
|---|-------------|----------------------|--------------|
| 1 | **MongoDB replica set** | Change streams power realtime and live feature-flag updates | Startup logs: `FeatureFlag.watch() failed — live updates require MongoDB as a replica set` (`feature-flags/src/featureFlagsApp.ts`) |
| 2 | **Auth secrets** | JWT signing and sessions (or Better Auth encryption) | Login fails; tokens rejected |
| 3 | **Long-lived backend process** | Socket.io connections are not request/response | Websockets drop on platforms with short request timeouts or aggressive scale-to-zero |
| 4 | **Correct origins** | CORS and Better Auth `trustedOrigins` must include your web and native schemes | Browser: blocked by CORS; native: auth redirects fail |
| 5 | **Build-time client config** | `EXPO_PUBLIC_*` values are inlined into the web bundle at build time | API calls go to `undefined` or localhost after deploy — see [Build for web](../how-to/build-for-web.md) |
| 6 | **Health endpoint** | Load balancers and orchestrators need readiness probes | Platform marks the service unhealthy and stops routing traffic |
| 7 | **Durable file storage** | Uploads must not live on ephemeral container disk | Files disappear on restart; use GCS/S3 and credentials |

Requirements **1**, **3**, and **5** are the ones teams miss most often.

### Symptom details

**1 — Standalone MongoDB**

Terreno's feature-flag plugin opens a change stream on startup. Without a replica set, live flag sync is disabled and logs:

```text
[feature-flags] FeatureFlag.watch() failed — live updates require MongoDB as a replica set (even single-node).
```

When `SyncApp` or `RealtimeApp` is registered and the connected server is not a replica set, `TerrenoApp` logs one `error` (`MongoDB at <host:port> is a standalone server, but sync and realtime need a replica set...`) and keeps starting. Call `describeMongoConnectionFailure` from your own connect code to explain a failed connection (wrong replica set name, nothing listening).

Use [MongoDB Atlas](https://www.mongodb.com/atlas) or a single-node replica set for development.

**3 — Short-lived serverless timeouts**

The syncdb socket client enables reconnection (`reconnection: true` in `syncdb/src/sync/socketTransport.ts`). When the backend drops idle connections (for example Cloud Run's default 300s request timeout), clients reconnect and catch up from their sync cursors, but deltas may lag until the new socket attaches.

**5 — Build-time API URL**

If you set `EXPO_PUBLIC_API_URL` only at runtime on the static host, the bundle still contains whatever was present at `bun run export` time — often `http://localhost:4000`. The browser then fails network requests against localhost.

## What runs on Workers today

The `toFetch` core (`defineRoutes`, `toFetch`, `APIError`, `Permissions`) has no Node-only
library in its static import graph. Mongoose, mongodb, ioredis, winston, `@sentry/bun`, and
better-auth load lazily, on first use, and only when the app configures them:

- Error capture goes through `getSentry()` (`api/src/sentryRuntime.ts`). Bun and Node apps get
  `@sentry/bun`, unchanged; a runtime where it cannot load falls back to `@sentry/core`, which
  records to whichever client the app initialized.
- The logger writes through winston under Bun and Node and falls back to `console` where winston
  cannot load.
- `modelRouter` routes still need Mongo; the first request loads mongoose.
- The `redis` and `mongo` rate limit stores load their driver on demand; the memory store needs
  none.

`new TerrenoApp(...).fetch` serves the whole app on Bun.serve or Workers; Express-only pieces
(realtime, legacy login, `endpoints`, `configureApp`, `addMiddleware`) are listed in
[Run on fetch runtimes](../how-to/run-on-fetch-runtimes.md).

`api/src/http/portableImports.test.ts` bundles a db-free route table and fails if any of those
packages appears in it. New fetch-core code loads Node-only packages through `lazyRequire`
(`api/src/lazyRequire.ts`), never a static import.

## Web output modes

Expo Router supports three web output modes. The choice determines hosting options.

| Mode | Output | API routes | SSR | Hosting | Terreno status |
|------|--------|-----------|-----|---------|----------------|
| `single` | One `index.html` SPA | No | No | Any static host | Expo's default |
| `static` | Per-route HTML files | No | No | Any static host | Used by `example-frontend` and `demo`; better SEO |
| `server` | `dist/client` + `dist/server` | Yes | Yes (alpha, SDK ≥ 55) | Node/Bun/edge runtime | Used by `@terreno/admin-spa`, served from Express by `AdminSpaServeApp` ([Server-rendering the admin SPA](admin-spa-ssr.md)); not yet used by app frontends. See [Deploy to Vercel](../how-to/deploy-to-vercel.md#advanced-server-output) |

## Multi-environment checklist

Staging and production differ in these values (each environment needs its **own web build** because of `EXPO_PUBLIC_API_URL`):

| Item | Where to configure |
|------|-------------------|
| Secret values | Platform secret store / Secret Manager |
| `MONGO_URI` | Separate cluster or database per environment |
| `EXPO_PUBLIC_API_URL` | Set before `bun run export` — one build per environment |
| `corsOrigin` | `new TerrenoApp({corsOrigin})` in backend |
| Better Auth `trustedOrigins` + `BETTER_AUTH_URL` | Better Auth config / env |
| Feature-flag defaults | MongoDB documents or seed scripts |

## Containerizing the backend

The canonical Dockerfile is [`example-backend/Dockerfile`](https://github.com/TerrenoLabs/terreno/blob/master/example-backend/Dockerfile). It:

1. Installs workspace dependencies and compiles packages in dependency order.
2. Builds a Bun-compiled binary for production.
3. Runs as a non-root user and exposes `/health` via `@terreno/api-health`.

Three details consumers get wrong:

- **`PORT`** — Cloud Run and other platforms assign the listen port via `PORT`. Terreno reads `process.env.PORT` in `api/src/terrenoApp.ts` (default `9000` if unset).
- **Non-root** — Do not run the container as root in production.
- **Compile order** — Workspace packages (`@terreno/api`, `@terreno/jobs`, `@terreno/test`, etc.) must compile before the example backend bundles. Compile `@terreno/jobs` before `@terreno/admin-backend` — admin-backend imports jobs. The image `exports` point at `dist/`, so skipping a workspace compile fails `bun build --compile` with an unresolved `@terreno/*` import.

CI builds the image on every PR that touches backend paths (`.github/workflows/example-backend-docker.yml`).
