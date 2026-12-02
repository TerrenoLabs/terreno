import type {ContentHashes, MergeableContent, MergeableStore} from "tinybase";
import {createCustomPersister, type Persister, Persists} from "tinybase/persisters";

import type {PayloadCodec} from "../crypto/types";
import {idbGet, type idbSet, idbSetMany} from "../storage/idb";
import {SYNC_SCHEMA_VERSION} from "../storage/schema";
import type {LockManagerLike, PageLifecycleTarget, SaveStats, SyncPersister} from "./types";

/** Object-store record key holding the single encrypted blob. */
const RECORD_KEY = "content";

/**
 * Sibling record holding a random id replaced on every write. A tab that finds
 * a token other than the one it last read or wrote knows another tab has
 * written, and merges the record before overwriting it.
 */
const WRITE_TOKEN_KEY = "writeToken";

/** Web Lock name prefix; every write to one database runs under its lock. */
const LOCK_NAME_PREFIX = "terreno-syncdb:";

const newWriteToken = (): string => globalThis.crypto.randomUUID();

/** A stored token is a string; anything else (absent, corrupt) counts as no token. */
const asToken = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

/** The keyed value `key` in serialized MergeableContent (`[tables, [values, hlc, hash]]`). */
const contentValue = (content: MergeableContent, key: string): unknown => {
  const values = (content as unknown as [unknown, [Record<string, [unknown]> | undefined]])[1]?.[0];
  return values?.[key]?.[0];
};

/** Owner as the store records it: "" or a non-string means no user. */
const ownerOf = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

/** Schema version as the store reads it: a non-number means the current default. */
const schemaVersionOf = (value: unknown): number =>
  typeof value === "number" ? value : SYNC_SCHEMA_VERSION;

/** Default trailing debounce applied to saves (autosave can fire per transaction). */
const DEFAULT_SAVE_DEBOUNCE_MS = 500;

/** A write larger than this logs one warning per persister (5 MiB). */
const DEFAULT_LARGE_STORE_WARN_BYTES = 5 * 1024 * 1024;

const formatMegabytes = (bytes: number): string => (bytes / (1024 * 1024)).toFixed(1);

const nowMs = (): number => performance.now();

const sameHashes = (a: ContentHashes, b: ContentHashes | undefined): boolean =>
  b !== undefined && a[0] === b[0] && a[1] === b[1];

interface PendingSave {
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: unknown) => void;
}

/**
 * Web persister storing the whole MergeableStore as ONE encrypted binary blob
 * in IndexedDB (database per `databaseName`, single object store, single
 * record). The plaintext JSON only ever exists in memory: serialize → encode
 * (AES-GCM) → put blob. Corrupt or undecryptable data is treated as a fresh
 * store — `onDecryptFailure` fires so the caller can wipe and re-bootstrap.
 *
 * A READ error from IndexedDB itself (as opposed to "no record yet") is a
 * different failure mode (E3a): the blob may well still be intact, so it must
 * NOT be treated as "fresh store" (which would let a subsequent autosave
 * clobber it with empty content). `onLoadFailure` fires in that case instead
 * of `onDecryptFailure`, and the underlying read error is re-thrown so
 * TinyBase's own `getPersisted` error handling leaves the in-memory store
 * exactly as it was (never calls `setContentOrChanges`) — callers key off
 * `onLoadFailure` to additionally skip `startAutoSave()` for this session.
 *
 * Saves are debounced with a trailing edge (default 500ms) since TinyBase's
 * autosave fires on every transaction: each write waits out the debounce
 * window, and follow-up saves whose content hashes match the last written
 * snapshot are skipped, coalescing a burst of transactions into a single
 * encode + IndexedDB put. The store is serialized only when a write actually
 * happens, never per transaction.
 */
export const createEncryptedIndexedDbPersister = ({
  store,
  databaseName,
  codec,
  onDecryptFailure,
  onLoadFailure,
  onSaveFailure,
  saveDebounceMs = DEFAULT_SAVE_DEBOUNCE_MS,
  idbGetImpl = idbGet,
  idbSetImpl,
  idbSetManyImpl,
  getOwnerUserId,
  onMerged,
  locks,
  lifecycleTarget,
  largeStoreWarnBytes = DEFAULT_LARGE_STORE_WARN_BYTES,
}: {
  store: MergeableStore;
  databaseName: string;
  codec: PayloadCodec;
  onDecryptFailure?: () => void;
  onLoadFailure?: () => void;
  /**
   * E3(a): invoked whenever a write to IndexedDB ultimately fails (e.g. a
   * quota-exceeded `DOMException`) — TinyBase's own autosave scheduler
   * otherwise swallows `setPersisted` errors silently via its internal
   * `onIgnoredError`, so without this hook a failing save would be invisible.
   */
  onSaveFailure?: (error: unknown) => void;
  saveDebounceMs?: number;
  /** Test-only override for the IndexedDB read (default: the real `idbGet`). */
  idbGetImpl?: typeof idbGet;
  /**
   * Test-only override for the IndexedDB write. When given without
   * `idbSetManyImpl`, a save writes the content and then the token with two
   * calls (not atomic).
   */
  idbSetImpl?: typeof idbSet;
  /** Test-only override for the atomic multi-key write (default: the real `idbSetMany`). */
  idbSetManyImpl?: typeof idbSetMany;
  /**
   * The user id recorded in the in-memory store. When passed, a save that
   * finds another tab's write merges it first, but only when the record on
   * disk belongs to the same user (or both have none) and has the same schema
   * version. Omitted: the persister never merges.
   */
  getOwnerUserId?: () => string | undefined;
  /** Invoked after a merge changed the in-memory store. */
  onMerged?: () => void;
  /** Lock manager override (default: `navigator.locks`; none: writes run unlocked). */
  locks?: LockManagerLike;
  /**
   * Where to listen for the page being hidden. Default: `visibilitychange` on
   * `globalThis.document` and `pagehide` on `globalThis`, each only when present.
   * An injected target receives both.
   */
  lifecycleTarget?: PageLifecycleTarget;
  /**
   * The first write larger than this many bytes logs one `console.warn`
   * (default 5 MiB). 0 turns the warning off.
   */
  largeStoreWarnBytes?: number;
}): Persister<Persists.MergeableStoreOnly> & SyncPersister => {
  // Content hashes of the last snapshot that reached IndexedDB. TinyBase keeps
  // them incrementally, so comparing is O(1) where re-serializing is O(store).
  let lastWrittenHashes: ContentHashes | undefined;
  // The write token this tab last loaded or wrote (`undefined` when none was
  // stored). A different token on disk means another tab has written since.
  let knownToken: string | undefined;
  let pendingSave: PendingSave | undefined;
  // E3(e): the debounce timer scheduling `flushPendingSave` — tracked so
  // `destroy()` can cancel it. Without this, a pending debounced save would
  // still fire (and write) after destroy(), which is exactly the kind of
  // "wrote something after we thought we were done" bug destroy() must
  // prevent (e.g. a wipe immediately followed by destroy()).
  let pendingSaveTimer: ReturnType<typeof setTimeout> | undefined;
  let destroyed = false;
  // Set by `overwrite()` (a wipe): from then on no write merges, including the
  // autosave the wipe's own clearing fires, so the emptied store stays empty.
  let mergeSuspended = false;
  // Serializes this tab's writes so a slow encode/put can never land after
  // (and clobber) a newer snapshot's write. The Web Lock does the same across tabs.
  let writeChain: Promise<void> = Promise.resolve();

  const lockName = `${LOCK_NAME_PREFIX}${databaseName}`;

  const runLocked = async (fn: () => Promise<void>): Promise<void> => {
    const manager =
      locks ?? (globalThis as {navigator?: {locks?: LockManagerLike}}).navigator?.locks;
    if (!manager) {
      await fn();
      return;
    }
    await manager.request(lockName, fn);
  };

  const writeRecords = async (payload: Uint8Array, token: string): Promise<void> => {
    if (idbSetImpl && !idbSetManyImpl) {
      await idbSetImpl({databaseName, key: RECORD_KEY, value: payload});
      await idbSetImpl({databaseName, key: WRITE_TOKEN_KEY, value: token});
      return;
    }
    await (idbSetManyImpl ?? idbSetMany)({
      databaseName,
      entries: [
        {key: RECORD_KEY, value: payload},
        {key: WRITE_TOKEN_KEY, value: token},
      ],
    });
  };

  /**
   * Merge the record another tab wrote into the in-memory store. Skipped (and
   * the write then overwrites, as before) when the record cannot be read or
   * decrypted, belongs to another user, or was written by another schema
   * version. Returns whether the in-memory store changed.
   */
  const mergeFromDisk = async (): Promise<boolean> => {
    if (!getOwnerUserId) {
      return false;
    }
    let content: MergeableContent;
    try {
      const payload = await idbGetImpl<unknown>({databaseName, key: RECORD_KEY});
      if (!(payload instanceof Uint8Array)) {
        return false;
      }
      content = JSON.parse(await codec.decode(payload)) as MergeableContent;
    } catch (_error) {
      // Not this tab's key or not a record at all: never merge, never wipe from a save.
      return false;
    }
    if (ownerOf(contentValue(content, "lastUserId")) !== ownerOf(getOwnerUserId())) {
      return false;
    }
    if (
      schemaVersionOf(contentValue(content, "schemaVersion")) !==
      schemaVersionOf(store.getValue("schemaVersion"))
    ) {
      return false;
    }
    const before = store.getMergeableContentHashes();
    // A CRDT merge: every cell and deletion keeps whichever side changed it last.
    store.applyMergeableChanges(content);
    return !sameHashes(store.getMergeableContentHashes(), before);
  };

  /**
   * Write the in-memory store and a fresh token under the database lock. With
   * `mayMerge`, first merge another tab's write when the token shows one, and
   * skip the write when nothing changed since this tab's last write.
   */
  let lastSaveStats: SaveStats | undefined;
  let warnedLargeStore = false;
  const recordSaveStats = (stats: SaveStats): void => {
    lastSaveStats = stats;
    if (warnedLargeStore || largeStoreWarnBytes <= 0 || stats.bytes <= largeStoreWarnBytes) {
      return;
    }
    warnedLargeStore = true;
    console.warn(
      `[syncdb] "${databaseName}" wrote ${formatMegabytes(stats.bytes)} MB (${stats.bytes} bytes) ` +
        `in ${Math.round(stats.durationMs)} ms. Every save rewrites the whole store, so large ` +
        "stores make each save slow. Move big collections to `queryCollections` and read them " +
        "with `useWindowQuery`, or raise `saveDebounceMs` so saves happen less often."
    );
  };

  const writeSnapshot = ({mayMerge}: {mayMerge: boolean}): Promise<void> => {
    const write = writeChain.then(() =>
      runLocked(async () => {
        // E3(e): destroy() may have run while this write was already chained
        // behind an earlier one — never let it land after destroy() completes.
        if (destroyed) {
          return;
        }
        let otherTabWrote = false;
        if (mayMerge && !mergeSuspended) {
          const diskToken = asToken(
            await idbGetImpl<unknown>({databaseName, key: WRITE_TOKEN_KEY})
          );
          otherTabWrote = diskToken !== knownToken;
          if (otherTabWrote && (await mergeFromDisk())) {
            onMerged?.();
          }
        }
        const hashes = store.getMergeableContentHashes();
        if (mayMerge && !otherTabWrote && sameHashes(hashes, lastWrittenHashes)) {
          return;
        }
        const startedAt = nowMs();
        const payload = await codec.encode(JSON.stringify(store.getMergeableContent()));
        const token = newWriteToken();
        await writeRecords(payload, token);
        knownToken = token;
        lastWrittenHashes = hashes;
        recordSaveStats({bytes: payload.byteLength, durationMs: nowMs() - startedAt});
      })
    );
    // Keep the chain alive after a failed write; the failure still propagates
    // to the caller through `write`.
    writeChain = write.catch(() => {});
    return write;
  };

  const flushPendingSave = async (): Promise<void> => {
    const pending = pendingSave;
    pendingSave = undefined;
    if (!pending) {
      return;
    }
    try {
      // Trailing edge: snapshot the store at flush time so a burst of
      // transactions during the debounce window lands as one fresh write.
      await writeSnapshot({mayMerge: true});
      pending.resolve();
    } catch (error) {
      pending.reject(error);
    }
  };

  const flush = async (): Promise<void> => {
    if (pendingSaveTimer !== undefined) {
      clearTimeout(pendingSaveTimer);
      pendingSaveTimer = undefined;
    }
    const pending = pendingSave;
    if (pending) {
      await flushPendingSave();
      await pending.promise;
      return;
    }
    try {
      await writeSnapshot({mayMerge: true});
    } catch (error) {
      onSaveFailure?.(error);
      throw error;
    }
  };

  /**
   * Run through TinyBase's action queue, as `save()` does: the queue is what
   * `persister.schedule()` waits on, and an action run beside it can leave a
   * later `schedule()` waiting forever. A failure goes to `onSaveFailure` and
   * does not throw, like a failed `save()`.
   */
  const overwrite = async (): Promise<void> => {
    mergeSuspended = true;
    await persister.schedule(async (): Promise<void> => {
      try {
        await writeSnapshot({mayMerge: false});
      } catch (error) {
        onSaveFailure?.(error);
      }
    });
  };

  const getPersisted = async (): Promise<MergeableContent | undefined> => {
    let payload: unknown;
    let storedToken: unknown;
    try {
      // Token first: a write landing between the two reads then shows up as an
      // unknown token on the next save (an extra merge), never as a missed one.
      storedToken = await idbGetImpl<unknown>({databaseName, key: WRITE_TOKEN_KEY});
      payload = await idbGetImpl<unknown>({databaseName, key: RECORD_KEY});
    } catch (error) {
      // E3(a): the READ itself failed (IndexedDB unavailable/blocked/thrown) —
      // this is NOT "no data" (undefined) and must not be treated as a fresh
      // store: onDecryptFailure (whose default wipes and re-bootstraps) would
      // be actively harmful here since the persisted blob may still be
      // perfectly intact. Signal the distinct failure and re-throw so
      // TinyBase's own error handling leaves the in-memory store untouched
      // rather than defaulting it to empty.
      onLoadFailure?.();
      throw error;
    }
    knownToken = asToken(storedToken);
    if (payload === undefined) {
      return undefined;
    }
    try {
      if (!(payload instanceof Uint8Array)) {
        throw new Error("Persisted record is not a binary payload");
      }
      return JSON.parse(await codec.decode(payload)) as MergeableContent;
    } catch (_error) {
      onDecryptFailure?.();
      return undefined;
    }
  };

  const setPersisted = async (): Promise<void> => {
    if (saveDebounceMs <= 0) {
      try {
        await writeSnapshot({mayMerge: true});
      } catch (error) {
        onSaveFailure?.(error);
        throw error;
      }
      return;
    }
    // TinyBase queues one setPersisted per transaction and runs them one at a
    // time, so a burst of N transactions arrives here N times, mostly after the
    // write that already captured them. Skipping saves whose content already
    // matches the last written snapshot is what coalesces the burst into one write.
    if (!pendingSave && sameHashes(store.getMergeableContentHashes(), lastWrittenHashes)) {
      return;
    }
    if (!pendingSave) {
      let resolvePending!: () => void;
      let rejectPending!: (error: unknown) => void;
      const promise = new Promise<void>((res, rej) => {
        resolvePending = res;
        rejectPending = rej;
      });
      pendingSave = {promise, reject: rejectPending, resolve: resolvePending};
      pendingSaveTimer = setTimeout(() => {
        pendingSaveTimer = undefined;
        void flushPendingSave();
      }, saveDebounceMs);
    }
    try {
      await pendingSave.promise;
    } catch (error) {
      onSaveFailure?.(error);
      throw error;
    }
  };

  /**
   * Best-effort flush when the page is hidden or unloaded, so a write made
   * inside the debounce window is not left waiting for a timer the browser may
   * never run. The write is asynchronous: a page the browser discards at once
   * can still lose it. A failure is reported through `onSaveFailure` by the
   * save awaiting it, never thrown out of the event handler.
   */
  const documentTarget = (
    globalThis as unknown as {
      document?: Pick<PageLifecycleTarget, "addEventListener" | "removeEventListener"> & {
        visibilityState?: string;
      };
    }
  ).document;
  const windowTarget = globalThis as Partial<PageLifecycleTarget>;
  const visibilityTarget = lifecycleTarget ?? documentTarget;
  const pageHideTarget =
    lifecycleTarget ??
    (typeof windowTarget.addEventListener === "function"
      ? (windowTarget as PageLifecycleTarget)
      : undefined);
  const visibilityState = (): string | undefined =>
    lifecycleTarget?.visibilityState?.() ?? documentTarget?.visibilityState;
  const flushPendingOnHide = (): void => {
    if (destroyed || !pendingSave) {
      return;
    }
    flush().catch(() => {});
  };
  const onVisibilityChange = (): void => {
    if (visibilityState() === "hidden") {
      flushPendingOnHide();
    }
  };
  visibilityTarget?.addEventListener?.("visibilitychange", onVisibilityChange);
  pageHideTarget?.addEventListener?.("pagehide", flushPendingOnHide);
  const removeLifecycleListeners = (): void => {
    visibilityTarget?.removeEventListener?.("visibilitychange", onVisibilityChange);
    pageHideTarget?.removeEventListener?.("pagehide", flushPendingOnHide);
  };

  const persister = createCustomPersister<number, Persists.MergeableStoreOnly>(
    store,
    getPersisted,
    setPersisted,
    // Other tabs' writes are merged on this tab's next save (see writeSnapshot),
    // not pushed live, so no change listener; a token handle keeps the add/del
    // listener lifecycle symmetric.
    (): number => 1,
    (_listenerHandle: number): void => {},
    undefined,
    Persists.MergeableStoreOnly
  );

  // E3(e): wrap destroy() to cancel the debounce timer and drop (without
  // writing) any pending save — TinyBase's own destroy()/stopAutoPersisting()
  // has no idea this persister keeps its own setTimeout-based debounce state,
  // so without this override a pending write fires (and lands in IndexedDB)
  // even after the caller believes destroy() fully tore everything down.
  const originalDestroy = persister.destroy.bind(persister);
  return {
    ...persister,
    destroy: (): ReturnType<typeof originalDestroy> => {
      destroyed = true;
      removeLifecycleListeners();
      if (pendingSaveTimer !== undefined) {
        clearTimeout(pendingSaveTimer);
        pendingSaveTimer = undefined;
      }
      // A pending save's awaiters (if any) must still settle — resolve
      // rather than reject, since "destroyed before its debounce elapsed" is
      // an expected lifecycle event, not a failure the caller needs to
      // handle specially.
      pendingSave?.resolve();
      pendingSave = undefined;
      return originalDestroy();
    },
    flush,
    getLastSaveStats: (): SaveStats | undefined => lastSaveStats,
    overwrite,
    prepare: async (): Promise<void> => {
      await codec.prepare?.();
    },
  };
};
