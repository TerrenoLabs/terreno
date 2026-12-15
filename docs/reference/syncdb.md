# @terreno/syncdb

Local-first data layer for Terreno frontends. A TinyBase `MergeableStore` on device is the UI source of truth: reads come from the local store, writes apply optimistically into a durable outbox, and the server reconciles asynchronously over a socket delta protocol with HTTP snapshot catch-up. It is also the frontend's request client, session, feature-flag, and app-utility layer ([upgrade guide for older frontends](../how-to/migrate-rtk-to-syncdb.md)).

## Table of Contents

- [Installation](#installation)
- [Architecture](#architecture)
- [Backend setup](#backend-setup)
- [createSyncDb configuration](#createsyncdb-configuration)
- [SyncDb client methods](#syncdb-client-methods)
- [React hooks](#react-hooks)
- [Query windows](#query-windows)
- [API client](#api-client)
- [Config](#config)
- [Auth](#auth)
- [App utilities](#app-utilities)
- [Feature flags](#feature-flags)
- [Codegen](#codegen)
- [Conflict API](#conflict-api)
- [Sync status API](#sync-status-api)
- [Stream scoping](#stream-scoping)
- [Sync protocol](#sync-protocol)
- [Encryption at rest](#encryption-at-rest)
- [Testing](#testing)
- [Environment variables](#environment-variables)
- [Conventions](#conventions)

## Key exports

- `createSyncDb`, `SyncDb`, `SyncDbConfig`, `MutateArgs`
- `betterAuthAdapter`, `bridgeBetterAuthReactClient`, `AuthProvider`
- `listConflicts`, `wipeLocalData`, `generateMutationId`
- Queries: `QueryFieldNotAllowedError`, `ListRequestError`, `WhereFilter`, `SortSpec`, `WindowQuery`, `QueryWindowState`, `QueryWindows`, `compileWhere`, `DEFAULT_WINDOW_PAGE_SIZE`
- React (`@terreno/syncdb/react`): `SyncDbProvider`, `useEntity`, `useQuery`, `useEntityIds`, `useWindowQuery`, `useMutate`, `useSyncStatus`, `useConflicts`, `useSyncDebugLog`, `createCollectionHooks`, `ApiClientProvider`, `useApiClient`, `useApiQuery`, `useLazyApiQuery`, `useApiMutation`, `useSocketEvent`
- API client (`@terreno/syncdb/api`): `createApiClient`, `ApiClient`, `ApiError`, `isApiError`, `apiFetch`, `unwrapEnvelope`, `serializeParams`
- Config (`@terreno/syncdb/config`): `baseUrl`, `baseWebsocketsUrl`, `baseTasksUrl`, `appHeaders`, `isWeb`, `resolveBaseUrls`, `resolveDevApiPort`, `SAME_ORIGIN_SENTINEL`
- Auth (`@terreno/syncdb/auth`): `createBetterAuthClient`, `createStorageAdapter`, `repairCookieJar`, `withCookieJarRepair`, `SessionProvider`, `useSession`, `useSessionStore`, `createSessionStore`, `betterAuthSessionSource`, `betterAuthAdapter`, `bridgeBetterAuthReactClient`, Better Auth types; MCP OAuth consent: `TerrenoOAuthConsentScreen`, `useMcpOAuthConsent`, `MCP_OAUTH_CONSENT_ERROR_COPY`; JWT (legacy): `jwtAuthAdapter`, `useJwtAuth`, `getTokenExpirationTimes`, `shouldShowStillThereModal`, `createJwtTokenStorage`, `readJwtTokens`, `decodeJwtClaims`
- App (`@terreno/syncdb/app`): `useUpgradeCheck`, `hasPermission`, `canOpenAdminPage`, `ADMIN_PAGE_PERMISSION`, `installDevConsoleLogger`
- MCP (`@terreno/syncdb/mcp`): `useMCPTools`
- Flags (`@terreno/syncdb/flags`): `useFeatureFlags`, `useTerrenoFeatureFlags`, `TerrenoFlagConfiguration`
- Build number (`@terreno/syncdb/buildNumber`, node-only): `resolveBuildNumber`, `coerceBuildNumber`
- CLI: `terreno-syncdb-codegen` (generates `SYNC_COLLECTIONS` + friendly hooks from OpenAPI)
- Testing (`@terreno/syncdb/testing`): `createFakeTransport`
- Dev console logger: `installTerrenoDevConsoleLogger({baseUrl})` from `@terreno/syncdb`, also
  `@terreno/syncdb/devConsoleLogger`. In `__DEV__` it batches `console.error` / `console.warn`,
  React Native `ErrorUtils`, and web `window` errors to `POST {baseUrl}/__terreno/browser-logs`,
  which `read_logs` / `last_error` read back. An `ErrorUtils` error that the previous handler
  rethrows (the web default) is left to the `window` listeners, so a caught error is not logged.
  It does nothing outside `__DEV__`.

## Installation

```bash
bun install @terreno/syncdb
```

**Peer dependencies:** `react` (optional — only for `@terreno/syncdb/react`), `luxon`, `tinybase`.

**Native persistence:** install `expo-sqlite` in the **app** (not only in a library):

```bash
bunx expo install expo-sqlite
```

Expo autolinking walks the app's own dependencies; a nested copy leaves the native module out of the build. Rebuild the native project after adding it.

**Why `@terreno/syncdb/react` is a separate subpath:** `react` is an optional peer dependency. Keeping React bindings off the main entry lets non-React consumers (Node tests, scripts) import `@terreno/syncdb` without loading React.

## Architecture

```
        FRONTEND (@terreno/syncdb)                 BACKEND (@terreno/api)
┌───────────────────────────────────┐      ┌────────────────────────────────────┐
│ React hooks (useQuery, useEntity, │      │ modelRouter(path, Model, {sync})   │
│ useMutate, useSyncStatus, ...)    │      │  └─ sync registry + validation     │
│        │            ▲             │      │                                    │
│        ▼            │             │      │ syncPlugin (schema)                │
│ TinyBase MergeableStore           │      │  └─ stamps _syncSeq per write      │
│  {collection} tables + _outbox    │      │                                    │
│  + _cursors + _conflicts          │      │ SyncApp (HTTP)     RealtimeApp     │
│        │            ▲             │      │  /sync/snapshot     (Socket.io +   │
│        ▼            │             │      │  /sync/mutate       change streams)│
│ Persister (AES-GCM IndexedDB on   │      │  /sync/key              │          │
│ web, expo-sqlite on native)       │      └─────────┬───────────────┼──────────┘
└──────┬─────────────────▲──────────┘                │               │
       │                 │                           │               │
       │   sync:mutate ─────────────────────────────►│               │
       │   sync:ack / sync:nack ◄────────────────────┘               │
       │   sync:delta ◄──────────────────────────────────────────────┘
       │   POST /sync/snapshot/batch (bootstrap + catch-up, HTTP)
       └── POST /sync/mutate (fallback while the socket is down)
```

Every mutation executes the same `@terreno/api` modelRouter write path as REST — identical permissions, hooks, and validation.

## Backend setup

Register sync on the backend before the frontend client can sync a collection.

### Required schema plugins

```typescript
import {isDeletedPlugin, syncPlugin} from "@terreno/api";

todoSchema.plugin(isDeletedPlugin); // soft delete — required for tombstone catch-up
todoSchema.plugin(syncPlugin);      // stamps per-stream _syncSeq on every write
```

Apply plugins **before** the model compiles. Registration validates their presence.

`_syncSeq` and `_syncPrevStream` are server-owned. modelRouter create and update (REST, MCP
tools, and sync mutations) drop them from the client body, and a save that changes only these
fields gets a freshly claimed seq instead of keeping the value it was given.

A save that changes nothing claims no seq and emits no delta. A `preUpdate` that drops fields the
client pushed (so the stored document differs from the client's) calls
`forceSyncSeqOnUpdate(req)` from `@terreno/api`: that update's own save then claims a seq and
emits a delta even with an empty body, so the pushing client gets the server's document back in
the same commit as the update. A failed save fails the update, and its retry corrects again.

### modelRouter sync config

Use the three-argument `modelRouter` form:

```typescript
import {modelRouter, OwnerQueryFilter, Permissions} from "@terreno/api";

const todoRouter = modelRouter("/todos", Todo, {
  permissions: {
    create: [Permissions.IsAuthenticated],
    delete: [Permissions.IsOwner],
    list: [Permissions.IsAuthenticated],
    read: [Permissions.IsOwner],
    update: [Permissions.IsOwner],
  },
  preCreate: (body, req) => ({...body, ownerId: (req.user)?._id}),
  queryFilter: OwnerQueryFilter,
  sync: {
    scope: {type: "owner"}, // stream = todos|owner:{ownerId}
    // adminBroadcast: true, // also emit sync:delta to todos|admin (default false)
  },
});
```

### Entity ids

Offline creates need an id before the server answers, so the client mints it and the sync
mutation writes it through as `_id`. Pick the id type per model:

| Model `_id` | Client config | Client mints |
|-------------|---------------|--------------|
| `String` (`_id: {type: String}`) | nothing (default) | UUID |
| Default ObjectId | `idFormats: {collection: "objectId"}` | 24-hex ObjectId |

Use the ObjectId path to sync an existing ObjectId model without migrating its ids, or when
the server creates most rows. A collection whose rows only the server creates (such as
`gpt/histories`) needs no client config, but setting it guards any later client create.

#### Client-minted ObjectIds

With `idFormats: {notes: "objectId"}`, `mutate({operation: "create"})` on `notes` mints
4 bytes of Unix seconds plus 8 random bytes (`generateObjectId` from `@terreno/syncdb`). An
explicit `id` that is not 24 hex characters throws before anything is queued. The server
enforces the same rule and answers a non-hex id for an ObjectId model with a `validation`
nack, `reason: "invalid_id"`, without claiming the mutation.

The timestamp comes from the device clock, so sort and display by `created`, never by the
id or `_id.getTimestamp()`.

**Collisions.** 64 random bits per second make two clients minting the same id a non-event in
practice. If it happens, the unique `_id` index stops the create from touching the existing
document. The create is nacked `validation` with `reason: "id_collision"` and the generic
message `Entity id already exists` (it never names the holder), recorded so a redelivery gets
the same nack, and the client marks it failed. A UUID collision gets the same nack.

### SyncApp and RealtimeApp

```typescript
import {RealtimeApp, SyncApp, TerrenoApp} from "@terreno/api";

new TerrenoApp({userModel: User})
  .register(todoRouter)
  .register(new SyncApp())      // GET /sync/snapshot, POST /sync/mutate, GET /sync/key, ...
  .register(new RealtimeApp())  // Socket.io; sync:subscribe, sync:delta, sync:mutate
  .start();
```

- **`SyncApp`** — HTTP sync routes (`/sync/snapshot`, `/sync/mutate`, `/sync/mutate/batch`, `/sync/key`, `/sync/streams`, `/sync/entities`).
- **`RealtimeApp`** — Socket.io server with change-stream-driven `sync:delta` emission. Requires a **MongoDB replica set** (change streams). `modelRouter` `realtime` and its RTK `sync` events were removed in Terreno 58; `sync:delta` is the only collection event.
- **`ensureSyncIndexes`** — `TerrenoApp.start()` binds the HTTP port first (or attaches to `httpServer` if the process already listened), then awaits index builds for snapshot queries and sync bookkeeping (`SyncMutation.mutationId` unique, `SyncCounter.stream` unique, etc.). Registration queues this work without contacting MongoDB, so models can load before the database connects. Hosts that build Express without `TerrenoApp.start()` should await `ensureSyncIndexes()` after connecting.

Socket auth requires at least one configured authentication method. It enables legacy JWT
validation when `tokenSecret` or `TOKEN_SECRET` is available. When a `BetterAuthApp` is
registered on the same `TerrenoApp`, `RealtimeApp` validates Better Auth sessions with its
instance automatically, with or without a JWT secret. The handshake creates the app `User` on
first contact and refuses disabled users. A `RealtimeApp` without its own `userModel` uses the
`TerrenoApp`'s, for JWT and Better Auth sockets alike: socket authorization reads the user from
the database instead of the token's claims, and the revalidation sweep disconnects users who
were disabled or deleted. With a user model, the JWT handshake also refuses a token whose user
is disabled or no longer exists, so a disconnected client cannot reconnect with the same token.
Pass `betterAuth` only for a `RealtimeApp` mounted without
`TerrenoApp`:

```typescript
new RealtimeApp({betterAuth: {auth, userModel: User}})
```

When both methods are configured, JWT validation runs first and Better Auth session validation
is the fallback.

## createSyncDb configuration

```typescript
import {betterAuthAdapter, bridgeBetterAuthReactClient, createSyncDb} from "@terreno/syncdb";

export const syncDb = createSyncDb({
  name: "myapp",
  collections: ["todos"],
  authProvider: betterAuthAdapter(bridgeBetterAuthReactClient(authClient)),
  baseUrl: "http://localhost:4000",
});
```

Wrap a Better Auth **react** client in `bridgeBetterAuthReactClient`. Its `useSession` is a React
hook rather than the `.subscribe` surface the adapter watches, so without the bridge the adapter
falls back to polling `getSession()` and produces constant `/api/auth/get-session` traffic. The
bridge exposes the client's `$store.atoms.session` atom and degrades to the polling fallback when
that atom is absent. Clients that already expose `getSession` plus a subscribable `useSession` can
be passed to `betterAuthAdapter` directly.

`betterAuthAdapter(client, options)` options:

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `getBearerToken` | `() => string \| null` | — | Reads a locally stored session token. When it returns a token, `getToken` uses it and skips `getSession()`. A null or empty result, or a throw, falls back to `getSession()`. `getUserId`, `onAuthChange` and `refresh` always read the session. |
| `pollIntervalMs` | `number` | `5000` | Polling cadence when the client has no subscribable session |
| `setIntervalFn` / `clearIntervalFn` | test hooks | global timers | Inject timers for deterministic tests |

For a web app in Better Auth bearer mode (`createBetterAuthClient({webAuth: "bearer"})`), pass
`getBetterAuthBearerToken` from `@terreno/syncdb/auth` so every sync and request-client call
reads the stored token without a `get-session` round trip:

```typescript
import {betterAuthAdapter, bridgeBetterAuthReactClient} from "@terreno/syncdb";
import {getBetterAuthBearerToken} from "@terreno/syncdb/auth";

const authProvider = betterAuthAdapter(bridgeBetterAuthReactClient(authClient), {
  getBearerToken: () => getBetterAuthBearerToken({storagePrefix: "myapp"}),
});
```

Pass the same `storagePrefix` and `bearerStorage` you gave `createBetterAuthClient`. The option
is explicit: the adapter never detects bearer mode from the client.

The adapter never throws on a failed session read (a rejected `getSession()`, or a `{error}`
envelope other than a 401). `getToken` and `refresh` answer null and false. `getUserId` answers
with the user id the server last confirmed, through a successful read or a session-atom
emission, and null before the first confirmation. A read that fails while the device is offline
is therefore never reported as a sign-out, which would clear the client's current user and make
`mutate()` throw. A successful read with no session, or a 401 (from `getSession()` or the session
atom), is a sign-out; a 401 emission also fires `onAuthChange`, deduped like any other
signed-out emission.

`getAuthSnapshot()` is the one read that pairs a token with its user: it reads the bearer cache
(`getBearerToken`), the session, and the bearer cache again, and answers `{token, userId}` from
that session read (the bearer, else the session's own token). It rejects instead of falling back
to the last confirmed user: a failed session read, or a bearer that changed during the read, says
nothing about whose token the cached bearer is. `useGptConversation` uses it for every send.

The last confirmed user id follows the newest answer, not the last one to arrive. A read counts
from when it started; an emission that changes or clears the identity counts from when it
arrived. A read that started before a sign-out or user switch and resolves after it still
answers its own caller, but does not update the confirmed user id. Emissions that repeat the
atom's cached session are not new answers: a refetch-start emission (`isRefetching: true`) is
ignored, and the value a new subscriber receives on subscribing only fills the confirmed user id
before anything else has confirmed one.

`createSyncDb(options)` options:

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `name` | `string` | — (required) | Persisted database name |
| `collections` | `string[]` | — (required) | Collection names to sync (local tables + subscriptions) |
| `idFormats` | `Record<string, "uuid" \| "objectId">` | `uuid` for every collection | Id minted for creates. `objectId` for a collection whose model keeps the default ObjectId `_id` ([entity ids](#entity-ids)) |
| `windowCollections` | `string[]` | `[]` | Collections that join `{collection}\|admin`, skip snapshots/reconcile, and hydrate only known REST membership ids |
| `queryCollections` | `Array<string \| {collection, path?, fullSync?}>` | `[]` | Collections too large to sync whole (or `fullSync: true` to keep snapshot sync and add windows). No snapshot/reconcile paging; rows arrive through [query windows](#query-windows) against the `modelRouter` list endpoint (`path`, default `/{collection}`) plus live deltas on the user's normal streams. Each entry must also be in `collections` and not in `windowCollections`. |
| `organizationIdProvider` | `() => string \| undefined` | — | Read at send time: sets `X-Organization-Id` on HTTP sync calls and `organizationId` on socket mutate payloads |
| `authProvider` | `AuthProvider` | — (required) | `{getToken, getUserId, onAuthChange, refresh?, getAuthSnapshot?}`. `getAuthSnapshot` (optional) returns `{token, userId}` (`AuthSnapshot`) from one read and rejects when it cannot tell whose token it is; both shipped adapters implement it |
| `baseUrl` | `string` | — | Server origin; required unless both `transport` and `httpChannel` are injected |
| `transport` | `SyncTransport` | socket transport from `baseUrl` | Override for tests or custom wiring |
| `socketTransports` | `string[]` | `["polling", "websocket"]` | Socket.IO transports for the default socket transport. Use `["websocket"]` on hosts without session affinity, such as Vercel Functions ([details](../how-to/vercel-function-websockets.md)) |
| `httpChannel` | `HttpChannel` | built from `baseUrl` | HTTP fallback channel override |
| `persisterFactory` | `PersisterFactory` | platform default (IndexedDB web, expo-sqlite native) | Storage backend override |
| `keyProvider` | `KeyProvider` | server-derived via `GET /sync/key` | Web encryption key provider |
| `idbGetImpl` / `idbSetImpl` | test hooks | — | Simulate IndexedDB failures (tests only) |
| `saveDebounceMs` | `number` | `500` | Web default persister: trailing debounce before a change is written to IndexedDB; `0` writes on every change. Ignored on native and with a custom `persisterFactory` ([details](../how-to/use-syncdb-correctly.md#how-much-data-to-sync)) |
| `reconcileIntervalMs` | `number` | `300000` (5 min); `0` disables | Periodic reconcile + outbox replay timer |
| `seqJumpReconcileMinIntervalMs` | `number` | `30000` (30s) | Per-stream rate limit for seq-jump-triggered reconciles |
| `now` | `() => number` | `Date.now` | Injectable clock (tests) |
| `random` | `() => number` | `Math.random` | Injectable RNG for backoff jitter (tests) |
| `debug` | `boolean \| SyncDebugLogOptions` | `false` | In-memory debug event log |
| `onAuthRequired` | `() => void` | — | Fires once per auth-pause episode (prompt re-login) |
| `wipeOnSignOut` | `boolean` | `false` | `signOut()` also wipes local data |
| `batchSize` | `number` | `50` (server caps at 100) | Max mutations per batched drain send |
| `haltQueueOnConflict` | `boolean` | `false` | `true` = conflict halts entire drain; `false` = per-entity blocking |
| `snapshotConcurrency` | `number` | `6` | Streams paged at once with `GET /sync/snapshot`: by `forceResync`, and by every other pass against a server without `POST /sync/snapshot/batch`. Each stream runs one pass at a time. `1` pages one stream at a time |
| `onDecryptFailure` | `() => void` | wipe + re-bootstrap (with `console.warn`) | Override web decrypt-failure recovery |
| `tombstoneRetentionMs` | `number` | `7776000000` (90 days); `0` disables | Client tombstone compaction after successful reconcile |
| `startAuthRetryAttempts` | `number` | `3`; `1` disables | `start()` attempts to resolve `getUserId()` |
| `startAuthRetryDelayMs` | `number` | `250` | Delay between those attempts |

`start()` needs an authenticated user. It retries `getUserId()` briefly (transient session races after login) before rejecting.

## SyncDb client methods

| Method | Description |
|--------|-------------|
| `start()` | Resolve user, run wipe-on-user-change check, start persistence, connect transport, subscribe collections, start reconcile timer. Resolves even when offline. Idempotent while already started. |
| `stop()` | Disconnect, flush and stop persistence, clear timers and listeners. Cancels a `start()` that is still running or queued ahead of it, so the transport never connects after logout. Auth changes that fired before the stop but had not run yet are dropped, so a stopped client never reconnects on its own (for example while the app signs out). A stream discovery (`GET /sync/streams`) that was still reading the token when `stop()` ran is not sent, so it never reaches the server with a session the app is signing out of. |
| `goOffline()` | Simulated outage: disconnect transport, pause replay/reconcile/timer; local mutations keep queueing. |
| `goOnline()` | End simulated outage; reconnect triggers reconcile + outbox replay. |
| `mutate({collection, operation, id?, data?})` | Optimistic local write + durable outbox enqueue + fire-and-forget replay. Returns `{mutationId, id}`. |
| `reconcile()` | HTTP snapshot catch-up for every known stream, batched into `POST /sync/snapshot/batch` rounds (see [Snapshot bootstrap](#snapshot-bootstrap)); runs tombstone compaction on success. Also runs automatically on (re)connect, on a rate-limited seq-jump hint, and on the periodic timer; `sync:subscribed` confirmations additionally page just the streams they name, and confirmations arriving while that catch-up request is in flight are paged together in the next one. |
| `hydrateWindow({collection, ids, restRows?})` | Admin window upsert: REST rows (optional) land immediately; every requested id is also fetched from `GET /sync/entities` before this resolves so seq/deleted metadata is canonical for immediate update/delete. A `{collection}|admin` delta that lands while the fetch is in flight wins, so hydration never rewinds a row to an older seq. Unknown ids are ignored. |
| `queryWindows` | Server query windows for `queryCollections`: `fetchWindow({query, nextPage?})`, `getWindow(query)`, `retain(query)` → release, `refetchRetained()`, `pruneUnretained()`, `subscribe(cb)`, `keyFor(query)`. See [Query windows](#query-windows). |
| `forceResync()` | Purge every known stream locally and re-bootstrap from cursor 0 (outbox/conflicts untouched). Returns `{ok, reason?, streams, purged, repaired}`. After discovery and each stream bootstrap it waits for in-flight `start`/`stop`/auth-change work, then abandons with `reason: "superseded"` when that work switched users or generations. |
| `replayOutbox()` | Drain queued mutations for the current user now. |
| `resolveConflict({mutationId, strategy})` | Apply `"useServer"` or `"keepMine"` to a recorded conflict. |
| `retryFailed({entityId})` | Re-enable an entity's queued successors after a terminal validation failure. |
| `signOut()` | Explicit teardown like `stop()` (including cancelling an in-flight `start()`); wipes local data only when `wipeOnSignOut: true`. |
| `getSyncStatus()` | Snapshot of aggregate sync state (see [Sync status API](#sync-status-api)). |
| `onStatusChange(callback)` | Subscribe to connectivity/syncing changes; returns unsubscribe. |
| `onSocketEvent(event, handler)` | Listen for an app-level server event (for example `featureFlagsChanged`) on the sync socket; returns unsubscribe. Listeners survive `stop()`/`start()` and reconnects. `sync:*` and Socket.io lifecycle names throw. A transport without `onEvent` returns a no-op. |
| `store` | Read surface over the local MergeableStore (`SyncStore`). |
| `outbox` | Durable mutation outbox (`Outbox`). |
| `debug` | `SyncDebugLog` when `debug` is enabled; otherwise `undefined`. |

### Local MCP debugging

When `debug` is enabled, `createSyncDb` registers the client by `name` on the
development runtime bridge used by `terreno-mcp-local`. Production clients stay
unregistered when debug logging is off.

| Tool | Operations |
| --- | --- |
| `get_syncdb_state` | Read status, entities/tombstones, decoded outbox, conflicts, cursors, known streams, repair markers, values, and debug events |
| `syncdb_snapshot` | `capture`, `list`, `get`, `compare`, `delete` |
| `syncdb_action` | `mutate`, `setLocalEntity`, `deleteLocalEntity`, `flush`, `reconcile`, `forceResync`, `resolveConflict`, `retryFailed`, `goOffline`, `goOnline`, `clearDebug`, `mergeSnapshot` |

Read and snapshot tools redact sensitive field names. `syncdb_action` requires
the local MCP process to start with `TERRENO_MCP_EVAL=1`. `flush` means “drain
the durable outbox now.” `mergeSnapshot` CRDT-merges TinyBase mergeable content
from a snapshot retained in the same MCP process. Later HLCs win, including
deletes; it does not replace the live store. To force specific rows from a
capture, use `setLocalEntity` from `syncdb_snapshot` `get`.

See [Debug a Terreno app with MCP](../how-to/debug-with-mcp.md).

## React hooks

Import from `@terreno/syncdb/react`:

```typescript
import {
  createCollectionHooks,
  SyncDbProvider,
  useConflicts,
  useEntity,
  useEntityIds,
  useMutate,
  useQuery,
  useSyncDbClient,
  useSyncDebugLog,
  useSyncStatus,
} from "@terreno/syncdb/react";
```

Wrap the app (or a subtree) in `SyncDbProvider`:

```tsx
<SyncDbProvider client={syncDb}>
  <TodoList />
</SyncDbProvider>
```

### `useEntity(collection, id)`

```typescript
const {data, deleted, seq, isPending} = useEntity<Todo>("todos", id);
```

Subscribe to a single entity. Re-renders when that row changes. `isPending` is true while an outbox mutation protects optimistic state.

### `useQuery(collection, options?)`

```typescript
const todos = useQuery<Todo>("todos", {
  where: {completed: false, created: {$gte: since}},
  sort: "-created",
  limit: 20,
});

// Callbacks still work and combine with `where`:
const mine = useQuery<Todo>("todos", {filter: (t) => t.ownerId === userId, sort: byCreatedDesc});
```

Returns decoded entity data arrays from the local store. Tombstones excluded unless `includeDeleted: true`.

| Option | Type | Description |
|--------|------|-------------|
| `where` | `WhereFilter` | Mongo-style filter: equality, dot paths, `$eq` `$ne` `$gt` `$gte` `$lt` `$lte` `$in` `$nin` `$exists`, `$and` / `$or`. An array field matches when any element equals the value. Compared by value, so inline objects are fine. Throws for operators only the server can run (`$search`, `$regex`). |
| `filter` | `(data) => boolean` | Arbitrary predicate, applied after `where`. |
| `sort` | `SortSpec \| comparator` | `"-created name"`, `{created: "descending"}`, or `(a, b) => number`. |
| `limit` | `number` | Keep the first N rows after filter and sort. |
| `includeDeleted` | `boolean` | Include tombstones. |

Filter and sort run in JS — memoize `filter`/comparator callbacks when collections are large.

### `useEntityIds(collection, options?)`

```typescript
const ids = useEntityIds<Todo>("todos", {filter: (t) => !t.completed, sort: byCreatedDesc});
return ids.map((id) => <TodoRow key={id} id={id} />);
```

Same options as `useQuery`, but returns only ordered ids with **referential stability** — the array identity changes only when membership or order changes, not on field updates. Pair with per-row `useEntity` for large lists.

### `useWindowQuery(collection, options?)`

```typescript
const {data, isLoading, isFetching, hasMore, fetchNextPage, refetch, total, error} =
  useWindowQuery<Message>("messages", {
    where: {threadId, deleted: false},
    sort: "-created",
    pageSize: 30,
  });
```

Server-filtered list over a `queryCollections` collection. See [Query windows](#query-windows).

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `where` | `WhereFilter` | — | Sent as qs list params (`status[$in][0]=open`). Fields must be in the route's `queryFields`. |
| `sort` | `SortSpec` | route default | Server `sort`; also orders the local view. |
| `pageSize` | `number` | `50` | Server `limit` per page (capped by the route's `maxLimit`). |
| `skip` | `boolean` | `false` | Do not retain or fetch (e.g. a required param is missing). |
| `liveMatch` | `boolean` | `true` | Show cached rows that newly match `where` inside the loaded range. |

| Result | Description |
|--------|-------------|
| `data` / `ids` | This window's rows in view order. |
| `isLoading` | No membership yet (first fetch in flight). Cached membership renders with `isLoading: false`. |
| `isFetching` | Any request for this window is in flight. |
| `isError` / `error` | Last request failed (cached rows still render). |
| `errorCode` | Server error code of the last failure; `"query-param-not-allowed"` means a `where` field is missing from `queryFields`. |
| `hasMore` / `total` | From the list response's `more` / `total`. `total` is `undefined` (unknown) when the route omits it (`total: "none"` on the router, see [List totals](api.md#list-totals)); paging by `hasMore` still works. A capped total (`totalCapped: true`) reports the cap; the window does not say whether a total is capped. |
| `fetchNextPage()` | Append the next server page. |
| `refetch()` | Reload every loaded page in one request, replacing membership. |

### `useMutate(collection)`

```typescript
const {create, update, remove} = useMutate("todos");

const {id, mutationId} = create({data: {title: "Milk", completed: false}});
update({id, data: {completed: true}});
remove({id});
```

Each call applies locally, enqueues in the outbox, and kicks off replay.

### `useSyncStatus()`

```typescript
const status = useSyncStatus();
// status.isOnline, status.isSyncing, status.queuedCount, status.conflictCount, ...
```

Reactive aggregate status; re-renders on outbox, conflict, cursor, connectivity, and drain-progress changes.

### `useConflicts()`

```typescript
const {conflicts, resolve} = useConflicts();
resolve({mutationId, strategy: "useServer"});
resolve({mutationId, strategy: "keepMine"});
```

### `useSyncDebugLog()`

```typescript
const {enabled, events, stats, log, clear} = useSyncDebugLog();
```

Available when the client was created with `debug: true`. `log?.snapshot()` returns a JSON-serializable object suitable for debug UIs or tooling.

### `useSyncDbClient()`

Returns the `SyncDb` instance from context (escape hatch for imperative calls like `forceResync()`).

### `useSocketEvent(event, handler, options?)`

Binds `handler` to a server socket event while mounted, through `onSocketEvent` on the
`SyncDbProvider` client. The latest handler always runs; the listener is rebound only when
`event`, `client`, or `enabled` changes. Options: `client` (a `SyncDb`, or `null` to listen to
nothing; required outside a provider) and `enabled` (default `true`). See
[WebSocket integration](../how-to/websocket-integration.md).

```typescript
useSocketEvent("announcementPublished", () => {
  void refetch();
});
```

### `useGptConversation({historyId?, baseUrl?, authProvider?, body?, headers?, sendTimeoutMs?, followVersion?, followSaved?})`

One durable GPT chat over `POST /gpt/prompt` and `GET /gpt/histories/:id/stream`. Sends
`x-terreno-chat-view: 1` and the session token from `authProvider`. Returns
`{view, isStreaming, error, send, sendDetached, bindSend, abort, answerAsk, isPendingAsk, reconnect, reset}`.
Exported types: `UseGptConversationOptions`, `UseGptConversationResult`,
`GptConversationView`, `GptConversationMessage`, `GptConversationToolCall`,
`GptConversationSendInput`, `GptConversationDetachedSendInput`, `GptConversationSendBinding`,
`GptConversationAskIdentity`, `GptConversationAskResponse`, `GptConversationViewMedia`,
`GptConversationFollowSaved`, `GptConversationDownload`, the `GptConversationError` class, `streamingRows(view)`,
`askOccurrenceAt(messages, index)`, and `isShownInChat(failure)`.

| `UseGptConversationOptions` | Description |
|-----------------------------|-------------|
| `historyId` | The chat to follow; omit for a new chat. Changing it to another chat than the one the hook follows works like `reset(historyId)`: the previous chat's stream is let go and its late frames are ignored, so the next send goes to the new chat. Following the id the hook minted or the server named is not a change |
| `baseUrl` | API origin (default `baseUrl` from `@terreno/syncdb/config`) |
| `authProvider` | Adds `Authorization: Bearer` from `getToken`. The hook's state belongs to the signed-in account: an auth change, or a new provider whose `getUserId` names another account (or none), or no provider at all (the screen stops passing one), drops the transcript and stream and stops the previous account's sends; a new provider for the same account keeps them. Each such change moves one account epoch that every send, its writes to the view and its requests check. Pass a stable provider (the one given to `createSyncDb`, or a memoized one): until a new provider object's account is checked, the hook returns no `view`, `error` or streaming state |
| `body` | JSON fields merged into every `/gpt/prompt` body, such as `model`; read when a send starts |
| `headers` | Headers on every request, such as `x-ai-api-key`; read when a send starts |
| `followVersion` | The open chat's saved version, such as its synced history row's `updated`. The first value seen for a chat is where it was opened. When it changes while the hook is idle on that chat, the hook calls `reconnect()`, so a turn another tab or device sends shows here (live, when it is still running) without reopening the chat. A change while a stream runs waits until it ends. The version is tracked with its chat: a switch (a new `historyId` or `reset()`) starts the next chat from the version named then, so a chat opened at the same version as the last one still follows its next change. Omit it and an idle chat shows later turns only after `reconnect()` or `reset()` |
| `followSaved` | `{messageCount, pendingAsk?}` of the open chat's synced row, read with `followVersion`. With it, a version change re-reads the chat only when the row holds something the view lacks: more messages than the view's saved watermark (`view.savedCount`, the rows the server confirmed), or a pending ask the view does not show. The saves of a turn this hook already showed (while it streams or after `{done}`, in one sync delta or several) then never cause a read. A change that keeps the message count and the pending ask (a rename, or a cleared ask whose answer row is not saved yet) does not re-read the chat either; the next change that adds rows does. A reply the hook finished itself (an `{error}`, Send now, or resumes that ran out) is past the watermark, so a save of as many rows as the view shows re-reads the chat and confirms it |

- `send({prompt, attachments?, interrupt?, binding?, onChat?})` posts the prompt; `interrupt: true` goes in the body. A new chat mints its ObjectId before the first send and sends it as `historyId`, so every retry of that send goes to the same chat. Each send (and each `answerAsk`) also carries one `x-request-id` on every attempt; both engines save a repeated request id once. Until a `{started}` or `{queued}` frame echoes the send's `x-request-id` as `requestId`, the send is unconfirmed; a `{started}` frame with another `requestId` is another send's turn, so the hook stops reading that response and sends again with the same id. An unconfirmed send (cut before any response, answered with a 5xx, a response that closed or failed before its first frame, or a resend that was lost too) is sent again with the same body and request id, on every chat, a new chat's first send included: it is never resumed from the history stream, which could show an earlier reply or another tab's turn (another tab can open a chat this client just minted and start a turn there). Only a frame of the send's own response confirms it; the server creates the minted chat on a repeat whose first try never arrived, and joins a repeat of a delivered send to that send's turn. Sends to one chat go out in the order they were sent (the per-chat queue under `sendDetached`); a send to another chat never waits for them.
- A send the server has not confirmed survives whatever lets its run go: a chat switch (`reset` or a new `historyId`), Send now, a second send, `answerAsk`, `reconnect()`, and unmount. The run stops reading and never touches the view again, but the send keeps its requests (only a change of signed-in user aborts them): its own response is read until its first frame (unmount closes it at once, and every other response the hook reads, and the send goes out again under its request id), and a send whose last try was lost, or whose response named another send, is sent again under the same request id and body until a `{started}` frame names it (up to 5 tries, waits 1, 2, 4 s). It keeps holding its chat until the server's first frame confirms it or it fails for good (see the ordering rule under `sendDetached`). `abort()` stops the server's turn, not this send. When delivery fails for good, the send's promise rejects, and `error` is set if its chat is open (the user stayed or came back). `isShownInChat(failure)` is then true for the rejection, so a screen that reports failures of chats the user left shows each failure once. A refusal (4xx) that arrives after the run was let go is that send's final answer: it is never posted again. A send (or `answerAsk`) that fails for good before any frame confirmed it rejects also while its chat stayed open, where `error` shows the same failure (`isShownInChat` is true); a send that fails after the server confirmed it resolves and shows the failure as `error`.
- A send goes out only under the account it was made under. It records the newest account lookup the hook's auth observer had started (also on a `bindSend()` binding), and its POST waits, at most `sendTimeoutMs`, until that lookup answered: a send made before the first lookup or while an auth change's lookup is pending goes out once the account is known. It is refused, rejecting with a `GptConversationError` and setting no `error` (its chat belongs to that account, so a screen reports it as the send's failure), when the account changed, when the send was made while no account was known and its own lookup named another account than the one the hook adopted (two lookups that answer out of order for the same account refuse nothing; the hook skips the own lookup only when the adopted account came from a lookup started with or after it and no auth change came between), or when the request's token signs in as another account than the one the hook holds. The token and its user come from one read, `authProvider.getAuthSnapshot()`; a provider without it is read as `getToken`, `getUserId`, then `getToken` again, which must match. A snapshot that rejects refuses that try with `Could not confirm the signed-in account` and the send is tried again. A lookup that never answers within `sendTimeoutMs` refuses the send with `Could not confirm the signed-in account`, which its chat shows as `error`. A pending lookup for the same user, such as a token rotation, refuses nothing. A lookup that fails after an auth change keeps the account. The hook's lookups use `getAuthSnapshot` when the provider has it. When a provider's first lookup fails, no account is adopted (a previous provider's chat is dropped): a send made while no account is known, on the hook's first provider or after any swap, starts a lookup of its own and goes out only as the account that lookup names; when that lookup fails, the send fails for good with `Could not confirm the signed-in account` (a later lookup might read another account's session, so it cannot vouch for this send), and when it names another account than the one adopted, the send is refused for its account.
- A send the server answers on its own response with an unnumbered `{error}` (no event id) before any frame confirmed it, in a body that then ends without `{done}`, was refused before the server accepted it (a connection that fails after that `{error}` may have cut a failed turn's `{done}`, so the send counts as delivered: it resolves, shows the error, and is neither resumed nor sent again): the send (or `answerAsk`) rejects with that error, its open chat shows it as `error` (`isShownInChat`), and nothing is resumed or sent again. An `{error}` followed by `{done}` on the same response, a numbered `{error}`, or one after a confirming frame belongs to a turn that ran and failed: the send resolves and the chat shows the error. The durable engine states `refused` on every `{error}` it sends on `/gpt/prompt`, and that field decides over the rule above (D83). `refused: true` is a refusal, even when a `{done}` follows it or the connection fails after it: the send is never posted again. `refused: false` is a turn the server accepted and then failed, even before `{started}` and on a chat's first send: the send resolves and the chat shows the error. A body that ends without `{done}` is not counted as refused: once the response named its turn it resumes that turn's stream, and before that it is sent again under its request id (below), never posted as a new send. Only an `{error}` with no `refused` field (the legacy engine) follows the ordering rule above. A legacy `{error}` that comes before any frame named the send's turn (no `streamId`) ends the run: the turn failed before its first part, the legacy engine would run a repeat of it again, and the chat's stream with no turn named follows the chat's latest turn, which may be another tab's. The send resolves with the error shown and settles from its own frames: an answered ask stays pending on screen (the legacy engine puts back the ask of an answer whose turn failed before any output), and the saved chat is not read. A send resumes the history stream only by its turn's `streamId`; only `reconnect()`, which carries no send, reads it with no turn named. A send's view takes the saved chat (`GET /gpt/histories/:id`, after a legacy turn's `{done}`) only while the chat's latest user message is the one the view shows last: past it, another tab's prompt and turn would show as this send's reply, so the view keeps the rows it built from the frames. One classifier decides every reader of a send's own response, on screen, let go and delivered off screen (`sendDetached`, or a let-go send still being delivered): a let-go or off-screen send after an unmarked, unnumbered `{error}` keeps reading until `{done}` (resolves) or the body's end (rejects), and a connection that fails or stalls past `sendTimeoutMs` between them counts the send as delivered and posts nothing again: the legacy engine finds a repeat only by a saved reply naming the request id, so it would run a turn that failed before its first part a second time. A send the durable engine accepted (`refused: false`, or `{queued}`) whose response ends before naming its turn goes out again under its request id, which the server joins to the turn that request started, rather than resuming the chat's latest turn, which may be another one. This holds for a chat's first send too. Before an on-screen send that no frame of its own response confirmed goes out again, the hook reads the saved chat once (`GET /gpt/histories/:id`, bounded by `sendTimeoutMs`): when the chat runs on the legacy engine (it names no `conversationId`) and ends with the user message the view shows last, at the same row with the same text and no reply row after it, the legacy engine saved the prompt and failed its turn before the first part, and released the request, so a repeat would run the prompt again. The send then resolves with `The reply failed before it started` shown as `error` and is not posted again. A chat that cannot be read, a durable chat, a saved or in-flight reply row (a repeat joins it), or a latest prompt that is not this send's posts the send again as before. Off-screen deliveries (`sendDetached` and a let-go send) do not read the saved chat; closing that case needs the server to remember a request whose legacy turn failed before its first part. A legacy `send-superseded` answer (an `{error}` frame with that text on the send's own response, whatever its `refused` field says, since a server with the durable engine on states it on a legacy chat's errors too, or a 409 whose `title` is `send-superseded`) means another request took the send's claim over and answers it under the send's request id (D86): the send resolves with no error shown, on screen it follows that turn by `?streamId=<request id>` and never the chat's latest turn, and off screen (`sendDetached`, a let-go send) it counts as delivered and is not posted again.
- `sendDetached({prompt, historyId?, attachments?})` sends a prompt to a chat other than the one on screen (for example the chat the user typed it in before switching chats). It uses the same request building as `send` (`body`, `headers`, one `x-request-id`), retries a POST cut before any response, answered with a 5xx, whose body fails or closes before its first frame, or whose `{started}` frame does not echo that id, under that id (an `{error}` frame before `{started}` rejects at once), resolves once the server's `{started}` frame names it, and rejects with a `GptConversationError` when the server refuses it. It never touches `view`, `isStreaming` or `error`, and stops reading the reply once the server accepts the prompt. Without `historyId` it starts a new chat. Sends to one chat reach the server in order. The hook keeps one queue per chat, and it alone orders that chat's sends: every `send`, `answerAsk` and `sendDetached` holds its chat from the moment it is made until the server accepts it or it fails for good, whether its run stays on screen, is let go, hands its response in hand to the off-screen delivery, or goes out again after a lost try, a 5xx or a body that fails after an OK. The next send to that chat posts only then. The server accepts a send with its first frame: `{started}` naming its request id, `{queued: true, requestId}` naming it (the durable engine queued the prompt behind the running turn), or a legacy `{resumed}` whose stream id is it. A `{queued}` frame naming another request id is another send's, so the send goes out again. A prompt the server queued therefore releases its chat at once: a Send now after it posts right away and never waits for the running turn to end (D6). A repeat of a request the server already queued gets no `{queued}` frame, so a send whose acknowledgement was lost holds its chat until its turn starts.
- `sendTimeoutMs` (default 30 000) bounds each try of a send, on screen, let go or detached, and each resume of its stream: a try with no response headers in that time is aborted and counts as lost. A body with inline attachments gets its upload time on top, at 16 kB/s, so a slow link is not taken for a stalled one. A lost try goes out again under its request id after the usual backoff, and after the last try the send fails with `The server did not answer the message in time`. The same allowance bounds the wait from the response headers to the frame that names the send (`{started}`, `{queued}` or a legacy `{resumed}`; a new chat's resume counts once it shows the reply): a response that sends none in time is cancelled and the send goes out again under the same request id, which the server dedupes, and after the last try the send fails with `The server did not start the message in time` and releases its chat. A prompt queued behind a running turn is acknowledged at once with `{queued}`, so this never cuts a queued send short. The saved-chat load and the body of a refused response are bounded the same way. A stalled connection therefore never holds its chat's later sends for good. Once the send is confirmed, its reply stream may run as long as the reply does.
- `abort({scope?})` posts to `/gpt/histories/:id/abort` under the account signed in when it was called (it fails if another account signed in since), and sets `error` for a refused or failed stop only while that chat is still open: a stop that fails after a chat switch or account change is dropped. `answerAsk(response)` posts `askResponse`, with the `turnTaskId` of the pending ask it answers when the view's (or the seeded history's) pending ask has that call id and names its turn, so a provider's reused call id never lets the answer reach a later ask (D55, D59). A pending ask the server names again takes its turn only from the new view: an ask that reuses the call id never keeps the earlier ask's turn. An ask is the same ask only when its call id matches and, when both sides name a turn, its turn matches too: an `{ask}` frame of an older turn (a replay after a later turn asked with the same call id) never supplies the card, input or row controls of the newer ask, and a pending ask built from an `{ask}` frame keeps that frame's `turnTaskId` for the answer. An `{askResolved}` frame shows the answer this client sent only on the ask it answered (same call id, and same turn when both name one); any other ask (cancelled by a new prompt or answered on another device) shows its own resolution. Every match, answer and resolution compares one identity, `GptConversationAskIdentity` (`{historyId?, turnTaskId?, toolCallId, occurrence?}`): the call id must be equal, and the chat, the asking turn and the occurrence must be equal wherever both sides name one. `occurrence` is which call with that id in the asking turn the ask is (1 for the first; the turn starts after the latest user message or answered ask's result, `askOccurrenceAt(messages, index)`), so a later step of the same turn that reuses the call id is a different ask. `answerAsk` refuses an answer unless the open chat has a pending ask and the answer's identity is that ask's: no pending ask (dismissed, cancelled by a new prompt, answered elsewhere), another `historyId`, another turn, or another occurrence. It rejects with a `GptConversationError` before anything is sent, and sets neither `error` nor the stream. `isPendingAsk(identity)` makes the same check synchronously, so a screen fences a card submission before it changes any state (a `files` answer prepared while the user switched chats or dismissed the ask changes nothing). The `historyId` and `occurrence` it names are not sent. An `{askResolved}` frame changes only the pending ask's own row (a tool-call row still marked `pending`, matching the view's pending ask); a resolution of any other ask, or one that arrives when no row waits, leaves the transcript alone, so a tool row that reused the call id is never relabelled.
- `reset(historyId?, initial?)` drops the view and any stream and points the hook at another chat; `initial` seeds the view with saved rows the screen already holds.
- `view.savedCount` is how many leading `messages` the server has confirmed it saved. A server `{view}`, the saved history the hook loads, `reset`'s `initial` and a legacy `{done}` set it; rows the hook lays out itself (a reply an `{error}` frame or Send now finished, an answered ask's result) sit past it, and an edit of earlier rows lowers it, until the server confirms them. The reply in flight (`streamingRows`) is never saved. A screen offers ratings, which name a saved row by index, only below `savedCount` (unset means every message is saved): a reply left on screen after its resumes ran out stays unrated.
- `view.downloads` (`GptConversationDownload[]`: `{file: {filename?, mimeType?, url, id?, expired?}, toolCallId, toolCallOccurrence?, streamId?}`) are the files a finished turn's tools sent that `messages` cannot hold (a file kept in pieces, or an expired one with `expired: true` and an empty `url`), as the idle server `{view}` lists them, also when a client joins the finished chat. A screen shows each on the `tool-result` row of its call (the example's `mapViewToChat` looks only in the finished turn: after the last turn boundary, a user message or an answered ask's result, on an idle view, and between the last two boundaries while a later turn runs; there it uses the result of the `toolCallOccurrence`-th call with that call id, from 1 in call order as `askOccurrenceAt` counts (a result with no call row before it counts as its own call), so a call id reused within one turn names one result, and the latest one with that id when a server that predates the field sends none), adding no row, so rating indexes still name the saved rows. The hook sets each download's `streamId` to the turn its stream followed when an idle view first carried it (a busy view keeps the turn an earlier view named, and a download a busy view first shows names none), since a view does not say which turn sent its downloads and a stream that resumes an earlier turn after a later one saved gets that earlier turn's files; `mapViewToChat` then looks only in that turn's rows (from the boundary before its first assistant row with that `streamId` to the next boundary after its last one) and, when no reply row names the turn yet (it paused at an ask after its file tool ran, or failed before any text), in the finished turn as before unless a reply row there names another turn, when it leaves the download out. The next server view replaces them.
- `view` (`GptConversationView`: `{historyId, messages, pendingAsk?, queued, status, streaming?, downloads?}`) comes from `{view}` frames. Against a server that sends none (the legacy engine), the
  hook builds it from `text`, `toolCall`, `toolResult`, `image`, `file`, `ask`, `askResolved`,
  `interrupted`, and `done` frames. Every frame, live, on a late join, or replayed after a
  reconnect, goes through one reducer:
  - A taken `{view}` has its `streaming.toolCalls` turned into `streaming.rows` and its
    `streaming.media` into `streaming.parts`, the parts `{image}` and `{file}` frames make, so a
    late join shows the reply's files and images. A frame the reply already shows (a replay) is
    not added again.
  - The pending ask keeps the validated `input` and `simple` card of the `{ask}` frame, whether
    that frame comes before or after the view and whether or not the view already marks the row.
    A view that names the same ask by id only keeps the ones the hook already holds.
  - The reply in flight keeps the legacy chat's arrival order: each tool call and result is a row
    in `streaming.rows` in the order it arrived, and a tool frame closes the text before it, so
    text after a tool is a new assistant row. A `replace` frame carries the whole reply, so it
    folds the closed text segments into one. Read the reply's rows with
    `streamingRows(view)`. A server view has no order between its text and its tool calls, so
    its tool rows come first.
  - When the reply finishes, its rows become what the legacy engine stores, so message indexes
    match the stored `prompts` rows that ratings name. One assistant row joins every segment's
    text, with all of their files and images, and one function lays out the rows for each end:

    | End | Rows |
    | --- | --- |
    | `{done}` (complete) | tool rows in arrival order, then the reply when it has text or a generated image; an `{ask}` row follows |
    | `{error}` | the reply as `status: "error"` when it has text or a generated image, then the tool rows; text after the error is a reply the turn finished anyway, saved `complete` after them |
    | `{interrupted}` | tool rows, a `{cancelled: true, reason: "interrupted"}` result for each call left without one, then the reply, even empty |
    | `{error}` before any output | no reply row; on an answer, `{done, pendingAsk}` puts the ask back to `pending` and drops its result row |

    A file a tool sent (`{file}`, a download) is never stored. A reply with no stored row (no text
    or generated image) keeps it on the tool result that followed it (the last tool row when none
    did), so no unsaved row shifts the indexes; a reply row keeps its own. Reading the saved chat
    keeps these files on the saved row at the same index when it is the same row (kind and call
    id, and for a reply the same text), so a download stays until the chat is opened again and
    another reply the server saved at that index never takes it.

  - Once a legacy turn ends (`{done}` after a reply, an error, a stop or an ask), the hook reads
    `GET /gpt/histories/:id`, the saved chat the screen loads, and takes its rows and pending ask
    as the final transcript, so every row, index and status is the server's, including text a
    failed step never streamed and extra asks it stored as cancelled. The table above lays out the
    rows until that read resolves, and stays when the read fails. A newer run or a chat switch
    before it resolves leaves the view alone.
  - Tool rows pair and dedupe by occurrence within the turn, never by id alone: a provider may
    use a call id again in a later turn or a later step of the same turn, so only rows after the
    latest user message or answered ask's result, and the reply in flight, count. A numbered frame
    the run already applied never reaches the reducer (see the cursor rule below); otherwise, as
    the server's view reducer decides it (D40), a call is a replay
    only while its id's latest call still waits on its result, and a result answers that open
    call (a result with no row of its id in the turn shows alone, once). The k-th streamed row of
    an id is dropped only when the saved rows of the turn hold k of them, and a stopped reply (or
    Send now) cancels every call that has no result, however many share an id.
- `error` is a `GptConversationError` for a refused request (`status`, `message` from the body's `title`, parsed `body`) or an `{error}` frame (no `status`), else a plain `Error`. An `{error}` frame marks the reply failed, but the hook keeps applying the frames that follow it until `{done}`, and resumes the stream if it drops before `{done}`: a failed answer's restored `{ask}` and its final `{view}` show at once, with no reload.
- A stream that drops before `done` resumes with `Last-Event-ID` (waits 1, 2, 4 s; at most 5
  tries), and with `?streamId=` once the server's `{started}` frame named the reply, so the
  resume follows that reply rather than the chat's latest turn. The run keeps one cursor, the
  highest frame id it applied (`seq`, or `seq.k` for the k-th later frame of one event): a
  numbered frame at or before it is a replay, so it adds no text or row, does not move
  `Last-Event-ID` (which never goes back) and is no progress. A `{done}` still ends the response
  whatever its id (the server resends it under the client's own cursor when the client already
  had the whole turn), and `{started}`, `{queued}` and `{resumed}` still answer a send.
  Unnumbered frames (a join `{view}`, a legacy `{resumed}` or `replace`) always apply. Only a
  resume that shows something new (a frame past the cursor, longer text, a new tool call,
  result, media or ask) resets the tries, so a stream that keeps dropping, replaying or
  rewinding ends in `error`. Every response, a send's or a `reconnect()`'s, must send its first
  frame within `sendTimeoutMs` of its headers (a send's must name the send): one that opens and
  stays silent is cancelled and counts as a drop without progress, so it uses up the tries and
  the run is let go. A 5xx on the first POST, a resume or a resend is a drop too: it is retried
  within the same waits and tries (a send goes out again under the same request id, on a new chat
  too). A `reconnect()` whose first read is lost before any response, or
  answered with a 5xx, is retried the same way; a 404 then means nothing is in flight, even after
  a lost try. A 401 or other 4xx sets `error` and does not reconnect.
- Each send fixes its `body` and `headers` (model, provider key) when it starts; every retry of it
  reuses them, so a setting changed afterwards applies to the next send. Each send is also
  stamped, synchronously, with the account epoch: a value that moves only when the account the
  hook holds state for changes. Only the auth observer moves it (the provider's first lookup,
  each `onAuthChange`, and a new or removed provider), and a lookup adopts only when it started after the last adopted one, so a
  lookup that answers after a later one changes nothing. Every request of a send checks, just
  before it goes out, that its epoch is still the hook's and that the token it goes out with
  signs in as the account the hook holds (token and user from one `getAuthSnapshot` read), so a prompt and its attachments are never sent under
  another account, even before the provider reports the change. A change of account stops the
  previous account's sends at once; `send` and `sendDetached` then reject with a
  `GptConversationError` and show nothing.
- A change of signed-in user (`onAuthChange` to another user id) also clears the hook: the
  previous account's transcript (`view`), `error` and streaming state are dropped, its stream and
  any `reconnect()` or saved-chat load are stopped, late frames of them are ignored, and its chats'
  send queues are cleared. The hook then follows the chat the screen names in `historyId`.
- `bindSend()` fixes all of that (settings, request id, account epoch) when the user presses
  send, for a send that goes out later, such as after its attachments are read. Pass the result
  as `binding` to one `send` or `sendDetached`: it never goes out under an account that signed in
  in between, and uses the model and key chosen at the press. A bound send made after the account
  changed (another account, signed out, or the provider removed) rejects at once, shows neither
  its prompt nor its attachments, and sets no `error`: its chat belonged to the previous account,
  so only its caller hears of it. No send waits for an account lookup before it shows, so sends
  reach the view, and their chat's queue, in the order they were made. Its request then waits,
  at most `sendTimeoutMs`, for the account lookup the hook had started when it was made, so a
  pending lookup can delay the sends made while it is pending (in their chats' order) but never
  sends one under another account. A new chat mints its id when `send` is called, and `onChat(historyId)` is called at
  once with the send's chat, so a screen can route its later prompts there even when the user
  leaves before the chat shows (a send whose chat the user left is still delivered off screen).
  Unmounting closes the reader; a send not yet confirmed is still delivered.
- A legacy resume (`{resumed: true}`) streams its reply from the start. The hook takes the saved
  assistant row of that reply (same `streamId`, or the trailing `status: "streaming"` row) out of
  the transcript while it streams and writes it back at the same index, keeping its other
  fields, so message indexes keep matching the stored `prompts` rows that ratings use. Tool rows
  the transcript already holds are not added again. The images the dropped stream showed are let
  go, since the resume sends the reply's saved images again, so each shows once. A legacy resume that streams no text (the
  reply finished during the wait) loads `GET /gpt/histories/:id` and shows the saved reply.

### `createCollectionHooks`

Factory used by `terreno-syncdb-codegen` and by hand-written custom collections. Returns six operation hooks (`useListQuery`, `useWindowQuery`, `useReadQuery`, `useCreateMutation`, `useUpdateMutation`, `useDeleteMutation`). Generated SDKs rename them to friendly names (`useTodos`, `useTodosWindow`, `useTodo`, `useCreateTodo`, …). `useWindowQuery` works only for collections listed in `queryCollections`. Mutation hooks return `[trigger]`; triggers apply locally and return `{mutationId, id}` synchronously. Optional `retries` maps to `maxAttempts` (`false` → 1, a number → that many, omitted → engine default).

```typescript
export const {useListQuery: useNotes, useCreateMutation: useCreateNote} =
  createCollectionHooks<Note, CreateNoteBody, UpdateNoteBody>({
    collection: "notes",
  });
```

## API client

Synced collections read and write through the local store. Every other route —
`/auth/me`, modelRouter actions, AI, consents, announcements, version check — goes
through the request client in `@terreno/syncdb/api`. It uses the same `AuthProvider` as
`createSyncDb`, so both send the same token and refresh it the same way.

```typescript
import {createApiClient} from "@terreno/syncdb/api";
import {appHeaders, baseUrl} from "@terreno/syncdb/config";

export const apiClient = createApiClient({
  authProvider,            // the provider passed to createSyncDb
  baseUrl,
  credentials: "include",  // "same-origin" for cookie SPAs
  headers: appHeaders,     // App-Version + App-Platform
});
```

Wrap the app in `<ApiClientProvider client={apiClient}>`, then:

```typescript
import {useApiMutation, useApiQuery} from "@terreno/syncdb/react";

const {data: me, isLoading, refetch} = useApiQuery<Profile>(
  {url: "/auth/me"},
  {providesTags: ["profile"], skip: !userId}
);
const [updateMe, {isLoading: isSaving}] = useApiMutation<UpdateProfile, Profile>(
  (body) => ({body, method: "PATCH", url: "/auth/me"}),
  {invalidatesTags: ["profile"]}
);
await updateMe({name: "Ada"}).unwrap();
```

| `createApiClient` option | Description |
|--------------------------|-------------|
| `baseUrl` | API origin; relative request URLs are prefixed with it |
| `authProvider` | `getToken` adds `Authorization: Bearer`; on a 401, `refresh` runs once and the request retries |
| `credentials` | Fetch credentials mode for cookie sessions |
| `headers` | Object or (async) function merged into every request |
| `timeoutMs` | Per-request timeout (default 30 000) |
| `onError` | Called with every `ApiError` after any retry (report to Sentry here) |
| `keepUnusedDataMs` | How long an unsubscribed cache entry survives (default 60 000) |

| Request arg | Description |
|-------------|-------------|
| `url`, `method` | Path (or absolute URL) and HTTP method (default `GET`) |
| `params` | Query params; arrays become repeated keys, nested objects bracket keys (`updated[$gte]`) |
| `body` | Plain objects are JSON-encoded; `FormData`, `Blob`, and strings pass through |
| `headers` | Per-request headers (part of the cache key) |
| `unwrap` | Unwrap `{data}` single-document envelopes (default `true`); list envelopes with `more` stay whole |
| `parseAs`, `timeoutMs`, `signal` | Response parsing, timeout, and cancellation |

| Client method | Description |
|---------------|-------------|
| `request(args)` | One uncached request |
| `fetchQuery(args, {providesTags, force})` | Cached request; identical in-flight calls share one fetch |
| `getQueryState(args)` / `subscribeQuery(args, listener)` | Read and watch one cache entry |
| `invalidateTags(tags)` | Refetch mounted queries with those tags; drop unmounted ones |
| `reset()` | Clear the cache; call when the signed-in user changes |
| `primeQuery(args, data)` | Store `data` as the fulfilled result for `args` without a request, for example a response a server render already fetched. Hooks for the same args render it on their first render; tags and `reset()` treat it like a fetched entry. |

| Hook | Returns |
|------|---------|
| `useApiQuery(args \| null, {skip, providesTags, pollingInterval, transformResponse, client})` | `{data, error, isLoading, isFetching, isSuccess, isError, isUninitialized, refetch}` |
| `useLazyApiQuery({providesTags, client})` | `[trigger(args), state]`; each trigger fetches fresh data |
| `useApiMutation(toRequest, {invalidatesTags, client})` | `[trigger(arg), {data, error, isLoading, isSuccess, isError, reset}]` |

Triggers resolve `{data}` or `{error}`; `.unwrap()` resolves the data or throws.
Failures are `ApiError` (`status`, `data.title`, `data.detail`, `data.code`, `data.fields`,
`data.meta`); timeouts and network failures have `status: 0`. `data.disableExternalErrorTracking`
is `true` when the server marks the error as expected, so an `onError` reporter should skip
Sentry for it.

## Config

`@terreno/syncdb/config` resolves the app's API origin once at import (needs
`expo-constants`):

1. `extra.BASE_URL` set to `__SAME_ORIGIN__` resolves to the page origin (same-origin web SPAs).
2. `EXPO_PUBLIC_API_URL`, in any build.
3. `extra.BASE_URL` in `app.json` (production/staging builds only).
4. Expo `hostUri` plus the dev API port (simulator/device).
5. `http://localhost:<dev API port>`.

The dev API port is `4000` unless `EXPO_PUBLIC_DEV_API_PORT` or `extra.DEV_API_PORT` sets
it. `appHeaders()` returns `App-Version` (Expo config version) and `App-Platform`
(`web` or `mobile`).

## Auth

`@terreno/syncdb/auth` holds the Better Auth client and the session state. It needs the
optional peers `better-auth`, `@better-auth/expo`, `expo-secure-store`,
`@react-native-async-storage/async-storage`, and `react`.

```tsx
import {createBetterAuthClient, SessionProvider, useSession} from "@terreno/syncdb/auth";
import {baseUrl} from "@terreno/syncdb/config";

export const betterAuthClient = createBetterAuthClient({
  baseURL: baseUrl,
  scheme: "myapp",
  storagePrefix: "myapp",
});

<SessionProvider authClient={betterAuthClient} syncDbs={[syncDb]} onLogout={() => apiClient.reset()}>
  <App />
</SessionProvider>;

const {userId, user, isLoading, isAuthenticated, isSigningOut, error, logout, refresh} =
  useSession();
```

`createBetterAuthClient({baseURL, scheme, storagePrefix?})` returns the Better Auth React
client with the Expo plugin. Storage is `expo-secure-store` (synchronous API) on native and
AsyncStorage on web. Reads of the plugin's cookie jar (`<storagePrefix>_cookie`) go through
`repairCookieJar`, which drops entries the plugin cannot read, so one malformed entry never
blocks every native request. `storagePrefix` defaults to `"terreno"`.

`SessionProvider` props (read once on mount):

| Prop | Type | Description |
|------|------|-------------|
| `authClient` | Better Auth client | Wrapped with `betterAuthSessionSource`. Use this or `source`. |
| `source` | `SessionSource` | Any session source (`getSession`, `signOut`, optional `subscribe`). |
| `store` | `SessionStore` | A store from `createSessionStore`, instead of the props above. Share it with non-React code. |
| `syncDbs` | `{signOut}[]` | syncdb clients signed out on `logout`, after the auth server confirms the sign-out and while the session still names the user. Create them with `wipeOnSignOut: true` to wipe local data. |
| `onLogout` | `() => void \| Promise<void>` | Extra cleanup after the auth and syncdb sign-outs. |
| `signOutTimeoutMs` | `number` | How long `logout` waits for the server's sign-out, and for the session check after a failed one. Default `10000`. |
| `pollIntervalMs` | `number` | Poll cadence when the source cannot push changes. Default `60000`; `0` turns polling off. |
| `initialSession` | `SessionSnapshot \| null` | The session a server render already read, in the source's `{userId, user}` shape (`null` for signed out). The store starts settled on it with `isLoading: false`, and its first read on start is silent: a matching session changes nothing, and the state never flips back to loading. Omit it for the usual loading-then-read startup. |

When the session syncs:

- **Start:** the provider reads the session on mount. `isLoading` is `true` until it settles.
- **Sign-in, sign-out, user switch:** Better Auth's session atom (`$store.atoms.session`)
  pushes the change. Only settled emissions apply: while a read is in flight (`isPending` or
  `isRefetching`) the atom still carries the previous user, so a sign-out never briefly
  restores them. Call `refresh()` after a sign-in to resolve the user immediately.
- **Polling:** only when the client has no session atom.
- **Logout:** `logout()` signs out of the auth server while the session stays in the state
  (`isSigningOut` is `true`, `isLoading` is untouched), then signs out each `syncDbs` client,
  runs `onLogout`, and clears the session. The session stays until the server answers so a
  login screen that opens at once never finds the live session and signs straight back in, and
  so the sync clients still know the current user for their `wipeOnSignOut` wipe. A sign-out
  that fails or outlasts `signOutTimeoutMs` triggers a session check: when the session is
  still live (or the server cannot be asked and the client may still hold one), `logout()`
  keeps the session, wipes nothing, and sets `error` to `SIGN_OUT_FAILED_MESSAGE`; a session
  that is already gone clears normally. Session pushes during a logout are held, and a
  different user who signed in meanwhile wins when it ends. Concurrent `logout()` calls share
  one run. A failing `syncDbs` or `onLogout` step is logged and the rest still run.

A failed startup or `refresh()` read sets `error` to `"Failed to sync session"` and clears the
session. A failed background read (atom error, poll) keeps the current session, so a network
blip is never a logout. `useSession()` throws outside a `SessionProvider`.

`betterAuthAdapter(bridgeBetterAuthReactClient(betterAuthClient))` turns the same client into
the `AuthProvider` for `createSyncDb` and `createApiClient`. Both are also exported from the
package root.

### Social login, account linking, and account security

`@terreno/syncdb/auth` also exports the pieces behind the example app's login and security
screens. They take a client from `createBetterAuthClient` (pass `features` to turn on the
`twoFactor`, `passkey`, `multiSession`, `lastLoginMethod` and `oneTimeToken` client plugins) and
need no store: session state comes from `useSession()`. Setup: [Configure Better
Auth](../how-to/configure-better-auth.md) and [Account security](account-security.md).

- `BetterAuthClient` — The client type without `features` (also `ReturnType<typeof createBetterAuthClient>`). `BetterAuthClientWithFeatures<Features>` — the client type with them. `BetterAuthClientFor<Features>` — which of the two `createBetterAuthClient` returns. `BetterAuthHandoffClient` — what the OAuth handoff helpers accept: any client from `createBetterAuthClient`
- `BetterAuthOAuthProvider` — `"google" | "github" | "apple"` or any generic OAuth provider id, such as `"mock-oidc"`
- `getBetterAuthBearerToken({storagePrefix?, bearerStorage?})` — Reads the token bearer mode stored, or `null`
- `signInSocialWithHandoff({client, provider, callbackURL?, errorCallbackURL?})` — Starts a social or generic OAuth sign-in for a web bearer client: stores a random nonce in `sessionStorage` and navigates the page to the server's `{basePath}/oauth-handoff/start` with `handoff=<nonce>` on the callback URLs. Throws on native and in cookie mode ([how-to](../how-to/configure-better-auth.md#social-sign-in-in-bearer-mode))
- `completeBetterAuthOAuthHandoff({client}): Promise<boolean>` — On the return page, removes `#ott` and `handoff` from the URL first, then exchanges the token at `{basePath}/one-time-token/verify` only when `handoff` matches the stored nonce. Resolves `true` only when a bearer token was stored; never rejects. Await it at startup before session reads and Sentry
- `linkSocialWithHandoff({client, provider, callbackURL, errorCallbackURL?}): Promise<{error}>` — Links a provider to the signed-in user. On web in bearer mode it posts the intent to `{basePath}/oauth-handoff/link-intent` with the bearer, then submits the returned single-use token in a hidden POST form to `startURL`, which redirects to the provider; the page comes back to `callbackURL` with no `#ott`. Both URLs may be any page on a web origin (`callbackPaths` do not apply); `errorCallbackURL` defaults to `callbackURL`. In cookie mode and on native it calls `client.linkSocial`. Resolves `{error: null}` once the browser is on its way, or `{error: {status, code?, message?}}` (such as 403 `LINKING_DISABLED`) without submitting anything. `BetterAuthLinkClient` is its client type ([how-to](../how-to/configure-better-auth.md#linking-a-provider-in-bearer-mode))
- `useAuthMethods(authClient, {skip?}): {methods, isLoading, error, refetch}` — Loads the server's enabled sign-in methods (`BetterAuthMethods`: `providers`, `emailPassword`, `signUp`, `accountLinking`, and feature flags) once per client from `{basePath}/terreno/methods` through the client's `$fetch`, so bearer and cookie modes both work. `methods` is `undefined` while loading and after an error; render no provider buttons until it arrives. `refetch()` requests them again (for Try again); `skip: true` makes no request ([response](api.md#better-auth-authentication))
- `createRememberedAccountsStore({rememberIdentity, storageKey?, max?, storage?})` — On-device store of accounts that signed in here, for the login screen. Returns `{record(entry), forget(userId), clear(), list(), lastUsedMethod(), isHydrated(), ready, getSnapshot(), subscribe(listener), dispose()}`. Each change re-reads storage first, and on web the store follows `storage` events for its key until `dispose()`, so a stale tab cannot bring back a forgotten account. A failed change rejects to its caller without blocking later changes. Persists `{userId, method, lastUsedAt}` (newest first, at most `max`, default 5, and at most 2048 bytes) under `storageKey` (default `terreno_remembered_accounts`) in SecureStore on native (`WHEN_UNLOCKED_THIS_DEVICE_ONLY` on iOS) or localStorage on web. `rememberIdentity` is required: pass `false` to keep only the method. `name` (in clear), a masked `email`, and an `https://` `image` are kept only with `rememberIdentity: true`. Unreadable or oversized stored data resets to an empty list ([how-to](../how-to/configure-better-auth.md#4-remember-accounts-on-this-device))
- `useRememberedAccounts(store): {accounts, lastUsedMethod, isHydrated, forget, clear}` — Subscribes a component to the store. `isHydrated` is `false` until native storage has loaded
- `toLoginAccountOptions(accounts)` — Maps `RememberedAccount[]` to `@terreno/ui` `LoginAccountOption[]` (`id` is the `userId`) for `LoginScreen`'s `rememberedAccounts`
- `maskEmail(email)` — `josh@mail.flourish.health` → `j***@m***.health`: first character of the local part and domain, subdomains hidden, top-level domain kept; `undefined` for non-emails
- `getBetterAuthClientWebAuth(client): {webAuth, bearerToken}` — Whether a client from `createBetterAuthClient` is in web bearer mode, and the token it holds; `{webAuth: "cookie", bearerToken: null}` on native, in cookie mode, and for other clients. No request
- `useLoginController({client, rememberedAccounts, onSignedIn, onTwoFactorRequired?, rememberIdentity?, callbackURL?, errorCallbackURL?, error?, onSignUpPress?, onForgotPasswordPress?, providerLabels?, passkeyAutofill?, skipWhenSignedIn?, webAuth?, getBearerToken?, initialEmail?, methods?})` — Drives a login screen from a Better Auth client. `methods` (`LoginMethodsFilter`: `{providers?: string[]; emailPassword?: boolean; passkey?: boolean}`) shows only a subset of the server's sign-in methods: `providers` keeps the server's order and ignores ids the server does not offer (`[]` hides every social button, unset shows all), and `emailPassword: false` or `passkey: false` hides that method. It never shows a method the server has off; turn providers on in server config (`googleOAuth`, `appleOAuth`, `githubOAuth`). Returns `{step, methods, isEmailPasswordEnabled, screenProps, twoFactor, signInEmail, signInSocial, signInPasskey, continueAs, forget}`: `step` is `"checking"`, `"login"`, `"twoFactor"` or `"signedIn"`; `isEmailPasswordEnabled` is `false` when the server has email and password off (render `LoginScreen` with `fields={[]}`); `screenProps` spreads into `@terreno/ui` `LoginScreen`; `twoFactor` feeds `TwoFactorChallengeScreen`. A live session calls `onSignedIn` without showing the screen (in bearer mode it first finishes a pending OAuth handoff; with no stored token it asks the server nothing). If `onSignedIn` throws, `step` returns to `"login"` with an error. The passkey button and autofill are web-only. Device sessions (`multiSession.listDeviceSessions`, never in bearer mode) become session cards and hide remembered entries for the same user. Social sign-in uses `signInSocialWithHandoff` in bearer mode and `signIn.social` otherwise. Every finished sign-in is recorded in the store. Server refusals become notices through `getLoginFeedback` ([how-to](../how-to/configure-better-auth.md#5-drop-in-login-screen))
- `TerrenoLoginScreen` — `LoginScreen` connected through `useLoginController`; takes its options plus `fields?` (default `DEFAULT_LOGIN_FIELDS`), `title?`, `logo?`, `trustDeviceDays?`, `initialTrustDevice?` (pass `false` to start "Trust this device" unchecked), `onStepChange?` (called with each new step: `checking`, `login`, `twoFactor`, `signedIn`), `testID?` (default `login-screen`; spinner `${testID}-checking`). Renders the inline two-factor challenge unless `onTwoFactorRequired` is set
- `useAccountSecurity({client, callbackURL, methods?, errorCallbackURL?, linkError?, providerLabels?, passkeySupported?, minPasswordLength?})` — Drives an account security screen from a Better Auth client. Returns `{screenProps, methods, user, refetch}`; `screenProps` (`linkedAccounts`, `password`, `passkeys`, `twoFactor`, `sessions`, `isLoading`, `error`, `onRetry`) spreads into `@terreno/ui` `AccountSecurityScreen`. A card's props are `undefined` when the server's methods (or the client's features) leave it off; passkeys are web-only. Loads `listAccounts`, `passkey.listUserPasskeys`, `getSession({query: {disableCookieCache: true}})` and `listSessions`; each Better Auth `{error}` becomes a thrown `Error` for the card, and after each change only the affected section reloads. Never calls `unlinkAccount` for the only account, or `deletePasskey` for the only sign-in method (`LAST_SIGN_IN_METHOD_MESSAGE`). Links through `linkSocialWithHandoff`; "Set a password" posts `{basePath}/terreno/set-password`. `SESSION_NOT_FRESH` becomes `SIGN_IN_AGAIN_MESSAGE`; a change refused with `CREDENTIAL_ACCOUNT_NOT_FOUND` switches the password card to set mode (`NO_PASSWORD_YET_MESSAGE`). `getLinkErrorMessage(code)` maps a link's `?error=` to safe text ([how-to](../how-to/configure-better-auth.md#6-drop-in-security-screen))
- `TerrenoAccountSecurityScreen` — `AccountSecurityScreen` connected through `useAccountSecurity`; takes its options plus `title?`, `description?`, `header?`, `children?`, `withPage?`, `maxWidth?`, `testID?`
- `recordRememberedSignIn({store, user, method, rememberIdentity?})` — Records a sign-in the controller did not finish, such as one completed on the app's own two-factor screen
- `getLoginFeedback({failure, mode?, originalMethod?}): {notice?, error?, isSignUpClosed}` — Maps `{code?, message?, source: "response" | "url"}` to login screen feedback: `account_not_linked` / `OAUTH_LINK_ERROR` / "account not linked" to guidance for the linking mode, `VERIFY_EMAIL_TO_USE_ACCOUNT` to "verify your email", `signup_disabled` / `EMAIL_PASSWORD_SIGN_UP_DISABLED` to "ask your administrator" (and `isSignUpClosed`), `LINKING_DISABLED`, `provider_not_found`; a response's own message otherwise, and never text from a URL

### MCP OAuth consent

`TerrenoOAuthConsentScreen` is a drop-in page for `mcpOAuth.consentUrl` ([Enable MCP OAuth](../how-to/enable-mcp-oauth.md#2-host-the-consent-screen)). Signed out, it renders `TerrenoLoginScreen` with `loginProps`, and its own `onSignedIn` calls `useSession().refresh()`, so the consent card replaces the login with no navigation (an inline two-factor challenge included). Signed in, it shows the client name (or "An unnamed MCP client"), the redirect host, a checkbox per requested grant (all checked), "Signed in as" with the user's email, and **Approve** and **Deny**. **Approve** is disabled while no grant is checked. Render it inside `SessionProvider` and an `ApiClientProvider` whose client sends the user's credentials.

```tsx
import {TerrenoOAuthConsentScreen} from "@terreno/syncdb/auth";

<TerrenoOAuthConsentScreen
  loginProps={{client: betterAuthClient, methods: {providers: ["google"]}, rememberedAccounts}}
/>;
```

| Prop | Type | Default | Description |
| --- | --- | --- | --- |
| `loginProps` | `Omit<TerrenoLoginScreenProps, "onSignedIn">` | required | Passed to the signed-out `TerrenoLoginScreen` (`client`, `rememberedAccounts`, `methods`, `title`, `logo`, `providerLabels`, ...) |
| `requestId` | `string` | `?request=` from the web URL | The pending authorization request |
| `title` | `string` | — | Heading above the consent card |
| `logo` | `ReactNode` | — | Shown above the consent card |
| `grantLabels` | `Record<string, {label: string; description?: string}>` | — | Replaces the server's label and description per scope |
| `onRedirect` | `(url: string) => void` | `window.location.assign` on web, `Linking.openURL` on native | Follows the URL returned by approve or deny |
| `testID` | `string` | `"oauth-consent"` | Prefix for every test id |

`loginProps.callbackURL` defaults to `window.location.href` on web, `?request=` included, in cookie and bearer mode. Bearer-mode apps list the consent path in `oauthHandoff.callbackPaths`.

Test ids: `${testID}-screen`, `-loading`, `-client-name`, `-redirect-warning`, `-redirect-host`, `-grants`, `-grant-${scope}` (the checkbox), `-signed-in-as`, `-approve-button`, `-deny-button`, `-error`.

`MCP_OAUTH_CONSENT_ERROR_COPY: Record<McpOAuthConsentErrorKind, {title, message}>` is the copy `${testID}-error` shows:

| Kind | Cause | Title |
| --- | --- | --- |
| `missingRequest` | No `request` in the URL | Missing authorization request |
| `notFound` | 404 | Request not found |
| `decided` | 409 | Request already decided |
| `expired` | 400 | Request expired |
| `signedOut` | 401 | Sign in required |
| `unknown` | Anything else | Could not complete the request |

`useMcpOAuthConsent({requestId, onRedirect?})` is the hook behind the card, for a custom layout. It calls `GET /oauth/authorize/:id`, `POST …/approve` with `{scope: selectedScopes.join(" ")}`, and `POST …/deny` through the `ApiClientProvider` client, then calls `onRedirect` with the returned URL.

| Field | Type | Description |
| --- | --- | --- |
| `state` | `"loading" \| "ready" \| "submitting" \| "error"` | `requestId` undefined goes straight to `error` with no request |
| `request` | `McpOAuthConsentRequest` | `{requestId, clientId, clientName, redirectHost, redirectUri, grants, scope, resource, expiresAt}`; each grant is `McpOAuthConsentGrant` (`{scope, label, description, access}`) |
| `selectedScopes` | `string[]` | Starts with every grant, in grant order |
| `toggleScope` | `(scope: string) => void` | Selects or clears one grant |
| `approve` | `() => Promise<void>` | Sends nothing while `selectedScopes` is empty |
| `deny` | `() => Promise<void>` | Denies and redirects |
| `errorKind` | `McpOAuthConsentErrorKind` | Set when `state` is `error`, from a load or a decision (a 409 on approve is `decided`, and `onRedirect` is not called) |

### JWT auth (legacy)

For backends on `@terreno/api`'s JWT routes (`/auth/login`, `/auth/refresh_token`).

```tsx
import {jwtAuthAdapter, SessionProvider, useJwtAuth, useSession} from "@terreno/syncdb/auth";
import {createApiClient} from "@terreno/syncdb/api";
import {appHeaders, baseUrl} from "@terreno/syncdb/config";

export const jwtAuth = jwtAuthAdapter({baseUrl, headers: appHeaders});
export const apiClient = createApiClient({authProvider: jwtAuth, baseUrl, headers: appHeaders});
export const syncDb = createSyncDb({authProvider: jwtAuth, baseUrl, /* … */});

<SessionProvider source={jwtAuth} syncDbs={[syncDb]} onLogout={() => apiClient.reset()}>
  <App />
</SessionProvider>;

// In a screen:
const {login, signup, googleLogin, resetPassword, logout, isAuthenticating, error} =
  useJwtAuth({adapter: jwtAuth});
await login({email, password});
const {userId, isAuthenticated} = useSession();
```

`jwtAuthAdapter(options)` options:

| Option | Type | Description |
|--------|------|-------------|
| `baseUrl` | `string` | API origin. Required. |
| `storage` | `JwtTokenStorage` | Token storage. Default: `expo-secure-store` on native, AsyncStorage on web (keys `AUTH_TOKEN`, `REFRESH_TOKEN`; nothing is stored during SSR). |
| `paths` | `Partial<JwtAuthPaths>` | Route overrides. Defaults: `login` `/auth/login`, `signup` `/auth/signup`, `refreshToken` `/auth/refresh_token`, `googleLogin` `/auth/google`, `resetPassword` `/resetPassword`. |
| `headers` | object or function | Extra headers on auth requests (e.g. `appHeaders`). |
| `refreshBeforeExpirySecs` | `number` | Refresh when the access token has fewer seconds left. Default `130`. |
| `fetchImpl` | `FetchLike` | Custom `fetch`. |
| `timeoutMs` | `number` | Auth request timeout. Default `30000`. |

The adapter is an `AuthProvider` and a `SessionSource`:

| Member | Behaviour |
|--------|-----------|
| `getToken()` | Stored access token. Under `refreshBeforeExpirySecs` left (or expired), refreshes first. Both tokens expired: signs out and returns `null`. |
| `refresh()` | `POST /auth/refresh_token` with `{refreshToken}`; stores the new pair and resolves `true`. Concurrent calls share one request. `createApiClient` calls it on a 401 and retries once; `createSyncDb` calls it on an auth pause. |
| `getUserId()` / `getSession()` | The stored token's `id` claim; `getSession()` returns `{userId, user: {id}}` or `null`. |
| `getAuthSnapshot()` | `{token, userId}`: `getToken()`'s token and the user of the stored tokens it came from; rejects when the stored token changed in between. |
| `onAuthChange(cb)` / `subscribe(listener)` | Fire on login, logout, and token rotation. |
| `login(body)` | `POST /auth/login` with `{email \| username, password}`; stores the tokens and signs in. |
| `signup(body)` | `POST /auth/signup` with `{email, password, ...extra}`; stores the tokens and signs in. |
| `googleLogin({idToken})` | `POST /auth/google`; stores the tokens and signs in. |
| `resetPassword(body)` | `POST /resetPassword` (`{token, password}`); returns `{token, refreshToken, userId}` without signing in. |
| `setTokens({token, refreshToken?})` | Store a pair from a custom route and sign in. |
| `logout()` / `signOut()` | Clear both tokens and notify listeners. JWTs are stateless, so no server call. |

Failed requests reject with `ApiError`. Its `message` is the server's `title`, or the
`message` the JWT routes send on a 401 (for example `"Password or username is incorrect"`).
Status `0` means the request never got a response (`data.code` `network-error` or
`request-timeout`).

When a refresh fails:

- The server rejects it (401, missing tokens in the response, any other HTTP error), or no
  refresh token is stored: both tokens are cleared and the session signs out. syncdb clients
  pause (they never wipe on a sign-out they did not request).
- Network error or timeout: the session and current token stay; the next request retries.

`useJwtAuth({adapter})` must render inside the `SessionProvider` whose `source` is `adapter`.
`login`, `signup`, `googleLogin`, and `resetPassword` set `isAuthenticating` while pending,
store the failure message in `error` (cleared when the next request starts), and reject with
the error. `logout` is the `SessionProvider` logout.

Token helpers (all take an optional `{storage, now}`):

| Function | Returns |
|----------|---------|
| `getTokenExpirationTimes()` | `{authRemainingSecs, refreshRemainingSecs}`; both `undefined` unless both tokens are stored. |
| `shouldShowStillThereModal()` | `true` when the refresh token has 65 seconds or less left. |
| `readJwtTokens(storage?)` | `{token, refreshToken}` from storage. |
| `decodeJwtClaims(token)` | The token's claims (unverified), or `null`. |

## App utilities

`@terreno/syncdb/app` holds app-shell helpers. It needs `react`, `react-native`, and `expo-constants`, all optional peer
dependencies. `useMCPTools` lives in `@terreno/syncdb/mcp` because it also needs the optional
`@modelcontextprotocol/client` peer, which it imports at the top level.

```typescript
import {canOpenAdminPage, installDevConsoleLogger, useUpgradeCheck} from "@terreno/syncdb/app";
import {useMCPTools} from "@terreno/syncdb/mcp";

installDevConsoleLogger(); // module scope; no-op outside __DEV__

const {isRequired, isWarning, onUpdate} = useUpgradeCheck({recheckOnForeground: true});
const isAdmin = canOpenAdminPage({admin: me?.admin, permissions: me?.permissions});
const {tools} = useMCPTools({authProvider}); // the provider passed to createSyncDb
```

| Export | Description |
|--------|-------------|
| `useUpgradeCheck({pollingIntervalMs, recheckOnForeground, client})` | Calls `GET /version-check` through the request client (`ApiClientProvider` or `client`) with `extra.buildNumber`. Returns `{isRequired, isWarning, requiredMessage, warningMessage, warningCheckCount, canUpdate, onUpdate}`. Skips the check when there is no build number. The server's `pollingIntervalMs` replaces the local fallback after the first response. |
| `hasPermission(permissions, request)` | True when the `/auth/me` `permissions` map grants every requested action |
| `canOpenAdminPage({admin, permissions})` | With RBAC, only `admin:access` opens the admin UI; without it, falls back to `user.admin` |
| `installDevConsoleLogger({baseUrl})` | In `__DEV__`, batches `console.error` / `console.warn` and global errors to `POST /__terreno/browser-logs`. Safe to call more than once. |
| `useMCPTools({authProvider, baseURL})` (`@terreno/syncdb/mcp`) | Lists the backend's `/mcp` tools with the official MCP client. The token comes from `authProvider.getToken()` on each fetch, so Better Auth and JWT sessions both work. Returns `{tools, isLoading, error, refetch}`. |

`@terreno/syncdb/errorTracking` starts Sentry or GlitchTip on web and native
(`initErrorTracking`, `captureApiError`, `isExternalTrackingDisabled`, `redactSensitiveEvent`). It
needs `@sentry/react` (web) or `@sentry/react-native` (native), both optional peers. See
[Track errors with Sentry or GlitchTip](../how-to/error-tracking.md).

`@terreno/syncdb/buildNumber` is node-only (it runs `git`). Import it from
`app.config.ts`, never from app code:

```typescript
import {resolveBuildNumber} from "@terreno/syncdb/buildNumber";

extra: {buildNumber: resolveBuildNumber({configValue: config.extra?.buildNumber})}
```

`resolveBuildNumber` order: `override`, `configValue`, `EXPO_PUBLIC_BUILD_NUMBER` (or
`envVar`), `git rev-list --count HEAD`, then `undefined` (the check is skipped).

## Feature flags

`@terreno/syncdb/flags` reads `@terreno/feature-flags` flags with the request client and
refreshes them when the server emits `featureFlagsChanged` on the sync socket — no second
socket. Requires the optional peers `@openfeature/web-sdk` (and `@openfeature/react-sdk` for
OpenFeature React hooks).

```typescript
import {useFeatureFlags, useTerrenoFeatureFlags} from "@terreno/syncdb/flags";

// Root, above SyncDbProvider: install flags into OpenFeature and listen for pushes.
useTerrenoFeatureFlags({skip: !userId, socket: syncDb, userId});

// Screens: flat accessors over the same cached query.
const {getFlag, getVariant, isLoading} = useFeatureFlags({skip: !userId, socket: null, userId});
```

Options and results: [feature flags reference](./feature-flags.md#terrenosyncdbflags).

## Query windows

Use query windows when a collection is too large to sync whole (messages, events, audit
rows). They match what an RTK list query did — `where`, `sort`, `limit`, `page`, `more`,
`total` — but keep the data local-first and deduplicated.

```typescript
export const syncDb = createSyncDb({
  collections: ["todos", "messages"],
  queryCollections: [{collection: "messages", path: "/messages"}],
  // ...
});
```

**Membership, not copies.** A window is one list query against the collection's
`modelRouter` list endpoint. Its result is an ordered id list stored in the reserved
`_queryWindows` table. Each row lands once in the collection's entity table, keyed by id.
Two windows that overlap share those rows:

- A delta, mutation, or refetch for a shared row writes the store once; every window that
  lists the row re-renders from it.
- Each window lists only its own members. Window B never shows rows that only window A
  fetched.

**Live membership.** When `where` is locally evaluable (see `useQuery`'s `where`), a window
also:

- hides a member whose fields stop matching (an unpinned message leaves the "pinned" window);
- shows cached rows that newly match (a live delta, or a local create) when they sort inside
  the loaded range. With more pages unloaded, a row that sorts after the last loaded row
  waits for `fetchNextPage()`. Without a `sort` and with more pages, only local creates are
  admitted.

A full fetch also records cached rows that matched `where` locally but that the server did
not return (deleted, changed, or no longer visible while this device was offline). They stay
out of the view until a newer delta or a local edit changes them, so stale cached data never
resurrects a row.

Set `liveMatch: false` to show server membership only. Operators only the server runs
(`$search`) also fall back to server membership.

**Fetching.** The first `retain` of a window in a session fetches it; persisted membership
renders meanwhile, so windows work offline. Concurrent fetches of the same window share one
request; a refetch and a `fetchNextPage()` on one window run one after the other. Retained
windows refetch on reconnect and after `forceResync()` — query collections
skip snapshot catch-up, so this is how deltas missed offline are recovered. Windows not on
screen at that moment refetch the next time they are shown. Window fetches
started before a `stop()` or user switch are discarded.

**Seq.** List rows that carry `_syncSeq` (the `syncPlugin` field) are written with that seq.
Rows without it (a `responseHandler` that strips it) are re-read from `GET /sync/entities` so
a later mutation never sends a stale `baseVersion`. Rows with a pending outbox mutation, or
with a newer seq from a delta, are never overwritten. A list `responseHandler` must return the
same shape as the sync serializer; otherwise list rows and delta rows differ.

**Missing `queryFields`.** Every `where` field must be in the route's `queryFields`. The
server answers 400 `query-param-not-allowed` naming the field, the model, and the allowed
list. syncdb turns it into `QueryFieldNotAllowedError` (`field`, `allowedQueryFields`,
`model`), logs it with `console.error`, sets the window's `errorCode` to
`"query-param-not-allowed"`, and rejects `fetchWindow` / `refetch` / `fetchNextPage` with it.
Other list failures throw `ListRequestError` (`status`, `code`, `detail`).

```typescript
import {QueryFieldNotAllowedError} from "@terreno/syncdb";

try {
  await refetch();
} catch (error) {
  if (error instanceof QueryFieldNotAllowedError) {
    // error.field === "title", error.allowedQueryFields === ["completed", "created", "ownerId"]
  }
}
```

**`maxLimit` and pipelining.** `modelRouter` clamps `limit` to the route's `maxLimit` and
echoes the applied value. Window requests always send `page` (so the server never logs a
truncated unpaginated list). When a fetch needs more rows than one request returns — a
`refetch()` after several `fetchNextPage()` calls, or a `pageSize` above `maxLimit` — syncdb
learns the cap from the echoed `limit` and splits the range into sequential page requests
of `maxLimit` rows starting at the aligned page that contains the range, trimming the extra
rows, so offsets stay exact. Each pipelined fetch logs a
`console.warn` naming the row count, the cap, and the request count. Fix it by loading fewer
pages, lowering `pageSize`, or raising `maxLimit` on the route.

**Fully synced collections.** `queryCollections: [{collection: "todos", fullSync: true}]`
keeps normal snapshot sync and also enables windows, for server-side filtering, paging, and
totals over a collection that is already local. See `example-frontend/app/todo-windows.tsx`.

**Limits.**

- `refetch()` with several pages loaded reloads `pageSize × pages` rows (see below).
- Page appends dedupe ids. A delete between page loads can shift offsets and skip one row
  until the next refetch.
- `null` in `where` is rejected (qs would send the string `"null"`); use `{$exists: false}`.
  A top-level `{$in: []}` returns an empty window without a request; an empty array anywhere
  else throws instead of silently widening the query.
- Rows stay in the entity table after their windows unmount. `start()` prunes persisted
  membership of unretained windows not fetched for 7 days (`pruneStale`);
  `pruneUnretained()` drops all unretained membership. Rows are dropped by leave-purge,
  tombstone compaction, or a wipe.

## Codegen

`terreno-syncdb-codegen` is a bin of `@terreno/syncdb`. It reads OpenAPI, discovers list operations with `x-terreno-sync`, and writes typed hooks plus `SYNC_COLLECTIONS`.

```bash
terreno-syncdb-codegen \
  --schema http://localhost:4000/openapi.json \
  --out ./store/syncDbSdk.ts \
  --config ./syncdb-codegen.json
```

Do not edit the generated file. `--collections` filters when extensions exist. When they do not, it reads list/create/patch schemas from `GET /{name}` (or `/{name}/`). A missing path, a list response without `data.items`, a spec with no extensions and no `--collections` all exit non-zero.

A collection name is the route path without its leading slash, so a nested route keeps its
`/`: `modelRouter("/gpt/histories", …)` syncs as `gpt/histories`, and
`useQuery("gpt/histories")` reads it. Names are letters, digits, `_`, and `-` in
`/`-separated segments. Hooks drop the separators and singularize the last segment when the
list item schema has no `$ref` name: `gpt/histories` → `GptHistory`, `useGptHistories`.

### API SDK (`--api-out`)

`--api-out <file>` writes typed request hooks for every operation that is **not** synced
collection CRUD: auth (`/auth/me`), modelRouter actions, AI, consents, announcements,
version check, and plain REST routes. It replaces `@rtk-query/codegen-openapi`. Pass
`--out`, `--api-out`, or both in one run.

```bash
terreno-syncdb-codegen \
  --schema http://localhost:4000/openapi.json \
  --out ./store/syncDbSdk.ts \
  --api-out ./store/apiSdk.ts \
  --config ./syncdb-codegen.json
```

| Generated per operation | Example (`GET /gpt/datasets/{id}?historyId=`) |
|-------------------------|-----------------------------------------------|
| `<Name>Args` | `{id: string; historyId: string}` |
| `<Name>Res` | Response after envelope unwrapping (`{data: X}` → `X`; lists keep `more`) |
| `<name>Request(arg)` | `ApiRequestArgs` for `apiClient.request(...)` |
| `use<Name>Query` / `useLazy<Name>Query` | GET operations; `providesTags` from the operation's OpenAPI tags |
| `use<Name>Mutation` | Other methods; `invalidatesTags` from the operation's OpenAPI tags |

Names follow the RTK codegen rule, so migrated screens keep their hook names: the
camelCased `operationId`, otherwise method + path with `{param}` read as `By<Param>`
(`PATCH /gpt/histories/{id}/rating` → `usePatchGptHistoriesByIdRatingMutation`). Arguments flatten
the same way: one path param, query param, or body is the argument itself; otherwise an
object of path params, query params, and `body`. A `multipart/form-data` body is
`FormData`. Two operations that would share a name exit non-zero; give one an
`operationId`. `excludePaths` in the config file (path prefixes, or regexes starting
with `^`) leaves routes out.

A paginated custom route must return `more` with its `data` (as `GET /announcements/feed`
does: `{data, more, page, total}`). Without `more`, the client unwraps the envelope to the
`data` array and drops `page` and `total`.

```typescript
import {useGetAuthMeQuery, usePatchAuthMeMutation} from "@/store/apiSdk";

const {data: me} = useGetAuthMeQuery(undefined, {skip: !userId});
const [updateMe] = usePatchAuthMeMutation();
await updateMe({name: "Ada"}).unwrap();
```

## Conflict API

A **conflict** occurs when the client's `baseVersion` (last seen `_syncSeq`) does not match the server's current seq. The server responds with a `conflict` nack (HTTP **409** on `POST /sync/mutate`, or `sync:nack` with `code: "conflict"` on the socket) carrying the canonical server document.

The client records conflicts in the local `_conflicts` table. Read them with:

```typescript
import {listConflicts} from "@terreno/syncdb";

const conflicts = listConflicts({store: client.store});
```

In React, prefer `useConflicts()`.

### Resolution strategies

| Strategy | Behavior |
|----------|----------|
| `"useServer"` | Overwrite local entity with canonical server data/seq; clear pending state; discard conflicted outbox row. Writes a **tombstone** when the server side is deleted. |
| `"keepMine"` | Re-enqueue the mutation under a **fresh** `mutationId` with `baseVersion` set to the server's seq; local optimistic data is kept. All durable mutation metadata, including `mutationMode: "adminWindow"`, is preserved so retried admin-window writes receive the same RBAC, protected-field, hook, and audit handling. |

Resolve via `client.resolveConflict({mutationId, strategy})` or `useConflicts().resolve(...)`.

### Conflict handling modes

- **Default (`haltQueueOnConflict: false`)** — per-entity blocking. Other entities keep draining.
- **`haltQueueOnConflict: true`** — any conflict halts the entire drain until resolved.

`getSyncStatus().blockedEntities` counts entities blocked by conflicts or terminal validation failures.

## Sync status API

`getSyncStatus()` / `useSyncStatus()` return `SyncStatus`:

| Field | Type | Description |
|-------|------|-------------|
| `isOnline` | `boolean` | Transport connected |
| `isSyncing` | `boolean` | Reconcile or replay in flight |
| `queuedCount` | `number` | Outbox rows awaiting send |
| `conflictCount` | `number` | Unresolved conflicts |
| `failedCount` | `number` | Terminal `failed` outbox rows |
| `paused` | `"auth"?` | Replay paused for auth failure |
| `blockedEntities` | `number` | Entities blocked (conflict or validation) |
| `draining` | `boolean` | Outbox drain actively running |
| `sentThisDrain` | `number` | Mutations sent in current/most recent drain |
| `totalThisDrain` | `number` | Queue length when drain began |
| `streams` | `Record<string, number>` | Per-stream cursors (stream → highest applied seq) |
| `collections` | `Record<string, SyncCollectionStatus>` | Per-collection queued/conflict/failed counts |
| `persistence` | `"durable" \| "memory" \| "error"` | Local persistence health (web) |

`SyncCollectionStatus`: `{queuedCount, conflictCount, failedCount}`.

## Stream scoping

Streams are the unit of ordered delivery, keyed `{collection}|{scope}`:

```typescript
sync: {scope: {type: "owner"}}                        // todos|owner:{ownerId}
sync: {scope: {type: "owner", field: "userId"}}       // todos|owner:{userId}
sync: {scope: {type: "tenant", field: "organizationId"}} // todos|tenant:{orgId}
sync: {scope: {type: "broadcast"}}                    // todos|all
sync: {scope: {type: "owner"}, adminBroadcast: true}  // owner stream + todos|admin
sync: {
  scope: (doc) => String(doc.workspaceId),
  snapshotFilter: (user) => ({workspaceId: {$in: [...]}}), // required for custom
}
```

- **Owner** streams use the authenticated socket's user id (client cannot pick another user's stream).
- **Tenant/custom** scopes resolve memberships via `SyncApp` `getUserScopes`.
- **`adminBroadcast`** (default `false`) is an additive fan-in flag on the existing collection `sync` config. When `true`, `sync:delta` emitters also publish to `{collection}|admin`. Do not change the app collection `scope` to broadcast for admin; app clients keep owner/tenant streams. Join `{collection}|admin` with `sync:subscribe {mode: "window"}`. The gate matches the admin UI shell: with `SyncApp({accessControl})`, the caller needs `admin:access`; without RBAC, `user.admin` / `Permissions.IsAdmin` is enough. When `AdminApp` is mounted it also registers that model's list/read permissions and `queryFilter`, so window subscribe, `GET /sync/entities`, and `|admin` live deltas cannot return rows `/admin` REST would hide (product `IsOwner` still treats `user.admin` as owner). Others get `sync:error`. The server confirms `sync:subscribed {mode: "window"}` and does not dump snapshot pages. Clients listed in `createSyncDb({windowCollections})` skip `GET /sync/snapshot` for those collections (startup, subscribe catch-up, and the reconcile timer). Hydrate known ids with `hydrateWindow` (REST rows + `GET /sync/entities`). For that HTTP lookup, an allowed admin-window caller on an `adminBroadcast` collection is not limited to owner/tenant stream membership. Deltas on `{collection}|admin` update or tombstone **ids already in the local window only**; unknown ids are ignored until Refresh or load-more hydrates them (Refresh = current REST query + `hydrateWindow`).
- `AdminApp({organizations: true})` forces `adminBroadcast: false` for models
  with `organizationId`. The current admin-window socket protocol has no
  selected-organization field, so those models use REST with
  `X-Organization-Id` instead of weakening `OrgQueryFilter` or streaming
  cross-organization rows.
- Use a dedicated `createSyncDb` client/store for an admin window when the same app
  also subscribes to that collection through an owner or tenant stream. One socket
  subscription has one mode per collection, and a separate store prevents
  admin-hydrated rows from appearing in the product UI.
- **`snapshotFilter`** restricts `GET /sync/snapshot` server-side. Auto-derived for owner/tenant; required for custom resolver scopes.

## Sync protocol

### Snapshot bootstrap

The client pages every stream it belongs to through `POST /sync/snapshot/batch`, not one
`GET /sync/snapshot` per stream. With 100 collections, a reconnect that finds nothing new
is 2 requests (`GET /sync/streams` plus one batch) instead of 101.

- **Rounds:** each round asks for every stream that still has pages. Streams that reached
  their head drop out, so later rounds give the remaining streams a larger share of the
  5,000-entity budget.
- **Pipelining:** the next round is sent as soon as a response arrives, because its
  cursors come from the response. The client writes the current round while the next
  one downloads.
- **Chunked apply:** each page is written in store transactions of 500 entities, with a
  yield to the event loop between them, so a large page never freezes the UI in one block.
  A stream's cursor advances in the transaction holding its last entity, so a page cut
  short by a crash is fetched again and re-applied as a no-op.
- **Older servers:** a 404 without an APIError body (the route does not exist) switches
  the client to per-stream `GET /sync/snapshot` paging, `snapshotConcurrency` streams at
  a time, for the rest of the session. An APIError 404, such as an unknown collection,
  fails that pass and keeps batching on.
- **One pass per stream:** a batch pass owns each of its streams the way a per-stream
  pass does, so a purge (`forceResync`, wipe) waits for it, and a pass that is superseded
  by a sign-out or user switch stops between chunks without writing the rest.

### HTTP routes (`SyncApp`, all authenticated)

| Endpoint | Purpose |
|----------|---------|
| `GET /sync/snapshot?collection=&stream=&cursor=&limit=` | Bootstrap + catch-up for one stream (`limit` max 100). Soft-deleted documents, including pre-sync rows paged by `legacyCursor` (seq 0), arrive as tombstones with `data: null` |
| `POST /sync/snapshot/batch` | Bootstrap + catch-up for many streams in one round trip. Body `{streams: [{stream, cursor?, legacyCursor?}], limit?}`, at most 500 streams, no repeats. `limit` (default 5,000, max 10,000) is the entity budget for the whole response, split evenly across the streams. Returns `{pages}`, one `GET /sync/snapshot`-shaped page per stream in request order. Any stream the caller may not read fails the whole request |
| `GET /sync/streams` | Current stream membership for the user |
| `GET /sync/entities` | Point lookup for entity repair and admin window hydrate. Admin-window callers (`admin:access` with RBAC, else `user.admin`) on `adminBroadcast` collections receive requested ids across product streams. When AdminApp registered a scope, list/read/`queryFilter` still apply; unknown or out-of-scope ids are omitted, as are non-hex ids for an ObjectId model (they cannot exist) |
| `POST /sync/mutate` | Single mutation (HTTP fallback). Optional `mutationMode: "adminWindow"` validates `adminBroadcast`, admin-window access, and a registered AdminApp write scope, then runs the shared sync executor with **AdminApp** pre/post hooks (not product `modelRouter` hooks), plus the same permission (including org membership), stripping, and audit semantics as `/admin` REST. HTTP mutate binds `X-Organization-Id` into org context |
| `POST /sync/mutate/batch` | Batched mutations (max 100, strict order, stop at first non-ack). Each mutation may carry `mutationMode: "adminWindow"` under the same AdminApp executor hook path as single mutate |
| `GET /sync/key` | Per-user encryption key material (web) |

Conflict responses on mutate: **409** with `{nack}` body (`code: "conflict"`).

### Socket events (`RealtimeApp`)

| Event | Direction | Payload |
|-------|-----------|---------|
| `sync:subscribe` / `sync:unsubscribe` | client → server | `{collections: string[], mode?: "window"}` |
| `sync:subscribed` | server → client | `{collection, streams, mode?: "window"}` — sent after the stream rooms are joined; full-mode clients page each confirmed stream from its cursor. `mode: "window"` joins `{collection}\|admin` only and must not trigger snapshot paging |
| `sync:error` | server → client | `{collection, message}` |
| `sync:delta` | server → client | `{collection, id, method, data?, seq, stream, deleted?, frontierSeq?}`. A delta at the row's current seq is applied only when that row is still waiting on its own ACK; any later local edit skips it |
| `sync:mutate` | client → server | `{mutationId, collection, operation, id?, data?, baseVersion?, mutationMode?}` — validated `mutationMode: "adminWindow"` uses AdminApp executor hooks server-side |
| `sync:ack` | server → client | `{mutationId, id, seq}` |
| `sync:nack` | server → client | `{mutationId, code, serverDoc?, serverSeq?, serverDeleted?, message?, retryAfterMs?}` |
| `sync:mutateBatch` | client → server | `{mutations: SyncMutateRequest[], batchId?}` |
| `sync:auth-expired` | server → client | `{reason: "expired" \| "disabled"}` — session re-validation sweep; client enters auth-pause |
| any other name | server → client | App events (for example `featureFlagsChanged` `{key}`), delivered to `onSocketEvent` / `useSocketEvent` listeners |

Limits: 50 collection subscriptions per socket; 100 mutations/second per socket (each batch mutation counts); batches capped at 100.

A redelivered `mutationId` returns the outcome recorded for it only to the same user and only
for the collection it was first sent to; any other replay gets an `unauthorized` nack. A
replayed `conflict` nack includes `serverDoc` only when the caller can still read the document
now (read permission and stream membership, or the admin broadcast scope for an admin-window
mutation); otherwise it carries `serverSeq` alone.

## Encryption at rest

**Web:** AES-256-GCM encrypted IndexedDB by default via pluggable `KeyProvider`:

- **`createServerKeyProvider`** (default) — derives key from `GET /sync/key` material (HKDF); server can rotate/revoke.
- **`createLocalKeyProvider`** — device-local random key; no server copy.

```typescript
import {createLocalKeyProvider, createSyncDb} from "@terreno/syncdb";

const syncDb = createSyncDb({
  name: "myapp",
  collections,
  authProvider,
  baseUrl,
  keyProvider: createLocalKeyProvider(),
});
```

`start()` resolves the key before it loads the store, while the session is still valid.
The derived key is cached in IndexedDB, so the flush in `stop()` never fetches
`/sync/key`. Logging out while `start()` is still running keeps pending outbox writes.
If the key fetch fails (an offline cold start), `start()` still resolves and the next
save retries the fetch.

Saves are debounced (500 ms; `saveDebounceMs` on `createSyncDb` changes it). The store is serialized once per write, not once per
transaction: autosave compares TinyBase's content hashes (O(1)) to skip saves the last
write already covered, so a bootstrap of many pages costs a few writes instead of one
full-store serialization per page. A save waiting out the debounce is written at once when
the page is hidden (`visibilitychange`) or unloaded (`pagehide`); this is best effort.

Every save rewrites the whole store. The first write larger than `largeStoreWarnBytes`
(an option of `createEncryptedIndexedDbPersister`, default 5 MiB; `0` turns it off) logs
one `console.warn` per persister naming the size and the remedies (`queryCollections` with
`useWindowQuery`, or a larger `saveDebounceMs`). The persister's `getLastSaveStats()`
returns `{bytes, durationMs}` for the last successful write, or `undefined` before the
first.

Each database's object store holds two records:

| Key | Holds |
| --- | --- |
| `content` | The whole store as one AES-GCM encrypted blob (unchanged format) |
| `writeToken` | A random id (`crypto.randomUUID()`) replaced on every write |

Every write runs under the Web Lock `terreno-syncdb:<name>` (unlocked where
`navigator.locks` is missing). A save that finds a `writeToken` other than the one it last
read or wrote merges the stored content into memory first, but only for the same user and
schema version. Wipes write without merging. See
[More than one tab](../explanation/local-first-data.md#more-than-one-tab).

**Storage compatibility:** the `content` record keeps its key and format. `writeToken` is a
new sibling record that older builds ignore, so upgrading and rolling back need no migration.

Undecryptable persisted data triggers wipe + re-bootstrap by default (`onDecryptFailure` to override). Storage read errors surface `persistence: "error"` without overwriting the blob.

**Native:** plaintext SQLite in the OS sandbox (by design).

## Testing

```typescript
import {createFakeTransport} from "@terreno/syncdb/testing";
import {createSyncDb} from "@terreno/syncdb";

const transport = createFakeTransport();
const client = createSyncDb({
  name: "test",
  collections: ["todos"],
  authProvider: fakeAuth,
  transport,
  httpChannel: fakeHttp,
});

transport.respondWithAck();
transport.deliverDelta({...});
```

`createFakeTransport` records sent mutations, simulates connectivity, delivers deltas, and queues ack/nack responders. `transport.emitEvent(name, ...args)` delivers an app event to `onSocketEvent` listeners; `eventListenerCount(name)` reports how many are bound.

## Environment variables

`@terreno/syncdb/config` reads these at import; the core client reads none. Host apps typically set:

| Variable | Used by | Description |
|----------|---------|-------------|
| `EXPO_PUBLIC_API_URL` | `@terreno/syncdb/config` `baseUrl` | Backend origin passed to `createSyncDb({baseUrl})` and `createApiClient({baseUrl})` |
| `EXPO_PUBLIC_DEV_API_PORT` | `@terreno/syncdb/config` | Local dev API port (default `4000`) |
| `EXPO_PUBLIC_SENTRY_DSN` | `@terreno/syncdb/errorTracking` | Error-tracking DSN; on web `/pier-config.js` is read first |
| `EXPO_PUBLIC_SENTRY_ENVIRONMENT`, `EXPO_PUBLIC_SENTRY_RELEASE` | `@terreno/syncdb/errorTracking` | Optional event tags |

Backend sync requires a MongoDB replica set (`MONGO_URI` with `replicaSet=`) for `RealtimeApp` change streams.

## Conventions

- **Local-first only** — there is no server-first mode. The local store is always the read source.
- **Match the client id format to the model `_id`** — String `_id` takes the default UUIDs; a default ObjectId `_id` needs `idFormats: {collection: "objectId"}`, or client creates are nacked `invalid_id` ([entity ids](#entity-ids)).
- **Soft delete only** on synced models — `isDeletedPlugin` required; hard deletes break tombstone catch-up.
- **No `bulkWrite` / `updateMany` / `deleteMany`** on synced models — use per-document loops.
- **Do not write reserved tables** (`_outbox`, `_cursors`, `_conflicts`) directly — use `client.mutate`, hooks, and `resolveConflict`.
- **User switch wipes local data** — confirmed different-user login clears the previous user's store; bare logout/401 does not (INV-2).
- **Non-synced routes use the request client** — `/auth/me`, modelRouter actions, AI,
  and other request/response routes go through generated `store/apiSdk.ts` hooks
  (`terreno-syncdb-codegen --api-out`) or `useApiQuery` / `useApiMutation`. Eligible
  admin String-`_id` collection CRUD uses windowed syncdb; other admin requests use
  admin-frontend's host-bound fetch client. See
  [How to upgrade to @terreno/syncdb](../how-to/migrate-rtk-to-syncdb.md).
