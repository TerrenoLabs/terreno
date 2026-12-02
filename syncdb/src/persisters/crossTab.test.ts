import {describe, expect, it, test} from "bun:test";

import {identityCodec} from "../crypto/identityCodec";
import type {idbGet, idbSet} from "../storage/idb";
import {createSyncStore, type SyncStore} from "../storage/store";
import {OUTBOX_TABLE} from "../storage/types";
import {createEncryptedIndexedDbPersister} from "./encryptedIndexedDbPersister";

/**
 * Two tabs of one browser share one IndexedDB record but each hold their own
 * in-memory store. The shared Map stands in for that record.
 */
const makeTab = (
  shared: Map<string, unknown>
): {persister: ReturnType<typeof createEncryptedIndexedDbPersister>; store: SyncStore} => {
  const store = createSyncStore({collections: ["todos"]});
  const idbGetImpl = (async ({databaseName, key}: {databaseName: string; key: string}) =>
    shared.get(`${databaseName}/${key}`)) as typeof idbGet;
  const idbSetImpl = (async ({
    databaseName,
    key,
    value,
  }: {
    databaseName: string;
    key: string;
    value: unknown;
  }) => {
    shared.set(`${databaseName}/${key}`, value);
  }) as typeof idbSet;
  const persister = createEncryptedIndexedDbPersister({
    codec: identityCodec,
    databaseName: "t",
    idbGetImpl,
    idbSetImpl,
    saveDebounceMs: 0,
    store: store.raw,
  });
  return {persister, store};
};

const queueOutboxRow = (store: SyncStore): void => {
  store.raw.setRow(OUTBOX_TABLE, "m1", {
    args: JSON.stringify({title: "Tab one offline"}),
    attemptCount: 0,
    baseVersion: 0,
    collection: "todos",
    createdAt: "2026-01-01T00:00:00.000Z",
    enqueueOrder: 1,
    entityId: "t1",
    errorNackCount: 0,
    maxAttempts: 5,
    mutationMode: "",
    operation: "create",
    status: "queued",
    userId: "u1",
  });
};

describe("cross-tab persistence", () => {
  it("control: a row saved by a single tab loads into a fresh store", async () => {
    const shared = new Map<string, unknown>();
    const a = makeTab(shared);
    await a.persister.load();
    queueOutboxRow(a.store);
    await a.persister.save();

    const c = makeTab(shared);
    await c.persister.load();
    expect(c.store.raw.getCell(OUTBOX_TABLE, "m1", "status")).toBe("queued");
  });

  // Plan docs/plans/2026-11-13-syncdb-cross-tab-safety.md (T1): expected failure
  // until T2 merges before writing. Tab B's save overwrites A's record with B's
  // memory only. T2 removes this marker.
  test.failing("a second tab's save keeps the first tab's queued outbox row", async () => {
    const shared = new Map<string, unknown>();
    const a = makeTab(shared);
    const b = makeTab(shared);
    await a.persister.load();
    await b.persister.load();

    queueOutboxRow(a.store);
    await a.persister.save();

    b.store.raw.setRow("todos", "t2", {
      awaitingServerDelta: false,
      data: JSON.stringify({title: "Tab two offline"}),
      deleted: false,
      deletedAt: "",
      pendingMutationId: "",
      seq: 0,
      stream: "",
    });
    await b.persister.save();

    const c = makeTab(shared);
    await c.persister.load();
    expect(c.store.raw.getCell(OUTBOX_TABLE, "m1", "status")).toBe("queued");
    expect(c.store.raw.hasRow("todos", "t2")).toBe(true);
  });
});
