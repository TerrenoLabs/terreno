import {createMergeableStore} from "tinybase";
import type {AnyPersister} from "tinybase/persisters";

import {clearMemoryPersisterData} from "../persisters/memoryPersister";
import type {SyncPersister} from "../persisters/types";
import {deleteIdbDatabase} from "./idb";
import type {SyncStore} from "./store";

/**
 * Wipe all local sync data for a device/user: clear every store table and
 * value, overwrite the persisted snapshot with the now-empty content, release
 * the persister, and delete the named IndexedDB databases (persisted data and
 * cached encryption keys). Used on logout, on schema-version mismatch, and on
 * decrypt failure before re-bootstrapping.
 *
 * A MergeableStore keeps CRDT tombstones for cleared rows, so persisting the
 * emptied content still leaks row ids at rest — pass `databaseNames` so the
 * underlying databases are deleted outright.
 */
export const wipeLocalData = async ({
  store,
  persister,
  databaseNames = [],
  keyCacheDbNames = [],
}: {
  store: SyncStore;
  persister?: AnyPersister;
  /** databaseNames the store was persisted under; deleted entirely. */
  databaseNames?: string[];
  /** IndexedDB databases holding cached CryptoKeys; deleted entirely. */
  keyCacheDbNames?: string[];
}): Promise<void> => {
  store.raw.delTables();
  store.raw.delValues();
  // A MergeableStore records CRDT (HLC) metadata for every cell it has ever held, and
  // `delTables()` only tombstones rows — it does not drop that metadata. When the SAME
  // store object is reused across a wipe (the different-user switch path, unlike the
  // schema-mismatch/decrypt paths that build a fresh client), the residual metadata can be
  // re-materialized as empty default rows the next time a persister loads and merges into
  // the store. Reset the mergeable content outright so a wiped store carries no ghost rows
  // into the next user's session.
  store.raw.setMergeableContent(createMergeableStore().getMergeableContent());
  if (persister) {
    // Overwrite the snapshot with the emptied content (covers persisters whose
    // backing store is not named in databaseNames, e.g. native SQLite), then
    // drain the persister's action queue so no in-flight autosave can recreate
    // data after the databases below are deleted.
    // `overwrite` writes without merging: a merging save would refill the emptied
    // store from another tab's newer write before the database is deleted.
    const overwrite = (persister as SyncPersister).overwrite;
    if (overwrite) {
      await overwrite();
    } else {
      await persister.save();
    }
    await persister.schedule(async () => {});
    await persister.destroy();
  }
  const hasIndexedDb = typeof globalThis.indexedDB !== "undefined";
  for (const databaseName of [...databaseNames, ...keyCacheDbNames]) {
    clearMemoryPersisterData({databaseName});
    if (hasIndexedDb) {
      await deleteIdbDatabase({databaseName});
    }
  }
};
