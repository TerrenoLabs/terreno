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

## More than one tab

On the web, every open tab of the same app holds its own copy of the store in memory, and
all of them save to the same encrypted record in IndexedDB. A save never simply replaces
that record. Each save runs under a [Web Lock](https://developer.mozilla.org/docs/Web/API/Web_Locks_API)
named for the database (`terreno-syncdb:<name>`) and reads a small `writeToken` record kept
beside the store. The token is a random id that every write replaces. When it differs from
the one this tab last read or wrote, another tab has written since. The save then reads and
decrypts that tab's record and merges it into memory (a CRDT merge, cell by cell, so the
later edit wins and a row deleted in one tab stays deleted) before writing the result and a
fresh token. A tab that is alone pays one extra small read per save.

What that means in practice:

- **No lost offline writes.** Two tabs can each queue writes while offline. Whichever saves
  second keeps both tabs' queued writes, so closing one tab no longer drops its queue.
- **Not live.** A tab does not show another tab's offline changes the moment they happen. It
  picks them up the next time it saves (any local write) or when it reloads.
- **The same write can be sent twice.** After a merge, both tabs may hold, and send, the same
  queued write. The server applies each mutation id once, so the second send is a no-op.
  Queued writes keep one global order across tabs. A write the other tab had already started
  sending comes back to this tab marked in flight; this tab queues it again and sends it, so
  it still reaches the server if that tab closed before the send finished.
- **Only the same user merges.** A tab merges the record on disk only when it belongs to the
  same signed-in user (or neither has one) and was written by the same schema version.
  Otherwise the save overwrites it, as it did before. A wipe (sign-out, user switch, schema or
  decrypt failure) never merges.
- **Flush on page hide.** When a tab is hidden (`visibilitychange`) or unloaded (`pagehide`),
  a save waiting out the debounce is written straight away. This is best effort: the write is
  asynchronous, and a browser that discards the page at once can still lose a write made in
  its last moments.
- **Without Web Locks** (older browsers), the same read-merge-write steps run unlocked. Two
  tabs saving in the same instant can then still overwrite each other; any later save by
  either tab merges again.

A tab still running a build from before this change writes without replacing the token, so
a newer tab does not see that write, and its next save can overwrite it. Reloading every
open tab onto the new build closes that gap.

## Tradeoffs

**Gains:** instant UI, offline writes with a durable outbox, simpler screen code, and one write path on the server (sync and REST share `modelRouter`).

**Costs:** larger conceptual surface (conflicts, sync status, local storage), mandatory replica-set MongoDB for realtime, and migration work for screens that fetched collections over request/response.

Server-first fetching is simpler when you only need online CRUD with no offline requirement — but Terreno's blessed path for collection data is local-first.

## Where local data lives

- **Web:** persisted data is encrypted with AES-GCM (see above).
- **Native (iOS, Android):** the library does not encrypt local data. It relies on the app sandbox and device protection only. Treat a lost, rooted, or backed-up device as able to read it.
- **Sign-out:** `wipeOnSignOut: true` deletes the signed-out user's local data, including unsynced writes. Unset or `false` keeps it on the device; unset also warns once, because the default becomes `true` in Terreno 59.

## Related docs

- [syncdb reference](../reference/syncdb.md) — API ground truth
- [Upgrade from @terreno/rtk to @terreno/syncdb](../how-to/migrate-rtk-to-syncdb.md) — the Terreno 58 upgrade path
- [Authentication architecture](authentication.md) — Better Auth + socket sessions
