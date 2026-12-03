# Local-first data in Terreno

Terreno's default frontend data path is **local-first**: the on-device store is what your UI reads and writes, and the server reconciles changes asynchronously. This is a different mental model from request/response fetching.

## What local-first means here

In `@terreno/syncdb`, a TinyBase `MergeableStore` on the device is the **UI source of truth**. When a user taps "save," the mutation applies to local state immediately and lands in a durable outbox. The client then pushes the change to `@terreno/api` over the sync protocol (socket deltas with HTTP snapshot catch-up). The server remains the **authority** for permissions, validation, and conflict resolution — but the UI does not wait on the network for every write.

There is no server-first mode and no opt-in flag: if you use syncdb, you adopt this model for every synced collection.

## Mental model shift

| Server-first (request/response) | Local-first (syncdb) |
|---------------------------------|----------------------|
| UI reads from cache filled by HTTP | UI reads from the local store |
| Writes call the API, then invalidate/refetch | Writes apply locally, then reconcile |
| Loading spinners track request lifecycle | Sync status tracks outbox + connectivity |
| Optimistic updates are manual and fragile | Optimistic state is the default path |
| Conflicts are rare / ignored | Conflicts are explicit and must be resolved |

Think **apply locally, then reconcile** instead of **request, wait, update cache**.

## What you stop doing

1. **Manual optimistic updates** — `onQueryStarted` patches, temporary IDs, and rollback logic for writes.
2. **Write-level loading spinners** — `isLoading` on mutations for "saving…" UX; the row updates instantly.
3. **Refetch orchestration** — `invalidatesTags`, `refetch()`, and list/detail cache coordination after mutations.
4. **Treating the network as the read path** — list screens blocked on `isLoading` for every navigation.

Routes that are not collections — `/auth/me`, modelRouter actions, AI, consents —
stay request/response. They go through the syncdb request client
(`@terreno/syncdb/api`) and its generated hooks in `store/apiSdk.ts`, which share the
sync client's `AuthProvider`. Built-in admin RPC and ObjectId/API-only admin CRUD use
admin-frontend's host-bound fetch client. Terreno 58 removed `@terreno/rtk` and Redux;
syncdb is the only frontend data layer.

## What you start doing

1. **Conflict resolution UI** — When the server rejects a mutation (409 / `sync:nack`), the user must choose a strategy (`useServer` or `keepMine`). Use `ConflictSheet` from `@terreno/ui` or build your own with `useConflicts`.
2. **Sync-status UX** — Surface offline state, queued mutations, and drain progress with `useSyncStatus` (and optionally `SyncStatusBanner`, which waits `offlineGraceMs` — 3s by default — before showing "Offline" so startup and brief socket drops do not flash it).
3. **Encryption at rest (web)** — Web persistence uses AES-GCM via the default `createServerKeyProvider`; understand key fetch and `onDecryptFailure` for support flows.
4. **Key lifecycle on logout** — Call `syncDb.stop()` and consider `wipeLocalData` when the authenticated user changes so one account does not read another's local store.
5. **Backend sync registration** — Every synced collection needs `syncPlugin`, `isDeletedPlugin`, and a `sync` block on `modelRouter`, plus `SyncApp` and `RealtimeApp` on the server. Optional `sync.adminBroadcast: true` also emits `sync:delta` to `{collection}|admin`. Admin clients subscribe with `mode: "window"` (`createSyncDb({windowCollections})`) so they do not snapshot or reconcile that collection; they call `hydrateWindow` (REST membership ids + `GET /sync/entities`). Pass the same `accessControl` into `SyncApp` that `AdminApp` uses so `{collection}|admin` requires `admin:access`. `AdminApp.register` also installs that model's admin list/read/`queryFilter` on the admin window so hydrate and live `|admin` deltas match `/admin` REST. Without RBAC, `user.admin` is enough for the shell gate. Live deltas on that stream apply only to ids already in the window; Refresh is a REST re-query plus `hydrateWindow`.
6. **Collections too large to sync whole** — List them in `createSyncDb({queryCollections})`. They skip snapshot bootstrap; screens load server-filtered *query windows* (`useWindowQuery`) from the `modelRouter` list endpoint. A window stores only membership (ordered ids); rows live once in the shared entity table. Overlapping windows therefore share rows — one delta updates both views — while each view lists only its own query's members, plus cached rows that newly match its `where` inside the loaded range. Live deltas still arrive on the user's normal streams; windows on screen refetch on reconnect to cover deltas missed offline.

## First load and reconnects

A fresh device has to download every row the user can see before the UI is complete. The
client asks for all of the user's streams in one batched request per round, writes each
round while the next one downloads, and writes rows in small chunks so the screen stays
responsive. Reconnects use the same path: when nothing changed, catching up costs two
requests however many collections the app syncs. Collections too large to download whole
belong in `queryCollections` instead.

## What the server watches

Each API instance with `RealtimeApp` opens one MongoDB change stream. Its `$match` lists
only the synced collections (every `modelRouter` with a `sync` block), minus the sync
bookkeeping collections and any `changeStream.ignoredCollections`. Writes to other
collections (jobs, audit rows, sessions, logs) never reach the stream, so MongoDB does no
full-document lookup for them. When no collection is synced, no stream is opened. A synced
collection registered after startup closes the stream and opens a wider one, resuming from
the driver's resume token (which advances even while the filtered stream sees no events),
so no change is skipped or delivered twice. The handler still checks the sync registry for
every event as a second guard.

## Running more than one instance

Sync runs on any number of API instances without shared state between them:

1. **One change stream per instance.** Every instance with `RealtimeApp` opens its own change
   stream, scoped to the synced collections as above. A write through any instance reaches
   MongoDB, and every instance's stream sees it.
2. **No Socket.IO adapter.** Each instance emits deltas only to the sockets connected to it.
   Because every instance watches the same database, every connected client still gets every
   delta it may read. Sync and feature-flag live updates need no Socket.IO adapter and no
   Redis.
3. **Sticky sessions when polling is allowed.** The default socket transports are polling
   then WebSocket. Polling sends one session over several HTTP requests, which must reach the
   same instance, so turn on session affinity at the load balancer (the Cloud Run module does).
   Without it, pass `socketTransports: ["websocket"]` to `createSyncDb`.
4. **The mutation budget is per instance.** The 100 mutations per second per user
   (`MAX_SYNC_MUTATIONS_PER_SECOND` in `api/src/sync/syncBatch.ts`) is counted in each
   process, so N instances allow up to N times that in the worst case. It protects one
   process from a runaway client; a cluster-wide limit belongs in front of the app.
5. **Resume tokens stay in process memory.** An instance resumes its own stream after an
   error. A client that reconnects to a different instance does not need that token: it
   catches up from its own sync cursor, as on any reconnect.
6. **Your own rooms are local.** An app's own `io.to(room).emit(...)` reaches only sockets on
   the same instance. To fan those out across instances, attach an adapter yourself with
   `realtimeApp.getIo().adapter(...)`. `RealtimeApp`'s deprecated `adapter: "redis"` option
   attaches nothing.
7. **A dedicated realtime role is optional.** Register `RealtimeApp` only on the instances
   that should hold sockets and run change streams. The example backend does this with
   `BACKEND_SERVICE` (`websockets` or `all` registers it; any other value, such as `api`, does not).

## Tradeoffs

**Gains:** instant UI, offline writes with a durable outbox, simpler screen code, and one write path on the server (sync and REST share `modelRouter`).

**Costs:** larger conceptual surface (conflicts, sync status, local storage), mandatory replica-set MongoDB for realtime, and migration work for screens that fetched collections over request/response.

Server-first fetching is simpler when you only need online CRUD with no offline requirement — but Terreno's blessed path for collection data is local-first.

## Related docs

- [syncdb reference](../reference/syncdb.md) — API ground truth
- [Upgrade from @terreno/rtk to @terreno/syncdb](../how-to/migrate-rtk-to-syncdb.md) — the Terreno 58 upgrade path
- [Authentication architecture](authentication.md) — Better Auth + socket sessions
