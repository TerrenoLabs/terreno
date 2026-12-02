import {afterEach, beforeEach, describe, expect, it, spyOn} from "bun:test";

import {identityCodec} from "../crypto/identityCodec";
import type {idbGet, idbSet} from "../storage/idb";
import {createSyncStore, type SyncStore} from "../storage/store";
import {createEncryptedIndexedDbPersister} from "./encryptedIndexedDbPersister";

const DB = "t";

type Persister = ReturnType<typeof createEncryptedIndexedDbPersister>;
type StatsReader = {
  getLastSaveStats: () => {bytes: number; durationMs: number} | undefined;
};

interface Harness {
  persister: Persister;
  store: SyncStore;
}

const makeHarness = (options: {largeStoreWarnBytes?: number} = {}): Harness => {
  const shared = new Map<string, unknown>();
  const store = createSyncStore({collections: ["todos"]});
  store.setLastUserId({userId: "u1"});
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
    databaseName: DB,
    getOwnerUserId: (): string | undefined => store.getLastUserId(),
    idbGetImpl,
    idbSetImpl,
    saveDebounceMs: 0,
    store: store.raw,
    ...options,
  } as Parameters<typeof createEncryptedIndexedDbPersister>[0]);
  return {persister, store};
};

/** Adds a row of about `size` bytes of JSON so the serialized store is predictably large. */
const addTodo = (store: SyncStore, id: string, size: number): void => {
  store.raw.setRow("todos", id, {
    awaitingServerDelta: false,
    data: JSON.stringify({title: "x".repeat(size)}),
    deleted: false,
    deletedAt: "",
    pendingMutationId: "",
    seq: 0,
    stream: "",
  });
};

const statsOf = (persister: Persister): ReturnType<StatsReader["getLastSaveStats"]> =>
  (persister as unknown as StatsReader).getLastSaveStats();

describe("store size stats and warning", () => {
  let warn: ReturnType<typeof spyOn>;
  beforeEach(() => {
    warn = spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    warn.mockRestore();
  });

  it("getLastSaveStats is undefined before any save", () => {
    const {persister} = makeHarness({largeStoreWarnBytes: 100});
    expect(typeof (persister as unknown as StatsReader).getLastSaveStats).toBe("function");
    expect(statsOf(persister)).toBeUndefined();
  });

  it("a save records bytes and durationMs", async () => {
    const {persister, store} = makeHarness({largeStoreWarnBytes: 100});
    addTodo(store, "a", 1000);
    await persister.save();
    const stats = statsOf(persister);
    expect(stats).toBeDefined();
    expect(stats?.bytes).toBeGreaterThan(100);
    expect(typeof stats?.durationMs).toBe("number");
    expect(stats?.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("the first write over largeStoreWarnBytes warns once, naming the size and the remedies", async () => {
    const {persister, store} = makeHarness({largeStoreWarnBytes: 100});
    addTodo(store, "a", 1000);
    await persister.save();
    expect(warn).toHaveBeenCalledTimes(1);
    const text = String(warn.mock.calls[0]?.[0]);
    expect(text).toContain("queryCollections");
    expect(text).toContain("useWindowQuery");
    expect(text).toContain("saveDebounceMs");
    expect(text).toMatch(/\d/);
    expect(text.toLowerCase()).toContain("whole store");
  });

  it("further large saves do not warn again", async () => {
    const {persister, store} = makeHarness({largeStoreWarnBytes: 100});
    addTodo(store, "a", 1000);
    await persister.save();
    addTodo(store, "b", 1000);
    await persister.save();
    addTodo(store, "c", 1000);
    await persister.save();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("largeStoreWarnBytes: 0 disables the warning but still records stats", async () => {
    const {persister, store} = makeHarness({largeStoreWarnBytes: 0});
    addTodo(store, "a", 1000);
    await persister.save();
    expect(warn).toHaveBeenCalledTimes(0);
    expect(statsOf(persister)?.bytes).toBeGreaterThan(0);
  });

  it("the default threshold (5 MiB) does not warn for a ~1 KB store", async () => {
    const {persister, store} = makeHarness();
    addTodo(store, "a", 1000);
    await persister.save();
    expect(warn).toHaveBeenCalledTimes(0);
    expect(statsOf(persister)?.bytes).toBeGreaterThan(0);
  });

  it("a store under the threshold stays quiet, then warns once when it grows past it", async () => {
    const {persister, store} = makeHarness({largeStoreWarnBytes: 3000});
    addTodo(store, "a", 100);
    await persister.save();
    expect(warn).toHaveBeenCalledTimes(0);
    addTodo(store, "b", 5000);
    await persister.save();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
