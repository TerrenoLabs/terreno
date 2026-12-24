# Rate limiting

`TerrenoApp` turns on HTTP rate limiting by default (Terreno 58 and later). Omitting `rateLimit` mounts the limiter with the memory store and the default limits. The framework does **not** read `RATE_LIMIT_ENABLED`.

The limiter runs before body parsing: `TerrenoApp` mounts it ahead of the JSON and urlencoded parsers, so a request with an oversized or malformed body still counts against the limit, and a `rateLimit.skip` function sees `req.body` as `undefined`. Skip on `req.path`, `req.method` or headers instead.

## Default (memory)

```typescript
new TerrenoApp({userModel: User});
```

That is the same as `rateLimit: {}` or `rateLimit: {store: "memory"}`: auth 20 / 15 min, api 600 / 15 min, one bucket per Node process.

## Cloud Run

Cloud Run sits behind one Google Front End hop, and the limiter trusts it by default: when `K_SERVICE` (Cloud Run) or `VERCEL` is set and `trustProxy` is unset, Express `trust proxy` is `1`. Without it, every unauthenticated request would share the front end's address and all users would share one auth bucket. Set `trustProxy` yourself to override, including `false` to turn it off, or when more proxies sit in front:

```typescript
new TerrenoApp({
  userModel: User,
  rateLimit: {trustProxy: 1},
});
```

The limiter sets Express `trust proxy` from `rateLimit.trustProxy` when it mounts. Set it there, not with `app.set("trust proxy", …)` before `build()`.

## Turn it off

Pass `false`:

```typescript
new TerrenoApp({
  userModel: User,
  rateLimit: false,
});
```

Apps that want an env toggle own it:

```typescript
new TerrenoApp({
  userModel: User,
  rateLimit: process.env.RATE_LIMIT_DISABLED === "true" ? false : {trustProxy: 1},
});
```

## Tests

Each `build()` creates a fresh memory store, so most suites never reach a limit. A suite that logs in more than 20 times or sends more than 600 requests against one app instance should pass `rateLimit: false` in its shared app helper, or raise `limits`.

## Stores in production

The memory store is per process, so with several instances each keeps its own counts. In production with `rateLimit.store` unset, `secureDefaults: "warn"` keeps the memory store and logs `rate-limit-memory-store` once; `secureDefaults: "enforce"` uses the Mongo store. An explicit `store` is used as given, with no warning. Under `enforce` every limited request writes to the `rateLimitHits` collection.

`WebhooksApp` has the same issue: in production with `idempotency.store` unset it logs one warning at `register()` in both modes. Set `idempotency: {store: "mongo"}`.

## Redis on Cloud Run

1. Add a Valkey or Redis instance (Memorystore or equivalent).
2. Set `VALKEY_URL` (preferred) or `REDIS_URL` on the Cloud Run service.
3. Pass `store: "redis"`:

```typescript
new TerrenoApp({
  userModel: User,
  rateLimit: {store: "redis", trustProxy: 1},
});
```

4. Install `ioredis` in the app that runs `@terreno/api` if it is not already a dependency.
5. Missing `VALKEY_URL` / `REDIS_URL` fails **startup** when `store: "redis"` (clear `APIError`).

## Stores

| `store` | When to use | Config |
| --- | --- | --- |
| `memory` (default) | Single process | none |
| `redis` | Shared bucket across replicas | `VALKEY_URL` then `REDIS_URL` |
| `mongo` | Shared bucket without Redis | Open mongoose connection; collection `rateLimitHits` with TTL on `expiresAt` |

## Mongo

Pass `{store: "mongo"}`. Hits live in `rateLimitHits` on the same mongoose connection as the app. A TTL index on `expiresAt` expires windows. This collection is not a `modelRouter` resource. A request that arrives before the connection opens waits for it, up to 10 seconds, as mongoose buffers model commands. If the connection is still closed, the request gets `503`.

Unauthenticated keys use `req.ip`. Express `trust proxy` defaults to **off** so a client cannot rotate `X-Forwarded-For` to bypass the auth bucket, except on Cloud Run and Vercel (`K_SERVICE` or `VERCEL` set), where it defaults to `1` (see [Cloud Run](#cloud-run)). With it on, `req.protocol`, `req.secure` and `req.hostname` also follow `X-Forwarded-Proto` and `X-Forwarded-Host`. With it off, the first request that carries `X-Forwarded-For` logs one error naming `rateLimit.trustProxy`. Extra proxies: hop count or a subnet list. `trustProxy: false` is the same as the default.

## Limit one route

Use `createRouteRateLimitMiddleware` for a stricter limit on one expensive route. It works with or without the global limiter.

```typescript
import {createRouteRateLimitMiddleware} from "@terreno/api";

const uploadLimit = createRouteRateLimitMiddleware({
  name: "uploads",
  max: 1,
  windowMs: 60_000,
  store: "mongo",
});
```

`DocumentStorageApp` takes the same options as `uploadRateLimit`. The example backend allows one upload per IP per minute and sets `trust proxy` to `1` on Cloud Run so the key is the real client IP.

## Auth vs API buckets

| Path | Bucket |
| --- | --- |
| `POST /auth/login`, `/auth/signup`, `/auth/refresh_token` | auth (20 / 15 min) |
| `POST /auth/forgotPassword`, `/auth/resetPassword`, `/resetPassword` | auth |
| `POST /auth/sendVerification`, `/auth/verifyEmail` | auth |
| `GET /auth/github`, `/auth/github/callback` | auth |
| `{betterAuthBasePath}/sign-in/*`, `sign-up/*`, `forget-password`, `request-password-reset`, `reset-password`, `send-verification-email`, `verify-email`, `callback/*`, `oauth-handoff/*`, `one-time-token/*` | auth |
| Trailing slash on those paths (`/auth/login/`) | same bucket as the unsuffixed path |
| `GET`/`PATCH /auth/me` | api (600 / 15 min) |
| modelRouter, admin, AI HTTP, `POST /mcp`, `POST /sync/mutate` | api |
| `GET /health`, `/healthz` | skip |
| OpenAPI and Swagger, including denied requests | api |

`rateLimit.skip` adds extra skips. Health checks always skip. OpenAPI and Swagger use the API bucket. Paths use Express `req.path` (not the raw request-target), without a trailing slash. Classification also resolves `.` and `..` segments, including `%2e` forms, the way Better Auth's router does: a request is charged to the auth bucket when either the path as sent or its resolved form is a credential route (so `/api/auth/%2e/sign-in/email` counts as sign-in), and a path that contains dot segments never gets the health check exemption.

JWT login/signup/refresh and password-reset paths skip access-token verification so a stale `Authorization` header cannot block credential exchange. Other routes still 401 on an expired JWT. Path matching uses Express `req.path` and ignores trailing slashes and letter case.

Auth-bucket keys are always the client IP, even if a Better Auth session already set `req.user`. API traffic still keys by user when authenticated.

When `BetterAuthApp` is registered, TerrenoApp copies its `config.basePath` into the limiter unless you set `rateLimit.betterAuthBasePath`.
