import * as Sentry from "@sentry/core";
import type express from "express";
import type {ChangeStream, ChangeStreamDocument, ChangeStreamOptions} from "mongodb";
import mongoose from "mongoose";
import type {Server, Socket} from "socket.io";

import type {User} from "../auth";
import {onCollectionRegistryChange} from "../collectionRegistry";
import {APIError} from "../errors";
import {logger} from "../logger";
import type {PermissionMethod} from "../permissions";
import {canReadDocumentRealtime} from "../rbac/realtimeAccess";
import {
  authorizeAdminBroadcastDocument,
  isAdminBroadcastSocketRoom,
} from "../sync/adminBroadcastScope";
import {computeStableFrontier, SyncScopeMove} from "../sync/models";
import {
  findSyncEntryByCollectionName,
  getSyncRegistry,
  type SyncRegistryEntry,
} from "../sync/registry";
import {serializeSyncPayload} from "../sync/serialize";
import {syncRoomForStream} from "../sync/socketHandlers";
import {adminBroadcastStream, resolveStreamForDoc} from "../sync/streams";
import type {SyncDelta, SyncMutationOperation, SyncResyncHint} from "../sync/types";
import {getSocketUser, type SocketWithDecodedToken} from "./socketUser";
import type {ChangeStreamConfig} from "./types";

/**
 * The subset of ChangeStreamDocument variants this watcher actually processes.
 * The pipeline filters for ["insert", "update", "replace", "delete"], so we never
 * see drop / rename / invalidate / index events at runtime.
 */
type WatchedChange = Extract<
  ChangeStreamDocument,
  {operationType: "insert" | "update" | "replace" | "delete"}
>;

let changeWatcher: ChangeStream | null = null;

/**
 * Task 9.16: restart state for the single process-wide watcher.
 *
 * The watcher used to only LOG on `error`/`close`: a replica-set election, a network blip,
 * or a dropped cursor permanently killed every realtime event and every `sync:delta` until
 * the process was restarted — online clients silently stopped receiving data while looking
 * perfectly connected. The stream is now re-created with backoff, resuming from the last
 * observed resume token so no events in the gap are missed.
 */
/** Resume token of the last change seen, replayed via `resumeAfter` on restart. */
let lastResumeToken: unknown;

/** Bumped on every open/stop so callbacks from a replaced stream are ignored. */
let watcherGeneration = 0;

/** True between `stopChangeStreamWatcher()` and the next `startChangeStreamWatcher()`. */
let watcherStopped = true;

/** Consecutive failed opens, driving the backoff delay. Reset on a successful change. */
let restartAttempts = 0;

let restartTimer: ReturnType<typeof setTimeout> | null = null;

/** Arguments of the running watcher, reused when a registry change reopens the stream. */
let activeWatch: {config: ChangeStreamConfig; debug: boolean; io: Server} | null = null;

/** Sorted collection names the current stream matches; "" when no stream is open. */
let watchedCollectionsKey = "";

/** Removes the registry listener installed by startChangeStreamWatcher. */
let unsubscribeRegistry: (() => void) | null = null;

/** True while a registry-triggered reconcile is queued, so one tick's changes reopen once. */
let registryReconcileQueued = false;

/** Streams whose resume point fell out of the oplog: their driver token must not be reused. */
const historyLostStreams = new WeakSet<ChangeStream>();

/** Resolves once the current stream's cursor is established. */
let streamOpened: Promise<void> = Promise.resolve();

/** First restart delay; doubles per consecutive attempt up to the max. */
const CHANGE_STREAM_RESTART_BASE_DELAY_MS = 250;

/** Ceiling for the restart backoff — a long outage retries once every 30s, forever. */
const CHANGE_STREAM_RESTART_MAX_DELAY_MS = 30_000;

/**
 * Socket event telling clients their cached cursors may have gaps and they must
 * re-bootstrap. Emitted when the change stream's oplog history is gone
 * (`ChangeStreamHistoryLost`), which is the one failure a resume token cannot repair.
 * Payload: {@link SyncResyncHint}.
 */
/** @internal */
export const SYNC_RESYNC_EVENT = "sync:resync-required";

/** MongoDB error code / codeName for an unresumable change stream (oplog rolled past). */
const CHANGE_STREAM_HISTORY_LOST_CODE = 286;

/** True when the error means the resume token can no longer be used. */
const isHistoryLostError = (error: unknown): boolean => {
  const {code, codeName, message} = (error ?? {}) as {
    code?: unknown;
    codeName?: string;
    message?: string;
  };
  return (
    code === CHANGE_STREAM_HISTORY_LOST_CODE ||
    codeName === "ChangeStreamHistoryLost" ||
    Boolean(message?.includes("ChangeStreamHistoryLost")) ||
    Boolean(message?.includes("resume point may no longer be in the oplog"))
  );
};

/**
 * C8: per-entity serialized dispatch. The change-stream `"change"` handler is async and
 * multiple events can be in flight at once; without ordering, two events for the SAME
 * document could emit their deltas out of order (a client would then see LWW-by-seq
 * violated within an entity). This keeps a promise chain PER entity key
 * (`{collection}:{docId}`) so same-entity deltas dispatch strictly in change-stream
 * order, while different entities still run concurrently. Chains self-clean when idle.
 */
const entityDispatchChains = new Map<string, Promise<void>>();

const serializePerEntity = (key: string, task: () => Promise<void>): void => {
  const prior = entityDispatchChains.get(key) ?? Promise.resolve();
  const next = prior.then(task, task);
  entityDispatchChains.set(key, next);
  void next.finally(() => {
    // Drop the chain once this was the last queued task, so the map does not grow.
    if (entityDispatchChains.get(key) === next) {
      entityDispatchChains.delete(key);
    }
  });
};

/**
 * C7: the sync bookkeeping collections must never drive fan-out — their own change
 * events are internal (counters/ledger/markers/keys), and processing them would emit
 * spurious deltas or reprocess scope-move markers. Exported for testing.
 */
/** @internal */
export const DEFAULT_IGNORED_COLLECTIONS = [
  "socketio",
  "sessions",
  "synccounters",
  "syncmutations",
  "syncscopemoves",
  "synckeys",
];

/**
 * The watcher's aggregation pipeline. It matches only the synced collections (minus the
 * ignored ones), so MongoDB never does a full-document lookup for writes no client can
 * receive: jobs, audit rows, sessions, logs. The handler still checks the sync registry
 * as a second guard.
 */
/** @internal */
export const buildChangeStreamPipeline = ({
  collections,
  ignored,
}: {
  collections: string[];
  ignored: string[];
}): Record<string, unknown>[] => {
  const ignoredSet = new Set(ignored);
  return [
    {
      $match: {
        "ns.coll": {$in: collections.filter((name) => !ignoredSet.has(name))},
        operationType: {$in: ["insert", "update", "replace", "delete"]},
      },
    },
    {
      $project: {
        documentKey: 1,
        fullDocument: 1,
        ns: 1,
        operationType: 1,
        updateDescription: 1,
      },
    },
  ];
};

/** Collections the watcher must never follow: sync bookkeeping plus the app's own list. */
const ignoredCollectionNames = (config: ChangeStreamConfig): string[] => [
  ...DEFAULT_IGNORED_COLLECTIONS,
  ...(config.ignoredCollections ?? []),
];

/** Collection names the watcher must follow: every synced collection not ignored. */
const watchedCollectionNames = (config: ChangeStreamConfig): string[] => {
  const ignored = new Set(ignoredCollectionNames(config));
  const names = getSyncRegistry().map((entry) => entry.collectionName);
  return Array.from(new Set(names)).filter((name) => !ignored.has(name));
};

/**
 * Map MongoDB change stream operation types to our method names.
 *
 * Soft deletes (an `update` that sets `deleted: true`) are reclassified as `"delete"`.
 *
 * Exported for testing.
 */
/** @internal */
export const mapOperationType = (
  operationType: string,
  change: ChangeStreamDocument
): "create" | "update" | "delete" | null => {
  if (operationType === "insert") {
    return "create";
  }
  if (operationType === "update" || operationType === "replace") {
    // Soft delete on an update event: the document was patched with deleted=true.
    // `change` is typed as the full union (without operationType narrowing) because
    // callers/tests pass change objects without setting `operationType` on the change.
    const updateChange = change as Extract<ChangeStreamDocument, {operationType: "update"}>;
    const isSoftDelete =
      operationType === "update" && updateChange.updateDescription?.updatedFields?.deleted === true;
    if (isSoftDelete) {
      return "delete";
    }
    return "update";
  }
  if (operationType === "delete") {
    return "delete";
  }
  return null;
};

/**
 * Get the collection tag from a route path (strips leading "/").
 * E.g. "/todos" -> "todos"
 */
const getCollectionTag = (routePath: string): string => routePath.replace(/^\//, "");

type RealtimeSocketWithAuth = Socket & SocketWithDecodedToken;

const getSocketsInRoom = (io: Server, room: string): RealtimeSocketWithAuth[] => {
  const socketIds = io.sockets.adapter.rooms.get(room);
  if (!socketIds) {
    return [];
  }

  const sockets: RealtimeSocketWithAuth[] = [];
  for (const socketId of socketIds) {
    const socket = io.sockets.sockets.get(socketId);
    if (socket) {
      sockets.push(socket as RealtimeSocketWithAuth);
    }
  }
  return sockets;
};

/**
 * The minimal registry-entry shape the authorized-room emitter needs.
 * `SyncRegistryEntry` satisfies it structurally.
 */
export interface AuthorizedEmitEntry {
  collectionTag?: string;
  modelName: string;
  options: {permissions: {read: PermissionMethod<unknown>[]}};
  routePath?: string;
}

const emitCollectionTag = (entry: AuthorizedEmitEntry): string | undefined =>
  entry.collectionTag ?? (entry.routePath ? getCollectionTag(entry.routePath) : undefined);

/**
 * The change-stream post-image as the model document REST permission checks receive, so
 * virtuals resolve: `Permissions.IsOwner` reads `ownerId`, which models owned through another
 * field (GptHistory's `userId`) only have as a virtual. Falls back to the raw image when the
 * model is not registered or the image does not hydrate.
 */
const toPermissionDocument = (
  modelName: string,
  doc?: Record<string, unknown>
): Record<string, unknown> | undefined => {
  if (!doc || Object.keys(doc).length === 0 || !mongoose.modelNames().includes(modelName)) {
    return doc;
  }
  try {
    return mongoose.model(modelName).hydrate(doc) as unknown as Record<string, unknown>;
  } catch (error) {
    logger.warn(`[realtime] Could not hydrate ${modelName} for a read check: ${error}`);
    return doc;
  }
};

const canReadDocument = async (
  entry: AuthorizedEmitEntry,
  user?: User,
  doc?: Record<string, unknown>
): Promise<boolean> =>
  canReadDocumentRealtime(entry, user, toPermissionDocument(entry.modelName, doc));

/**
 * Ensure serialized documents include `id` to match REST API responses.
 * Change stream fullDocument payloads are raw BSON objects with `_id` only.
 */
/** @internal */
export const ensureApiId = (data: unknown): unknown => {
  if (data == null || typeof data !== "object" || Array.isArray(data)) {
    return data;
  }
  const serialized = data as Record<string, unknown>;
  if (serialized._id != null && serialized.id == null) {
    return {...serialized, id: serialized._id};
  }
  return data;
};

/** Returned by a buildPayload callback to send nothing to that socket. */
const SKIP_EMISSION = Symbol("skipEmission");

/** Groups of sockets checked and serialized at the same time during one fan-out. */
const FAN_OUT_CONCURRENCY = 16;

/**
 * The authorization input of a socket, as a grouping key. Sockets share a key only when
 * every permission check would see the same user:
 * - a loaded user document (`socket.data.fullUser`): the user id;
 * - token claims only (no `userModel`): the id plus the `admin` and `isAnonymous` claims,
 *   because the synthetic user is built from that socket's own token;
 * - no user: a key of its own.
 * The `full:` / `token:` prefixes keep a full-user socket and a token-only socket of the
 * same id apart.
 */
const authorizationGroupKey = (socket: RealtimeSocketWithAuth): string => {
  const fullUser = socket.data?.fullUser as {_id?: unknown; id?: unknown} | undefined;
  if (fullUser) {
    const fullUserId = fullUser._id ?? fullUser.id;
    if (fullUserId !== undefined && fullUserId !== null) {
      return `full:${String(fullUserId)}`;
    }
    return `socket:${socket.id}`;
  }
  const token = socket.decodedToken;
  if (token?.id) {
    return `token:${token.id}:${token.admin === true}:${token.isAnonymous === true}`;
  }
  return `socket:${socket.id}`;
};

/** Run `task` over `items`, at most `limit` at a time; resolves when all have settled. */
const runWithConcurrency = async <T>(
  items: T[],
  limit: number,
  task: (item: T) => Promise<void>
): Promise<void> => {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const item = items[next];
      next += 1;
      await task(item);
    }
  };
  await Promise.all(Array.from({length: Math.min(limit, items.length)}, () => worker()));
};

/**
 * Generalized authorized-room emitter: groups the sockets in `room` by authorization
 * input (see {@link authorizationGroupKey}), runs the read-permission check against
 * `fullDocument` and builds the payload once per group with that group's user (so
 * responseHandlers can still tailor output to the receiving user), and emits `eventName`
 * to every socket in the group. Groups run concurrently, {@link FAN_OUT_CONCURRENCY} at a
 * time, and the returned promise resolves after every group has finished, so per-entity
 * ordering in the caller is unchanged.
 *
 * The sync layer's `sync:delta` emission delegates here.
 */
export const emitPayloadToAuthorizedRoom = async ({
  io,
  room,
  eventName,
  entry,
  fullDocument,
  buildPayload,
  logDebug,
}: {
  io: Server;
  room: string;
  eventName: string;
  entry: AuthorizedEmitEntry;
  fullDocument: Record<string, unknown> | undefined;
  /**
   * Build the payload for one authorization group; a throw drops the emission for that
   * group only, and returning SKIP_EMISSION sends nothing to it.
   */
  buildPayload: (user: User | undefined) => Promise<unknown> | unknown;
  logDebug: (msg: string) => void;
}): Promise<void> => {
  const sockets = getSocketsInRoom(io, room);
  // Every handshake user load must finish before grouping: until then a socket only has
  // its token claims, and the key would not match its loaded user. The room therefore
  // waits for its slowest in-flight load (only right after a reconnect burst).
  await Promise.all(sockets.map((socket) => socket.data?.fullUserLoad));
  // The user is read together with the key, so a session sweep that swaps `fullUser`
  // mid-fan-out cannot pair one moment's key with another moment's user.
  const groups = new Map<string, {sockets: RealtimeSocketWithAuth[]; user: User | undefined}>();
  for (const socket of sockets) {
    const key = authorizationGroupKey(socket);
    const group = groups.get(key);
    if (group) {
      group.sockets.push(socket);
    } else {
      groups.set(key, {sockets: [socket], user: getSocketUser(socket)});
    }
  }

  // Hard deletes have no document context; use an empty object so object-scoped
  // permission helpers fail closed instead of treating the check as preflight.
  const permissionDocument = fullDocument ?? {};
  const collectionTag = emitCollectionTag(entry);
  const isAdminBroadcastRoom = Boolean(
    collectionTag && isAdminBroadcastSocketRoom(room, collectionTag)
  );

  const emitToGroup = async ({
    sockets: groupSockets,
    user,
  }: {
    sockets: RealtimeSocketWithAuth[];
    user: User | undefined;
  }): Promise<void> => {
    const socketIds = groupSockets.map((socket) => socket.id).join(",");
    const emitAll = (payload: unknown): void => {
      if (payload === SKIP_EMISSION) {
        return;
      }
      for (const socket of groupSockets) {
        socket.emit(eventName, payload);
      }
    };
    try {
      if (isAdminBroadcastRoom) {
        const adminDecision = await authorizeAdminBroadcastDocument({
          doc: fullDocument,
          modelName: entry.modelName,
          user,
        });
        if (adminDecision === "deny") {
          logDebug(`[realtime] Skipped ${room} for ${socketIds}: admin broadcast scope denied`);
          return;
        }
        if (adminDecision === "allow") {
          emitAll(await buildPayload(user));
          return;
        }
      }
      const canRead = await canReadDocument(entry, user, permissionDocument);
      if (!canRead) {
        logDebug(`[realtime] Skipped ${room} for ${socketIds}: read permission denied`);
        return;
      }
      emitAll(await buildPayload(user));
    } catch (error) {
      logger.error(
        `[realtime] Failed to emit ${eventName} for ${entry.modelName} to sockets ${socketIds}: ${error}`
      );
      Sentry.captureException(error);
    }
  };

  await runWithConcurrency(Array.from(groups.values()), FAN_OUT_CONCURRENCY, emitToGroup);
};

/**
 * Emit `sync:delta` events for a change on a sync-registered collection.
 *
 * Deltas fan out to the dedicated `sync:{stream}` rooms joined via `sync:subscribe`
 * with per-socket read-permission checks. `seq` and `stream` come from the post-image: the `syncPlugin`
 * stamps `_syncSeq` on every synced write and the watcher runs `updateLookup`.
 *
 * Soft deletes (an update setting `deleted: true`, reclassified by `mapOperationType`)
 * produce a `method: "delete"` delta with `deleted: true` and the tombstone data intact.
 *
 * Scope moves (C4): the old-stream tombstone is derived from durable `SyncScopeMove`
 * markers (written by `syncPlugin` in the same op-scope as the move), NOT from the racy
 * `_syncPrevStream` post-image — a second write racing this event's processing can reset
 * `_syncPrevStream`, but it cannot erase the durable marker. For each marker on this
 * document, a data-less tombstone is emitted to the marker's `fromStream` (carrying the
 * marker's old-stream seq), and the new-stream delta is reported as `method: "create"`.
 * Client tombstone application is idempotent by seq, so re-emitting a marker on a later
 * change of the same doc is harmless.
 *
 * Every emitted delta carries `frontierSeq` (the emitting stream's stable frontier at
 * emit time, C1); the client advances its cursor to `min(delta.seq, delta.frontierSeq)`
 * so a delta observed out of commit order never advances a cursor past an uncommitted hole.
 *
 * Exported for testing.
 */
export const emitSyncDeltaForChange = async ({
  io,
  entry,
  change,
  docId,
  logDebug,
}: {
  io: Server;
  entry: SyncRegistryEntry;
  change: WatchedChange;
  docId: string;
  logDebug: (msg: string) => void;
}): Promise<void> => {
  if (change.operationType === "delete") {
    // Hard deletes are blocked on synced models by syncPlugin; a direct collection-level
    // delete has no post-image, so neither stream nor seq can be resolved. Clients
    // reconcile via snapshot instead.
    logDebug(
      `[sync] Skipping hard delete for synced collection ${entry.collectionTag}/${docId}: ` +
        "no post-image to resolve stream/seq"
    );
    return;
  }
  const fullDocument = change.fullDocument as Record<string, unknown> | undefined;
  if (!fullDocument) {
    logDebug(`[sync] Skipping ${entry.collectionTag}/${docId}: change has no fullDocument`);
    return;
  }

  const mapped = mapOperationType(change.operationType, change);
  if (!mapped) {
    return;
  }
  let method: SyncMutationOperation = mapped;
  const deleted = fullDocument.deleted === true;
  const seq = typeof fullDocument._syncSeq === "number" ? fullDocument._syncSeq : 0;
  const stream = resolveStreamForDoc({
    collectionTag: entry.collectionTag,
    doc: fullDocument,
    scope: entry.config.scope,
  });

  // C4: emit old-stream tombstones from durable markers, not the racy _syncPrevStream.
  const markers = await SyncScopeMove.find({
    collectionTag: entry.collectionTag,
    entityId: docId,
  }).lean();
  let movedAway = false;
  for (const marker of markers) {
    if (marker.fromStream === stream) {
      continue;
    }
    movedAway = true;
    const markerFrontier = await computeStableFrontier({stream: marker.fromStream});
    const tombstone: SyncDelta = {
      collection: entry.collectionTag,
      deleted: true,
      frontierSeq: markerFrontier,
      id: docId,
      method: "delete",
      seq: marker.seq,
      stream: marker.fromStream,
    };
    await emitPayloadToAuthorizedRoom({
      buildPayload: () => tombstone,
      entry,
      eventName: "sync:delta",
      fullDocument,
      io,
      logDebug,
      room: syncRoomForStream(marker.fromStream),
    });
    logDebug(
      `[sync] Emitted scope-move tombstone for ${entry.collectionTag}/${docId} to ${marker.fromStream} seq=${marker.seq}`
    );
  }
  // The new stream sees a moved-away doc for the first time: report it as a create
  // (unless the same write also soft-deleted the doc, in which case the tombstone wins).
  if (movedAway && method !== "delete") {
    method = "create";
  }

  // Without a modelRouter responseHandler (or when the sync config's own handler wins),
  // the payload cannot depend on the receiving user: serialize it once per change and
  // reuse it for every group and for the admin-broadcast stream.
  const isPayloadUserIndependent =
    Boolean(entry.config.responseHandler) || !entry.options.responseHandler;
  let sharedData: Promise<unknown> | undefined;
  const serializeFor = (user: User | undefined): Promise<unknown> => {
    const serialize = async (): Promise<unknown> => {
      const syntheticReq = {params: {}, query: {}, user} as unknown as express.Request;
      return ensureApiId(
        await serializeSyncPayload({doc: fullDocument, entry, method, req: syntheticReq})
      );
    };
    if (!isPayloadUserIndependent) {
      return serialize();
    }
    sharedData ??= serialize();
    return sharedData;
  };

  const emitLiveDelta = async (targetStream: string): Promise<void> => {
    const frontierSeq = await computeStableFrontier({stream: targetStream});
    const liveDelta: SyncDelta = {
      collection: entry.collectionTag,
      frontierSeq,
      id: docId,
      method,
      seq,
      stream: targetStream,
      ...(deleted ? {deleted: true} : {}),
    };
    await emitPayloadToAuthorizedRoom({
      // C7: tombstone deltas carry no data (only id/seq/deleted); live deltas serialize.
      buildPayload: deleted
        ? () => liveDelta
        : async (user) => ({...liveDelta, data: await serializeFor(user)}),
      entry,
      eventName: "sync:delta",
      fullDocument,
      io,
      logDebug,
      room: syncRoomForStream(targetStream),
    });
    logDebug(
      `[sync] Emitted sync:delta ${method} for ${entry.collectionTag}/${docId} seq=${seq} stream=${targetStream} frontier=${frontierSeq}`
    );
  };

  await emitLiveDelta(stream);
  if (entry.config.adminBroadcast === true) {
    await emitLiveDelta(adminBroadcastStream(entry.collectionTag));
  }
};

/**
 * Start watching MongoDB change streams and emitting `sync:delta` events.
 *
 * Task 9.16: the stream is supervised — an `error`/`close`/`end` schedules a re-open with
 * exponential backoff, resuming from the last seen token. Call
 * {@link stopChangeStreamWatcher} to end supervision.
 */
export const startChangeStreamWatcher = (
  io: Server,
  config: ChangeStreamConfig = {},
  debug = false
): void => {
  watcherStopped = false;
  restartAttempts = 0;
  lastResumeToken = undefined;
  activeWatch = {config, debug, io};
  unsubscribeRegistry?.();
  unsubscribeRegistry = onCollectionRegistryChange(queueRegistryReconcile);
  openChangeStream({config, debug, io});
};

/**
 * Resolves when the current change stream's cursor is established, or at once when no
 * stream is needed. Lets tests write only after the stream can see the write.
 */
/** @internal */
export const changeStreamOpened = async (): Promise<void> => {
  if (registryReconcileQueued) {
    // A registry change in this tick has queued a reopen; let it run first so the caller
    // waits on the new stream, not the one being replaced.
    await new Promise<void>((resolve) => queueMicrotask(resolve));
  }
  await streamOpened;
};

/**
 * Keep the newest resume token: the driver's own, which advances on empty batches too, so
 * a stream filtered to quiet collections never holds a token that has aged out of the
 * oplog. Falls back to the last delivered event's `_id` already stored.
 */
const captureResumeToken = (stream: ChangeStream | null): void => {
  // After history loss the driver still holds the rejected token; reusing it would loop.
  if (stream && historyLostStreams.has(stream)) {
    return;
  }
  const driverToken = (stream as {resumeToken?: unknown} | null)?.resumeToken;
  if (driverToken !== undefined && driverToken !== null) {
    lastResumeToken = driverToken;
  }
};

/** Coalesce registry changes from one tick into a single reconcile. */
const queueRegistryReconcile = (): void => {
  if (watcherStopped || registryReconcileQueued) {
    return;
  }
  registryReconcileQueued = true;
  queueMicrotask(() => {
    registryReconcileQueued = false;
    reconcileWatchedCollections();
  });
};

/**
 * A synced collection registered (or the registry was cleared) while the watcher runs:
 * when the watched list changed, close the current stream on purpose and open one for the
 * new list, resuming from the old stream's position so nothing is skipped or replayed.
 */
const reconcileWatchedCollections = (): void => {
  if (watcherStopped || !activeWatch) {
    return;
  }
  const {config, debug, io} = activeWatch;
  if (watchedCollectionNames(config).sort().join("\n") === watchedCollectionsKey) {
    return;
  }
  const previous = changeWatcher;
  captureResumeToken(previous);
  // The reopen below supersedes any pending backoff restart.
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }
  // An intentional close: bumping the generation makes the old stream's close/end events
  // schedule no backoff restart and log no warning.
  watcherGeneration += 1;
  changeWatcher = null;
  watchedCollectionsKey = "";
  if (previous) {
    previous.close().catch((error: unknown) => {
      logger.warn(`[realtime] Failed to close the previous change stream: ${error}`);
    });
  }
  openChangeStream({config, debug, io, isReopen: true});
};

/**
 * Task 9.16: schedule a re-open after a stream failure. Silently returns when the watcher
 * was stopped, when a newer stream is already running (a failing stream can fire several
 * terminal events), or when a restart is already pending.
 */
const scheduleChangeStreamRestart = ({
  config,
  debug,
  generation,
  io,
  reason,
}: {
  config: ChangeStreamConfig;
  debug: boolean;
  generation: number;
  io: Server;
  reason: string;
}): void => {
  if (watcherStopped || generation !== watcherGeneration || restartTimer) {
    return;
  }
  restartAttempts += 1;
  const delayMs = Math.min(
    CHANGE_STREAM_RESTART_BASE_DELAY_MS * 2 ** (restartAttempts - 1),
    CHANGE_STREAM_RESTART_MAX_DELAY_MS
  );
  logger.warn(
    `[realtime] Change stream ${reason}; reopening in ${delayMs}ms (attempt ${restartAttempts})`,
    {resumable: lastResumeToken !== undefined}
  );
  restartTimer = setTimeout(() => {
    restartTimer = null;
    // A registry reopen may have replaced the failed stream meanwhile; opening again would
    // leave two live streams and emit every delta twice.
    if (watcherStopped || generation !== watcherGeneration) {
      return;
    }
    openChangeStream({config, debug, io, isReopen: true});
  }, delayMs);
  // Never hold the process open just to retry a watcher.
  restartTimer.unref?.();
};

/**
 * Open (or re-open) the change stream and wire its listeners. Throws only for a
 * configuration-level failure on the FIRST open (no connection, `watch` returned nothing),
 * which must fail startup loudly; a failure while reopening is retried with backoff.
 */
const openChangeStream = ({
  config,
  debug,
  io,
  isReopen = false,
}: {
  config: ChangeStreamConfig;
  debug: boolean;
  io: Server;
  /** True for a supervised reopen: failures retry with backoff instead of throwing. */
  isReopen?: boolean;
}): void => {
  const logInfo = (message: string): void => {
    if (debug) {
      logger.info(message);
    }
  };

  const logDebug = (message: string): void => {
    if (debug) {
      logger.debug(message);
    }
  };

  const generation = ++watcherGeneration;

  try {
    logInfo("[realtime] Initializing change stream watcher...");

    const collections = watchedCollectionNames(config);
    if (collections.length === 0) {
      // Nothing is synced, so no event could reach a client: watching would only cost the
      // database a cursor.
      logInfo("[realtime] No synced collections registered; change stream not opened");
      watchedCollectionsKey = "";
      streamOpened = Promise.resolve();
      return;
    }

    const ignoredOps = new Set(config.ignoredOperations ?? []);

    const pipeline = buildChangeStreamPipeline({collections, ignored: []});

    const nativeDb = mongoose.connection.db;
    if (!nativeDb) {
      throw new APIError({
        status: 500,
        title: "MongoDB connection not available for change stream",
      });
    }

    const options: ChangeStreamOptions = {
      batchSize: config.batchSize ?? 50,
      fullDocument: config.fullDocument ?? "updateLookup",
      fullDocumentBeforeChange: "off",
      // How long the cursor waits for new events before yielding control.
      // Lower values give more responsive updates at the cost of more frequent driver round-trips.
      maxAwaitTimeMS: 1000,
      // Task 9.16: resume where the previous stream died so events during the outage are
      // delivered rather than lost. Absent on a first open and after history loss.
      ...(lastResumeToken !== undefined ? {resumeAfter: lastResumeToken} : {}),
    };

    const stream = nativeDb.watch(pipeline, options);

    if (!stream) {
      throw new APIError({status: 500, title: "Failed to create change stream watcher"});
    }
    changeWatcher = stream;
    watchedCollectionsKey = [...collections].sort().join("\n");

    // The driver sets its first resume token from the initial aggregate's response, so the
    // first resumeTokenChanged means the cursor exists. A stream that fails or closes first
    // also settles the promise, so a waiter never hangs.
    let markOpened: () => void = () => {};
    streamOpened = new Promise<void>((resolve) => {
      markOpened = resolve;
    });
    // Resolving twice is a no-op, so plain `on` listeners are enough.
    stream.on("resumeTokenChanged", () => markOpened());
    stream.on("close", () => markOpened());
    stream.on("error", () => markOpened());

    stream.on("change", async (rawChange: ChangeStreamDocument) => {
      if (generation !== watcherGeneration || watcherStopped) {
        // A replaced stream can still deliver buffered events; the new stream owns the
        // resume token and the deltas from here on.
        return;
      }
      try {
        // Task 9.16: record the resume token FIRST, for every delivered change, including ones
        // the handler then skips. captureResumeToken prefers the driver's token on reopen,
        // which also advances while the filtered stream sees no events.
        const token = (rawChange as {_id?: unknown})._id;
        if (token !== undefined) {
          lastResumeToken = token;
        }
        // A stream that is delivering events has recovered; drop the accumulated backoff so
        // the next unrelated failure retries promptly instead of at the previous ceiling.
        restartAttempts = 0;
        // The pipeline restricts operationType to a subset that always has ns/documentKey;
        // narrow once here so downstream code doesn't need repeated casts.
        if (
          rawChange.operationType !== "insert" &&
          rawChange.operationType !== "update" &&
          rawChange.operationType !== "replace" &&
          rawChange.operationType !== "delete"
        ) {
          return;
        }
        const change = rawChange as WatchedChange;
        const collectionName = change.ns?.coll;
        const docId = change.documentKey?._id?.toString();

        if (!collectionName || !docId) {
          return;
        }

        // Check if this operation type is ignored
        if (ignoredOps.has(change.operationType)) {
          return;
        }

        const syncEntry = findSyncEntryByCollectionName(collectionName);
        if (!syncEntry) {
          // Not a sync-registered model — skip
          logDebug(`[realtime] No sync registry entry for collection: ${collectionName}`);
          return;
        }

        // C8: serialize per entity so same-doc deltas emit in change-stream order;
        // different docs still dispatch concurrently. See serializePerEntity + the
        // per-entity LWW-by-seq contract documented in sync/types.ts (SyncDelta).
        serializePerEntity(`${collectionName}:${docId}`, async () => {
          try {
            await emitSyncDeltaForChange({change, docId, entry: syncEntry, io, logDebug});
          } catch (error) {
            logger.error(`[sync] Error emitting sync delta: ${error}`);
            Sentry.captureException(error);
          }
        });
      } catch (error) {
        logger.error(`[realtime] Error processing change event: ${error}`);
        Sentry.captureException(error);
      }
    });

    stream.on("error", (err: Error) => {
      Sentry.captureException(err);
      logger.error(`[realtime] Change stream error: ${err?.message || err}`);
      if (generation !== watcherGeneration || watcherStopped) {
        // A replaced stream's error must not clear the live token or send a resync hint.
        return;
      }
      if (isHistoryLostError(err)) {
        // The oplog no longer contains the resume point, so the gap can never be replayed.
        // Reopen from NOW and tell clients to re-bootstrap: their cursors may sit below
        // changes (including deletions) they will otherwise never hear about.
        lastResumeToken = undefined;
        historyLostStreams.add(stream);
        logger.error(
          "[sync] Change stream history lost; reopening without a resume token and asking " +
            "clients to resync"
        );
        const hint: SyncResyncHint = {reason: "history_lost"};
        // Local sockets only: every instance runs its own stream and sends its own hint, so
        // an app-attached Socket.IO adapter must not multiply it by the instance count.
        io.local.emit(SYNC_RESYNC_EVENT, hint);
      } else {
        captureResumeToken(stream);
      }
      scheduleChangeStreamRestart({config, debug, generation, io, reason: "errored"});
    });

    stream.on("close", () => {
      if (generation !== watcherGeneration || watcherStopped) {
        // Replaced on purpose (registry change) or stopped: not a failure.
        return;
      }
      captureResumeToken(stream);
      logger.warn("[realtime] Change stream closed");
      scheduleChangeStreamRestart({config, debug, generation, io, reason: "closed"});
    });

    stream.on("end", () => {
      if (generation !== watcherGeneration || watcherStopped) {
        return;
      }
      captureResumeToken(stream);
      logger.warn("[realtime] Change stream ended");
      scheduleChangeStreamRestart({config, debug, generation, io, reason: "ended"});
    });

    logInfo("[realtime] Change stream watcher initialized successfully");
  } catch (error) {
    logger.error(`[realtime] Failed to initialize change stream watcher: ${error}`);
    Sentry.captureException(error);
    // A first open must fail startup loudly; a failed REOPEN (the DB is down mid-flight)
    // has no caller to throw to, so keep retrying with backoff instead.
    if (isReopen && !watcherStopped) {
      scheduleChangeStreamRestart({config, debug, generation, io, reason: "failed to open"});
      return;
    }
    throw error;
  }
};

/**
 * Stop the change stream watcher and end Task 9.16's restart supervision (a pending
 * reopen is cancelled, and terminal events from the closing stream are ignored).
 */
export const stopChangeStreamWatcher = async (): Promise<void> => {
  watcherStopped = true;
  unsubscribeRegistry?.();
  unsubscribeRegistry = null;
  activeWatch = null;
  registryReconcileQueued = false;
  watchedCollectionsKey = "";
  streamOpened = Promise.resolve();
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }
  restartAttempts = 0;
  lastResumeToken = undefined;
  if (changeWatcher) {
    await changeWatcher.close();
    changeWatcher = null;
  }
};
