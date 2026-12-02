import {describe, expect, it} from "bun:test";

import {identityCodec} from "../crypto/identityCodec";
import type {PayloadCodec} from "../crypto/types";
import type {idbGet, idbSet} from "../storage/idb";
import {SYNC_SCHEMA_VERSION} from "../storage/schema";
import {createSyncStore, type SyncStore} from "../storage/store";
import {OUTBOX_TABLE} from "../storage/types";
import {wipeLocalData} from "../storage/wipe";
import {createEncryptedIndexedDbPersister} from "./encryptedIndexedDbPersister";

const DB = "t";
const CONTENT_KEY = `${DB}/content`;
const TOKEN_KEY = `${DB}/writeToken`;

interface FakeLocks {
  names: string[];
  request: (name: string, fn: () => Promise<void>) => Promise<void>;
}

/** A lock manager that records requested names and serializes the callbacks. */
const makeFakeLocks = (): FakeLocks => {
  const names: string[] = [];
  let chain: Promise<unknown> = Promise.resolve();
  return {
    names,
    request: (name: string, fn: () => Promise<void>): Promise<void> => {
      names.push(name);
      const run = chain.then(() => fn());
      chain = run.catch(() => {});
      return run;
    },
  };
};

interface TabOptions {
  codec?: PayloadCodec;
  /** undefined: the store's own last user (as the factory passes). null: option not passed. */
  getOwnerUserId?: (() => string | undefined) | null;
  locks?: FakeLocks;
  onDecryptFailure?: () => void;
  onMerged?: () => void;
  onSaveFailure?: (error: unknown) => void;
  saveDebounceMs?: number;
  /** undefined: "u1". null: the store records no user. */
  userId?: string | null;
}

interface Tab {
  persister: ReturnType<typeof createEncryptedIndexedDbPersister>;
  store: SyncStore;
  reads: Record<string, number>;
  writes: Record<string, number>;
  failNextSetMany: {value: boolean};
  resetCounts: () => void;
}

/**
 * Two tabs of one browser share one IndexedDB record but each hold their own
 * in-memory store. The shared Map stands in for that record.
 *
 * Each tab records its user on its store and passes `getOwnerUserId` (the
 * persister never merges without it), so the disk content carries the owner.
 */
const makeTab = (shared: Map<string, unknown>, options: TabOptions = {}): Tab => {
  const store = createSyncStore({collections: ["todos"]});
  const userId = options.userId === undefined ? "u1" : options.userId;
  if (userId !== null) {
    store.setLastUserId({userId});
  }
  const reads: Record<string, number> = {};
  const writes: Record<string, number> = {};
  const failNextSetMany = {value: false};
  const idbGetImpl = (async ({databaseName, key}: {databaseName: string; key: string}) => {
    reads[key] = (reads[key] ?? 0) + 1;
    return shared.get(`${databaseName}/${key}`);
  }) as typeof idbGet;
  const idbSetImpl = (async ({
    databaseName,
    key,
    value,
  }: {
    databaseName: string;
    key: string;
    value: unknown;
  }) => {
    writes[key] = (writes[key] ?? 0) + 1;
    shared.set(`${databaseName}/${key}`, value);
  }) as typeof idbSet;
  const idbSetManyImpl = async ({
    databaseName,
    entries,
  }: {
    databaseName: string;
    entries: Array<{key: string; value: unknown}>;
  }): Promise<void> => {
    if (failNextSetMany.value) {
      failNextSetMany.value = false;
      throw new Error("quota exceeded");
    }
    for (const {key, value} of entries) {
      writes[key] = (writes[key] ?? 0) + 1;
      shared.set(`${databaseName}/${key}`, value);
    }
  };
  const ownerOption =
    options.getOwnerUserId === null
      ? {}
      : {
          getOwnerUserId:
            options.getOwnerUserId ?? ((): string | undefined => store.getLastUserId()),
        };
  const persister = createEncryptedIndexedDbPersister({
    codec: options.codec ?? identityCodec,
    databaseName: DB,
    idbGetImpl,
    idbSetImpl,
    idbSetManyImpl,
    locks: options.locks,
    onDecryptFailure: options.onDecryptFailure,
    onMerged: options.onMerged,
    onSaveFailure: options.onSaveFailure,
    saveDebounceMs: options.saveDebounceMs ?? 0,
    store: store.raw,
    ...ownerOption,
  });
  return {
    failNextSetMany,
    persister,
    reads,
    resetCounts: (): void => {
      for (const record of [reads, writes]) {
        for (const key of Object.keys(record)) {
          delete record[key];
        }
      }
    },
    store,
    writes,
  };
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

const addTodo = (store: SyncStore, id: string, title: string): void => {
  store.raw.setRow("todos", id, {
    awaitingServerDelta: false,
    data: JSON.stringify({title}),
    deleted: false,
    deletedAt: "",
    pendingMutationId: "",
    seq: 0,
    stream: "",
  });
};

/** Yields to the event loop until the wall clock has advanced by `ms` (lets the HLC move on). */
const untilClockPasses = async (ms: number): Promise<void> => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
};

const tick = (): Promise<void> => untilClockPasses(5);

const loadFresh = async (shared: Map<string, unknown>): Promise<Tab> => {
  const tab = makeTab(shared);
  await tab.persister.load();
  return tab;
};

/** A codec whose payloads only decode under the same key id. */
const makeKeyedCodec = (keyId: string): PayloadCodec => ({
  decode: async (payload: Uint8Array): Promise<string> => {
    const text = new TextDecoder().decode(payload);
    if (!text.startsWith(`${keyId}:`)) {
      throw new Error("wrong key");
    }
    return text.slice(keyId.length + 1);
  },
  encode: async (plaintext: string): Promise<Uint8Array> =>
    new TextEncoder().encode(`${keyId}:${plaintext}`),
});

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

  // Plan docs/plans/2026-11-13-syncdb-cross-tab-safety.md (T2): the persister
  // merges only with `getOwnerUserId`, and the owner is the `lastUserId` stored
  // in the content, so makeTab now passes both. Scenario unchanged from T1.
  it("a second tab's save keeps the first tab's queued outbox row", async () => {
    const shared = new Map<string, unknown>();
    const a = makeTab(shared);
    const b = makeTab(shared);
    await a.persister.load();
    await b.persister.load();

    queueOutboxRow(a.store);
    await a.persister.save();
    const tokenAfterA = shared.get(TOKEN_KEY);

    addTodo(b.store, "t2", "Tab two offline");
    await b.persister.save();

    const c = makeTab(shared);
    await c.persister.load();
    expect(c.store.raw.getCell(OUTBOX_TABLE, "m1", "status")).toBe("queued");
    expect(c.store.raw.hasRow("todos", "t2")).toBe(true);
    expect(typeof tokenAfterA).toBe("string");
    expect((tokenAfterA as string).length).toBeGreaterThan(0);
    const tokenAfterB = shared.get(TOKEN_KEY);
    expect(typeof tokenAfterB).toBe("string");
    expect((tokenAfterB as string).length).toBeGreaterThan(0);
    expect(tokenAfterB).not.toBe(tokenAfterA);
  });

  it("the later edit of the same cell wins, not the later save", async () => {
    const shared = new Map<string, unknown>();
    const a = await loadFresh(shared);
    const b = await loadFresh(shared);
    a.store.raw.setCell("todos", "t1", "data", "A");
    await tick();
    b.store.raw.setCell("todos", "t1", "data", "B");
    await b.persister.save();
    await a.persister.save();

    const c = await loadFresh(shared);
    expect(c.store.raw.getCell("todos", "t1", "data")).toBe("B");
  });

  it("a row deleted in one tab stays deleted after another tab that still held it saves", async () => {
    const shared = new Map<string, unknown>();
    const a = await loadFresh(shared);
    queueOutboxRow(a.store);
    await a.persister.save();
    const b = await loadFresh(shared);
    expect(b.store.raw.hasRow(OUTBOX_TABLE, "m1")).toBe(true);

    await tick();
    a.store.raw.delRow(OUTBOX_TABLE, "m1");
    await a.persister.save();
    addTodo(b.store, "t2", "unrelated edit");
    await b.persister.save();

    const c = await loadFresh(shared);
    expect(c.store.raw.hasRow(OUTBOX_TABLE, "m1")).toBe(false);
    expect(c.store.raw.getRowIds(OUTBOX_TABLE)).not.toContain("m1");
    expect(c.store.raw.hasRow("todos", "t2")).toBe(true);
  });

  it("two tabs saving together through a serializing lock keep both tabs' rows", async () => {
    const shared = new Map<string, unknown>();
    const locks = makeFakeLocks();
    const a = makeTab(shared, {locks});
    const b = makeTab(shared, {locks});
    await a.persister.load();
    await b.persister.load();
    queueOutboxRow(a.store);
    addTodo(b.store, "t2", "Tab two offline");

    await Promise.all([a.persister.save(), b.persister.save()]);

    const c = await loadFresh(shared);
    expect(c.store.raw.getCell(OUTBOX_TABLE, "m1", "status")).toBe("queued");
    expect(c.store.raw.hasRow("todos", "t2")).toBe(true);
  });

  describe("write token", () => {
    it("a single tab never reads the content record after the initial load", async () => {
      const shared = new Map<string, unknown>();
      const a = await loadFresh(shared);
      a.resetCounts();
      const tokens = new Set<unknown>();
      for (const id of ["t1", "t2", "t3"]) {
        addTodo(a.store, id, id);
        await a.persister.save();
        tokens.add(shared.get(TOKEN_KEY));
      }
      expect(a.reads.content ?? 0).toBe(0);
      // Each write replaces the token with a fresh random id.
      expect(tokens.size).toBe(3);
      for (const token of tokens) {
        expect(typeof token).toBe("string");
      }
    });

    it("legacy data without a token: load works, the first save writes a token, no merge read", async () => {
      const shared = new Map<string, unknown>();
      const seed = await loadFresh(shared);
      queueOutboxRow(seed.store);
      await seed.persister.save();
      shared.delete(TOKEN_KEY);

      const a = await loadFresh(shared);
      expect(a.store.raw.getCell(OUTBOX_TABLE, "m1", "status")).toBe("queued");
      a.resetCounts();
      addTodo(a.store, "t2", "after legacy load");
      await a.persister.save();

      expect(typeof shared.get(TOKEN_KEY)).toBe("string");
      expect(a.reads.content ?? 0).toBe(0);
    });

    it("load remembers the token it read, so the next save does not merge", async () => {
      const shared = new Map<string, unknown>();
      const a = await loadFresh(shared);
      addTodo(a.store, "t1", "from A");
      await a.persister.save();
      const tokenAfterA = shared.get(TOKEN_KEY);

      const b = await loadFresh(shared);
      b.resetCounts();
      addTodo(b.store, "t2", "from B");
      await b.persister.save();

      expect(b.reads.content ?? 0).toBe(0);
      expect(typeof shared.get(TOKEN_KEY)).toBe("string");
      expect(shared.get(TOKEN_KEY)).not.toBe(tokenAfterA);
    });

    it("a recreated database (different token) is read before writing", async () => {
      const shared = new Map<string, unknown>();
      const a = await loadFresh(shared);
      addTodo(a.store, "t1", "from A");
      await a.persister.save();
      const t1 = shared.get(TOKEN_KEY);

      shared.clear();
      const b = await loadFresh(shared);
      addTodo(b.store, "t2", "from B");
      await b.persister.save();
      const t2 = shared.get(TOKEN_KEY);
      expect(typeof t2).toBe("string");
      expect(t2).not.toBe(t1);

      a.resetCounts();
      addTodo(a.store, "t3", "from A again");
      await a.persister.save();

      expect(a.reads.content).toBe(1);
      const c = await loadFresh(shared);
      expect(c.store.raw.hasRow("todos", "t2")).toBe(true);
    });
  });

  describe("owner guard", () => {
    it("never merges when getOwnerUserId is not passed", async () => {
      const shared = new Map<string, unknown>();
      const b = makeTab(shared, {getOwnerUserId: null});
      await b.persister.load();
      const a = await loadFresh(shared);
      queueOutboxRow(a.store);
      await a.persister.save();
      const tokenAfterA = shared.get(TOKEN_KEY);

      b.resetCounts();
      addTodo(b.store, "t2", "B");
      await b.persister.save();

      expect(b.reads.content ?? 0).toBe(0);
      expect(b.store.raw.hasRow(OUTBOX_TABLE, "m1")).toBe(false);
      expect(typeof shared.get(TOKEN_KEY)).toBe("string");
      expect(shared.get(TOKEN_KEY)).not.toBe(tokenAfterA);
    });

    it("different user on disk: the save does not merge and overwrites as today", async () => {
      const shared = new Map<string, unknown>();
      const b = makeTab(shared, {userId: "u2"});
      await b.persister.load();
      const a = await loadFresh(shared);
      queueOutboxRow(a.store);
      addTodo(a.store, "t1", "u1 data");
      await a.persister.save();

      addTodo(b.store, "t9", "u2 data");
      await b.persister.save();

      expect(b.store.raw.hasRow(OUTBOX_TABLE, "m1")).toBe(false);
      expect(b.store.raw.hasRow("todos", "t1")).toBe(false);
      const c = await loadFresh(shared);
      expect(c.store.getLastUserId()).toBe("u2");
      expect(c.store.raw.hasRow(OUTBOX_TABLE, "m1")).toBe(false);
    });

    it("memory has no user (just wiped), disk has one: the save does not merge", async () => {
      const shared = new Map<string, unknown>();
      const b = makeTab(shared, {userId: null});
      await b.persister.load();
      const a = await loadFresh(shared);
      queueOutboxRow(a.store);
      addTodo(a.store, "t1", "u1 data");
      await a.persister.save();

      await b.persister.save();

      expect(b.store.raw.getRowIds(OUTBOX_TABLE)).toEqual([]);
      expect(b.store.raw.getRowIds("todos")).toEqual([]);
    });

    it("both sides without a user: the save merges", async () => {
      const shared = new Map<string, unknown>();
      const a = makeTab(shared, {userId: null});
      const b = makeTab(shared, {userId: null});
      await a.persister.load();
      await b.persister.load();
      queueOutboxRow(a.store);
      await a.persister.save();
      addTodo(b.store, "t2", "B");
      await b.persister.save();

      const c = await loadFresh(shared);
      expect(c.store.raw.getCell(OUTBOX_TABLE, "m1", "status")).toBe("queued");
      expect(c.store.raw.hasRow("todos", "t2")).toBe(true);
    });

    it("different schemaVersion on disk, same user: the save does not merge", async () => {
      const shared = new Map<string, unknown>();
      const b = await loadFresh(shared);
      const a = await loadFresh(shared);
      a.store.raw.setValue("schemaVersion", SYNC_SCHEMA_VERSION + 1);
      queueOutboxRow(a.store);
      addTodo(a.store, "t1", "newer build");
      await a.persister.save();

      addTodo(b.store, "t9", "B");
      await b.persister.save();

      expect(b.store.raw.hasRow(OUTBOX_TABLE, "m1")).toBe(false);
      expect(b.store.raw.hasRow("todos", "t1")).toBe(false);
    });

    it("disk encrypted with a different key: no merge, no throw, onDecryptFailure not called", async () => {
      const shared = new Map<string, unknown>();
      let decryptFailures = 0;
      const a = makeTab(shared, {codec: makeKeyedCodec("k1")});
      const b = makeTab(shared, {
        codec: makeKeyedCodec("k2"),
        onDecryptFailure: (): void => {
          decryptFailures += 1;
        },
      });
      await a.persister.load();
      await b.persister.load();
      queueOutboxRow(a.store);
      await a.persister.save();
      const tokenAfterA = shared.get(TOKEN_KEY);

      addTodo(b.store, "t2", "B");
      await b.persister.save();

      expect(decryptFailures).toBe(0);
      expect(b.store.raw.hasRow(OUTBOX_TABLE, "m1")).toBe(false);
      expect(typeof shared.get(TOKEN_KEY)).toBe("string");
      expect(shared.get(TOKEN_KEY)).not.toBe(tokenAfterA);
      const c = makeTab(shared, {codec: makeKeyedCodec("k2")});
      await c.persister.load();
      expect(c.store.raw.hasRow("todos", "t2")).toBe(true);
    });
  });

  describe("onMerged", () => {
    it("is called once for a save that merged a new row and not for saves with nothing to merge", async () => {
      const shared = new Map<string, unknown>();
      let aMerged = 0;
      let bMerged = 0;
      const a = makeTab(shared, {
        onMerged: (): void => {
          aMerged += 1;
        },
      });
      const b = makeTab(shared, {
        onMerged: (): void => {
          bMerged += 1;
        },
      });
      await a.persister.load();
      await b.persister.load();
      queueOutboxRow(a.store);
      await a.persister.save();
      expect(aMerged).toBe(0);

      addTodo(b.store, "t2", "B");
      await b.persister.save();
      expect(bMerged).toBe(1);

      addTodo(b.store, "t3", "B again");
      await b.persister.save();
      expect(bMerged).toBe(1);
      expect(aMerged).toBe(0);
    });

    it("is not called when another tab wrote but the merge was skipped (other user)", async () => {
      const shared = new Map<string, unknown>();
      let merged = 0;
      const a = makeTab(shared, {userId: "u2"});
      const b = makeTab(shared, {
        onMerged: (): void => {
          merged += 1;
        },
      });
      await a.persister.load();
      await b.persister.load();
      queueOutboxRow(a.store);
      await a.persister.save();

      addTodo(b.store, "t2", "B");
      await b.persister.save();

      expect(merged).toBe(0);
    });
  });

  describe("locking", () => {
    it("each save calls the lock manager once with the database lock name", async () => {
      const shared = new Map<string, unknown>();
      const locks = makeFakeLocks();
      const a = makeTab(shared, {locks});
      await a.persister.load();
      locks.names.length = 0;
      addTodo(a.store, "t1", "A");
      await a.persister.save();

      expect(locks.names).toEqual(["terreno-syncdb:t"]);
    });

    it("uses navigator.locks when no override is passed", async () => {
      const shared = new Map<string, unknown>();
      const locks = makeFakeLocks();
      const descriptor = Object.getOwnPropertyDescriptor(globalThis.navigator, "locks");
      Object.defineProperty(globalThis.navigator, "locks", {
        configurable: true,
        value: {
          request: (name: string, ...rest: unknown[]) =>
            locks.request(name, rest[rest.length - 1] as () => Promise<void>),
        },
      });
      try {
        const a = makeTab(shared);
        await a.persister.load();
        locks.names.length = 0;
        addTodo(a.store, "t1", "A");
        await a.persister.save();
        expect(locks.names).toEqual(["terreno-syncdb:t"]);
      } finally {
        if (descriptor) {
          Object.defineProperty(globalThis.navigator, "locks", descriptor);
        } else {
          Reflect.deleteProperty(globalThis.navigator, "locks");
        }
      }
    });

    it("saves still complete with no lock manager at all", async () => {
      const shared = new Map<string, unknown>();
      const a = makeTab(shared);
      await a.persister.load();
      addTodo(a.store, "t1", "A");
      await a.persister.save();

      expect(shared.has(CONTENT_KEY)).toBe(true);
      expect(typeof shared.get(TOKEN_KEY)).toBe("string");
    });
  });

  describe("write failure and writes", () => {
    it("a rejected atomic write calls onSaveFailure once, keeps the token, and a retry succeeds", async () => {
      const shared = new Map<string, unknown>();
      const failures: unknown[] = [];
      const a = makeTab(shared, {onSaveFailure: (error): void => void failures.push(error)});
      await a.persister.load();
      addTodo(a.store, "t1", "A");
      await a.persister.save();
      const tokenBefore = shared.get(TOKEN_KEY);

      a.failNextSetMany.value = true;
      addTodo(a.store, "t2", "A2");
      await a.persister.save().catch(() => {});
      expect(failures.length).toBe(1);
      expect(shared.get(TOKEN_KEY)).toBe(tokenBefore);

      a.resetCounts();
      await a.persister.save();
      // An unchanged remembered token means the retry sees no foreign write.
      expect(a.reads.content ?? 0).toBe(0);
      expect(shared.get(TOKEN_KEY)).not.toBe(tokenBefore);
      const c = await loadFresh(shared);
      expect(c.store.raw.hasRow("todos", "t2")).toBe(true);
    });

    it("with idbSetImpl and no idbSetManyImpl, a save writes content then writeToken", async () => {
      const calls: string[] = [];
      const store = createSyncStore({collections: ["todos"]});
      store.setLastUserId({userId: "u1"});
      const persister = createEncryptedIndexedDbPersister({
        codec: identityCodec,
        databaseName: DB,
        getOwnerUserId: () => store.getLastUserId(),
        idbGetImpl: (async () => undefined) as typeof idbGet,
        idbSetImpl: (async ({key}: {key: string}) => {
          calls.push(key);
        }) as typeof idbSet,
        saveDebounceMs: 0,
        store: store.raw,
      });
      addTodo(store, "t1", "A");
      await persister.save();

      expect(calls).toEqual(["content", "writeToken"]);
    });

    it("saveDebounceMs 0: two saves with no change between them write once", async () => {
      const shared = new Map<string, unknown>();
      const a = await loadFresh(shared);
      a.resetCounts();
      addTodo(a.store, "t1", "A");
      await a.persister.save();
      await a.persister.save();

      expect(a.writes.content).toBe(1);
    });

    it("destroy() during a pending debounced save writes nothing", async () => {
      const shared = new Map<string, unknown>();
      const a = makeTab(shared, {saveDebounceMs: 50});
      await a.persister.load();
      addTodo(a.store, "t1", "A");
      const pending = a.persister.save();
      await a.persister.destroy();
      await pending.catch(() => {});
      await untilClockPasses(120);

      expect(shared.has(CONTENT_KEY)).toBe(false);
      expect(shared.has(TOKEN_KEY)).toBe(false);
    });
  });

  describe("overwrite", () => {
    it("writes the in-memory content and a fresh token without reading or merging", async () => {
      const shared = new Map<string, unknown>();
      const a = await loadFresh(shared);
      const b = await loadFresh(shared);
      queueOutboxRow(b.store);
      await b.persister.save();
      const tokenAfterB = shared.get(TOKEN_KEY);

      a.resetCounts();
      addTodo(a.store, "t2", "A only");
      await a.persister.overwrite?.();

      expect(typeof a.persister.overwrite).toBe("function");
      expect(a.reads.content ?? 0).toBe(0);
      expect(a.store.raw.hasRow(OUTBOX_TABLE, "m1")).toBe(false);
      expect(typeof shared.get(TOKEN_KEY)).toBe("string");
      expect(shared.get(TOKEN_KEY)).not.toBe(tokenAfterB);
      const c = await loadFresh(shared);
      expect(c.store.raw.hasRow("todos", "t2")).toBe(true);
      expect(c.store.raw.hasRow(OUTBOX_TABLE, "m1")).toBe(false);
    });
  });

  // Added in Pick review: cases the brief implies (owner guard in both directions,
  // no save loop under autosave, wipes that neither hang nor merge).
  describe("review additions", () => {
    /** Resolves once the persister's action queue is idle twice in a row. */
    const settle = async (tab: Tab): Promise<void> => {
      for (let round = 0; round < 3; round += 1) {
        await tick();
        await tab.persister.schedule(async () => {});
      }
    };

    it("memory has a user, disk has none: the save does not merge", async () => {
      const shared = new Map<string, unknown>();
      const a = makeTab(shared, {userId: null});
      await a.persister.load();
      queueOutboxRow(a.store);
      await a.persister.save();

      const b = makeTab(shared);
      addTodo(b.store, "t2", "B");
      await b.persister.save();

      expect(b.store.raw.hasRow(OUTBOX_TABLE, "m1")).toBe(false);
    });

    for (const saveDebounceMs of [0, 20]) {
      it(`autosave after a merge writes once, not in a loop (saveDebounceMs ${saveDebounceMs})`, async () => {
        const shared = new Map<string, unknown>();
        const a = await loadFresh(shared);
        const b = makeTab(shared, {saveDebounceMs});
        await b.persister.load();
        await b.persister.startAutoSave();
        queueOutboxRow(a.store);
        await a.persister.save();

        b.resetCounts();
        addTodo(b.store, "t2", "B");
        await untilClockPasses(saveDebounceMs * 3);
        await settle(b);

        expect(b.writes.content).toBe(1);
        expect(b.store.raw.getCell(OUTBOX_TABLE, "m1", "status")).toBe("queued");
        await b.persister.destroy();
      });
    }

    it("wipeLocalData completes with autosave on and saveDebounceMs 0", async () => {
      const shared = new Map<string, unknown>();
      const a = await loadFresh(shared);
      await a.persister.startAutoSave();

      const outcome = await Promise.race([
        wipeLocalData({persister: a.persister, store: a.store}).then(() => "done"),
        untilClockPasses(2000).then(() => "hung"),
      ]);

      expect(outcome).toBe("done");
    });

    it("a wipe never merges, even a stored record with no user", async () => {
      const shared = new Map<string, unknown>();
      const legacy = makeTab(shared, {userId: null});
      await legacy.persister.load();
      queueOutboxRow(legacy.store);
      await legacy.persister.save();

      const b = makeTab(shared);
      await b.persister.startAutoSave();
      addTodo(b.store, "t2", "B");
      await settle(b);
      // Another tab writes the user-less record again after B's last save.
      addTodo(legacy.store, "t3", "legacy again");
      await legacy.persister.save();

      await Promise.race([
        wipeLocalData({persister: b.persister, store: b.store}),
        untilClockPasses(2000),
      ]);

      expect(b.store.raw.getRowIds(OUTBOX_TABLE)).toEqual([]);
      expect(b.store.raw.getRowIds("todos")).toEqual([]);
    });
  });
});
