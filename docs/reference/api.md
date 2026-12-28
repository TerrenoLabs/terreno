# @terreno/api

REST API framework built on Express and Mongoose. Provides modelRouter (CRUD endpoints), JWT auth, permissions, and OpenAPI generation.

## Table of Contents

- [Server Setup](#server-setup)
- [MCP tools](#mcp-tools)
- [Authentication](#authentication)
- [Model Schema Conventions](#model-schema-conventions)
- [Mongoose Plugins](#mongoose-plugins)
- [Organizations](#organizations)
- [Request Validation](#request-validation)
- [Middleware](#middleware)
- [Logging & Tracing](#logging--tracing)
- [Extensibility](#extensibility)
- [Consent forms (ConsentApp)](#consent-forms-consentapp)
- [In-app notifications](#in-app-notifications)
- [Webhooks & Notifications](#webhooks--notifications)
- [HTTP Client](#http-client)
- [Utilities](#utilities)
- [Script Helpers](#script-helpers)
- [Migrations](#migrations)

## Key exports

- `TerrenoApp`, `modelRouter`, `Permissions`, `OwnerQueryFilter`
- User typing: `TerrenoRegister`, `RegisteredUser`, `TerrenoUserModel`, `PassportUserModel` (and the `@terreno/api/expressUser` entry)
- Organizations: `Organization`, `Membership`, `OrgsApp`, `orgScopedPlugin`,
  `orgContextMiddleware`, `getOrgContext`, `OrgQueryFilter`,
  `Permissions.IsOrganizationMember`, `organizationSlugFromName`
- `AuditApp`, `createAuditEventModel`, `persistRbacAuditToAuditEvent`
- `registerMCPTool`, `getMCPRegistry`
- MCP OAuth grants: `McpOAuthGrant`, `McpOAuthGrantAccess`, `McpOAuthGrantPreset`, `McpOAuthGrantSource`, `MCP_OAUTH_GRANT_PRESETS`, `canUseMcpTool`, `mcpToolGrants`, `mcpToolScope`
- `APIError`, `logger`, `asyncHandler`, `authenticateMiddleware`
- Mongo diagnosis: `describeMongoConnectionFailure({uri, error})` returns `{kind: "standalone" | "wrongSetName" | "unreachable" | "unknown", message}` (probes the server, never throws, masks `user:pass@`); `checkMongoDeployment()` returns `{isReplicaSet, setName?}` for the current mongoose connection. `TerrenoApp.start()` logs one `error` when `SyncApp` or `RealtimeApp` is registered on a standalone server (not when `skipListen` is true) and keeps starting.
- Logging: `logger`, `createScopedLogger`, `createFeatureFlaggedLogger`, `setupLogging`, `formatLogContextSuffix`
- Error tracking: `initErrorTracking`, `redactSensitiveEvent`, also on `@terreno/api/sentry` (see [Track errors with Sentry or GlitchTip](../how-to/error-tracking.md))
- Correlation: `runWithRequestContext`, `getCurrentLogContext`, `requestContextMiddleware`, `REQUEST_CONTEXT_ATTRIBUTE_NAMES`
- `createOpenApiBuilder`
- Seeds: `runSeeds`, `runSeedCli`, `seedBetterAuthUser`
- Migrations: `assertMigrationsAllowed`, `runMigrations`, `runDownMigrations`, `checkMigrationFiles`, `resolveMigrationDir`, `exerciseReversibleMigrations`, `MIGRATIONS_COLLECTION` (`terreno-migrate` bin)
- `githubUserPlugin`, `setupGitHubAuth`, `addGitHubAuthRoutes`
- `AuthToken`, `AUTH_TOKEN_TTL` (hashed single-use password-reset / email-verification tokens)
- Mongoose plugins: `findExactlyOne`, `findOneOrNone`, `upsertPlugin`, `DateOnly`, `emailVerificationPlugin`
- Validation: `configureOpenApiValidator`, `validateRequestBody`, `validateQueryParams`, `createValidator`
- Middleware: `openApiEtagMiddleware`, `sentryAppVersionMiddleware`
- Extensibility: `TerrenoPlugin` interface
- Notifiers: `sendToSlack`, `formatSlackUserMention`, `lookupSlackUserIdByEmail`, `createSlackPrivateChannel`, `inviteSlackUsersToChannel`, `postSlackMessage`, `findSlackChannelByName`, `sendToGoogleChat`, `sendToZoom`
- HTTP client: `createAuthenticatedClient`, `withApiErrorHandling`, `normalizeApiError`, `markRetryUnsafe`

## Registering your user type

`@terreno/api` types `user` in modelRouter actions, `queryFilter`, permission functions, and the lifecycle hooks as `RegisteredUser`. Without registration that is the framework `User`. Register your own type once and every callback sees it, with no cast:

```typescript
// types/terreno.d.ts
import type {UserDocument} from "../models/user";

declare module "@terreno/api" {
  interface TerrenoRegister {
    user: UserDocument;
  }
}
```

To type `req.user` in plain Express handlers too, import the opt-in entry once for its side effect:

```typescript
import type {} from "@terreno/api/expressUser";
```

It extends `Express.User` with `RegisteredUser`, so it agrees with `@types/passport` whether or not that is installed. It is opt-in so it cannot collide with an app's own `Express.Request.user` declaration.

| Export | Meaning |
| --- | --- |
| `TerrenoRegister` | Empty interface an app augments. The only key read is `user`. |
| `RegisteredUser` | `TerrenoRegister["user"]` when registered, otherwise `User`. |
| `TerrenoUserModel` | Any Mongoose model whose document has `_id`, `admin`, and optional `email`. Every `userModel` option takes it (`TerrenoApp`, `BetterAuthApp`, `createAccess`, `rbacRouter`, `AccountSecurityApp`, `RealtimeApp`, `CommsApp`). |
| `PassportUserModel` | `TerrenoUserModel` plus the `passport-local-mongoose` methods. Only the legacy Passport helpers need it (`setupAuth`, `addAuthRoutes`, `setupGitHubAuth`, `addGitHubAuthRoutes`). |

Callback signatures that use `RegisteredUser`:

```typescript
handler: async ({user}: ActionContext<T, B, Q>) => unknown        // user?: RegisteredUser
queryFilter: (user?: RegisteredUser, query?: Record<string, unknown>) => Record<string, unknown> | null
permission: (method: RESTMethod, user?: PermissionUser, obj?: T) => boolean // PermissionUser: admin, id, isAnonymous
```

Built-in permissions take the structural `PermissionUser`, so the registered user passes through unchanged.

## Deprecated exports

| Export | Replacement | Removed |
| --- | --- | --- |
| `UserModel` (type) | `PassportUserModel` or `TerrenoUserModel` | 59.0.0, or three minors after deprecation, whichever is later |
| `createRouterWithAuth` | `createRouter` with `authenticateMiddleware()`, or `modelRouter` actions | same |
| `setupEnvironment` | `TerrenoApp`, which validates its own environment | same |
| `gooseRestRouter` | `modelRouter` | same |
| `GooseRESTOptions` | `ModelRouterOptions` | same |
| Omitting `legacyAuth` | Set `legacyAuth: true` or `false` | Default becomes `false` in 60.0.0 |

All stay exported and behave as before until removal.

## `@terreno/api/testing`

`@terreno/api/testing` imports `@terreno/test`, which is an optional peer dependency of `@terreno/api`. An app that imports the testing entry installs it: `bun add -d @terreno/test`. Test files no longer ship in the `@terreno/api` tarball.

## Server Setup

### Registration and schema access

Set these options when constructing `TerrenoApp`. They apply before any routes mount.

```ts
const app = new TerrenoApp({
  userModel: User,
  signupEnabled: false,
  openApiAccess: "admin",
  mcpRequireAuth: true,
});
```

`signupEnabled: false` blocks new accounts through Better Auth, Passport signup and
legacy GitHub login. Existing users can still sign in. Use `true` to open registration.
An existing Better Auth `signUp.isOpen` callback still decides at request time.
When the callback is present or Better Auth registration is closed, the parallel
legacy signup route stays off. Omit the flag to use provider configuration.
Without overrides, registration is closed in every environment.

Public registration starts with no RBAC roles or organization IDs, overriding schema
defaults. Set `authOptions.profileWritableFields` to limit which other fields legacy signup accepts.
Assign roles explicitly after approval. Review custom hooks, permission sources and
routes with `IsAuthenticated`, which grant access independently of stored roles.

| `openApiAccess` | Who can fetch the full schema |
| --- | --- |
| `"admin"` | Signed-in admins. |
| `"authenticated"` (default) | Any signed-in, non-anonymous user, including a new signup. |
| Permission array | Signed-in users who pass every `read` check. An empty array denies access. |
| `"public"` | Anyone, including anonymous callers. |
| `"disabled"` | No schema routes are mounted. |

For an RBAC check, use `openApiAccess: [async (_method, user) => Boolean(user && (await access.can({user, permissions: {admin: ["access"]}})).allowed)]`.
The same policy protects JSON, YAML, component and validation endpoints, and
Swagger when `ENABLE_SWAGGER=true`. Protected routes return 401 without authentication
and 403 for insufficient permissions. A successful check grants the entire document.

Build a Terreno API with `TerrenoApp`.

### Removed: modelRouter `realtime`

Terreno 58 removed `modelRouter({ realtime })` and the legacy RTK `sync` websocket event. Passing `realtime` is now a TypeScript error. Use `sync` with [`@terreno/syncdb`](syncdb.md). See [Upgrade from RTK to SyncDB](../how-to/migrate-rtk-to-syncdb.md).

Also removed: `RealtimeConfig`, `RealtimeEvent`, `DocumentSubscription`, `QuerySubscription`, the realtime registry (`registerRealtime`, `getRealtimeRegistry`, `findRegistryEntryByCollection`, `findRegistryEntryByRoutePath`, `updateRealtimeRegistryOptions`, `clearRealtimeRegistry`, `RealtimeRegistryEntry`), the query-subscription store (`addQuerySubscription`, `removeQuerySubscription`, `removeAllSocketQueries`, `getQuerySubscriptionsForCollection`, `computeQueryId`, `clearQueryStore`), and `MAX_MODEL_SUBSCRIPTIONS` / `MAX_DOCUMENT_SUBSCRIPTIONS` / `MAX_QUERY_SUBSCRIPTIONS`. The server no longer handles `subscribe:model`, `subscribe:document`, or `subscribe:query`.

`RealtimeApp` stays. It hosts Socket.io, socket auth, change streams, and `sync:delta`.
Before it sends a `sync:delta` to a socket, it runs the router's `read` permissions (or RBAC
read access) against the change's post-image hydrated as a model document, as REST does. So a
virtual owner field works: `GptHistory`'s `ownerId` alias of `userId` passes `Permissions.IsOwner`.

Keep `admin.realtime` when you want admin `admin:model.changed` events.

### TerrenoApp

Fluent API with a register pattern. This is a complete `backend/src/server.ts` for an app made
by `create-terreno-app`: `TerrenoApp` takes the options, and each `.register(...)` adds a
`modelRouter` result or a `TerrenoPlugin`.

``````typescript title="backend/src/server.ts"
import {BetterAuthApp, logger, TerrenoApp} from "@terreno/api";
import type express from "express";
import {userRouter} from "./api/users";
import {User} from "./models/user";
import {buildBetterAuthConfig, getWebOrigins} from "./utils/betterAuthConfig";
import {connectToMongoDB} from "./utils/database";

const isDeployed = process.env.NODE_ENV === "production";

export const start = async (skipListen = false): Promise<express.Application> => {
  await connectToMongoDB();

  const app = new TerrenoApp({
    corsOrigin: getWebOrigins(),
    legacyAuth: false,
    rateLimit: isDeployed ? {trustProxy: 1} : false,
    skipListen,
    userModel: User,
  });

  const betterAuthConfig = buildBetterAuthConfig();
  if (betterAuthConfig) {
    app.register(new BetterAuthApp({config: betterAuthConfig, userModel: User}));
  }

  return app.register(userRouter).start();
};

start().catch((error) => {
  logger.error(`Fatal error starting server: ${error}`);
});
``````

The server `create-terreno-app` generates also registers `AuditApp`, `AccountSecurityApp`,
`HealthApp`, `AdminApp`, `SyncApp`, and `RealtimeApp`.

**Methods:**
- `register(registration)` — Register `ModelRouterRegistration` or `TerrenoPlugin`
- `addMiddleware(fn)` — Add Express middleware
- `build()` — Build Express app without listening
`start()` — Build and start server. Pass `httpServer` to attach to an already-listening `http.Server` instead of binding a new port (Cloud Run: bind `PORT` before MongoDB connect).

`migrations.runOnStart` defaults to **false**. When `true`, `start()` binds listen first, then runs `ensureSyncIndexes`, then wet `up`. Production still requires `ALLOW_MIGRATIONS=true` (boot counts as `--force`). Omitted `migrations` never reads `terreno_migrations`.

```typescript
new TerrenoApp({
  userModel: User,
  migrations: {dir: "./migrations", runOnStart: true},
});
```

### `legacyAuth`

```typescript
new TerrenoApp({userModel: User, legacyAuth: false}).register(new BetterAuthApp({config, userModel: User}));
```

`legacyAuth` is a boolean. `true` mounts Passport, the JWT strategies, and the legacy auth routes. `false` mounts none of them: the user model needs no Passport plugin, `TOKEN_SECRET` and `REFRESH_TOKEN_SECRET` are not read, `githubAuth` throws at `build()`, and sockets and `POST /mcp` refuse legacy JWTs. Omitted means `true` and logs one warning; the default becomes `false` in Terreno 60. Route table and details: [authentication](../explanation/authentication.md#turning-legacy-auth-off-legacyauth-false).

### Secure defaults

```typescript
new TerrenoApp({
  userModel: User,
  secureDefaults: "enforce",
  bodyParser: {jsonLimit: "1mb", routeJsonLimits: {"/uploads": "10mb"}, rawBodyPaths: ["/stripe"]},
  securityHeaders: {frameOptions: "DENY"},
  authOptions: {profileWritableFields: ["name", "phone"]},
});
```

| Option | Default | Meaning |
|--------|---------|---------|
| `secureDefaults` | `TERRENO_SECURE_DEFAULTS`, else `"warn"` | `"warn"` logs `[secure-defaults] <code>` once per code and key. `"enforce"` applies the strict default or throws at `build()`. The option wins over the variable; an unknown variable value throws. Becomes `"enforce"` in Terreno 59. Table of codes: [secure defaults](../explanation/secure-defaults.md) |
| `bodyParser.jsonLimit` | `50mb` in `warn`, `1mb` in `enforce` | JSON body limit. Over the limit is 413 |
| `bodyParser.routeJsonLimits` | none | Limit per path prefix; the longest matching prefix wins over `jsonLimit` |
| `bodyParser.rawBodyPaths` | none | Paths that keep `req.rawBody`. `WebhooksApp` routes always keep it. In `enforce`, `req.rawBody` is `undefined` elsewhere |
| `securityHeaders` | on | `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: SAMEORIGIN`, and `Strict-Transport-Security` in production. `false` turns them all off; `{frameOptions, referrerPolicy, hsts, contentTypeOptions}` tunes each. `X-Powered-By` is never sent |
| `authOptions.profileWritableFields` | all fields, with a warning | User fields `PATCH /auth/me` may write. Unset, `warn` keeps today's behaviour and warns once per field outside `name` and `email`; `enforce` applies `name` and `email` |
| `authOptions.signupWritableFields` | `profileWritableFields` | User fields `POST /auth/signup` may write besides email and password |

In production `build()` also checks `TOKEN_SECRET`, `REFRESH_TOKEN_SECRET`, `SESSION_SECRET` and `BETTER_AUTH_SECRET` (`weak-secret`), `corsOrigin` (`cors-wildcard`) and an unset `rateLimit.store` (`rate-limit-memory-store`). The secret value never appears in a log or error.

#### Populate rule

`populatePaths` entries are checked at `build()`. An entry with no `fields`, or with only `-` blocklist fields, returns the whole referenced document and skips that model's permissions. It reports `populate-without-fields` (a warning in `warn`, a throw in `enforce`). Give each entry a `fields` allowlist, for example `{path: "owner", fields: ["name"]}`.

### HTTP rate limiting

On by default. Omitted, `undefined`, or `{}` mounts the limiter with the memory store and the defaults below. `rateLimit: false` turns it off. Cloud Run and Vercel get `trustProxy: 1` by default.

```typescript
new TerrenoApp({
  userModel: User,
  rateLimit: {trustProxy: 1}, // or `false` to turn the limiter off
});
```

| `rateLimit` | Result |
|-------------|--------|
| omitted / `undefined` | On: memory store, default limits |
| `{}` / `{store, limits, trustProxy, skip, betterAuthBasePath}` | On with those options |
| `false` | Off |

| Option | Default | Meaning |
|--------|---------|---------|
| `store` | `"memory"` | `"memory"` \| `"redis"` \| `"mongo"` |
| `limits.authMax` | 20 / 15 min | login, signup, refresh, OTP, GitHub OAuth, Better Auth sign-in / sign-up / password reset / OAuth callback / OAuth handoff |
| `betterAuthBasePath` | `BetterAuthApp` `config.basePath` or `/api/auth` | Prefix used to classify Better Auth credential routes |
| `limits.apiMax` | 600 / 15 min | modelRouter and other HTTP |
| `trustProxy` | `1` on Cloud Run and Vercel, else `false` | Express `trust proxy`. An explicit value, including `false`, wins. Unauthenticated key is `req.ip` |

The limiter runs before the JSON and urlencoded body parsers, so oversized or malformed bodies count against the limit and `rateLimit.skip` functions see no parsed `req.body`. When `trustProxy` is unset, Express `trust proxy` is `1` on Cloud Run (`K_SERVICE`) and Vercel (`VERCEL`); elsewhere an `X-Forwarded-For` header with trust proxy off logs one error naming `rateLimit.trustProxy`. In production an unset `store` reports `rate-limit-memory-store` (`enforce` uses `"mongo"`).

Skip: `GET /health`, `/healthz` (trailing slashes and letter case ignored). 429 is `APIError` `code: "rate-limit-exceeded"` with `Retry-After` and `RateLimit` / `RateLimit-Policy`. JWT login/signup/refresh ignore a stale access token. Operator guide: [Rate limiting](../how-to/rate-limiting.md).

#### Per-route limits

`createRouteRateLimitMiddleware({name, max, windowMs, store?, keyBy?})` returns Express middleware with its own fixed-window bucket, independent of `TerrenoApp` `rateLimit`. `keyBy` is `"ip"` (default, `req.ip`) or `"user"` (falls back to IP). `name` namespaces the bucket. Same stores and 429 shape as the global limiter. Set Express `trust proxy` behind a load balancer so `req.ip` is the client.

### MCP service tokens

Opt-in. Omitted or `enabled: false` leaves `/mcp/service-tokens` unmounted and ignores `mcp_` Bearer credentials on `/mcp`.

```typescript
new TerrenoApp({
  userModel: User,
  mcpServiceTokens: {
    enabled: true,
    publicMcpUrl: process.env.PUBLIC_API_URL,
  },
});
```

`mcpServiceTokens: true` is `{enabled: true}`. When enabled, TerrenoApp mounts the self-serve routes (passing its OpenAPI bundle) and sets `mcpServiceTokens` on MCP auth. Operator steps: [Connect an MCP client with a service token](../how-to/connect-mcp-service-token.md).

### Scoped MCP gateway

`mcpToolProvider(auth)` replaces the global registry with an authenticated request-specific catalog. App-hosted OAuth consent can restrict the requested scopes with `mcpOAuth.consent.scopesFor({userId, clientId})`. The callback is checked at display and approval. Approval must specify a nonempty subset. See the [gateway reference](mcp-gateway.md).

### MCP server name

```typescript
new TerrenoApp({
  userModel: User,
  mcpServer: {name: "notes", title: "Notes"}, // title optional
});
```

`mcpServer.name` and `mcpServer.title` are sent as `serverInfo` in the MCP `initialize` result. With `mcpOAuth` on, `title ?? name` is also served as RFC 9728 `resource_name` in the protected-resource metadata, so clients such as Claude.ai show it instead of a name guessed from the domain. Unset, `serverInfo.name` is `terreno-api-mcp` (`DEFAULT_MCP_SERVER_NAME`), there is no `title`, and the metadata has no `resource_name`. An empty `name` or `title` throws at boot.

### MCP request log and tool settings

Both are opt-in and off by default.

```typescript
new TerrenoApp({
  userModel: User,
  mcpRequestLog: {enabled: true, retentionDays: 30}, // `true` is {enabled: true, retentionDays: 30}
  mcpToolSettings: true,
  mcpRequireAuth: true, // default
});
```

- `mcpRequestLog` writes one `McpRequestLog` row per `tools/call`: `toolName`, `userId`, `credential`, `serviceTokenId` or `oauthClientId` + `oauthFamilyId`, `durationMs`, `outcome` (`ok`, `tool_error`, `exception`), `errorName` (the error class only), and `expiresAt` (TTL index). Tool arguments, results, and error messages are never stored. Writes are fire-and-forget: a failed write is logged at debug level and never fails or delays the tool call. `retentionDays` must be positive; it applies to rows written after a change.
- `mcpRequireAuth` makes `/mcp` answer `401` to any request without a valid credential, including `initialize` and `tools/list`. With `mcpOAuth` active the 401 is the OAuth challenge; otherwise it is JSON `{title: "Authentication required"}` with no `WWW-Authenticate` header. Set `false` to allow anonymous requests when OAuth is inactive.
- `mcpToolSettings` upserts one `McpToolSetting` row per tool when `/mcp` mounts (`name`, `description`, `source`: `model` or `custom`, `registered`, `lastRegisteredAt`). `enabled` is set to `true` only on insert, so a restart never undoes an admin's switch. Tools no longer registered get `registered: false`; rows are never deleted. Each `/mcp` request leaves out tools with `enabled: false`, so they are missing from `tools/list` and `tools/call` answers with an unknown-tool error. A tool without a row is served. `McpToolSetting.disabledNames()` caches the disabled set per process for 5 seconds; any write through the model clears it, so other instances see a switch within 5 seconds. A failed read reuses the last known set, or fails the request when there is none.
- `MCPAuthResult` carries `serviceTokenId`, `oauthClientId`, and `oauthFamilyId` (identifiers, never secrets) for these rows.

Admin screens for both, plus service tokens and OAuth clients and connections: [Manage MCP from the admin panel](../how-to/manage-mcp-in-admin.md).

### Audit log (`AuditApp`)

Opt-in append-only log. Register the plugin; importing `@terreno/api` does **not** compile `AuditEvent` onto the default mongoose connection. The compiled Mongoose name is `TerrenoAuditEvent` on collection `auditevents`. Admin UI and RBAC keep `AuditEvent` / `adminAuditEvent`.

```typescript
import {
  AuditApp,
  persistRbacAuditToAuditEvent,
  TerrenoApp,
  modelRouter,
} from "@terreno/api";

new TerrenoApp({userModel: User})
  .register(new AuditApp()) // optional {retentionDays: 90}
  .register(
    modelRouter("/todos", Todo, {
      audit: true, // or {redact: ["ssn"]}
      permissions: {/* ... */},
    })
  )
  .start();
```

| Surface | How it writes |
| --- | --- |
| `modelRouter` | `audit: true` or `{redact?: string[]}` after successful HTTP create/update/delete and array push/update/remove |
| `AdminApp` | Auto when `AuditApp` is registered (`source: "admin"`). `onAdminAudit` is extra |
| RBAC | `createAccess({auditSink: persistRbacAuditToAuditEvent})` (`source: "rbac"`) |
| `AccountSecurityApp` | Each recovery action that changes something (`source: "security"`). See [Account security](account-security.md) |

HTTP is list+read only: `GET /audit-events` with `Permissions.IsAdmin`. Empty create/update/delete permission arrays mean POST/PATCH/DELETE return **405**, including `/admin/audit-events` (`admin.adminPermissions`). Non-admin list is also **405** (`permissionMiddleware`). There is no `isDeletedPlugin`; rows are not soft-deleted.

`createAuditEventModel(connection, {retentionDays?})` is the factory for tests and scripts. Never audit `AuditEvent` itself. Diffs run on the request; persist is fire-and-forget (the HTTP handler does not await Mongo). Recorder failures (including serialization) log and leave the mutation 2xx. Secret field names (`password`, `hash`, `salt`, `token`, `secret`, `refreshToken`) are stripped at every object and array depth, including compound keys such as `tokenHash`. AdminApp diffs also omit `hiddenFields` and `excludeFields`.

When `GCP_TASKS_AUDIT_QUEUE`, `AUDIT_TASKS_URL`, `GCP_PROJECT`, `GCP_LOCATION`, and `AUDIT_TASKS_SECRET` are set, `AuditApp` enqueues the write with Cloud Tasks (`@google-cloud/tasks` optional install) instead of writing Mongo in-process, and mounts `POST /internal/audit-events` (header `X-Terreno-Audit-Secret`) so the worker persists. Pass `enqueue` yourself to use any other queue. Default retention is forever (no TTL index). `new AuditApp({retentionDays: n})` for `n > 0` replaces the plugin `{created: 1}` index with `{created: 1, expireAfterSeconds: n * 86400}`. Drop that index yourself if you later remove TTL. Operator steps: [Enable the framework audit log](../how-to/audit-log.md).

## Collection catalog

`modelRouter("/path", Model, options)` writes one catalog record per route path. MCP and sync surfaces read that record; TerrenoApp calls `replaceCollectionOptions` once when access control is injected. Test helpers `clearMCPRegistry` and `clearSyncRegistry` clear the entire catalog.

## modelRouter actions

Named GET/POST operations on a collection or document. Use these instead of `app.get` /
`app.post` / `router.get` / `router.post` for application APIs.

Action names are one path segment (`/<name>` or `/:id/<name>`): they start with a letter,
are at least two characters, and use letters, digits, `_`, and `-`. A name containing `/`
throws at boot; use kebab-case (`review-queue-next`) instead of nested paths.

See [modelRouter actions](../explanation/model-router-actions.md). Example:

```typescript
export const todoRouter = modelRouter("/todos", Todo, {
  collectionActions: {
    bulkComplete: {
      method: "POST",
      permissions: [Permissions.IsAuthenticated],
      body: z.object({ids: z.array(z.string()).min(1)}).strict(),
      handler: async ({body, user}) => {
        return {matched: 0, modified: 0};
      },
    },
  },
  instanceActions: {
    markComplete: {
      method: "POST",
      permissions: [Permissions.IsOwner],
      handler: async ({doc}) => {
        return doc;
      },
    },
  },
  permissions: { /* CRUD */ },
});
```

Do not add `endpoints: (router) => { router.get(...) }` when an action fits.
Action config supports `allowAnonymous: true` as a per-action override; it does not change authentication for CRUD or sibling actions.

| Option | Meaning |
| --- | --- |
| `method` | `"GET"` or `"POST"` |
| `permissions` | Required unless `access` is set. `[]` disables the action (405) |
| `access` | RBAC `{resource, action}` checked with the router's `accessControl` |
| `allowAnonymous` | Accept unauthenticated calls for this action only |
| `body` / `query` | Zod schemas; failures are 400 `Validation failed` with `meta.fields` |
| `response` | Zod schema for OpenAPI |
| `status` | Success status (default 200) |
| `summary` / `description` / `tag` | OpenAPI metadata |
| `mcp` | `{name, description?}` — also expose the action as an MCP tool named `name` |
| `unwrapResponse` | REST only. Send the return value as the body instead of `{data: …}`; `undefined` sends an empty body |

An action with `mcp` runs the same permission chain (including RBAC `access`) over `/mcp`. Its input is `{id, ...body}` for an instance POST, `{id, ...query}` for an instance GET, and the body or query alone for a collection action, so `body` / `query` must be a `z.object()`, and an instance action's schema cannot define `id`. A collection action's `id` field passes through to its body or query. The handler receives `req.isMCPRequest === true` and a `res` that throws if touched. See [modelRouter actions → MCP tools](../explanation/model-router-actions.md#mcp-tools).

## Account routes

Use `Permissions.IsSelfOrAdmin` on user detail reads and updates to compare the requested account ID with the signed-in user. It denies list and create requests. Keep directory access separate. `IsAuthenticated` alone allows any signed-in user to reach every record.

Account writes through REST, sync and MCP drop `admin`, `isAdmin`, roles, organization IDs, verification and token state, password hashes, salts and lockout fields even without RBAC. Bulk edits exclude protected fields even when listed explicitly. An authorized admin can still change the legacy admin flag on a single account. Use dedicated actions for password changes and identity linking. Restrict profile updates to the editable fields your app supports. For records owned by users, set `ownerId` on the server in `preCreate` and scope lists with `OwnerQueryFilter`.

## modelRouter write scope

Create and update check the document as it will be written, not only as it was loaded. REST,
MCP tools, and sync mutations all share this check. A non-admin caller gets `403` with title
`Write scope violation on {Model}` when:

- The router uses `Permissions.IsOwner` or `Permissions.IsOwnerOrReadOnly` on any method, and
  a create (after `preCreate`) sets `ownerId` to someone other than the caller. A create that
  leaves `ownerId` unset is still allowed.
- The router's `update` permissions use `IsOwner` or `IsOwnerOrReadOnly`, and the update would
  set `ownerId` to someone else or clear it.
- The router uses RBAC `access`, and the written document fails the role check or the router
  `access.scope` for that method. For example, with `scope: OwnerScope()`, a create or update
  must leave `ownerId` set to the caller. Entries in `access.also` other than `IsOwner` /
  `IsOwnerOrReadOnly` run only against the loaded document.

Admins pass `IsOwner`, so they can still reassign records. Admin-window sync writes skip this
check, as they skip the other modelRouter permissions.

## modelRouter list queries

When `permissions.list` contains `Permissions.IsOwner` and the router has no `queryFilter` and no `access`, the list is scoped to the caller: `{ownerId: user.id}` for a signed-in user, every row for an admin. `Permissions.IsOwner` refuses an anonymous caller before the filter runs. Sync snapshots and MCP list tools read the same scope. Registration logs one `info` line naming the model. Set `ownerScopedList: false` to keep every row visible, or pass your own `queryFilter`. A model with no `ownerId` path stays unscoped with a warning. A router whose `read`, `update` or `delete` is owner-gated but whose `list` has no owner permission, `queryFilter` or `access` logs a warning that list returns every owner's rows; its behaviour does not change. `Permissions.IsOwnerOrReadOnly` on `list` is read-for-everyone and is not scoped.

REST and MCP list filters accept scalar values on `queryFields` by default. To retain structured
filters when upgrading, enable only the operators each field needs. For example,
`?status[$in][0]=open&created[$gte]=2026-01-01` requires these router options.

```ts
queryFields: ["status", "created"],
queryOperators: {status: ["$in"], created: ["$gte"]},
```

The same checks apply inside `$and` and `$or`. The operators `$in`, `$nin`, and `$all`
take arrays of scalar values. Other enabled operators take a single scalar.
`$regex` accepts only escaped literal text, with optional `$options: "i"`.
Undeclared operators, nested operands and bare arrays return HTTP 400. Server-side
`queryFilter` can still construct trusted MongoDB conditions.

`limit` and `page` must be positive decimal integers. The router clamps `limit` to
`maxLimit` (default 500) and rejects offsets above 1,000,000. Use cursor pagination
for deeper scans. The response echoes the applied limit in `{data, limit, more, page, total}`.

### List totals

`total` costs a `countDocuments` over the whole filter. The router's `total` option and the
request's `totalMode` choose how much of that cost to pay:

| Mode | `total` in the response | Count run |
| --- | --- | --- |
| `"exact"` (default) | The exact count | None when the first page holds the whole result; otherwise `countDocuments(filter)` (beside the find on later pages) |
| `"capped"` | The count, or `totalCap` with `totalCapped: true` when the result is larger | The same free path; otherwise `countDocuments(filter, {limit: totalCap + 1})` |
| `"none"` | No `total` key | None |

- **Free path.** A request with no `page` (or `page=1`) whose find returns at most `limit`
  rows already holds the whole result, so `total` is that row count and no count runs.
- **Router options.** `total: "exact" | "capped" | "none"` (default `"exact"`) and
  `totalCap` (default `10000`).
- **Request parameter.** `?totalMode=exact|capped|none` can lower the router's mode, never
  raise it (`none` < `capped` < `exact`). Any other value is a 400 with
  `code: "invalid-total-mode"`. `totalMode` is never treated as a filter.
- `totalCapped` appears only when the cap was hit. `data`, `limit`, `more` and `page` do not
  change with the mode.

```typescript
modelRouter("/events", Event, {
  permissions: {list: [Permissions.IsAuthenticated] /* ... */},
  total: "capped",
  totalCap: 5000,
});
```

### Cursor pagination

`?pagination=cursor` (or any non-empty `after`) pages by position instead of by `page`, so a
long walk never pays for `skip`. See [Paginate large lists](../how-to/paginate-large-lists.md).

| Parameter or field | Meaning |
| --- | --- |
| `pagination=cursor` | Turns cursor mode on for the first page |
| `after=<cursor>` | Resumes strictly after the row the cursor names; also turns cursor mode on |
| `nextCursor` (response) | `string` when `more` is true, otherwise `null`; present only in cursor mode |
| `totalMode` | Cursor mode defaults to `none`; send `totalMode=exact` or `capped` to get `total` |

- **Sort.** One field: the request's `sort`, else the router's `sort`, else `_id` ascending.
  `_id` breaks ties in the same direction. The sort allowlist runs first, unchanged.
- **Cursor.** base64url JSON `{v: 1, id}`. It never holds a sort value: the server reads the
  anchor row under the request's own permissions, query filter and filter parameters, and pages
  after its current value. Inserts during a walk are safe; a row whose sort value changes can
  repeat or be skipped, and an anchor that no longer matches is `invalid-cursor`.
  Supported sort value types are string, number, boolean, Date, ObjectId, Decimal128, and null
  or missing.
- **Errors (400).** `cursor-with-page` (`page` with cursor mode); `cursor-sort-unsupported`
  (more than one sort field, or an anchor value that is an object or array);
  `invalid-cursor` (undecodable, unknown `v`, a non-string `id`, extra keys, `after` sent
  twice, or an anchor the caller's filter does not return).
- Requests without `pagination=cursor` or `after` are unchanged. `pagination` and `after` are
  reserved, so a model field with either name cannot be used as a filter.

A filter on a field missing from `queryFields` is rejected before query validation runs, so
it can never be stripped and silently ignored:

```json
{
  "status": 400,
  "code": "query-param-not-allowed",
  "title": "Query parameter not allowed",
  "detail": "title is not allowed as a query param. Add \"title\" to queryFields on the Todo modelRouter to filter on it. Allowed: completed, created, ownerId.",
  "source": {"parameter": "title"},
  "meta": {"queryParam": "title", "model": "Todo", "allowedQueryFields": ["completed", "created", "ownerId"]}
}
```

`@terreno/syncdb` raises this as `QueryFieldNotAllowedError` (see
[Query windows](syncdb.md#query-windows)).

`sort` is allowlisted the same way. A client sort (`?sort=-created name`, or the object form
`?sort[created]=-1`) may name only fields in `queryFields`, fields named in the router's own
`sort`, and fields in `sortFields`. Any other field, or a repeated `sort` parameter, returns 400
before the query runs:

```json
{
  "status": 400,
  "code": "sort-field-not-allowed",
  "title": "Sort field not allowed",
  "source": {"parameter": "sort"},
  "meta": {"sortField": "priority", "model": "Todo", "allowedSortFields": ["completed", "created", "ownerId"]}
}
```

Use `sortFields` for columns clients may order by but not filter on:

```typescript
modelRouter("/todos", Todo, {
  queryFields: ["completed", "ownerId"],
  sort: "-created",
  sortFields: ["title", "priority"],
});
```

Sort order reveals a field's values (one compound sort exposes a hidden boolean), so keep
fields hidden from some readers (RBAC field views, `responseHandler` stripping) out of
`queryFields` and `sortFields`. `AdminApp` passes each model's `sortableFields` as `sortFields`.

## modelRouter array operations

When a model has at least one array field, `modelRouter` provides subroutes for adding,
updating, and removing array items:

| Method | Path | Operation |
| --- | --- | --- |
| `POST` | `/:id/:field` | Append an item |
| `PATCH` | `/:id/:field/:itemId` | Replace or merge an item |
| `DELETE` | `/:id/:field/:itemId` | Remove an item |

Each operation runs like a `PATCH` that replaces the whole field. The transform, `preUpdate`,
and RBAC write checks see `{[field]: newArray}`, and only the body they return is saved. A
`PATCH` of a subdocument merges into a plain-data copy of the item, so a hook (or admin
`readonlyFields`) that drops the field leaves the stored item unchanged. It deliberately does not
use `Subdocument.$clone()`: that clone has no parent, and assigning a nested document array to it
causes Mongoose setters to fail.

`:id` must be an ObjectId. Any other id leaves this router so a later route on the same
prefix can handle it. `POST /ai/observability/evaluators` is not an array push on a model
mounted at `/ai`.

The `field` path must resolve to an array on the document. Requests for scalar, object,
or unknown fields run the normal update transform and `preUpdate` hook first so consumer
authorization remains authoritative, then return `400` with code
`array-operation-field-not-array` if the hook allows the request.

## modelRouter bulk writes

Opt a router into `POST /<route>/bulk` with `bulk`. It runs many create, update, and delete
operations in one request. Each one goes through the same functions as `POST /`,
`PATCH /:id`, and `DELETE /:id`, so it gets the router's permissions (405, 404, 403 in the
same order), transformer, `preCreate` / `preUpdate` / `preDelete`, body validation, RBAC
write guards, Mongoose validation, population, soft delete, post hooks, audit, and
`responseHandler`.

```typescript
modelRouter("/todos", Todo, {
  bulk: true, // or {maxItems: 50, methods: ["update", "delete"]}
  permissions: {...},
});
```

`bulk: true` allows all three methods and at most 100 operations per request. A router
cannot also define a collection action named `bulk` (registration throws).

Request:

```jsonc
{
  "atomic": true, // optional, default true
  "operations": [
    {"method": "create", "body": {"title": "Buy milk"}},
    {"method": "update", "id": "<id>", "body": {"completed": true, "_updatedAt": "<iso>"}},
    {"method": "delete", "id": "<id>"}
  ]
}
```

A malformed envelope (missing or empty `operations`, more than `maxItems`, an unknown or
disallowed `method`, update/delete without `id`, create/update without an object `body`, a
non-boolean `atomic`) is a 400 `bulk-invalid-request` and nothing is written.

Response (200, one entry per operation in input order):

```jsonc
{"data": [
  {"index": 0, "method": "create", "id": "<new id>", "status": 201, "data": {...}},
  {"index": 1, "method": "update", "id": "<id>", "status": 200, "data": {...}},
  {"index": 2, "method": "delete", "id": "<id>", "status": 204}
]}
```

`data` is what `responseHandler` returns for that document. A failed entry carries
`error`: exactly the body the single route would have sent (for a `_updatedAt` conflict,
the `PATCH` 409 body with the server's current document).

### Atomic mode (default)

All operations run inside one MongoDB transaction. Writes made inside `pre*` hooks join it
too, through Mongoose's `transactionAsyncLocalStorage`, which `bulk` turns on for the
model's Mongoose instance. That setting is app-wide: any `connection.transaction()` the app
runs elsewhere also joins its Mongoose operations to that transaction. Operations outside a
transaction are unaffected.

- If any operation fails, the transaction aborts and nothing is written. The response is
  that operation's status and error body with `meta.index` set to its position. No other
  operation's data is returned.
- After the commit, `postCreate` / `postUpdate` / `postDelete`, audit events, and
  `responseHandler` run for each operation in order. A post hook or `responseHandler` that
  throws turns its entry into the single route's error (for example 400
  `post-create-hook-error`); the writes stay committed and later entries still run.
- There is no automatic retry, because a retry would run `pre*` hooks twice. A write
  conflict with another request returns 409 `bulk-transaction-conflict`; nothing was
  written, so the client can retry.
- If the database does not confirm the commit, Terreno retries the commit once (no hooks
  run again). If the outcome is still unknown it returns 500 `bulk-commit-unknown`: the
  writes may or may not have landed, so read the documents before retrying.
- A `pre*` hook that starts work without awaiting it (`void sendEmail()`) hands that work the
  transaction's session, which ends with the request. Await it, or move it to a `post*`
  hook, which runs after the commit outside the transaction.
- Atomic mode needs a replica set. On a standalone MongoDB it returns 400
  `bulk-atomic-unsupported` before running any hook. Send `"atomic": false` instead.
- MongoDB aborts transactions that run longer than 60 seconds by default, so keep `pre*`
  hooks fast inside bulk requests.

### Partial mode (`"atomic": false`)

Operations run in order, each committed on its own. A failure is recorded in its entry and
the batch continues. The response is always 200; read each entry's `status`.

### Notes

- Hooks receive a per-item request: `req.body` is that operation's body and `req.params.id`
  its id. Everything else (`req.user`, headers) is the real request. Nested objects such as
  `req.user` are shared across items, so a hook that mutates them affects later items.
- A request costs one rate-limit token however many operations it carries; `maxItems` is
  the bound.
- On synced collections the route works, but its generated SDK hook is a plain request that
  bypasses the local store. Local-first clients should keep writing through the sync outbox.
- OpenAPI documents the route as `{tag}_bulk` (for example `todos_bulk`), so
  `terreno-syncdb-codegen --api-out` emits a hook for it.

## MCP tools

Opt a model into Model Context Protocol tools with `mcp` on `modelRouter`. `TerrenoApp` mounts `POST /mcp` when any model has `mcp` or a custom tool is registered.

```typescript
const todoRouter = modelRouter("/todos", Todo, {
  mcp: {
    excludeFields: ["ownerId"],
    methods: ["list", "read", "create", "update", "delete"],
  },
  permissions: { /* same as REST */ },
});
```

Named operations become tools with `mcp: {name}` on a `collectionActions` / `instanceActions` entry (see [modelRouter actions](#modelrouter-actions)). Cross-model tools use `registerMCPTool({name, description, zodSchema, handler, access?, scope?})` (see the example backend's `users_todo_statuses`). `access` is `"read"` or `"write"` (default `"write"`), and `scope` makes an OAuth token need exactly that scope; both apply only under [MCP OAuth grants](#mcp-oauth-grants). `MCPConfig.scopes` (`Partial<Record<MCPMethod, string>>`, for example `{delete: "todos:admin"}`) and an action's `mcp.scope` set the same per-tool scope. How-to: [Expose MCP tools](../how-to/expose-mcp-tools.md). In-process Vercel AI SDK wrappers: `getMCPTools` from `@terreno/ai`.

Create, update, and delete tools share REST permission, hook, and persistence semantics: they call the same `executeCreate` / `executeUpdate` / `executeDelete` pipeline. MCP error results use `APIError.title` (for example `Create not allowed`, `preCreate hook error`). User-role stripping for RBAC User writes happens in the executor after hooks; MCP supplies the registry `modelName` for that check. List and read stay MCP handlers. `excludeFields` and `mcpResponseHandler` still apply after the executor returns. Invalid ids on instance writes 404 only when the document `_id` cannot be cast, not when a populate ref fails.

### MCP service token model

`McpServiceToken` stores the hashed credential records used by the optional MCP service-token feature. `_id` is a String (UUID for new rows; ObjectId hex for rows migrated from 57.x). The schema uses `isDeletedPlugin` and `syncPlugin`, so with `mcpServiceTokens` enabled the collection is synced read-only to its owner.

```typescript
import {McpServiceToken} from "@terreno/api";

const {mcpServiceToken, token} = await McpServiceToken.issueFor(
  {_id: user._id},
  {name: "Perplexity"}
);
// Store or show `token` once. Only its SHA-256 hash is persisted.
```

The token begins with `mcp_` followed by 32 random bytes encoded as hex. `issueFor` records the user's `tokenEpoch` (pass it on the user argument; default 0). `/mcp` refuses a token whose recorded epoch differs from the user's current `tokenEpoch` and sets its `revokedAt`, so a password reset, Better Auth password change, or session revocation ends every key minted before it. A row stored without `tokenEpoch` counts as epoch 0. `revokeOutdatedForUser(user)` revokes the user's keys from earlier epochs; the list and create routes call it so the list shows them as revoked. `verify(token)` returns `null` for unknown, expired, or revoked tokens. `revokeForUser(user, tokenId)` records `revokedAt`, and `countActiveForUser(userId)` excludes expired or revoked records. A delete never removes or tombstones the row: document `deleteOne` and a soft delete (admin DELETE sets `deleted: true`) both set `revokedAt` and keep `deleted: false`, so the owner's synced row shows the revoke. `revokeAllForUser(userId)` revokes every active token the user holds and returns the count. Never return or log `tokenHash` or the plaintext token outside the initial issue result.

Self-serve routes are `modelRouter("/mcp/service-tokens", McpServiceToken, {sync: {scope: {type: "owner", field: "userId"}}})`. `TerrenoApp` mounts them when `mcpServiceTokens` is enabled, passing its OpenAPI bundle. You can also call `addMcpServiceTokenRoutes(app, {publicMcpUrl, openApi})` yourself, or build the registration with `createMcpServiceTokenRouter(options)`. They require session or JWT auth and **reject** `Authorization: Bearer mcp_…` so a service token cannot mint, list, or revoke tokens.

| Method | Path | Body / params | Response |
| --- | --- | --- | --- |
| POST | `/mcp/service-tokens/create` | `{name, expiresAt?}` | `{data: {id, name, token, tokenPrefix, mcpUrl, expiresAt, created}}` (operation `mcpServiceTokens_create`) |
| GET | `/mcp/service-tokens` | `?page&limit` | `{data, page, limit, more, total}` — the caller's rows, no `token` or `tokenHash` |
| GET | `/mcp/service-tokens/:id` | — | `{data}` — owner only (`403` otherwise) |
| POST | `/mcp/service-tokens/:id/revoke` | — | `{data}` — the revoked row without `tokenHash` (operation `mcpServiceTokens_revoke`) |
| POST / PATCH / DELETE | `/mcp/service-tokens[/:id]` | — | `405`: client writes are disabled |

`expiresAt` is an optional ISO-8601 datetime (Luxon `DateTime.fromISO`). Omit it for a token that does not expire. Create returns `mcpUrl` from `publicMcpUrl`, else `BETTER_AUTH_URL`, else the request host, with `/mcp` appended when missing. An 11th **active** token for the same user is `400`. Revoking an unknown, foreign, or already revoked token is `404`. List includes revoked rows for the owner so the UI can show history. Default and maximum page size is 100.

Sync: collection `mcp/service-tokens`, stream `mcp/service-tokens|owner:{userId}`. Snapshot entities, `/sync/entities` rows, and `sync:delta` payloads go through `toPublicMcpServiceToken`, which drops `tokenHash`. Sync `create`, `update`, and `delete` mutations are nacked `unauthorized`; mint and revoke through the actions above.

Migration: `mcpServiceTokenStringIdsMigration.up` (slug `mcp-service-token-string-ids`) re-inserts each ObjectId row with `_id = oldId.toHexString()` and deletes the original. It is idempotent, resumes an interrupted run, and works without transactions. `migrateMcpServiceTokenStringIds(ctx)` returns `{converted, pending}`. Wire it into an app `migrations/` file as shown in [Run MongoDB migrations](../how-to/run-mongodb-migrations.md#framework-migrations).

### MCP OAuth

Opt-in OAuth 2.1 authorization server for `/mcp`, so remote MCP clients (Claude.ai custom connectors, ChatGPT apps) can connect to an app that signs users in with Terreno JWTs. Everything is off by default. Omitted or `enabled: false` mounts no `/oauth/*` route and no `.well-known/oauth-*` document, and `/mcp` sends no OAuth challenge. Dynamic client registration is a second opt-in on top of `enabled`.

```typescript
new TerrenoApp({
  userModel: User,
  mcpOAuth: {
    allowedRedirectHosts: ["claude.ai", "chatgpt.com", "localhost"],
    consentUrl: "https://app.example.com/oauth/consent",
    dynamicClientRegistration: false, // default true; false accepts only clients you create
    enabled: true,
    issuer: "https://api.example.com",
  },
});
```

| Option | Default | Meaning |
| --- | --- | --- |
| `issuer` | — | Public origin of the API (no path). RFC 8414 `issuer` and base of every endpoint URL. Must be https outside localhost |
| `consentUrl` | — | App page that hosts the consent screen; receives `?request=<id>`. Required unless `consent.mode` is `"builtin"` |
| `enabled` | — | Turns the authorization server on. Every other option is ignored while false |
| `dynamicClientRegistration` | `true` | Mount `POST /oauth/register` and advertise `registration_endpoint`. Public PKCE clients only, capped at 20 an hour and 500 in total. Set `false` to serve only clients you create as `McpOAuthClient` documents |
| `allowedRedirectHosts` | `[]` | Limit the hostnames a registering client may put redirect URIs on. Empty allows any host. `*.example.com` matches subdomains. When set, loopback hosts such as `localhost` must be listed, and app-scheme redirects are refused unless `allowedRedirectSchemes` is set |
| `maxRegistrationsPerHour` / `maxRegisteredClients` | `20` / `500` | Caps on dynamic registration. At the total cap, clients over a day old that never started an authorization are deleted first |
| `allowedRedirectSchemes` | any app scheme | Limit the app schemes (`cursor`, `vscode`) a registering client may redirect to. Needed to allow app schemes when `allowedRedirectHosts` is set. Schemes that run code (`javascript:`, `data:`, `file:`) are always refused |
| `resource` | `${issuer}/mcp` | RFC 8707 resource identifier |
| `grants` | — | `"readOnly"`, `"readWrite"`, `"perTool"` (one grant per registered MCP tool: scope `mcp:tool:<name>` or the tool's declared `scope`, label the tool name, `access` the tool's; each tool then needs its own scope, while `mcp:read` / `mcp:write` on older tokens still apply), `McpOAuthGrant[]`, or a live source `() => McpOAuthGrant[]`. Enforced on every MCP tool and shown on the consent screen; sets `scopesSupported` to the grants' scopes. A live source is read on every authorize, token, metadata and `/mcp` request, so a catalog that changes at runtime (the [MCP gateway](./mcp-gateway.md)'s admin-managed connections) needs no restart. It may return an empty list. If it throws or returns an invalid list, the last valid list stays in force and one `error` line is logged. See [MCP OAuth grants](#mcp-oauth-grants) |
| `scopesSupported` | `["mcp"]` | Advertised and accepted scopes, not enforced. Cannot be combined with `grants`. Without grants a token may call every tool its user can; enforce scopes in permissions with `requireOAuthScope` (see [Request credential](#request-credential)) |
| `isEnabled` | always on | `() => boolean \| Promise<boolean>`. Runtime switch read on every request. While it resolves `false`, discovery and every `/oauth/*` route (including the built-in consent page) answer `404`, `mcpat_` access tokens are refused on `/mcp`, and `/mcp` sends no OAuth challenge. Service tokens are unaffected. A throw counts as off and logs one `error` line. See [Turn OAuth off at runtime](../how-to/enable-mcp-oauth.md#turn-oauth-off-at-runtime) |
| `clientIdMetadataDocuments` | — | `{allowedClientIds: string[]; fetch?; isEnabled?; consentWhileEnabled?: {requireAdmin: boolean}}`. Accept these exact https URLs as Client ID Metadata Document client ids (Claude's published identity). Adds `client_id_metadata_document_supported: true` to the metadata while the list is non-empty. `fetch` is for tests. `isEnabled` (`() => boolean \| Promise<boolean>`) switches it per request: while `false`, listed URL ids are refused at authorize and at the token route (refresh included) like an unlisted client, the metadata omits the flag, and consent goes to `consentUrl`; while `true`, every client consents on the built-in page (mounted at boot) under `consentWhileEnabled.requireAdmin` (default `true`), and the JSON approve route refuses. It needs Better Auth with `twoFactor` or boot throws. A throw counts as off and logs one `error` line. See [Enable MCP OAuth](../how-to/enable-mcp-oauth.md#choose-how-clients-get-a-client_id) |
| `consent` | — | `{mode?: "builtin" \| "url"; requireAdmin?: boolean; requireTwoFactor?: boolean}`. `mode: "builtin"` serves the consent page from the API at `/oauth/consent/:request` (email, password, and TOTP on every approval) and makes `consentUrl` optional; `"url"` (default) redirects to `consentUrl`. `requireAdmin` / `requireTwoFactor` limit who may approve: only `admin: true` users, only users with Better Auth two-factor on, or both. Builtin mode and `requireTwoFactor` throw at boot without a `BetterAuthApp` whose config sets `twoFactor` |
| `accessTokenTtlSeconds` | 3600 | Access token lifetime |
| `refreshTokenTtlSeconds` | 30 days | Refresh token lifetime |
| `authorizationRequestTtlSeconds` | 600 | How long a request waits for a consent decision |
| `authorizationCodeTtlSeconds` | 60 | How long a code can be exchanged |

Misconfiguration throws at boot: an issuer with a path, a non-URL `consentUrl`, registration on with no redirect hosts, `grants` together with `scopesSupported` (`mcpOAuth: set grants or scopesSupported, not both`), an empty or unknown `grants` value, a duplicate scope, a scope with a space, a grant without a `label`, an `access` other than `read` or `write`, or an allowlisted metadata-document id that is not an https URL with a path and no query or fragment. With registration off, create public clients yourself as `McpOAuthClient` documents (`clientId`, `clientName`, `redirectUris`, `grantTypes: ["authorization_code", "refresh_token"]`, `responseTypes: ["code"]`). Create a headless client with `McpOAuthClient.issueConfidential({clientName, tokenEndpointAuthMethod, userId})`, which returns `{client, clientSecret}` once. `/oauth/register` is 404 while registration is off, and the metadata has no `registration_endpoint`.

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| GET | `/.well-known/oauth-protected-resource` and `/.well-known/oauth-protected-resource/mcp` | none | RFC 9728 metadata: `resource`, `authorization_servers`, `bearer_methods_supported`, `scopes_supported`, and `resource_name` when [`mcpServer`](#mcp-server-name) is set |
| GET | `/.well-known/oauth-authorization-server` | none | RFC 8414 metadata: `issuer`, endpoints, `response_types_supported: ["code"]`, `grant_types_supported` (`authorization_code`, `refresh_token`, `client_credentials`), `code_challenge_methods_supported: ["S256"]`, `token_endpoint_auth_methods_supported` (`none`, `client_secret_basic`, `client_secret_post`) |
| POST | `/oauth/register` | none | Unless `dynamicClientRegistration` is `false`. RFC 7591 dynamic client registration. Public clients only. 201 with `client_id`; `invalid_redirect_uri` for a redirect outside `allowedRedirectHosts`, plain http (except loopback), a blocked scheme, credentials or a fragment; 429 past the registration caps |
| GET | `/oauth/authorize` | none | Validates `client_id`, `redirect_uri`, `response_type=code`, PKCE (`S256` only), `scope`, and `resource`, stores a pending request, and redirects to `consentUrl?request=<id>` (in builtin mode, to `${issuer}/oauth/consent/<id>`). An unknown or revoked client, or an unregistered redirect, is a 400 in place; other errors redirect with `error` and `state`. An allowlisted metadata-document `client_id` is fetched (no redirects, 5 s timeout, 16 KiB cap, cached 10 minutes after a success) and upserted as a public client (`tokenEndpointAuthMethod: "none"`, `McpOAuthClient.upsertFromMetadataDocument`); a document that can't be fetched or fails validation is a 400 in place, and a revoked one stays revoked. A loopback redirect (`localhost`, `127.0.0.1`, `[::1]`) matches a registered URI with the same scheme, host, path, and query on any port (RFC 8252 §7.3). PKCE `S256` is what stops another process on that host from exchanging a code delivered to a different port. The pending request stores the redirect the client sent, so the code returns to that port. Those three hosts do not match each other. Every other redirect must match the registered string exactly |
| GET | `/oauth/authorize/:request` | JWT, session, or `req.user` already set | What the consent screen shows: `{data: {requestId, clientId, clientName, redirectUri, redirectHost, scope, grants, resource, expiresAt}}`. `clientName` and `scope` may be `null`. `grants` is `Array<{scope, label, description: string \| null, access: "read" \| "write"}>`, one per requested scope in requested order; without `mcpOAuth.grants` each is `{scope, label: scope, description: null, access: "write"}`. 400 `The client was revoked` when the client was revoked or removed after authorize |
| GET | `/oauth/consent/:request` | none | Only with `consent.mode: "builtin"`. HTML consent page: client name (escaped), redirect host, one checkbox per requested grant (all checked to start, each marked read only or can change data), and a form for email, password, and TOTP code. Unchecking a grant leaves it out of the token, as with `scope` on the JSON approve. `Cache-Control: no-store`; CSP `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' <redirect origin>; frame-ancestors 'none'`. An unknown, expired, or decided request, or a revoked client, is a 400 page with no redirect |
| POST | `/oauth/consent/:request` | email, password, TOTP in the form | Only in builtin mode. Form-encoded `decision` (`approve` or `deny`), `email`, `password`, `totp`, and, when the page showed grants, `scopeChoice=1` plus one `scope` per checked grant. No checked grant is a 400 page `Choose at least one permission.` that keeps the choices; a scope the client did not request is a 400 page `Scope was not requested.` Without `scopeChoice` the whole requested scope is approved. `deny` → 302 to the redirect with `error=access_denied`. `approve` checks lockout (5 failures per email in 15 minutes), the Better Auth password, the TOTP code (one step of drift; a used step is refused), then `consent.requireAdmin`, and answers 302 to the redirect with `code`, `state`, and `iss`. Any failure is a 400 page with no code. Records live in `McpOAuthConsentAttempt` (TTL). Per IP, per process: 10 POSTs and 60 GETs a minute, then 429 |
| POST | `/oauth/authorize/:request/approve` | JWT, session, or `req.user` already set | Optional JSON body `{scope?: string}`: a space-separated subset of the requested scope. Omitted, the full requested scope is approved. The token and every refresh carry exactly the approved scope. 400 `Choose at least one permission` (empty), 400 `Scope was not requested` (widening), 400 `Invalid scope` (not a string); the request stays pending. Returns `{data: {redirectUrl}}` carrying `code`, `state`, and `iss`. The grant is issued to `req.user._id`. 403 `Only an admin can approve this connection` (`consent.requireAdmin`) or `Turn on two-factor authentication to approve this connection` (`consent.requireTwoFactor`); the request stays pending. 400 `The client was revoked` when the client was revoked after authorize. In builtin mode it is always 403 `Approve on the built-in consent page`, so a session can't skip the password and code. 429 after 30 calls a minute from one IP (per process) |
| POST | `/oauth/authorize/:request/deny` | JWT, session, or `req.user` already set | `{data: {redirectUrl}}` carrying `error=access_denied` and `state` |
| POST | `/oauth/token` | public: `client_id` in the body. confidential: `client_secret_basic` or `client_secret_post`, matching the client | `authorization_code` (with `code`, `redirect_uri`, `code_verifier`), `refresh_token`, or `client_credentials`. Authorization-code and refresh responses are `{access_token, token_type: "Bearer", expires_in, refresh_token, scope}`. `client_credentials` returns the same without `refresh_token`, and the access token acts as the client's bound user. Its scope is the client's stored `scope` intersected with `scopesSupported` (all of `scopesSupported` when the client stores none); an empty intersection is `invalid_scope`. `Cache-Control: no-store` |
| POST | `/oauth/revoke` | `client_id` | RFC 7009. Always 200. Revoking a refresh token revokes its whole chain |

The consent endpoints are in OpenAPI (`getMcpOAuthRequest`, `approveMcpOAuthRequest`, `denyMcpOAuthRequest`) and refuse `mcp_` and `mcpat_` bearers, so an agent cannot approve its own grants. `authenticateMiddleware()` calls `next()` when `req.user` is already set, so an app with no Terreno JWT sets that user in `addMiddleware` (before these routes), from a session the app has already verified, and calls the consent routes with no bearer. The user object needs `_id`. See [Enable MCP OAuth](../how-to/enable-mcp-oauth.md#apps-without-a-terreno-jwt). A pending request that expired is 400 `Authorization request expired`; one already decided is 409. Protocol endpoints answer `{error, error_description}` per RFC 6749 and never carry the `requestId` member TerrenoApp adds to other JSON bodies. `/oauth/register`, `/oauth/authorize`, `/oauth/token`, and `/oauth/revoke` count against the `auth` rate-limit bucket.

Tokens are opaque (`mcpat_` access, `mcprt_` refresh) and stored only as SHA-256 hashes in `McpOAuthToken`. Each refresh rotates the pair; reusing a rotated refresh token revokes every pair issued from that authorization (its family). Codes are single-use: a failed exchange burns the code, and replaying a used code revokes the tokens it issued. The code exchange fixes the family id when it consumes the code, so a replay can revoke the family before its tokens exist. A `client_credentials` token has no refresh token. Its document still stores a unique hash of a discarded secret so the `refreshTokenHash` unique index is unchanged, and `hasRefreshToken: false` rejects that hash if it is ever presented. `McpOAuthClient.revoke(clientId)` revokes every family issued to that client. An authorization-code exchange, a refresh, or a client_credentials grant that loses a race with that revoke is discarded instead of returned. `deleteOne`, `findOneAndDelete`, and `deleteMany` revoke those families too. A query `deleteOne` or `findOneAndDelete` whose filter matches several clients deletes one of them and revokes that client's tokens. `bulkWrite` bypasses the hooks.

`McpOAuthToken.revokeFamily(familyId)` first writes an `McpOAuthRevokedFamily` tombstone, then revokes every pair in the family. `McpOAuthToken.issue` refuses a tombstoned family with `McpOAuthFamilyRevokedError` (the token endpoint answers `invalid_grant`), and checks again after creating the pair, revoking it if a revoke landed meanwhile. A request that won a rotation or code exchange before a concurrent revoke therefore cannot leave a live pair behind. Tombstones expire after the family's last refresh expiry, and at least one hour after the revoke. Deleting an `McpOAuthToken` row (document `deleteOne` or query `deleteOne`, as the admin panel does) calls `revokeFamily` for that row's family and keeps every row, so the connection ends and its history stays. `deleteMany` and `bulkWrite` still remove rows without revoking. `McpOAuthToken.revokeAllForUser(userId)` revokes every active family the user holds and returns how many.

Models: `McpOAuthClient` (`mcpoauthclients`), `McpOAuthAuthorization` (`mcpoauthauthorizations`, TTL on `expiresAt`), `McpOAuthToken` (`mcpoauthtokens`, TTL on `refreshExpiresAt`), `McpOAuthRevokedFamily` (`mcpoauthrevokedfamilies`, unique `familyId`, TTL on `expiresAt`).

With `mcpOAuth` enabled, `/mcp` resolves `mcpat_` access tokens alongside JWTs, Better Auth sessions, and `mcp_` service tokens, and answers any request it cannot authenticate (including `initialize` and `tools/list`) with `401` and `WWW-Authenticate: Bearer resource_metadata="<issuer>/.well-known/oauth-protected-resource/mcp"`, adding `error="invalid_token"` when a credential was presented. Revoked or expired tokens and disabled users are refused. Each approval, and every pair issued from it, records the user's `tokenEpoch`; after it changes (password reset, Better Auth password change, or session revocation), the code exchange and refresh answer `invalid_grant` and `/mcp` refuses the access token, and the whole family is revoked. Operator steps: [Enable MCP OAuth for a JWT app](../how-to/enable-mcp-oauth.md).

#### MCP OAuth grants

`mcpOAuth.grants` turns scopes into permissions the server enforces. With it set, an OAuth token (`mcpat_`) sees in `tools/list`, and can call, only the tools its scopes allow. A tool it may not use is left off that request's MCP server, so `tools/call` fails as for an unknown tool. JWTs, Better Auth sessions, `mcp_` service tokens, and apps without `grants` see every tool.

```typescript
import type {McpOAuthGrant} from "@terreno/api";

interface McpOAuthGrant {
  scope: string; // no spaces
  label: string; // consent checkbox label
  description?: string;
  access: "read" | "write"; // McpOAuthGrantAccess
}
```

`MCP_OAUTH_GRANT_PRESETS` (type `McpOAuthGrantPreset`):

| Preset | Scope | Label | Description | Access |
| --- | --- | --- | --- | --- |
| `readOnly` | `mcp:read` | Read your data | See your records. It cannot change anything. | `read` |
| `readWrite` | `mcp:read` | Read your data | See your records. It cannot change anything. | `read` |
| | `mcp:write` | Change your data | Create, update, and delete records for you. | `write` |

Tool access: modelRouter `list` and `read` are `read`, `create`, `update`, and `delete` are `write`. An action with `method: "GET"` is `read`, any other is `write`. `registerMCPTool` takes `access` (default `"write"`). `MCPToolDefinition` carries `access` and an optional `scope`.

`canUseMcpTool({tool, credential, tokenScopes, grants}): boolean` is the rule `/mcp` applies:

| Condition | Result |
| --- | --- |
| `credential !== "oauth"` or `grants` undefined | `true` |
| `tool.scope` set | `true` only when `tokenScopes` contains it |
| `read` tool | `true` when any token scope maps to a grant (`read` or `write`): write implies read |
| `write` tool | `true` when any token scope maps to a `write` grant |

Token scopes that match no grant, such as a legacy `mcp` token after an app switches to `grants`, allow nothing.

## Authentication

@terreno/api includes built-in authentication with multiple strategies:

### Email/Password Authentication

JWT-based authentication using `passport-local-mongoose`:

``````typescript
import {TerrenoApp} from "@terreno/api";

new TerrenoApp({
  userModel: User,
  legacyAuth: true,
  authOptions: {
    generateJWTPayload: (user) => ({
      sub: user._id,
      admin: user.admin,
    }),
  },
});
``````

**Endpoints:**
- `POST /auth/signup` — Create user account
- `POST /auth/login` — Authenticate with email/password
- `POST /auth/refresh_token` — Refresh access token
- `POST /auth/forgotPassword` — Always 202; mails a reset link only when the email exists (with
  `BetterAuthApp` registered, only when that user already has a JWT password)
- `POST /auth/resetPassword` — `{token, password}`; also aliased at `POST /resetPassword` (the `jwtAuthAdapter` `resetPassword` path in `@terreno/syncdb/auth`). With `BetterAuthApp` registered, a token for a user without a JWT password gets 400
  `legacy-password-reset-unavailable` and sets no password (`POST /auth/login` has no second
  factor); that user resets through Better Auth
- `POST /auth/sendVerification` — Authenticated; 202 only after delivery succeeds; mails a verification link when `emailVerified` is not true
- `POST /auth/verifyEmail` — `{token}` sets `emailVerified` true
- `GET /auth/me` — Get current user profile
- `PATCH /auth/me` — Update current user profile. It does not change passwords: a body with
  `password` or `newPassword` gets 400 and nothing is saved. Change a password through
  `POST /auth/forgotPassword` and `POST /auth/resetPassword`, or Better Auth change-password.
  Changing the email needs the current password; see [Changing the email on PATCH /auth/me](#changing-the-email-on-patch-authme)

#### Changing the email on PATCH /auth/me

A body whose `email` differs from the stored email (compared after trimming and lowercasing)
must also send `currentPassword`. An unchanged email echoed back, or one that differs only in
letter case, needs no password. `currentPassword` is never saved.

| Case | Response | Saved |
|------|----------|-------|
| `currentPassword` missing or empty | 403 `Enter your current password to change your email.` | Nothing |
| Wrong `currentPassword` | 403 `The current password is incorrect.` | Nothing |
| passport-local-mongoose lockout reached (`limitAttempts`) | 403 with the lockout message | Nothing |
| User has no password (for example GitHub-only or social-only) | 400 `Set a password on your account before changing your email. …` | Nothing |
| Right `currentPassword` | 200 with the updated user | The whole body |

The status is 403, not 401, so the syncdb request client does not treat a wrong password as an
expired session and log the user out.

The password is checked against the passport-local-mongoose hash first. A wrong password
counts toward the model's passport lockout when `limitAttempts` is on, the same counter
`POST /auth/login` uses. When the user has no passport hash and `BetterAuthApp` is registered,
the password is checked against the user's Better Auth credential account (found through
`betterAuthId`). TerrenoApp wires that check as `authOptions.verifyBetterAuthPassword`; hosts
that call `addMeRoutes` themselves can set it with `verifyBetterAuthCredentialPassword(auth,
user, password)`, which returns `"verified"`, `"wrong"`, or `"no-password"`.

After the change is saved, the old address gets a notice through `authOptions.sendMail` with
`sensitive: true`, subject `Your account email was changed`. It names the new address partially
masked (`r***@e***.com`), tells the reader to contact support if they did not make the change,
and carries no link or token. With no `sendMail`, the server logs a warning and still completes
the change; a delivery failure is logged and does not undo it. The change does not bump
`tokenEpoch`, and it does not change the Better Auth user's email.

An access JWT is read only from the `jwt` cookie or an `Authorization: Bearer <token>`
header; any other scheme is not a JWT credential. A user with `disabled: true` gets 401 on
every JWT-authenticated route, and `POST /auth/login`, `POST /auth/refresh_token`,
`POST /auth/resetPassword`, and `GET /auth/github/callback` refuse to issue tokens to them.

JWT recovery routes default on. In `authOptions`, set `passwordReset: false` to omit
forgot-password and both token-reset paths, `emailVerification: false` to omit send/verify
email, or `legacyResetPasswordRoute: false` to omit only the deprecated
`POST /resetPassword` alias while retaining `POST /auth/resetPassword`.

Signup and `PATCH /auth/me` drop the fields in `SELF_SERVICE_BLOCKED_USER_FIELDS`: the
privileged fields `admin`, `roles`, `organizationIds`, `emailVerified`, and `tokenEpoch`
(`PRIVILEGED_USER_FIELDS`), the identity-binding fields `betterAuthId`, `githubId`,
`githubUsername`, `githubProfileUrl`, `githubAvatarUrl`, and `oauthProvider`, the
passport-local-mongoose fields `hash`, `salt`, `attempts`, and `last`, and `disabled`. Only the
Better Auth sync, GitHub link, and password flows write those. Dotted paths into a dropped
field (`roles.0`, `organizationIds.1`) are dropped too, because Mongoose applies a dotted key
as a path into the field. With `accessControl` set, modelRouter, sync, and MCP writes to the user
model (compiled as `"User"`, or the `userModel` passed to `createAccess` under any name) drop
`PRIVILEGED_USER_FIELDS`, the passport fields `hash`, `salt`, `attempts`, and `last` (`USER_CREDENTIAL_FIELDS`), and dotted paths into them the same way; assign
roles with `access.roles.assign`. Those writes, plus array operations and POST instance actions on
the user model, also apply the RoleManager target-privilege rule: an actor whose permissions do not
cover the target user's gets 403 `Cannot modify a user with permissions you do not hold` on update
or delete. This runs on REST, sync (including admin-window mutations), and MCP. Writes to the
actor's own record and writes by legacy `admin: true` users are not checked. Changing another
user's identity fields also needs `user:updateIdentity`; see
[RBAC user identity writes](#rbac-user-identity-writes).

Request log lines do not include the request body by default; they end with ` Body: <n> bytes`. With `loggingOptions: {logRequestBodies: true}`, request logs include the JSON body, and redact credential values at any depth in request bodies and in URL query strings:
any key whose name contains `password`, `passwd`, `passphrase`, `passcode`, `token`, `secret`,
`verifier`, `signature`, `apikey`, `authorization`, `credential`, or `privatekey` (case and `_`/`-`
ignored, so `currentPassword`, `refresh_token`, `client_secret`, and `idToken.token` all match), or
that has `code`, `otp`, `pin`, `note`, or `reason` as a word (`code`, `zipCode`, `otp_code`,
`provisionalNote`). `note` and `reason` are free text that can hold PHI, such as a provisional
consent signer's note. Changing the mailbox through `PATCH /auth/me`
invalidates unused `passwordReset` AuthTokens for that user even when the schema has no
`emailVerified` field. When the schema uses `emailVerificationPlugin`, mailbox change also
sets `emailVerified` to false and invalidates unused `emailVerification` tokens; changing letter
casing alone does not.

**AuthToken (password reset / email verification):** hashed single-use tokens live in a separate
`AuthToken` collection, not on User. `AuthToken.issueFor(user, type)` invalidates other
unused, unexpired tokens of that type for the same user, then returns a 32-byte hex
plaintext once and stores only the SHA-256 hash. `AuthToken.consume(token, type)` atomically
marks one unused, unexpired row. TTL is 1 hour for `passwordReset` and 24 hours for
`emailVerification` (`AUTH_TOKEN_TTL`). Mongo also TTL-indexes `expiresAt`.

Wire `authOptions.publicAppUrl` and `authOptions.sendMail` (typically
`getCommsService().sendMail`) so forgot-password can deliver the link
`${publicAppUrl}/resetPassword?token=...`. Reset and verification mail (JWT and Better Auth)
has `sensitive: true` so the transport keeps no copy of the one-time link; `@terreno/comms`
stores no payload for it. Forgot-password skips issuing a token when
`publicAppUrl` is missing. Authenticated `POST /auth/sendVerification` returns 501 in that
case instead of 202. Email lookup is case-insensitive. Successful reset calls `setPassword`, increments
`tokenEpoch` so outstanding **refresh** tokens and MCP credentials (`mcp_` service tokens and
`mcpat_`/`mcprt_` OAuth grants) fail, and returns new JWT tokens. When
`BetterAuthApp` is registered, JWT reset also updates that user's Better Auth password
and deletes Better Auth sessions. Better Auth password reset updates the JWT password of the
matching app User when it already has one, and bumps its `tokenEpoch`. Access
tokens stay valid until expiry (default 15m). `POST /resetPassword`
matches the `@terreno/syncdb/auth` `jwtAuthAdapter` `resetPassword` path (`password` or `newPassword`).

For any other server-side password change, such as an admin "set password" action, call
`changeUserPassword(user, password, {adminId, app: req.app})`. It does what reset does: sets the
passport password, increments `tokenEpoch`, saves, and, when `BetterAuthApp` is registered (or
`authOptions.syncPasswordResetToBetterAuth` is set), sets the Better Auth password and deletes
that user's Better Auth sessions. `adminId` adds the audit log line. Pass `authOptions` instead
of `app` outside a request. `setPasswordForUser` alone only sets the hash and revokes nothing.

Add `tokenEpoch` (number, default 0) on the User schema so epoch bumps persist under
`strict: "throw"`. See `example-backend` User. Opt in to `emailVerified` with
`emailVerificationPlugin`. Set `authOptions.requireEmailVerification` to reject login
with 403 `email-not-verified` until `POST /auth/verifyEmail`. Signup still returns JWTs
and sends `${publicAppUrl}/verifyEmail?token=...` so the user can complete verification.

**Environment variables:**
- `TOKEN_SECRET` — JWT signing secret (required)
- `TOKEN_ISSUER` — JWT issuer claim (required)
- `REFRESH_TOKEN_SECRET` — Refresh token secret (required)
- `SESSION_SECRET` — Express session secret (required)
- `TOKEN_EXPIRES_IN` — Token expiration (default: `15m`)
- `REFRESH_TOKEN_EXPIRES_IN` — Refresh token expiration (default: `30d`)
- `SIGNUP_DISABLED` — Legacy signup is closed by default. Set `authOptions.allowSignup: true` to enable it. An explicit `SIGNUP_DISABLED` takes precedence and only `"false"` opens registration.

### GitHub OAuth Authentication

Add GitHub OAuth login to your API:

``````typescript
import {githubUserPlugin, TerrenoApp} from "@terreno/api";

// Add GitHub fields to user schema
userSchema.plugin(githubUserPlugin);

new TerrenoApp({
  userModel: User,
  legacyAuth: true,
  githubAuth: {
    clientId: process.env.GITHUB_CLIENT_ID!,
    clientSecret: process.env.GITHUB_CLIENT_SECRET!,
    callbackURL: process.env.GITHUB_CALLBACK_URL!,
    scope: ["user:email"],
    allowAccountLinking: true,
    allowedReturnTo: ["https://app.example.com", "myapp://auth"],
  },
});
``````

`allowedReturnTo` lists the exact http(s) origins or custom-scheme authorities that
`GET /auth/github?returnTo=` may name. A value outside the list returns 400, the callback checks
it again before redirecting, and tokens go in the URL fragment. Without `allowedReturnTo`,
`returnTo` is ignored and the callback returns JSON.

**Endpoints (when configured):**
- `GET /auth/github` — Initiate OAuth flow
- `GET /auth/github/callback` — OAuth callback handler
- `GET /auth/github/link` — Link GitHub to authenticated user (requires JWT; the user ID is bound into the OAuth state)
- `DELETE /auth/github/unlink` — Unlink GitHub from account (requires JWT)

The flow sets a signed, HttpOnly, `SameSite=Lax` `terreno_github_oauth_state` cookie (10 minute
lifetime, signed with `SESSION_SECRET`, falling back to `TOKEN_SECRET`). The callback accepts the
GitHub response only with a matching, unexpired, single-use state, and links an account only to
the user recorded by `/auth/github/link`. `findOrCreateUser`'s `existingUser` argument is that
user, not the callback request's `req.user`.

**Learn more:** [Add GitHub OAuth authentication](../how-to/add-github-oauth.md)

### Better Auth Authentication

Add Better Auth as an alternative authentication system with built-in social OAuth:

``````typescript
import {BetterAuthApp, TerrenoApp} from "@terreno/api";

const betterAuthConfig = {
  enabled: true,
  secret: process.env.BETTER_AUTH_SECRET,
  baseURL: process.env.BETTER_AUTH_URL,
  trustedOrigins: ["yourapp://", "exp://"],
  googleOAuth: {
    clientId: process.env.GOOGLE_CLIENT_ID!,
    clientSecret: process.env.GOOGLE_CLIENT_SECRET!,
  },
  githubOAuth: {
    clientId: process.env.GITHUB_CLIENT_ID!,
    clientSecret: process.env.GITHUB_CLIENT_SECRET!,
  },
};

const app = new TerrenoApp({userModel: User});
app.register(new BetterAuthApp({config: betterAuthConfig, userModel: User}));
const server = app.start();
``````

Set `publicAppUrl`, `sendMail`, and `renderAuthMail` (from `@terreno/comms`) so Better Auth
`sendResetPassword` / `sendVerificationEmail` use the same templates as JWT recovery mail.
Those hooks throw 501 and do not send when `publicAppUrl` is missing, so links are never
relative. Password reset also sets `revokeSessionsOnPasswordReset`, so existing Better Auth sessions
are deleted when that reset path succeeds. JWT `POST /auth/resetPassword` updates the
Better Auth password and deletes those sessions when `BetterAuthApp` is registered; it only
serves app `User`s that already have a JWT password then (others get 400
`legacy-password-reset-unavailable`, and `POST /auth/forgotPassword` mails them nothing).
With a user model, Better Auth `reset-password` sets the same password as the app `User`'s JWT
password when that `User` already has one, and bumps `tokenEpoch` either way. `change-password` sets the new JWT password only on an app
`User` that already has one. `change-password`, `revoke-sessions`, and `revoke-other-sessions`
bump `tokenEpoch` for the linked app `User`, so JWT refresh tokens and MCP credentials issued
before the change stop working.
Optional `authMailTemplates` overrides
subject/text/html per template id.

In-process seed helpers (for example `seedBetterAuthUserInProcess`) should pass
`disableRateLimit: true` on that throwaway Better Auth instance. Better Auth
turns its built-in limiter on when `NODE_ENV=production`, so seeding six demo
users during a preview smoke test otherwise 429s on the fourth signup. Do not
set this on the public `BetterAuthApp`.

`options` passes any other Better Auth option, deep-merged over Terreno's defaults (arrays
replaced, explicit values win), and `plugins` appends Better Auth plugins after `bearer()`.
See [Pass other Better Auth options and plugins](../how-to/configure-better-auth.md#pass-other-better-auth-options-and-plugins)
for the defaults each override replaces.

`createBetterAuthSessionMiddleware` does not set `req.user` from a session cookie on a `POST`,
`PUT`, `PATCH`, or `DELETE` whose `Origin` (or `Referer` origin) is `null` or is not a Better Auth
trusted origin (`trustedOrigins` plus the API's own origin), or that has neither header but
`Sec-Fetch-Site: cross-site`. Bearer session requests, safe methods, and requests without those
browser headers are unchanged; `advanced.disableCSRFCheck` disables the check.

On first contact, `syncBetterAuthUser` finds the app `User` by `betterAuthId` and creates it
when missing. It links an existing app `User` that has the same email only when the row has no
other `betterAuthId` and Better Auth has verified that email or the request's password matches the
row's passport hash (see the plugin rules below). Otherwise the session does not set `req.user`
and the socket handshake is refused. When a verified
email links a row whose own `emailVerified` is not `true`, its legacy passport password is removed
and `tokenEpoch` is bumped, because whoever set that password never proved the mailbox. Seeds
that create the Better Auth account themselves pass `{trustEmail: true}` as the fourth argument
to skip these checks; `seedBetterAuthUser` does.

A session whose app `User` has `disabled: true` does not set `req.user`, so protected routes
answer 401 while Better Auth's own routes, such as sign-out, still work. `RealtimeApp` uses the
registered `BetterAuthApp` instance for socket sessions. With a user model (its own or the
`TerrenoApp`'s), the handshake creates the app `User` on first contact and refuses disabled users.
The legacy JWT socket handshake loads the same user model and refuses a token whose user is
disabled or missing (`createSocketAuthMiddleware({tokenSecret, userModel})`).

With a user model, the `terreno-app-user-sync` plugin guards Better Auth user creation and syncs
the app `User` as each Better Auth session is created
(`syncBetterAuthUser(userModel, betterAuthUser, oauthProvider?, {password?, trustEmail?})`):

- An app `User` with the same email that no Better Auth user has claimed is claimed only when the
  email is verified, or when the request's plaintext password (`/sign-up/email`,
  `/sign-in/email`) verifies against that `User`'s passport-local-mongoose hash. The hash check
  runs on a detached copy, so passport's `limitAttempts` counters never change.
- Before a Better Auth user is created, the same rule runs on the provider-reported
  `emailVerified` and the sign-up password. A refusal answers 409 with
  `code: "VERIFY_EMAIL_TO_USE_ACCOUNT"` (an OAuth callback redirects with that `error`) and
  creates nothing: no Better Auth user, account, or verification email. A `User` already bound to
  another Better Auth account is refused the same way with `code: "ACCOUNT_ALREADY_EXISTS"`.
- At session creation the rule runs again; `syncBetterAuthUser` throws `APIError` 409
  `VERIFY_EMAIL_TO_USE_ACCOUNT` ("Verify your email to use this account") and the sign-in answers
  the same 409. No second `User` is inserted.
- The provider id of a social or generic OAuth sign-in fills `oauthProvider` on create and link.
- Emails match ignoring case (the address is matched literally, not as a pattern).
- `BetterAuthApp` without its own `userModel` adopts `TerrenoApp`'s before it creates Better Auth
  (`adoptUserModel`), so the plugin is installed whenever a user model is in play. Adopting after
  the instance exists throws at boot. Callers of `createBetterAuth` must pass `userModel`
  themselves.
- A password-proven link that fails to save fails the sign-in with 500 `APP_USER_LINK_FAILED`.
  Other sync failures are logged and the session proceeds; the session middleware retries.

With a user model, Terreno's `onPasswordReset` sets the same password on the app `User`'s
passport hash when it already has one, and bumps `tokenEpoch` either way. A `User` without a JWT
password (a social-only account) does not gain one, since `POST /auth/login` has no second
factor. It reads the new password (`newPassword`, or `password` for
the email-OTP and phone-number resets) from the parsed body of the Better Auth endpoint being
served, through Better Auth's endpoint context. Better Auth reads an HTTP body before the hook
runs, so the request it passes cannot be read again. HTTP requests and direct `auth.api` calls
both work.

`accountLinking: {mode: "never"}` refuses `POST {basePath}/link-social` with 403
`LINKING_DISABLED`. See [Account linking](../explanation/account-linking.md).

**Social sign-in for a web app on another site (`oauthHandoff`):**

`oauthHandoff: {webOrigins, callbackPaths?}` lets a bearer-mode web client on another site
finish a social or generic OAuth sign-in without cookies. Unset by default, which adds no
routes. See [Social sign-in in bearer mode](../how-to/configure-better-auth.md#social-sign-in-in-bearer-mode).

- `webOrigins` — Exact `http(s)` origins of the web apps that may receive the token. Patterns,
  paths, other schemes, and an empty list are rejected when Better Auth is created. Each origin
  must also be in `trustedOrigins`.
- `callbackPaths` — Exact paths on those origins that may receive the token, in normal form.
  Default `["/"]`. The query is free. List only the page that reads the token; it must never
  redirect before it strips the fragment.
- Production: the framework applies the same rules in every environment, so list only the
  deployed origins. Leave loopback origins (`localhost`, `127.0.0.1`, `[::1]`) out of a
  production `webOrigins`: a token sent there reaches whatever runs on the visitor's machine.
  example-backend drops them when `NODE_ENV=production` and refuses to start when none is left.

Endpoints it adds, under `basePath` (default `/api/auth`):
- `GET {basePath}/oauth-handoff/start?provider=<id>&callbackURL=<url>&errorCallbackURL=<url>` —
  Starts the sign-in as a top-level page navigation, so the OAuth state cookie is first-party
  on the API's origin. Answers 400 with no redirect unless `callbackURL` is one of
  `callbackPaths` on one of `webOrigins`, `errorCallbackURL` (optional) is on one of
  `webOrigins`, and `trustedOrigins` allows both. It also answers 400 when `Sec-Fetch-Dest` is
  set and is not `document`. The OAuth callback then redirects to `callbackURL` with
  `#ott=<token>`, a single-use token that expires in three minutes. With `oauthProxy` on a
  preview, the session is created on the preview's `GET {basePath}/callback/:id/oauth-proxy`
  (or the deprecated `GET {basePath}/oauth-proxy-callback`) after the production server
  receives the provider's return, and that redirect carries the `#ott` instead.
- `POST {basePath}/one-time-token/verify` — Body `{token}`. Exchanges the token once for the
  session and the `set-auth-token` header, and sets no cookie. `GET
  {basePath}/one-time-token/generate` is refused.
- `POST {basePath}/oauth-handoff/link-intent` — Bearer- or cookie-authenticated. Body
  `{provider, callbackURL, errorCallbackURL?}`. Both URLs must be absolute and on one of
  `webOrigins` that `trustedOrigins` allows; `callbackPaths` do not apply, since no token travels
  on a link's return (400; Better Auth's origin check answers 403 first for a URL outside
  `trustedOrigins`). Answers
  `{token, startURL}`: a single-use link token that expires in three minutes, stored hashed in
  Better Auth's verification table (`terreno-link-intent:<hash>`) and bound to the caller's
  session. Answers 401 without a session and 403 `LINKING_DISABLED` when account linking is off.
- `POST {basePath}/oauth-handoff/link-start` — Form body `token=<token>`, submitted as a page
  navigation (`application/x-www-form-urlencoded` only). Answers 400 when `Sec-Fetch-Dest` is set
  and is not `document`, and 403 when `Origin` is missing, `null`, or not one of `webOrigins`,
  without using the token. Web origins must not serve `Referrer-Policy: no-referrer` or
  `same-origin`, which make the form's `Origin` `null`. Otherwise it uses the token up (400, no redirect, when unknown, used, or
  expired), runs Better Auth's link flow as the token's session, sets only the OAuth state
  cookie, and redirects to the provider. A link that cannot start redirects to
  `errorCallbackURL` (or `callbackURL`) with `error=session_expired`, `error=provider_not_found`,
  or `error=link_failed`. The provider callback links the account and redirects to `callbackURL`
  with no `#ott`, since no session is created. `linkSocialWithHandoff` from `@terreno/syncdb/auth` drives both steps;
  see [Linking a provider in bearer mode](../how-to/configure-better-auth.md#linking-a-provider-in-bearer-mode).

With the opt-in `rateLimit`, every path above is in the auth bucket. Better Auth's own limiter
allows three starts, three link intents, and three link starts per ten seconds per IP.

**Sign-in methods discovery (`GET {basePath}/terreno/methods`):**

Every Better Auth server answers `GET {basePath}/terreno/methods` (default
`/api/auth/terreno/methods`) with the sign-in methods it has enabled, so a login screen renders
only those. It needs no session. Read it from a frontend with `useAuthMethods(authClient)` from
`@terreno/syncdb/auth`.

``````json
{
  "accountLinking": {"mode": "verified-email"},
  "emailPassword": true,
  "multiSession": false,
  "passkey": false,
  "providers": ["github", "google", "mock-oidc"],
  "signUp": true,
  "twoFactor": false
}
``````

- `providers` — Sorted ids of every OAuth provider that can start a sign-in: the configured
  `googleOAuth`, `githubOAuth`, and `appleOAuth` providers, plus every `genericOAuth` provider id
  from `plugins`. The endpoint is public, so every configured provider id is published, including
  generic providers meant only for integrations or internal staff. A generic provider whose
  discovery failed at startup is left out.
- `emailPassword` — Better Auth's `emailAndPassword.enabled` (on unless `options` turns it off).
- `signUp` — `true` when email and password is on and `emailAndPassword.disableSignUp` is not set
  (`signUp: {mode: "closed"}` sets it). With `signUp.isOpen` it reports the current value of that
  function.
- `signUp.isOpen` — `() => boolean | Promise<boolean>` on the `signUp` config, next to `mode`. It
  overrides `mode` and is read on every sign-up request. While it resolves `false`,
  `POST {basePath}/sign-up/*` answers `400 {code: "SIGN_UP_DISABLED"}` before any user lookup (the
  same body for new and existing emails), and a social callback that would create a user redirects
  with `error=signup_disabled`. Existing users still sign in. A throw or rejection counts as
  closed. See [Open and close sign-up at runtime](../how-to/configure-better-auth.md).
- `accountLinking.mode` — From Better Auth's `account.accountLinking`: `"never"` when
  `enabled: false`, `"explicit"` when `disableImplicitLinking: true`, otherwise
  `"verified-email"` (Better Auth's default: a same-email sign-in links when the provider reports
  a verified email).
- `passkey`, `twoFactor`, `multiSession` — `true` when the `passkey`, `two-factor`, or
  `multi-session` plugin is in the final plugin list: set by the `passkey`, `twoFactor`, and
  `multiSession` config fields, or added through `plugins`. See
  [Auth features](../how-to/configure-better-auth.md#auth-features).

The values come from Better Auth's final context on each request, so `options` overrides and
plugin-registered providers are reflected.

**Set a first password (`POST {basePath}/terreno/set-password`):**

Every Better Auth server serves `POST {basePath}/terreno/set-password` (default
`/api/auth/terreno/set-password`) so a signed-in user who has no password, such as one who signed
up with a provider, can add one. Better Auth's own `setPassword` is server-only. `useAccountSecurity` from `@terreno/syncdb/auth` calls it from the password card's "Set a password" form.

| Request | Response |
| --- | --- |
| Body `{newPassword}` with a bearer or session cookie, and no password yet | `200 {status: true}` with `cache-control: no-store`; the user can now sign in with email and password |
| The user already has a password | `409` `PASSWORD_ALREADY_SET` (change it with `/change-password`). Of two concurrent sets, one succeeds and the other gets this 409; one credential row remains |
| No session, or a revoked one (the session is read from the database, not the cookie cache) | `401` |
| The session signed in longer ago than Better Auth's `session.freshAge` (a day by default) | `403` `SESSION_NOT_FRESH`: sign in again first, so a stolen old session cannot add a lasting password |
| Shorter than `emailAndPassword.minPasswordLength` (8) or longer than `maxPasswordLength` (128) | `400` `PASSWORD_TOO_SHORT` / `PASSWORD_TOO_LONG` |
| Email and password sign-in is off | `400` `EMAIL_PASSWORD_DISABLED` |

With a `userModel`, the new password is also set on the app User's passport-local-mongoose hash
(when the model has one), so `POST /auth/login` accepts it on dual-enrolled apps, and the request
records a `password-set` security event. The app User is the one whose `betterAuthId` matches, or
else the one with the same email, but only when the Better Auth email is verified and that User is
not linked to another Better Auth user. A successful `POST {basePath}/change-password` syncs the
same way and also bumps the app User's `tokenEpoch`, so the old password stops working at
`POST /auth/login` (which has no second factor) and outstanding JWT refresh tokens stop
refreshing (see
[Self-service events](account-security.md#self-service-events)). With the opt-in `rateLimit`, the
path is in the auth bucket.

**Challenge header (`X-Terreno-Auth-Challenge`):**

With `twoFactor` or `passkey` configured, a request that sends `X-Terreno-Auth-Challenge` (`-`
when empty) gets back the challenge cookies its response sets (`two_factor`, `trust_device`, the
passkey challenge, and `dont_remember` when it comes with a two-factor challenge) in the same
header, as URL-search-params `name=value` pairs with the signed cookie values; an empty value
means the cookie expired. Only values the response sets are carried. Such a sign-in that
answers with a two-factor challenge has no `set-auth-token`. The header is listed in
`Access-Control-Expose-Headers`. On `{basePath}/two-factor/*`, `/passkey/*`, and `/sign-in/*`,
the header's challenge cookies are merged into the request's cookies unless a real cookie of
the same name is present; other names, including session cookies, are ignored. The
`@terreno/syncdb/auth` bearer mode uses it; see
[Challenges without cookies](../explanation/authentication.md#challenges-without-cookies).

**Endpoints (when enabled):**
- `GET /api/auth/terreno/methods` — Enabled sign-in methods (public)
- `POST /api/auth/terreno/set-password` — Add a first password for the signed-in user
- `POST /api/auth/sign-up/email` — Email/password signup when registration is enabled
- `POST /api/auth/signin/email` — Email/password signin
- `GET /api/auth/signin/{provider}` — Initiate OAuth (google, github, apple)
- `GET /api/auth/callback/{provider}` — OAuth callback
- `POST /api/auth/signout` — Sign out
- `GET /api/auth/session` — Get session

**Environment variables:**
- `AUTH_PROVIDER` — Set to `"better-auth"` to enable (default: `"jwt"`)
- `BETTER_AUTH_SECRET` — Session encryption secret (required)
- `BETTER_AUTH_URL` — Base URL for auth server (required)
- `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` — Google OAuth (optional)
- `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` — GitHub OAuth (optional)
- `APPLE_CLIENT_ID` / `APPLE_CLIENT_SECRET` — Apple Sign In (optional)

**Learn more:** [Configure Better Auth](../how-to/configure-better-auth.md)

## Model Schema Conventions

### Required field descriptions

**Every field in a Mongoose schema must include a `description` property.** Descriptions are extracted by `mongoose-to-swagger` and included in the generated OpenAPI specification, making your API documentation and auto-generated SDK significantly more useful.

``````typescript
const schema = new mongoose.Schema<Document, Model>({
  title: {
    description: "The title of the item",
    type: String,
    required: true,
  },
  status: {
    description: "Current processing status",
    type: String,
    enum: ["pending", "active", "completed"],
    default: "pending",
  },
  ownerId: {
    description: "The user who owns this item",
    type: mongoose.Schema.Types.ObjectId,
    ref: "User",
    required: true,
  },
});
``````

### Writing good descriptions

- Keep them concise (one sentence is usually enough)
- Explain the field's purpose, not its type
- Use active voice: "The user who owns..." not "Owner of..."
- Include important constraints: "Email address (must be unique)"

### Benefits

Field descriptions appear in:
- [OpenAPI documents](#openapi-access)
- Generated SDK type definitions
- API documentation (Swagger UI if enabled)
- IDE autocomplete hints when using the SDK

## OpenAPI access

`TerrenoApp` requires a signed-in user in every environment. A valid JWT or Better Auth session grants access to `/openapi.json`, `/openapi.yaml`, `/openapi.yml`, component schemas, and validation. Swagger UI follows the same policy when enabled with `ENABLE_SWAGGER=true`.

To restrict the entire schema to administrators, configure the app at startup.

```ts
const app = new TerrenoApp({userModel: User, openApiAccess: "admin"});
```

| `openApiAccess` | Who can read the schema |
| --- | --- |
| `"authenticated"` (default) | Signed-in users. Missing credentials and anonymous accounts receive 401. |
| `"admin"` | Signed-in users with `admin === true`. Other signed-in users receive 403. |
| Permission array | Signed-in users who pass every `read` check. Others receive 403. |
| `"disabled"` | Nobody. The document routes and Swagger UI are unmounted. |
| `"public"` | Anyone, including anonymous callers. |

The policy controls the whole document. Endpoint permissions still apply to each API call. For SDK generation without a browser session, download the document with an authorized request and pass the saved JSON file to `terreno-syncdb-codegen --schema`.

## Mongoose Plugins

@terreno/api provides several Mongoose plugins to extend model functionality with common patterns.

### orgScopedPlugin

Adds a required indexed `organizationId` (ref `Organization`) to consumer schemas. Save fails
without an organization. Use this on tenant-scoped models; query scoping lands with org context.
After creation, `organizationId` is immutable — REST PATCH, admin writes, sync updates, and
direct `doc.save()` / `updateOne()` attempts to retarget another organization return HTTP 400
with title `organizationId cannot be changed`.

``````typescript
import {orgScopedPlugin} from "@terreno/api";

projectSchema.plugin(orgScopedPlugin);
``````

### findExactlyOne & findOneOrNone

**Critical:** Never use `Model.findOne` directly. Use these plugins instead to prevent ambiguous queries.

``````typescript
import {findExactlyOne, findOneOrNone} from "@terreno/api";

// In your schema
todoSchema.plugin(findExactlyOne);
todoSchema.plugin(findOneOrNone);

// Usage
const todo = await Todo.findExactlyOne({_id: id}); // Throws if 0 or multiple found
const maybeUser = await User.findOneOrNone({email}); // Returns null if none, throws if multiple
``````

**Why these matter:**
- `findOne()` returns a **random document** if multiple match (non-deterministic)
- `findExactlyOne()` throws `APIError` (404) if none found, (500) if multiple found
- `findOneOrNone()` returns `null` if none found, throws (500) if multiple found

### upsertPlugin

Create or update a document atomically.

``````typescript
import {upsertPlugin, type HasUpsert} from "@terreno/api";

todoSchema.plugin(upsertPlugin);

// TypeScript: Extend your model interface
interface TodoModel extends DefaultModel<TodoDocument>, HasUpsert<TodoDocument> {}

// Usage
const todo = await Todo.upsert(
  {userId: user._id, taskId: task.id}, // Conditions
  {status: "completed", completedAt: new Date()} // Update
);
// Creates new if none exists, updates if found, throws if multiple match
``````

### DateOnly Schema Type

Custom Mongoose type for date-only fields (no time component).

``````typescript
import {Schema} from "mongoose";
import {DateOnly} from "@terreno/api";

// IMPORTANT: Register early in your app entry point (before models are loaded)
(Schema.Types as any).DateOnly = DateOnly;

// Then use in schemas
const eventSchema = new Schema({
  eventDate: {
    type: Schema.Types.DateOnly,
    description: "Date of the event (no time component)",
  },
});

// Automatically strips time when setting or fetching
event.eventDate = new Date("2026-02-15T14:30:00Z");
console.log(event.eventDate); // 2026-02-15T00:00:00.000Z
``````

**Features:**
- Automatically converts to UTC midnight
- Supports comparison operators (`$gt`, `$gte`, `$lt`, `$lte`)
- Throws `CastError` for invalid dates

### createdUpdatedPlugin

Adds `created` and `updated` timestamp fields with automatic management.

``````typescript
import {createdUpdatedPlugin} from "@terreno/api";

schema.plugin(createdUpdatedPlugin);

// Adds two fields:
// - created: Date (set on first save)
// - updated: Date (set on every save/update)

// Disable for specific saves
doc.disableCreatedUpdatedPlugin = true;
await doc.save();
``````

### isDeletedPlugin

Soft delete support with automatic query filtering.

``````typescript
import {isDeletedPlugin, type IsDeleted} from "@terreno/api";

schema.plugin(isDeletedPlugin, false); // Default: not deleted

// Adds:
// - deleted: boolean (default: false)
// - Automatic filtering in find() and findOne() queries

// Normal queries exclude deleted docs
const todos = await Todo.find({}); // Only non-deleted

// Explicitly query deleted docs
const deleted = await Todo.find({deleted: true});

// Soft delete
todo.deleted = true;
await todo.save();
``````

modelRouter create and update (REST, MCP tools, and sync mutations) drop `deleted` from the
client body. Only `DELETE` sets it, so soft delete always needs `delete` permission and runs
`preDelete` / `postDelete`. A `preCreate` or `preUpdate` hook can still set `deleted` on
purpose.

### isDisabledPlugin

Disable user accounts (returns 401 for disabled users).

``````typescript
import {isDisabledPlugin} from "@terreno/api";

userSchema.plugin(isDisabledPlugin, false);

// Adds disabled: boolean field
user.disabled = true;
await user.save();
// User will receive 401 on authentication attempts
``````

### baseUserPlugin

Base fields for user models.

``````typescript
import {baseUserPlugin, type BaseUser} from "@terreno/api";

userSchema.plugin(baseUserPlugin);

// Adds:
// - email: string (indexed)
// - admin: boolean (default: false)
``````

### emailVerificationPlugin

Opt-in `emailVerified` boolean for user schemas. Defaults to `false` so existing users stay
unverified until they complete the verification flow. Apply this plugin; do not add the
field by hand.

``````typescript
import {emailVerificationPlugin, type EmailVerified} from "@terreno/api";

userSchema.plugin(emailVerificationPlugin);

// Adds:
// - emailVerified: boolean (default: false)
``````

### firebaseJWTPlugin

Firebase authentication integration.

``````typescript
import {firebaseJWTPlugin} from "@terreno/api";

userSchema.plugin(firebaseJWTPlugin);

// Adds:
// - firebaseId: string (indexed)
``````

### Default Plugin Bundle

Many schemas use these together:

``````typescript
import {createdUpdatedPlugin, isDeletedPlugin, findExactlyOne, findOneOrNone} from "@terreno/api";

export const addDefaultPlugins = (schema) => {
  schema.plugin(createdUpdatedPlugin);
  schema.plugin(isDeletedPlugin);
  schema.plugin(findExactlyOne);
  schema.plugin(findOneOrNone);
};

// Apply to all schemas
todoSchema.plugin(addDefaultPlugins);
``````

## Organizations

Organizations are **opt-in**. Existing and single-tenant apps omit them: do not pass
`organizations: true` to `createAccess` or `TerrenoApp`, and do not register `OrgsApp`.
New apps from `create-terreno-app` enable organizations by default.

| App kind | What to do |
| --- | --- |
| Existing / single-tenant | Leave `createAccess` and `TerrenoApp` without `organizations`. No `operator` seed, no membership grants, no `/orgs` routes. |
| New app (bootstrap) | Generated `backend/src/access.ts` uses `createAccess({ organizations: true })`. `TerrenoApp({ organizations: true, accessControl: access })` mounts `OrgsApp`. Seed creates a default org and makes `admin@example.com` an `operator` and `org-admin`. |
| Existing app adopting orgs | `createAccess({ organizations: true })`, `await access.roles.seedDefaults()`, and `TerrenoApp({ organizations: true, accessControl })` or `.register(new OrgsApp({ access, userModel }))`. |

`Organization` and `Membership` models register on first use, not when you import `@terreno/api`.

Native `Organization` and `Membership` models live in `@terreno/api`.

| Model | Fields |
| --- | --- |
| `Organization` | `name` (required), `slug` (unique, generated from name), `ownerId`, `settings` (app-defined; Mixed until you register a nested schema), `disabled` |
| `Membership` | `organizationId`, `userId`, `roleName` (`org-admin` \| `member`, default `member`), `status` (`active` \| `suspended`) |

Compound unique index: `(organizationId, userId)`. Duplicate memberships throw a Mongo duplicate-key error.

`Membership` statics: `findActiveForUser`, `isOrgAdmin`, `isMember` (active rows only). Per-org
`org-admin` is stored on Membership, not on `user.roles`.

### Organization.settings

Do not add top-level fields to the native `Organization` model. Extend `settings`:

| Helper | Role |
| --- | --- |
| `createOrganizationSettingsSchema(definition)` | Nested schema with `_id: false` and `strict: "throw"` |
| `registerOrganizationSettings(schema)` | Validate settings on create/save/PATCH. Call with no argument to clear |
| `organizationSettingsOf(organization)` | Type-safe read; defaults to `{}` |
| `OrganizationSettings` | Empty interface for `declare module "@terreno/api"` merging |

Pass `settingsSchema` on `TerrenoApp({ organizations: { settingsSchema } })` or `new OrgsApp({ settingsSchema })`. Keep settings fields optional or defaulted so existing documents still save. See [Add organizations](../how-to/add-organizations.md#3-type-organization-settings).

### OrgsApp routes

| Method | Path | Required access |
| --- | --- | --- |
| `POST` | `/orgs` | `organization:create` |
| `GET` | `/orgs` | `organization:list` |
| `GET` | `/orgs/mine` | Active org-admin membership, operator, or superadmin (disabled orgs omitted) |
| `GET` | `/orgs/:id` | `organization:read` in that org |
| `PATCH` | `/orgs/:id` | `organization:update`; disabling also requires `organization:disable` |
| `DELETE` | `/orgs/:id` | `organization:delete` |
| `GET` / `POST` | `/orgs/:id/members` | `organization:manageMembers` |
| `PATCH` / `DELETE` | `/orgs/:id/members/:memberId` | `organization:manageMembers`; cannot remove or demote the last org-admin |

Creating an organization does not create a membership automatically. Member
attach accepts an existing `userId` or email (case-insensitive); it does not send
an invitation. Disabling or deleting an organization suspends its memberships.
Member attach, update, and remove routes reject disabled organizations with 403.
Operators may still `GET` and `PATCH /orgs/:id` on a disabled organization to
re-enable it; `GET /orgs` continues to list disabled organizations.

### Request organization context

Tenant-scoped routes run `orgContextMiddleware({required: true})` after auth, then
`queryFilter: OrgQueryFilter`.

| Condition | Result |
| --- | --- |
| `X-Organization-Id` present, organization disabled | 403 `Organization is disabled` |
| `X-Organization-Id` present, caller is `operator`/`superadmin` or an active member, org enabled | `req.organization` set |
| `X-Organization-Id` present, caller is not a member and not a platform org actor | 403 |
| Tenant-scoped route, `operator`/`superadmin`, header omitted | 400 |
| Caller is `org-admin` of exactly one enabled org, header omitted | that org is inferred |
| Caller is `org-admin` of many orgs, header omitted | 400 |
| Otherwise on tenant-scoped routes | 403 |

`OrgQueryFilter` always ANDs `{organizationId: context.id}`. Client `organizationId` query params
and `$or` cannot list another org.

`user.admin` is not operator. Platform org actors are `user.roles` containing `operator` or
`superadmin`.

Use `Permissions.IsOrganizationMember` on read, update, and delete methods for
tenant models. It requires the object's `organizationId` to match the active
request organization context (AsyncLocalStorage from `orgContextMiddleware`, and
from `X-Organization-Id` on `POST /sync/mutate`) for every caller. Platform actors (`operator` / `superadmin`) then pass; members
must also hold an active Membership in that organization. Direct `GET` / `PATCH`
by document id does not apply `OrgQueryFilter`, so this object-level check is
what blocks cross-tenant reads and writes. `getOrgContext()` exposes the
resolved organization to create hooks so they can overwrite client-provided
organization ids. Duplicate organization names that generate the same slug,
including slugs still held by soft-deleted organizations, return **409**
`Organization name already in use` on `POST /orgs` and on rename
via `PATCH /orgs/:id`. See [Add organizations](../how-to/add-organizations.md)
for complete route wiring.

### Organization RBAC

`terrenoStatements.organization` actions: `create`, `list`, `read`, `update`, `delete`,
`manageMembers`, `disable`.

| Role | Where it lives | Organization grants |
| --- | --- | --- |
| `superadmin` | `user.roles` | `*` (includes every organization action) |
| `operator` | seeded locked `user.roles` when `createAccess({ organizations: true })` | all `organization` actions, plus `admin:access` and `user:list\|read\|update` |
| `org-admin` | `Membership.roleName` in the current org context | `organization:read\|update\|manageMembers` and `admin:access` |
| `admin` | `user.roles` | none of `organization:*` |

`createAccess({ organizations: true })` prepends a membership permission source (`ttlMs: 0`) and
seeds the locked `operator` role. Without that flag, membership `org-admin` grants nothing extra
and `operator` is not seeded. Putting `org-admin` on `user.roles` does not grant those permissions.
Permission cache keys include the current organization id and membership role so org-admin grants
do not leak across orgs.

``````typescript
import {createAccess, Membership, Organization, terrenoStatements} from "@terreno/api";

const access = createAccess({
  connection: mongoose.connection,
  organizations: true,
  statements: terrenoStatements,
  userModel: User,
});

const org = await Organization.create({name: "Acme Corp", ownerId: user._id});
// org.slug === "acme-corp"

await Membership.create({
  organizationId: org._id,
  roleName: "org-admin",
  userId: user._id,
});
``````

### AI observability RBAC

`terrenoStatements` includes domain-neutral resources for `@terreno/ai` `ObservabilityApp`
routes. Pass `accessControl` from `createAccess` on `ObservabilityApp` to enforce them; omit
`accessControl` to keep legacy `user.admin` / `Permissions.IsAdmin` behavior.

| Resource | Actions |
| --- | --- |
| `aiPrompt` | `list`, `read`, `create`, `update`, `promote`, `playground` |
| `aiTrace` | `list`, `read` |
| `aiReview` | `list`, `read`, `score`, `assign` |
| `aiDataset` | `create`, `list`, `read`, `update`, `delete` |
| `aiEvaluator` | `create`, `list`, `read`, `update`, `delete` |
| `aiExperiment` | `list`, `read`, `create`, `promote` |

Human-readable labels for every framework permission live in `terrenoStatementDescriptions`.
Each action's label is optional. `createAccess({ statementDescriptions })` merges app labels
over those defaults: an app string replaces the framework label for that action, and a blank
string is ignored. `adminModelDescriptions` and `modelCrudDescriptions` build the admin
read/write/writeOwned labels and the model CRUD labels. `GET /rbac/statements` returns the
merged map as `data.statementDescriptions` next to `data.statements`. The admin roles screen
shows a label beside its action badge, and in the role editor under the action name.

| Role | Observability grants |
| --- | --- |
| `superadmin` | `*` (every action on every resource) |
| `admin` (seeded) | Full grants on all six resources |
| `auditor` | Read-only sentinel expands to `list` and `read` on each observability resource (no `admin:access`) |
| `aiObservabilityViewer` (example-backend only) | `admin:access` plus `list` and `read` on each observability resource |
| `aiObservabilityOperator` (example-backend only) | `admin:access` plus full grants on each observability resource |

The seeded `auditor` role does **not** include `admin:access`. Observability `list` / `read`
grants alone do not open the admin shell — compose a consumer role (for example
`auditor` + `admin: ["access"]`, or a custom role) when operators should browse observability
screens.

Re-seeding default roles does not overwrite customized unsealed roles, except seeded
`admin` and `auditor`: on each `seedDefaults`, Terreno **merges** missing observability
actions into stored permissions (`admin` — full grants; `auditor` — `list` and `read` per
resource) without removing consumer-defined grants on other resources.

`seedDefaults` is safe to call on every boot. It reads all seeded roles (Terreno defaults plus
`defaultRoles`) in one query, compares each against what the code would write, and sends one
`bulkWrite` with only the roles that differ. A catalog that is already seeded costs one `find` and
no writes. New roles are upserts on `name`, so several services seeding an empty collection at once
do not fail on the unique index.

When `accessControl` is configured, each observability HTTP route checks `admin:access` and
the mapped resource action. Callers with `user.admin === true` still receive full access
(legacy compatibility). RBAC-only operators need `admin:access` plus the exact action for
mutations. Route mapping (for example prompt label moves → `aiPrompt:promote`, review
submit → `aiReview:score`) is documented in [AI reference — Observability](ai.md#observability).

### RBAC role edits

`PATCH /rbac/roles/:name` (`access.roles.update`) requires `rbac:manageRoles` and never lets the
actor hand out permissions it does not hold. A `permissions` key must be an object of action lists
valid for the statements; any other value (`false`, `0`, `""`, `null`, an array) is a 400
`Invalid permissions`. The actor must hold the role's current grants plus the new ones, so emptying
a role (`{permissions: {}}`) still needs every permission the role had. Users hold roles by name,
so a rename (`{name}`) is checked like a permission edit:

- Locked and sealed roles cannot be renamed (400).
- The actor must hold every permission of the role being renamed (403 `Cannot grant permissions
  you do not hold`).
- The new name must not belong to another role or appear in any user's `roles` (409).
- Users holding the old name, and other roles' `excludesRoles` entries, move to the new name, so
  holders keep the same grants.

A `PermissionSource` that returns role names keeps returning the old name after a rename; update
the source's mapping in the same change.

### RBAC user identity writes

`terrenoStatements.user` includes `updateIdentity`. With `accessControl` set, a write that changes
another user's identity field needs `user:updateIdentity` in addition to `user:update`. Without it
the write fails with 403 `Missing user:updateIdentity permission`. The field is not silently
dropped. The identity fields are `USER_IDENTITY_FIELDS`: `email`, `disabled`, `betterAuthId`,
`githubId`, and `emailVerified`, plus dotted paths into them.

- The check runs on modelRouter `PATCH`, array operations, non-GET instance actions (on the
  request body), sync and MCP updates (including admin-window mutations that skip modelRouter
  permissions), and AdminApp `PATCH` and bulk-patch.
- A key whose value equals the target's current value is not a change. A client that sends the
  whole record back, unchanged email included, still succeeds. Unset, `null`, `""`, and `false`
  count as the same empty value.
- Not checked: writes to the actor's own record (`PATCH /auth/me` has its own guards), writes
  without an actor (server-internal calls), legacy `admin: true` actors, and creates. A
  `user:create` holder can still create a user with an email.

| Role | `user:updateIdentity` |
| --- | --- |
| `superadmin` | Yes, through `*` |
| `admin` (seeded) | Yes, for new seeds |
| `operator` (organizations) | No |
| `auditor`, `member` | No |

`seedDefaults` does not add new `user` actions to an `admin` role that is already stored. It only
merges observability actions. In an existing deployment, add `updateIdentity` to the stored `admin`
role's `user` actions (and to any custom role that should manage identities) with
`PATCH /rbac/roles/admin` or a migration. Until then, RBAC `admin` holders get 403 when they change
another user's email or disabled flag. An app that overrides the `user` statement in its own
statements must list `updateIdentity` for any role to hold it.

### RBAC permission sources

`createAccess({sources})` adds `PermissionSource`s (IdP or ABAC lookups) whose `getGrants` returns
`roles`, `permissions`, and `deny`. When `getGrants` throws, the source's `staleOnFailure` applies
(default `"deny"`: drop its additive grants, keep local `user.roles`) once this process knows the
source's deny posture for the user. Under every policy:

- The last `deny` set a source returned for a user stays in force while the source is down. It is
  kept apart from the grant caches, so `invalidateCache` (every role edit) and permission-cache
  eviction do not lift it. A later successful fetch without `deny` clears it.
- A permission set resolved while any source was failing is not cached, so recovery takes effect
  on the next check.
- A process with no last-known deny for the user (a new instance, or the posture was evicted)
  fails closed by default: the check throws 503 `Permission source unavailable`, because the
  source's deny is unknown. `failClosedWhenDenyUnknown` defaults to `true`.
- Set `failClosedWhenDenyUnknown: false` on additive-only sources that never return `deny` (IdP
  role mappings, membership lookups). Their cold failure then drops only their grants and local
  roles apply. The built-in organization membership source (`createAccess({organizations: true})`)
  sets it.
- Dropped grants make a user look less privileged, which is safe for the user being authorized
  but not for the target of "may this actor act on that user?". Pass
  `access.getPermissions({user, requireComplete: true})` for such a target: when a failed source's
  grants were dropped (not served from a `"use-stale"` cache), it throws 503
  `Permission source unavailable` instead of returning the partial set. The account-security
  reach check, the RBAC user-write guard, and the RoleManager target-privilege rule
  (`access.roles.assign`, `unassign`, `previewAssignment`, and `assertCanModifyUser`, so also
  `PUT /rbac/users/:id/roles` and admin user writes) resolve their target this way.

## Request Validation

@terreno/api provides runtime validation of incoming requests against OpenAPI schemas using [AJV](https://ajv.js.org/). Validation is opt-in and can be enabled globally or per-route.

### Enabling Validation

Call `configureOpenApiValidator()` at server startup to enable validation:

``````typescript
import {configureOpenApiValidator, TerrenoApp} from "@terreno/api";

// Enable validation before building the app
configureOpenApiValidator({
  removeAdditional: true,
  coerceTypes: true,
  logValidationErrors: true,
  onAdditionalPropertiesRemoved: (props, req) => {
    logger.warn(`Stripped properties: ${props.join(", ")} on ${req.method} ${req.path}`);
  },
});

// Routes registered on the app validate automatically when enabled
new TerrenoApp({userModel: User}).register(todoRouter).start();
``````

**Configuration options:**

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `validateRequests` | boolean | `true` | Enable request body validation |
| `validateResponses` | boolean | `false` | Enable response validation (performance cost) |
| `coerceTypes` | boolean | `true` | Convert types (e.g., `"123"` → `123`) |
| `removeAdditional` | boolean | `true` | Strip properties not in schema |
| `logValidationErrors` | boolean | `true` | Log validation failures |
| `onValidationError` | function | throws APIError | Custom error handler |
| `onAdditionalPropertiesRemoved` | function | undefined | Callback when props are stripped |

### Using with modelRouter

When validation is enabled globally, modelRouter automatically validates create and update requests.

Create (POST) enforces Mongoose required fields. Update (PATCH) is partial: present fields are type-checked, but omitted required fields are allowed so a client can send `{completed: true}` without repeating `title`.

``````typescript
import {modelRouter, Permissions} from "@terreno/api";

router.use("/todos", modelRouter(Todo, {
  permissions: {
    create: [Permissions.IsAuthenticated],
    update: [Permissions.IsOwner],
  },
  // Validation happens automatically based on Mongoose schema
}));
``````

### Builder validation

Call `.withValidation()` before `.build()` so body and query checks run in the same handler that documents the route. `build()` still returns one Express `RequestHandler`, so callers can nest it in a middleware array. OpenAPI metadata stays on that handler, so the route remains in `/openapi.json`.

### Manual Validation

For custom routes, use validation middleware directly:

``````typescript
import {validateRequestBody, validateQueryParams, createOpenApiBuilder} from "@terreno/api";

router.post("/search", [
  createOpenApiBuilder()
    .withRequestBody({
      query: {type: "string", required: true},
      filters: {type: "object"},
    })
    .build(),
  validateRequestBody({
    query: {type: "string", required: true},
    filters: {type: "object"},
  }),
  asyncHandler(async (req, res) => {
    // req.body is validated and coerced
    const {query, filters} = req.body;
    return res.json({results: []});
  }),
]);
``````

### Validating Query Parameters

``````typescript
import {validateQueryParams} from "@terreno/api";

router.get("/items", [
  validateQueryParams({
    limit: {type: "number"},
    status: {type: "string", enum: ["active", "inactive"]},
  }),
  asyncHandler(async (req, res) => {
    // req.query is validated and type-coerced
    const {limit, status} = req.query;
    return res.json({items: []});
  }),
]);
``````

### Combined Validation

Validate both body and query in a single middleware:

``````typescript
import {createValidator} from "@terreno/api";

router.post("/search", [
  createValidator({
    body: {query: {type: "string", required: true}},
    query: {limit: {type: "number"}, page: {type: "number"}},
  }),
  asyncHandler(async (req, res) => {
    // Both req.body and req.query are validated
    return res.json({results: []});
  }),
]);
``````

### Model-based Validation

Generate validators directly from Mongoose models:

``````typescript
import {validateModelRequestBody, getSchemaFromModel} from "@terreno/api";

// Use model schema for validation
router.post("/todos", [
  authenticateMiddleware(),
  validateModelRequestBody(Todo),
  asyncHandler(async (req, res) => {
    // req.body validated against Todo schema
    const todo = await Todo.create(req.body);
    return res.json({data: todo});
  }),
]);
``````

### Validation Behavior

**When `removeAdditional: true`:**
- Extra properties are silently removed from request body
- `onAdditionalPropertiesRemoved` callback fires if configured
- Useful for preventing client-side injection of unexpected fields

**When `coerceTypes: true`:**
- Query strings are converted to correct types (`"10"` → `10`)
- Request body values are coerced when possible
- Reduces type mismatch errors from URL parameters

**Error response format:**
``````json
{
  "errors": [{
    "status": "400",
    "title": "Request validation failed",
    "detail": "/body/email: must be a valid email",
    "source": {"pointer": "/body"},
    "meta": {
      "validationErrors": "[{\"path\":\"/email\",\"message\":\"must be a valid email\"}]"
    }
  }]
}
``````

**Performance considerations:**
- Validators are compiled once and cached
- Minimal overhead after first request (~1-2ms for typical schemas)
- Response validation is disabled by default due to performance cost
- Use in development/staging to catch API contract violations

**Learn more:** See `api/src/openApiValidator.ts` for advanced usage and `api/src/api.ts` for modelRouter integration.

### Validation fields left out of request bodies

Fields listed in `validation.excludeFromCreate` and `validation.excludeFromUpdate` are left out of the OpenAPI POST and PATCH request schemas of every `modelRouter`, so generated SDKs do not offer them. Use this for server-owned fields a client must not write.

## describeModel

Walk a Mongoose model once and get a canonical field graph (`ModelDescription`). OpenAPI, admin config, and MCP Zod tools format that graph instead of re-walking `schema.paths`.

``````typescript
import {
  describeModel,
  describeModelForRouter,
  modelDescriptionToOpenApiSpec,
  modelDescriptionToAdminFields,
  fieldDescriptionToZodType,
} from "@terreno/api";

const description = describeModel(Todo);
const openApi = modelDescriptionToOpenApiSpec(description);
const adminFields = modelDescriptionToAdminFields(description);
``````

### Field kinds

| Kind | Description |
|------|-------------|
| `string` | String (optional `enum`) |
| `number` | Number |
| `boolean` | Boolean |
| `date` | Date (OpenAPI `date-time`) |
| `dateOnly` | Terreno DateOnly type |
| `objectId` | ObjectId with optional `ref` |
| `embedded` | Subdocument or array of subdocuments |
| `mixed` | Schema.Types.Mixed |
| `map` | Map type (`item` is the `of` kind; omitted `of` is `mixed`) |

Each field includes `required`, optional `description`, `isArray`, nested `item` / `fields`, and `system` for `_id`, `__v`, `created`, `updated`, `deleted`.

`describeModelForRouter(model, options)` adds `writableOnCreate` and `writableOnUpdate` using the same rules as MCP system-field exclusions and router validation / field views.

Set `hideFromOpenApi: true` on a schema path to keep a server-only field out of `describeModel` output and the schema metadata built from it. It does not strip the value from responses.

`getOpenApiSpecForModel` builds HTTP body schemas from `ModelDescription`; populate merging for referenced models is unchanged.

See [Schema metadata explanation](../explanation/schema-metadata.md).

## Middleware

### Error middleware

`TerrenoApp` ends the app with `apiUnauthorizedMiddleware`, `apiErrorMiddleware`,
and `apiFallthroughErrorMiddleware`, in that order. `apiErrorMiddleware` answers with a JSONAPI
error body for these errors:

| Error | Status | Title |
|-------|--------|-------|
| `APIError` (or a subclass) | its `status` | its `title` |
| Mongoose `ValidationError` or `CastError` | 400 | `Validation failed`, with `meta.fields` |
| Malformed JSON or urlencoded body (`entity.parse.failed`) | 400 | `Malformed request body` |
| Body over the parser `limit` (`entity.too.large`, `parameters.too.many`) | 413 | `Request body too large` |
| Unsupported body charset or encoding | 415 | `Unsupported request body encoding` |
| Aborted or truncated body (`request.aborted`, `request.size.invalid`) | 400 | `Request body incomplete` |

Body-parser errors keep the parser's message in `detail`, are logged at `warn`, and skip Sentry.
`bodyParserErrorToAPIError(err)` and `mongooseErrorToAPIError(err)` are exported for custom error
handlers; each returns `null` for errors it does not handle. Anything else reaches
`apiFallthroughErrorMiddleware`, which logs `Fallthrough error: <error>` with the stack at `error`
level and answers `500 {"status":500,"title":"Internal server error"}`.

### openApiEtagMiddleware

Adds ETag support to the `/openapi.json` endpoint for efficient caching.

``````typescript
import {openApiEtagMiddleware} from "@terreno/api";

// TerrenoApp mounts it for you; add it yourself only on a plain Express app,
// before the OpenAPI middleware
app.use(openApiEtagMiddleware);
``````

**Features:**
- Generates SHA-256 ETag from OpenAPI spec content
- Returns `304 Not Modified` when spec hasn't changed
- Reduces bandwidth for clients polling OpenAPI spec
- Automatically included by `TerrenoApp`

**Benefits:**
- SDK code generation tools can skip regeneration if spec unchanged
- Faster frontend builds in CI/CD pipelines
- Reduced server load for large OpenAPI specs

### sentryAppVersionMiddleware

Captures app version from request headers and adds to Sentry scope for error filtering.

``````typescript
import {sentryAppVersionMiddleware} from "@terreno/api";

app.use(sentryAppVersionMiddleware);
``````

**Expected header:** `App-Version: 1.2.3`

**Sentry tag:** `app_version: 1.2.3`

**Use case:** Filter Sentry errors by app version to identify version-specific bugs.

### SENTRY_V10_DATA_COLLECTION

`@sentry/bun` 11 collects more request and user data by default than 10 did. Pass this
baseline as `dataCollection` to keep the 10.x behavior: no cookies, bodies, user info, query
data, or AI inputs/outputs, and IP-like headers denied.

Import it from the `@terreno/api/sentry` subpath, not the package root. That module loads
neither express nor mongoose, so your instrument file can read it before `Sentry.init` without
stopping Sentry from patching them. `initErrorTracking` is on the same subpath.

``````typescript
import * as Sentry from "@sentry/bun";
import {SENTRY_V10_DATA_COLLECTION} from "@terreno/api/sentry";

Sentry.init({dataCollection: SENTRY_V10_DATA_COLLECTION, dsn: process.env.SENTRY_DSN});
``````

## Logging & Tracing

@terreno/api ships a Winston-based logger plus two helpers — **scoped loggers** and
**feature-flagged loggers** — and automatic **request correlation** so a single request or
background job can be followed across many log lines, both in plain-text consoles and in structured
transports (Google Cloud Logging, Sentry).

To start Sentry or a GlitchTip server with privacy-safe defaults, call `initErrorTracking(options?)`
once before building the app; see [Track errors with Sentry or GlitchTip](../how-to/error-tracking.md).

> Never use `console.log` for permanent server logs — use `logger` or a scoped logger. Request
> logging already redacts password, token, secret, code, note, and reason fields in bodies and
> query strings;
> never log secrets, full auth tokens, or raw passwords.

### Quick reference

| Export | Purpose |
|--------|---------|
| `logger` | Global logger: `debug` / `info` / `warn` / `error` / `catch`. |
| `createScopedLogger(options)` | Logger that prepends a `prefix` and/or attaches `labels` to every line. |
| `createFeatureFlaggedLogger(options)` | Wraps a logger behind an `isEnabled()` gate (feature flags, env, etc.). |
| `setupLogging(options)` | Configures transports and levels (console/file + custom transports). |
| `formatLogContextSuffix(fields)` | Builds the trailing ` key=value` suffix (for custom formatters/tests). |
| `runWithRequestContext(ctx, cb)` | Opens a correlation scope for jobs/scripts (HTTP gets one automatically). |
| `getCurrentLogContext()` | Reads the active correlation fields as a plain object. |
| `REQUEST_CONTEXT_ATTRIBUTE_NAMES` | Header names for propagating correlation to other services. |

### The global logger

``````typescript
import {logger} from "@terreno/api";

logger.info("Server started", {port: 4000});
logger.warn("Slow query", {ms: 500});
logger.error("Failed to process", {error});
logger.debug("Request details", {body: req.body});

// `.catch` logs and captures the exception — handy as a promise handler:
await chargeCard(id).catch(logger.catch);
``````

Each method writes through Winston (console/file transports) and, when `USE_SENTRY_LOGGING=true`,
mirrors the line to Sentry with the active request context attached.

### Scoped loggers

Use **`createScopedLogger`** when a handler, job, or service runs multiple steps and you want a
consistent prefix and/or extra dimensions on every line. Create the logger once and reuse the same
instance for the whole operation so every line shares identifiers.

``````typescript
import {createScopedLogger} from "@terreno/api";

const log = createScopedLogger({
  prefix: "[InvoicePay]",
  labels: {invoiceId: invoice._id.toString(), attempt: String(attemptNumber)},
});

log.info("Starting capture");
log.warn("Stripe rate limited, backing off");
await capture(invoice).catch(log.catch);
``````

This produces lines like:

``````text
info: [InvoicePay] Starting capture invoiceId=665f… attempt=1 requestId=…
``````

- **`prefix`** — prepended to the human-readable message (easy grep / Log Explorer text search) and
  also stored as the Winston metadata field **`terrenoLogPrefix`** so structured transports get it
  as its own field, not only embedded in `message`.
- **`labels`** — normalized to strings and stored as the Winston metadata field **`terrenoLabels`**.
  They appear in the same ` key=value` suffix as request fields and are emitted as discrete fields
  for structured transports (for example `@google-cloud/logging-winston`).

**Reserved keys:** do not use label keys that collide with framework metadata — `requestId`,
`jobId`, `sessionId`, `userId`, `traceId`, `spanId`, `terrenoLogPrefix`, `terrenoRequestLog`,
`terrenoLabels`. Prefer domain names: `invoiceId`, `syncBatchId`, `webhookDeliveryId`.

If both `prefix` and `labels` are empty, `createScopedLogger({})` returns the global `logger` (the
same object).

### Feature-flagged (toggle) logging

Use **`createFeatureFlaggedLogger`** to keep verbose diagnostics in the code but silent until a
flag turns them on — no redeploy required. All `debug` / `info` / `warn` / `error` calls are
dropped while `isEnabled()` returns false.

`isEnabled` is evaluated on **every** call, so flags can flip without a process restart. Wire it to
any source: an environment variable, a cached/remote flag map, or a call into a feature-flag service
from your app.

``````typescript
import {createFeatureFlaggedLogger, createScopedLogger} from "@terreno/api";

const jobLog = createFeatureFlaggedLogger({
  isEnabled: () => process.env.JOB_TRACE_LOGS === "true",
  target: createScopedLogger({prefix: "[Job]", labels: {jobName: "nightly-sync"}}),
});

jobLog.info("step 1"); // silent unless JOB_TRACE_LOGS=true
``````

Driving it from a feature-flag service in app code:

``````typescript
const debugLog = createFeatureFlaggedLogger({
  isEnabled: () => flags.isEnabled("debug.billing"),
  target: createScopedLogger({prefix: "[Billing]"}),
  gateCatch: true, // also silence `catch` while the flag is off
});
``````

Options:

| Option | Default | Description |
|--------|---------|-------------|
| `isEnabled` | — (required) | `() => boolean` predicate; checked on every log call. |
| `target` | global `logger` | The `ScopedLogger` (or `logger`) that receives forwarded lines. |
| `gateCatch` | `false` | When `false`, `catch` still records errors while disabled (so `promise.catch(log.catch)` keeps working). Set `true` to silence `catch` too. |

> `@terreno/api` deliberately does **not** import a feature-flags package — you pass the predicate.
> This avoids a package cycle and lets the gate read from anywhere.

### How loggers correlate

While a request or job scope is active, **every** log line — from `logger`, a scoped logger, or a
feature-flagged logger — is automatically enriched with correlation fields. You never thread them
through function arguments. This is built on Node's `AsyncLocalStorage` (see `requestContext.ts`).

What you get:

- **HTTP requests**: `requestContextMiddleware` (mounted early by `TerrenoApp`)
  resolves a `requestId` from incoming headers (`x-request-id`, `x-correlation-id`,
  `x-cloud-trace-context`, W3C `traceparent`, …) or generates one, echoes it back as the
  `X-Request-ID` response header, and runs the request inside the scope. After auth runs, `userId`
  and `sessionId` are added.
- **Correlation fields**: `requestId`, `jobId`, `sessionId`, `userId`, `traceId`, `spanId` (when
  available) are merged onto every line as top-level Winston metadata.
- **Credential type**: `getCurrentRequestContext()?.credential` records how the caller
  authenticated (see [Request credential](#request-credential)). It is also a Sentry tag.
- **Structured object**: every line also carries **`terrenoRequestLog`**: `{requestId, userId}`
  (with `userId: null` for anonymous requests) so Log Explorer and BigQuery can always filter on a
  single nested object. This object is structured metadata only — it is not repeated in the
  plain-text suffix.
- **Plain-text suffix**: console/file lines append a ` key=value` suffix built by
  `formatLogContextSuffix`, including `logPrefix=…` and any scoped `labels`.

Correlating background jobs, cron tasks, and scripts — wrap the work in `runWithRequestContext` so
it gets the same treatment as an HTTP request:

``````typescript
import {createScopedLogger, runWithRequestContext} from "@terreno/api";

await runWithRequestContext({jobId: "nightly-sync"}, async () => {
  const log = createScopedLogger({prefix: "[NightlySync]"});
  log.info("started"); // every line includes jobId + a generated requestId
  await sync();
});
``````

Propagating correlation to other services (so the same `requestId` / `traceId` follows the call):

``````typescript
import {getCurrentRequestContextAttributes} from "@terreno/api";

await fetch(downstreamUrl, {headers: getCurrentRequestContextAttributes()});
``````

### Request credential

`getCurrentRequestContext()?.credential` says which credential authenticated `userId`. Permission
functions receive only `(method, user, obj)`, so read it from the request context when an
operation must tell the user's own session apart from a delegated agent:

| Value | Set when |
| --- | --- |
| `"jwt"` | A Terreno JWT bearer authenticated the request (REST or `/mcp`) |
| `"better-auth-session"` | A Better Auth session authenticated the request (REST or `/mcp`) |
| `"mcp-service-token"` | An `mcp_` service token authenticated a `/mcp` call |
| `"oauth"` | An MCP OAuth access token (`mcpat_`) authenticated a `/mcp` call |

It is `undefined` for anonymous requests and for jobs. The JWT and Better Auth middlewares set it
for REST; the MCP server sets it on `/mcp` before any tool runs. `extractAuthFromHeaders` returns
the same `{user, credential}` pair for custom MCP mounts, plus `scopes` for an OAuth token.

For an `"oauth"` credential, `getCurrentRequestContext()?.oauthScopes` lists the scopes the
token was granted. With `mcpOAuth.grants` set, Terreno limits tools by scope itself (see
[MCP OAuth grants](#mcp-oauth-grants)). An app on `mcpOAuth.scopesSupported` without grants gets
no enforcement: add `requireOAuthScope(scope)` to the permissions of each action or method that
needs it. It refuses an OAuth token without `scope` and lets every other credential through.

``````typescript
import {Permissions, requireOAuthScope} from "@terreno/api";

permissions: {
  create: [Permissions.IsAuthenticated, requireOAuthScope("write")],
  list: [Permissions.IsAuthenticated],
  // ...
},
``````

``````typescript
import {getCurrentRequestContext, type PermissionMethod} from "@terreno/api";

const DELEGATED = new Set(["mcp-service-token", "oauth"]);

// Admins may act on any workspace from their own session, but not through an agent's token.
const IsWorkspaceMemberOrAdmin: PermissionMethod<Workspace> = (method, user, obj) => {
  const credential = getCurrentRequestContext()?.credential;
  if (user?.admin && !DELEGATED.has(credential ?? "")) {
    return true;
  }
  return Boolean(obj?.memberIds.some((id) => String(id) === String(user?._id)));
};
``````

### Configuring transports

Request logging (one debug line per request with method, URL, user, and body size) is on by
default. Bodies are off by default; set `loggingOptions: {logRequestBodies: true}` to log the redacted JSON body. Turn it off with `logRequests: false` on `TerrenoApp` or `loggingOptions: {logRequests: false}`;
either one disables it.

`setupLogging` is called for you by `TerrenoApp` (pass `loggingOptions`). Console
and file transports are enabled by default; add custom transports (such as Google Cloud Logging) to
forward the structured metadata above:

``````typescript
import {setupLogging} from "@terreno/api";
import {LoggingWinston} from "@google-cloud/logging-winston";

setupLogging({
  level: "info",
  disableFileLogging: isDeployed,
  disableConsoleColors: isDeployed,
  transports: isDeployed ? [new LoggingWinston()] : [],
});
``````

When deployed, Winston metadata (`terrenoRequestLog`, `terrenoLabels`, `terrenoLogPrefix`, and the
top-level request fields) flows into Google Cloud Logging `jsonPayload` for Log Explorer filtering.
To correlate with Cloud Trace, ensure clients or load balancers send `x-cloud-trace-context` or W3C
`traceparent`.

### Development browser-log ingestion

`POST /__terreno/browser-logs` lets a running client write its console errors and warnings to a
file on the backend, where the local MCP `read_logs` and `last_error` tools can read them. The
Terreno dev console logger (`installTerrenoDevConsoleLogger`) is the client that sends them. The
route lives in `api/src/browserLogsRoute.ts`.

**When the route exists.** `TerrenoApp` calls `addTerrenoDevBrowserLogsRoute(app)` while it builds
the app. An Express app that does not use `TerrenoApp` can call the exported
`addTerrenoDevBrowserLogsRoute(app)` itself. The check runs once, when the route is added:

| `NODE_ENV` | `TERRENO_BROWSER_LOGS` | Route |
|------------|------------------------|-------|
| `production` | any value, including `true` | Not registered |
| anything else, or unset | `false` or `0` | Not registered |
| anything else, or unset | `true` or `1` | Registered |
| `development` | unset or any other value | Registered |
| not `development`, or unset | unset or any other value | Not registered |

An unregistered route falls through to the app's normal not-found handling, so the request gets a
404. Production always returns 404. `TERRENO_BROWSER_LOGS=true` cannot turn the route on there.
`NODE_ENV` unset counts as "not `development`", so the route is off unless
`TERRENO_BROWSER_LOGS=true` is set.

**Who may post.** The route accepts a request when `req.user` is set or when the socket's remote
address is loopback (`127.0.0.1`, `::1`, or `::ffff:127.0.0.1`). Any other request gets 403. The
check reads the socket address, not `X-Forwarded-For`. `TerrenoApp` mounts the route after JWT
decoding, the Better Auth session middleware, and the optional rate limiter. Remote clients can
authenticate the usual way, and configured API limits apply to ingestion too.

**Request body.**

``````json
{"entries": [{"level": "error", "message": "Cannot read properties of undefined", "stack": "TypeError: ...", "timestamp": "2026-10-12T00:29:20.067+00:00"}]}
``````

| Field | Type | Handling |
|-------|------|----------|
| `entries` | array | Required and non-empty. At most 100 items. |
| `entries[].level` | string | Defaults to `info`. Truncated to 32 characters. |
| `entries[].message` | any | A string is kept as is. Any other value is JSON-stringified. Truncated to 8,000 characters. |
| `entries[].stack` | string | Optional. Truncated to 16,000 characters. Left out of the line when it is not a string. |
| `entries[].timestamp` | string | Kept as sent. When missing or empty, the server uses Luxon `DateTime.now().toISO()`. |

Items that are not objects are skipped, and the request still succeeds.

**Responses.**

| Status | When |
|--------|------|
| `204` | The batch was accepted and written. |
| `400` | The body has no `entries` array, or the array is empty: `{"error": "Expected { entries: [...] }"}`. |
| `403` | The client is neither loopback nor authenticated. |
| `413` | The parsed body is over 256 kB, or `entries` has more than 100 items. |
| `404` | The route is not registered (see the table above). |

The route has its own `express.json({limit: "256kb"})` parser. Under `TerrenoApp`, the app-wide
JSON parser runs first with a larger limit, so the route measures the parsed body itself and
answers 413.

**Output file.** Each accepted item becomes one JSON line in
`<process.cwd()>/.terreno/logs/browser.log`. The directory is created if needed, and the file is
created with mode `0600`. The path follows the backend's working directory. In this monorepo,
`bun run backend:dev` runs in `example-backend/`, so the file is
`example-backend/.terreno/logs/browser.log`. A line looks like this:

``````json
{"level":"warn","message":"TASK-1.2 direct POST probe","source":"browser","timestamp":"2026-10-12T00:29:20.067+00:00"}
``````

Each line has `level`, `message`, `source` (always `"browser"`), `stack` (only when present), and
`timestamp`, in that order. There is no rotation and no backup file. If a batch would push the file
past 5 MB, the file is overwritten with that batch and all earlier lines are lost.

**Who reads it.** The local MCP `read_logs` tool (source `browser`), the `last_error` tool, and
`terreno logs --sources browser` / `terreno logs last-error` read `browser.log` from each of these
directories that exists under the project root: `backend/.terreno/logs`,
`example-backend/.terreno/logs`, and `.terreno/logs`. Backend logs go to `app.log` in the same
directory. That file comes from the Winston JSONL transport, which `TERRENO_LOG_FILE` switches on
or off (see [Environment variables](environment-variables.md#observability)).

**Client behavior.** The Terreno dev console logger runs only in development builds (`__DEV__`). It
captures `console.error`, `console.warn`, uncaught errors, and unhandled rejections. It sends them
in batches of up to 100, about 400 ms after the first one is queued. If a post fails, it retries
once and then drops the batch without reporting anything. A missing route (404) or a 403 therefore
shows up only as an empty `browser.log`. Uncaught errors and unhandled rejections whose value is
an `Error` carry a `stack`. `console.error` and `console.warn` entries do not. An error passed to
React Native's `ErrorUtils` handler is logged only after the previous handler returns. On web the
default handler rethrows, so the logger skips that error: its caller may still catch it, as Expo's
web `import()` does while it loads a split bundle. If nothing catches it, the window `error` or
`unhandledrejection` listener logs it.

On the client, `installTerrenoDevConsoleLogger({baseUrl})` from `@terreno/syncdb` posts to this
route in `__DEV__` builds.

### Message style

- Start with what happened, then optional detail: `User export finished`, not `finished`.
- Use **low-cardinality** prefixes in brackets (`[WebhookStripe]`, `[NightlyJob]`); put unique IDs
  in `labels`, not in the prefix.
- Keep the first ~80 characters useful for grouping; push highly variable data to the end or into
  splat args.

## Extensibility

### TerrenoPlugin Interface

The `TerrenoPlugin` interface provides a standard way to extend Terreno applications with reusable functionality.

``````typescript
import type {TerrenoPlugin} from "@terreno/api";
import type express from "express";

export interface TerrenoPlugin {
  register(app: express.Application): void;
}
``````

**Creating a plugin:**

``````typescript
import type {TerrenoPlugin} from "@terreno/api";
import type express from "express";

export class MyPlugin implements TerrenoPlugin {
  private options: MyPluginOptions;

  constructor(options?: MyPluginOptions) {
    this.options = options ?? {};
  }

  register(app: express.Application): void {
    // Add routes, middleware, or other setup
    app.get("/my-plugin/status", (_req, res) => {
      res.json({status: "ok"});
    });
  }
}
``````

**Using a plugin:**

``````typescript
import {TerrenoApp} from "@terreno/api";
import {MyPlugin} from "./plugins/myPlugin";

const myPlugin = new MyPlugin({enabled: true});

new TerrenoApp({userModel: User}).register(myPlugin).start();
``````

**Example: Health Check Plugin**

See `@terreno/api-health` for a complete plugin implementation:

``````typescript
import {TerrenoApp} from "@terreno/api";
import {HealthApp} from "@terreno/api-health";

const healthCheck = new HealthApp({
  enabled: true,
  path: "/health",
  check: async () => {
    const dbConnected = await checkDatabaseConnection();
    return {
      healthy: dbConnected,
      details: {database: dbConnected ? "connected" : "disconnected"},
    };
  },
});

new TerrenoApp({userModel: User}).register(healthCheck).start();
``````

**Plugin patterns:**
- **Conditional registration:** Check options to enable/disable functionality
- **Route registration:** Add custom endpoints (health checks, admin panels, webhooks)
- **Middleware injection:** Add request/response interceptors
- **Service initialization:** Connect to external services (monitoring, analytics)

**Benefits:**
- Reusable across multiple Terreno projects
- Testable in isolation
- Optional/configurable functionality
- Clean separation of concerns

## Consent forms (ConsentApp)

Versioned consent forms, user responses, and the consent gate. Concepts:
[Consent forms](../explanation/consent-forms.md).

```typescript
import {ConsentApp, TerrenoApp} from "@terreno/api";

new TerrenoApp({userModel: User})
  .register(new ConsentApp({accessControl: access, auditTrail: true}))
  .start();
```

| Option | Default | Description |
| --- | --- | --- |
| `accessControl` | — | RBAC access control. When set, roles granting `consentResponse:signOnBehalf` may sign provisionally for other users. When unset, only `user.admin` may, and register logs a warning |
| `showChanges` | `true` | Add `previousVersion` (`{version, agreed, respondedAt, defaultLocale, content, checkboxes}`, from the user's latest own answer to an earlier version of the same slug) to `GET /consents/pending` items. `false` leaves the key out |
| `onConsentVersionPublished` | none | `(event) => void \| Promise<void>`, called once per audience batch for each new version. `event`: `{eventId, form, previousForm, notify, users, batch: {index, isLast}}` |
| `notifications` | none | `{sendMail?, sendPushToUser?, buildMessage?}`. Sends only when the version event's `notify` is true. Default copy never names the form |
| `audienceBatchSize` | `500` | Users per hook call |
| `dispatchIntervalMs` | `60000` | Sweep interval for pending or stale (15 min) version events. `0` turns the timer off; call `dispatchPendingConsentVersions({userModel, ...})` from a cron with the same `resolveConsentForms`, `onConsentVersionPublished`, `notifications`, and `audienceBatchSize` as `ConsentApp`. It returns `{dispatched, skipped}` (form ids). `ConsentApp.stopDispatch()` clears the timer on shutdown. A running dispatch heartbeats its claim, so a slow hook never loses it |
| `auditTrail` | `false` | Store IP address, user agent, and content snapshots on responses, and mount `GET /consents/audit/:userId` |
| `resolveConsentForms` | — | `(user, forms) => forms` narrows the active forms that apply to a user |
| `supportedLocales` | — | Accepted for app configuration; `ConsentApp` does not read it |
| `aiConfig` | — | `{generateContent, translateContent}` enables `POST /consent-forms/generate` and `/translate` |

### Endpoints

| Method + path | Who | Description |
| --- | --- | --- |
| `GET/POST/PATCH/DELETE /consent-forms` | admin | Form CRUD |
| `POST /consent-forms/:id/publish` | admin | Copy the form to `version + 1`, activate it, deactivate other versions. Optional body `{notify?: boolean}` (default `false`). `true` sends the configured `notifications` to users who owe the new version |
| `GET /consent-responses`, `GET /consent-responses/:id` | admin | Read responses, populated with form and user |
| `POST /consent-responses/provisional` | sign-on-behalf | Record a provisional signature for another user |
| `GET /consent-responses/status?userId=` | sign-on-behalf | Consent status of each form that applies to a user |
| `POST /consent-responses/:id/void` | sign-on-behalf | Void a provisional signature made in error |
| `GET /consents/pending` | user | Active forms the user has not answered themselves at the current version. Each item may carry `previousVersion` (see `showChanges`) |
| `POST /consents/respond` | user | `{consentFormId, agreed, locale, checkboxValues?, signature?}` |
| `GET /consents/my` | user | The user's own responses with form data |
| `GET /consents/audit/:userId` | admin | Full audit history (only with `auditTrail`) |

"sign-on-behalf" means an authenticated user with `consentResponse:signOnBehalf` when
`accessControl` is set, otherwise `user.admin`. Others get 405.

### `POST /consent-responses/provisional`

Body: `{userId, consentFormId, note, locale?}`. `note` is required, trimmed, and at most 2000
characters. `locale` defaults to the form's `defaultLocale`.

Creates a `ConsentResponse` for `userId` with `provisional: true`, `agreed: true`,
`agreedAt` (server time), `provisionalSignedBy` (the caller), `provisionalNote`, and
`formVersionSnapshot`. With `auditTrail`, it also stores `contentSnapshot`,
`provisionalSignerIp`, and `provisionalSignerUserAgent`. `ipAddress`, `userAgent`,
`signature`, and `signedAt` stay unset: they describe the user's own device and signature.

Returns `{data: ConsentResponse}` with `provisionalSignedBy` populated as `{_id, name, email}`.
The form stays in the target user's `/consents/pending` until they respond themselves.

| Status | When |
| --- | --- |
| 400 | Missing or invalid ids, blank or too-long note, `userId` is the caller, inactive form, or the form is filtered out for the target user by `resolveConsentForms` |
| 404 | Unknown user or form |
| 405 | The caller may not sign on behalf of others |

With `AuditApp` registered, each provisional signature writes an `AuditEvent`
(`modelName: "ConsentResponse"`, `operation: "create"`, `after: {action: "signOnBehalf",
userId, consentFormId}`, `actorId`: the signer).

`/consent-responses` and its actions are in OpenAPI, so `bun run sdk` generates
`useConsentresponsesProvisionalMutation`, `useConsentresponsesStatusQuery`, and
`useConsentresponsesVoidMutation`. The other
ConsentApp routes are not in OpenAPI.

### `POST /consent-responses/:id/void`

Body: `{reason}` (required, trimmed, at most 2000 characters). Sets `voidedAt`, `voidedBy`
(the caller), and `voidReason` on a provisional response and returns
`{data: ConsentResponse}` with `provisionalSignedBy` and `voidedBy` populated. The record is
never deleted. A voided signature no longer counts: `getConsentStatuses` ignores it, and
`/consents/pending` drops its `provisionalSignature`.

| Status | When |
| --- | --- |
| 400 | Blank or too-long reason, the response is not provisional, or it is already voided |
| 404 | Unknown response |
| 405 | The caller may not sign on behalf of others |

With `AuditApp` registered, each void writes an `AuditEvent` (`operation: "update"`,
`verb: "updated"`, `after: {action: "voidProvisional", userId, consentFormId}`).

### `GET /consent-responses/status` and `getConsentStatuses`

`GET /consent-responses/status?userId=<id>` returns `{data: ConsentStatusRow[]}`, one row per
active form that applies to the user (after `resolveConsentForms`), in form order. 400 when
`userId` is missing or malformed, 404 for an unknown user, 405 for callers who may not sign
on behalf of others. With `AuditApp` registered, each read writes an `AuditEvent`
(`operation: "read"`, `verb: "viewed"`, `after: {action: "viewStatus", userId}`).

The same rows come from the exported helper, for server code that needs the "considered
signed" answer:

```typescript
import {getConsentStatuses} from "@terreno/api";

const rows = await getConsentStatuses({userId, resolveConsentForms});
const allConsented = rows.every((row) => row.isConsented);
```

```typescript
interface ConsentStatusRow {
  form: ConsentStatusForm; // the form as clients receive it: string ids, content as an object
  status: "pending" | "provisional" | "signed" | "declined";
  isConsented: boolean; // true for "signed" and "provisional"
  respondedAt?: Date; // agreedAt of the response that decided the status
  provisional?: {
    responseId: string;
    signedAt: Date;
    signedBy: {id: string; name?: string; email?: string} | null;
    note?: string;
  };
}
```

Only non-voided responses to each form's current version count:

1. The user's own latest response decides: `agreed` → `signed`, declined → `declined`.
2. Otherwise a provisional response → `provisional`.
3. Otherwise → `pending`.

`provisional` is set whenever a provisional response exists for the current version, even
when the user's own answer decides the status. The helper throws `APIError` 400 for a
malformed `userId` and 404 for an unknown user.

### Admin columns

The "Consent Responses" admin model lists `provisional`, offers a "Provisional" boolean
filter, and populates `provisionalSignedBy` (`name`, `email`).

### Provisional data on user-facing payloads

The user sees who signed on their behalf and when. They never see the signer's note or the
signer's request metadata.

| Endpoint | Adds |
| --- | --- |
| `GET /consents/pending` | `provisionalSignature?: {signedAt, signedByName}` on each form, from the latest non-voided provisional response for the form's current version. Absent when there is none. Provisional responses never remove a form from this list |
| `GET /consents/my` | `provisional: boolean`, `provisionalSignedBy: {name} \| null`, and `voidedAt` on each entry. No note, IP, or user agent of the signer, and no void reason |
| `GET /consents/audit/:userId` | `provisional`, `provisionalSignedBy: {_id, name, email} \| null`, `provisionalNote`, `provisionalSignerIp`, `provisionalSignerUserAgent`, `voidedAt`, `voidedBy: {_id, name, email} \| null`, `voidReason` |

`signedByName` falls back to the signer's email, then `"Staff"`.

### RBAC

`terrenoStatements.consentResponse` is `["list", "read", "signOnBehalf"]`. The built-in
`admin` role grants `consentResponse: ["signOnBehalf"]`. Seeding adds it to existing unsealed
`admin` roles without removing other grants. `superadmin` has every action.

### Response fields

| Field | Notes |
| --- | --- |
| `provisional` | `false` by default; `true` only on responses from `/consent-responses/provisional` |
| `provisionalSignedBy` | User ref; required when `provisional` |
| `provisionalNote` | Required when `provisional`; max 2000 characters |
| `provisionalSignerIp`, `provisionalSignerUserAgent` | Signer's request metadata, with `auditTrail` |
| `voidedAt`, `voidedBy`, `voidReason` | Set only by the void action |

## In-app notifications

Owner-scoped inbox and channel preferences via `NotificationsApp` (`ConsentApp` pattern).
This is separate from inbound webhooks and outbound Slack/Chat/Zoom notifiers below.

### Register

```typescript
import {NotificationsApp, getNotificationService, notificationsBeforeSend} from "@terreno/api";

new TerrenoApp({userModel: User}).register(
  new NotificationsApp({
    getComms: getCommsService, // optional; duck-typed, no @terreno/comms import in api
    retainDays: 0,
    userModel: User,
  })
);
```

### Collections

| Model | Route | Sync | Client create |
|---|---|---|---|
| `Notification` | `/notifications` | owner | **No** (`create: []`) |
| `NotificationPreference` | `/notification-preferences` | owner | Yes (lazy defaults) |

The exported models use collision-resistant Mongoose names
`TerrenoInboxNotification` and `TerrenoNotificationPreference`, while retaining the
existing `notifications` and `notificationpreferences` MongoDB collections.

`Notification` fields: `ownerId`, `title`, `body`, `href?`, `kind?`, `readAt?` (null = unread),
`archivedAt?` (null = active inbox).
Index: `{ownerId: 1, created: -1}`.

`NotificationPreference` fields: `ownerId` (unique among non-deleted rows), `inapp`, `mail`,
`push`, `sms` (default `true`). Missing preference row = all channels on. Preference updates
accept only the four channel booleans; `ownerId` is immutable. Soft-deleting a preference
row does not block a later create for the same owner.

`notify()` comms fan-out isolates mail, SMS, and push: a rejection from one provider is
logged and does not skip later channels.

### `notify(input)`

Server-only seam. Writes the inbox when `inapp` is on, then optionally calls
`getComms().sendMail` / `sendSms` / `sendPushToUser` when that channel is on and a
destination exists. Comms errors after the inbox write are logged and do not fail `notify()`.

### HTTP

| Method | Path | Notes |
|---|---|---|
| GET/PATCH/DELETE | `/notifications/:id` + list | Owner-scoped; **create disabled** |
| POST | `/notifications/mark-all-read` | Sets `readAt` on caller's unread rows |
| CRUD | `/notification-preferences` | Owner-scoped sync |

PATCH on notifications: `readAt` (ISO date or `null` to unread) and `archivedAt` (ISO date
or `null`). Other keys are stripped. Dismiss sets `archivedAt` via syncdb update so the
row stays in the snapshot. DELETE remains a retention tombstone (`isDeletedPlugin`), not
the inbox archive path.

The example backend uses todo router lifecycle hooks to call `notify()`: create emits
`Todo added`, the first incomplete-to-complete update emits `Todo completed`, and delete
emits `Todo deleted`.

### `notificationsBeforeSend`

Duck-typed hook for `CommsApp({beforeSend})`. Cancels when the user's preference for that
channel is `false`. Never cancels `verification`.

### Retention

`retainDays` default `0` (no sweep). When `retainDays > 0`, `sweepExpired()` tombstones rows
with `created` older than N days. No Mongo TTL index.

How-to: [In-app notifications](../how-to/in-app-notifications.md).

## Webhooks & Notifications

JSON and `application/x-www-form-urlencoded` parsers on `TerrenoApp` copy the original
bytes onto `req.rawBody` (`Buffer`) so inbound webhook signatures can be verified
without re-serializing `req.body`.

Register inbound routes on `WebhooksApp`. Helpers: `hmacSignature`, `stripeSignature`,
`twilioSignature`, `sendgridEventSignature`. Timestamped HMAC, Stripe, and SendGrid
reject timestamps outside a 300s window by default. Idempotency is `memory` or `mongo`
(`webhookReceipts`). Paths are not added to `/openapi.json` and do not use JWT.

```typescript
import {hmacSignature, TerrenoApp, WebhooksApp} from "@terreno/api";

const webhooks = new WebhooksApp({idempotency: {store: "mongo"}});
webhooks.route({
  path: "/webhooks/example",
  source: "example",
  verify: hmacSignature({secret: process.env.WEBHOOK_SECRET!, header: "X-Webhook-Signature"}),
  eventId: (req) => String((req.body as {id?: string})?.id ?? ""),
  handler: async () => {
    // process event
  },
});

new TerrenoApp({userModel: User}).register(webhooks).start();
```

Call `webhooks.claim` / `webhooks.release` from a handler when one HTTP body contains
nested ids (SendGrid `sg_event_id`). Operator guide: [Receive inbound webhooks](../how-to/inbound-webhooks.md).

### Slack Notifications

Incoming webhooks only notify a person when the text contains their **Slack
member ID** as `<@U012ABCDEF>` (Enterprise Grid ids start with `W`). Putting a
display name or email in the message does not mention them.

Store `slackUserId` on the staff/user record. Resolve it once with
`lookupSlackUserIdByEmail` (needs a bot token with `users:read.email`) and pass
the id on every send:

``````typescript
import {formatSlackUserMention, lookupSlackUserIdByEmail, sendToSlack} from "@terreno/api";

const slackUserId =
  staff.slackUserId ??
  (await lookupSlackUserIdByEmail({email: staff.email, token: process.env.SLACK_BOT_TOKEN}));

await sendToSlack("Please review this case", {
  url: process.env.SLACK_WEBHOOK_URL,
  mentionUserIds: slackUserId ? [slackUserId] : [],
});

// Or embed the token yourself:
await sendToSlack(`${formatSlackUserMention("U012ABCDEF")} Deployment complete`, {
  url: process.env.SLACK_WEBHOOK_URL,
});
``````

Incoming webhooks are fixed to the channel chosen when the webhook was created.
Private channels, invites, and messages to a channel id use the bot token for
one Slack workspace (`SLACK_BOT_TOKEN`):

| Function | Slack method | Bot scopes |
| --- | --- | --- |
| `createSlackPrivateChannel` | `conversations.create`, `conversations.invite`, `chat.postMessage` | `groups:write`, `groups:write.invites`, `chat:write` |
| `inviteSlackUsersToChannel` | `conversations.invite` | `groups:write.invites` for private channels, `channels:write.invites` for public |
| `postSlackMessage` | `chat.postMessage` | `chat:write` |
| `findSlackChannelByName` | `conversations.list` | `channels:read`, `groups:read` |
| `lookupSlackUserIdByEmail` | `users.lookupByEmail` | `users:read.email` |

The bot can post and invite only in channels it belongs to. Creating a private
channel makes the bot a member. An existing private channel must already
include the app; a bot cannot join a private channel by itself. Store the
returned channel id. Names are unique, mutable, and limited to lowercase
letters, numbers, hyphens, and underscores.

``````typescript
import {createSlackPrivateChannel, inviteSlackUsersToChannel} from "@terreno/api";

const channel = await createSlackPrivateChannel({
  name: "case-12345",
  userIds: ["U012ABCDEF"],
  initialMessage: "Case opened.",
  mentionUserIds: ["U012ABCDEF"],
});

await inviteSlackUsersToChannel({
  channelId: channel.channelId,
  userIds: ["U098765432"],
});
``````

A taken name throws status 409. `findSlackChannelByName({name})` returns a
public channel, or a private channel the bot is already in. It returns
`undefined` when that channel is not visible to the bot.

### Google Chat Notifications

`sendToGoogleChat(messageText, {channel?, shouldThrow?, env?})` posts a text message to a Google
Chat webhook. `GOOGLE_CHAT_WEBHOOKS` holds a JSON map of channel name to webhook URL; an unknown
`channel` falls back to `default`. `env` prefixes the message (`[STG] ...`).

``````typescript
import {sendToGoogleChat} from "@terreno/api";

// GOOGLE_CHAT_WEBHOOKS='{"default": "https://chat.googleapis.com/v1/spaces/..."}'
await sendToGoogleChat("Build failed on master", {channel: "builds", env: "stg"});
``````

### Zoom Notifications

`sendToZoom({header, body, subheader?}, {channel, shouldThrow?, env?})` posts a formatted message
to a Zoom chat webhook. `ZOOM_CHAT_WEBHOOKS` holds a JSON map of channel name to
`{channel: webhookUrl, verificationToken}`; an unknown `channel` falls back to `default`.

``````typescript
import {sendToZoom} from "@terreno/api";

await sendToZoom(
  {header: "Server health alert", body: "Database disconnected", subheader: "api-prod"},
  {channel: "ops"}
);
``````

Both log and report a failure to Sentry instead of throwing unless `shouldThrow` is `true`.

**Common use cases:**
- CI/CD pipeline notifications
- Error alerts
- Deployment confirmations
- Health check failures

## HTTP Client

Utilities for calling **external** third-party APIs with consistent auth, retry, and error handling. See the how-to guide: [Call external APIs](../how-to/call-external-apis.md).

### createAuthenticatedClient

Axios instance factory with a pluggable auth strategy, lazy token caching, and a retry policy for transient failures.

``````typescript
import {createAuthenticatedClient} from "@terreno/api";

const client = createAuthenticatedClient({
  apiName: "widgetService",
  auth: {getToken: async () => fetchServiceToken(), type: "bearer"},
  baseURL: "https://api.widgets.example/v2",
  retry: {maxAttempts: 3}, // optional; shown with defaults below
});

const response = await client.axios.get("/widgets/123");
client.invalidateToken(); // drop the cached token; next request re-authenticates
``````

**Auth strategies** (`auth` option):
- `{type: "bearer", getToken}` — caller-supplied async token fetcher, cached until invalidated
- `{type: "oauth2", tokenUrl, credentials, refreshOn401}` — client-credentials grant handled internally; `refreshOn401: true` refreshes and retries exactly once on a 401
- `{type: "apiKey", header, getKey}` — key sent on the named header

**Retry policy** (`retry` option, all fields optional):

| Field | Default | Meaning |
|---|---|---|
| `maxAttempts` | `3` | Total attempts including the first request |
| `retryOn` | `["rateLimited", "server", "network"]` | Failure classifications to retry |
| `baseDelayMs` | `250` | Base for exponential backoff with jitter |
| `maxDelayMs` | `30000` | Ceiling for any single delay, including `Retry-After` values |

Only idempotent methods (GET/HEAD/OPTIONS) are retried by default. Opt a request in with `markRetryUnsafe(config?)` when the operation is safe to repeat and its body is replayable.

**Why:** external integrations otherwise duplicate token plumbing and diverge on retry behavior; centralizing them makes rate-limit handling and credential rotation consistent, and makes non-idempotent retries an explicit, reviewable choice.

### normalizeApiError

Pure function converting any thrown value into a stable, log-safe shape.

``````typescript
import {normalizeApiError} from "@terreno/api";

const normalized = normalizeApiError(error, {apiName: "widgetService", operation: "getWidget"});
// {isAxios, statusCode, messages, classification, apiName, operation}
``````

`classification` is one of `"rateLimited" | "unauthorized" | "notFound" | "validation" | "server" | "network" | "unknown"`. Messages are extracted only from recognized body fields (`{message}`, JSONAPI `{errors: [{title, detail}]}`, plain strings truncated to 500 chars) — raw payload bodies never reach the normalized shape.

### withApiErrorHandling

Call-site wrapper: normalize → optional `redactError` hook → log exactly once → rethrow.

``````typescript
import {withApiErrorHandling} from "@terreno/api";

const response = await withApiErrorHandling(() => client.axios.get(`/widgets/${id}`), {
  apiName: "widgetService",
  operation: "getWidget",
  rethrowAs: "apiError", // optional; default "raw" rethrows the original error
});
``````

With `rethrowAs: "apiError"` the failure is converted to a terreno `APIError` (stable title, per-occurrence `detail`, classification in `meta`) suitable for route handlers. Works with SDK-based integrations too — it does not require `createAuthenticatedClient`.

## Utilities

### checkModelsStrict

Validates all registered Mongoose models use strict mode and virtual settings.

``````typescript
import {checkModelsStrict} from "@terreno/api";

// Run in non-production environments at startup
if (process.env.NODE_ENV !== "production") {
  checkModelsStrict();
}
``````

**Checks:**
- `strict: "throw"` or `strict: true` (prevents accidental field additions)
- `toJSON: {virtuals: true}` (includes virtual fields in JSON output)
- `toObject: {virtuals: true}` (includes virtual fields in plain objects)

**Throws:** Detailed error listing all non-compliant models

**Why:** Prevents subtle bugs from schema misconfigurations that only appear in production.

### isValidObjectId

Better ObjectId validation than Mongoose's built-in validator.

``````typescript
import {isValidObjectId} from "@terreno/api";

// Mongoose's isValidObjectId has false positives
console.log(mongoose.isValidObjectId("123456789012")); // true (wrong!)

// @terreno/api's version correctly validates
console.log(isValidObjectId("123456789012")); // false (correct)
console.log(isValidObjectId("507f1f77bcf86cd799439011")); // true
``````

**Fix:** Checks length is exactly 24 hex characters, not just 12+ characters.

### timeout

Promise-based timeout utility.

``````typescript
import {timeout} from "@terreno/api";

// Wait 1 second
await timeout(1000);

// Use in retry logic
for (let i = 0; i < 3; i++) {
  try {
    await someOperation();
    break;
  } catch (error) {
    if (i < 2) await timeout(1000 * Math.pow(2, i)); // Exponential backoff
  }
}
``````

## Migrations

`runMigrations({migrations, dryRun, connection, mongoose})` applies pending versioned `up` functions in array order. Dry-run calls `up({dryRun: true})` and does **not** write history. Wet runs insert `{id, checksum, appliedAt}` into Mongo collection `terreno_migrations`. Already-applied ids are skipped; a checksum change after apply throws `Migration checksum mismatch` (409). Apply is serialized with a lock document `_id: "_lock"` in the same collection: wait, heartbeat, steal after **10 minutes**.

`runDownMigrations({migrations, dryRun, connection, mongoose, steps})` rolls back the last `steps` applied files (default 1 via the CLI). Dry-run calls `down({dryRun: true})` and leaves history in place. Wet deletes the history row after `down`. Missing `down` throws `Migration has no down` (400) and does not change history.

Files are `migrations/<YYYYMMDDHHmmss>-<slug>.ts`. `checkMigrationFiles({dir})` (alias `loadMigrations`) loads them in filename order without connecting to Mongo; the exported `id` must match the filename stem. Optional `down` is allowed. Duplicate ids and invalid names fail with 400 `APIError`. A missing directory fails with 404 `Migration directory not found`. Paths on Bun's compile-time virtual FS (`$bunfs`) are remapped with `resolveMigrationDir` to `MIGRATIONS_DIR` or `<cwd>/migrations`. `exerciseReversibleMigrations({dir, connect})` applies every file on a connected database, then rolls back in reverse until a file without `down` stops the chain (that id is recorded; earlier files stay applied).

`assertMigrationsAllowed({isProduction, allowEnv, force, dryRun})` gates wet apply. Dry-run is always allowed. Production wet requires `ALLOW_MIGRATIONS=true` and `--force` (or a later boot/admin Apply equivalent).

`buildSchemaCatalog({models})` snapshots Mongoose paths, required/unique flags, and indexes. `diffSchemaCatalog({before, after})` marks optional fields and non-unique index adds as safe, and required fields, unique indexes, same-type rename heuristics, removed paths, and same-path type changes as unsafe (fail-closed generate stubs). Mixed diffs still throw, and keep safe index calls as comments in the stub.

The `@terreno/api` bin `terreno-migrate` runs `check`, `generate`, `status`, `up`, and `down`. See [Run MongoDB migrations](../how-to/run-mongodb-migrations.md).

## Script Helpers

### runSeeds and runSeedCli

Define ordered `SeedStep` entries and run them in the default `sync` mode or in
`reset` mode. The `SeedContext` provides:

- `upsert(model, key, values)` — creates, updates, or reports unchanged data. Nested values ignore generated `_id`s. `Map` payloads compare as plain objects. Soft-deleted matches are restored instead of duplicated. Duplicate key matches keep the first document and remove the extras.
- `deleteMany(model, filter?)` — reset helper with dry-run support
- `mode`, `dryRun`, and structured `changes`

`runSeedCli` adds `--dry-run`, `--reset`, repeatable `--only`, `--force`, and
`--help`. It returns an exit code instead of terminating the process; seed CLIs
should `process.exit` after `disconnect` so leftover Better Auth handles cannot
keep the event loop open. Production resets require both `--force` and an
approving `allowProductionReset` option.
See [Seed a database](../how-to/seed-a-database.md).

`seedBetterAuthUser` provisions a credential account and reconciles the
application user model without requiring a running HTTP server.

### wrapScript

Error handling wrapper for scripts and cron jobs.

``````typescript
import {wrapScript} from "@terreno/api";

wrapScript(async () => {
  // Your script logic
  await processData();
  logger.info("Script completed successfully");
});
``````

**Features:**
- Catches and logs exceptions via `logger.catch()`
- Sends errors to Sentry
- Exits with code 1 on error, 0 on success
- Ensures process doesn't hang on uncaught errors

### cronjob

Schedule recurring tasks with error handling.

``````typescript
import {cronjob} from "@terreno/api";

// Run every hour
cronjob("0 * * * *", async () => {
  await cleanupOldData();
}, {
  name: "Cleanup Job",
  runOnInit: false, // Run immediately on start?
});
``````

**Features:**
- Uses `node-cron` syntax
- Automatic error logging
- Named jobs for monitoring
- Optional immediate execution

**Cron syntax:** `"minute hour day month weekday"`
- `"*/5 * * * *"` — Every 5 minutes
- `"0 0 * * *"` — Daily at midnight
- `"0 */6 * * *"` — Every 6 hours

**Process-local only:** `cronjob()` runs inside the current Node process. It does not
persist work, retry across crashes, or share state between API and worker replicas. For
durable queues, retries, dead-lettering, cron schedules stored in MongoDB, and admin
visibility, use [`@terreno/jobs`](jobs.md) — see
[Durable background jobs](../how-to/background-jobs.md). Use `wrapScript` (above) for
one-shot CLI entrypoints, not queued work.

## Deprecations

### transformer (modelRouter option)

**Deprecated:** Use lifecycle hooks instead (`preCreate`, `postCreate`, etc.)

``````typescript
// Old (deprecated)
modelRouter(Model, {
  transformer: (doc) => ({...doc, computed: true}),
});

// New (use responseHandler)
modelRouter(Model, {
  responseHandler: (doc, method) => ({...doc, computed: true}),
});
``````

### responseSerializer (modelRouter option)

**Deprecated:** Use `responseHandler` instead.

``````typescript
// Old (deprecated)
modelRouter(Model, {
  responseSerializer: (doc) => serialize(doc),
});

// New
modelRouter(Model, {
  responseHandler: (doc, method) => serialize(doc),
});
``````

## Environment Variables

Complete reference of environment variables used by @terreno/api:

### Authentication

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `TOKEN_SECRET` | Yes | — | JWT signing secret (use long random string) |
| `TOKEN_ISSUER` | Yes | — | JWT issuer claim (e.g., "your-app-name") |
| `REFRESH_TOKEN_SECRET` | Yes | — | Refresh token secret (different from TOKEN_SECRET) |
| `SESSION_SECRET` | Yes | — | Express session secret |
| `TOKEN_EXPIRES_IN` | No | `15m` | Access token expiration (e.g., "15m", "1h") |
| `REFRESH_TOKEN_EXPIRES_IN` | No | `30d` | Refresh token expiration (e.g., "7d", "30d") |
| `SIGNUP_DISABLED` | No | — | Overrides `authOptions.allowSignup`. Only `"false"` opens legacy signup. |

### Server Configuration

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `PORT` | No | `3000` | HTTP server port |
| `NODE_ENV` | No | `development` | Environment: `development`, `production`, `test` |
| `MONGO_URI` or `MONGO_CONNECTION` | Yes | — | MongoDB connection string |
| `ALLOW_MIGRATIONS` | No | unset | Set to `"true"` plus CLI `--force` for production wet `up`/`down` |
| `ENABLE_SWAGGER` | No | — | Set to `"true"` to serve Swagger UI at `/swagger` when OpenAPI is enabled |
| `WEBSOCKET_PORT` | No | `PORT + 1` | Socket.io server port (if using WebSockets) |

### Logging & Monitoring

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `USE_SENTRY_LOGGING` | No | — | Set to `"true"` to enable Sentry error tracking |
| `SENTRY_DSN` | No | — | Sentry Data Source Name (required if USE_SENTRY_LOGGING=true) |
| `TERRENO_BROWSER_LOGS` | No | enabled in development | Set `"false"` to disable dev ingestion or `"true"` to opt in outside development; production stays disabled and non-loopback clients must authenticate |
| `SENTRY_TRACES_SAMPLE_RATE` | No | `0.1` | Sentry trace sampling rate (0.0 to 1.0) |
| `DISABLE_LOG_ALL_REQUESTS` | No | — | Set to `"true"` to disable request logging |
| `SLOW_REQUEST_THRESHOLD_MS` | No | `3000` | Log warning for requests slower than this (milliseconds) |
| `SLOW_DB_QUERY_THRESHOLD_MS` | No | `1000` | Log warning for database queries slower than this |

### Webhooks & Notifications

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `SLACK_WEBHOOKS` | No | — | JSON object mapping names to Slack webhook URLs: `{"default":"https://..."}` |
| `SLACK_BOT_TOKEN` | No | — | Bot token (`xoxb-…`) for one workspace. Scopes: `users:read.email`, `groups:write`, `groups:write.invites`, `channels:write.invites`, `chat:write`, `channels:read`, `groups:read` |
| `GOOGLE_CHAT_WEBHOOKS` | No | — | JSON object mapping names to Google Chat webhook URLs |
| `ZOOM_CHAT_WEBHOOKS` | No | — | JSON object mapping names to Zoom webhook URLs |
| `WEBHOOK_SECRET` | No | — | Secret for validating incoming webhook signatures |

### Google Cloud Platform (Optional)

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `GCP_PROJECT` | No | — | Google Cloud project ID (for Cloud Tasks, etc.) |
| `GCP_LOCATION` | No | — | GCP region (e.g., "us-central1") |
| `GCP_SERVICE_ACCOUNT_EMAIL` | No | — | Service account email for authentication |
| `GCP_TASKS_NOTIFICATIONS_QUEUE` | No | — | Legacy name in docs/tests only — **not** read by `@terreno/api` or `@terreno/jobs` |
| `GCP_TASK_PROCESSOR_QUEUE` | No | — | Legacy name in docs/tests only — configure Cloud Tasks via `GcpCloudTasksRunner` options |
| `GCP_TASKS_AUDIT_QUEUE` | No | — | Cloud Tasks queue name for off-process `AuditEvent` writes |
| `AUDIT_TASKS_URL` | No | — | Worker URL Cloud Tasks POSTs audit writes to |
| `AUDIT_TASKS_SECRET` | No | — | Shared secret for `X-Terreno-Audit-Secret` on the audit worker route |

### Other

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `VALKEY_URL` | No | — | Valkey/Redis connection URL (for caching) |
| `GEMINI_API_KEY` | No | — | Google Gemini API key (if using AI features) |

**Example `.env` file:**

``````env
# Required
TOKEN_SECRET=your-long-random-secret-here
TOKEN_ISSUER=my-app
REFRESH_TOKEN_SECRET=different-long-random-secret
SESSION_SECRET=session-secret-here
MONGO_URI=mongodb://localhost:27017/myapp

# Optional
NODE_ENV=development
PORT=4000
ENABLE_SWAGGER=true
USE_SENTRY_LOGGING=true
SENTRY_DSN=https://...@sentry.io/...
``````

## Learn more

- [Enable the framework audit log](../how-to/audit-log.md)
- [How to create a model](../how-to/create-a-model.md)
- [Add GitHub OAuth](../how-to/add-github-oauth.md)
- [Authentication architecture](../explanation/authentication.md)
- [API package source](https://github.com/TerrenoLabs/terreno/tree/master/api/src)
