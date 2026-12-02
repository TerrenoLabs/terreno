import {afterEach, beforeEach, describe, expect, it, jest} from "bun:test";

import {identityCodec} from "../crypto/identityCodec";
import type {idbGet, idbSet} from "../storage/idb";
import {createSyncStore, type SyncStore} from "../storage/store";
import {createEncryptedIndexedDbPersister} from "./encryptedIndexedDbPersister";

const DB = "t";
const CONTENT_KEY = `${DB}/content`;
const DEBOUNCE_MS = 500;

type Listener = () => void;

interface FakeTarget {
  addEventListener: (name: string, listener: Listener) => void;
  removeEventListener: (name: string, listener: Listener) => void;
  visibilityState: () => string;
  dispatch: (name: string) => void;
  added: string[];
  removed: string[];
  state: {value: string};
}

const makeTarget = (): FakeTarget => {
  const listeners = new Map<string, Set<Listener>>();
  const added: string[] = [];
  const removed: string[] = [];
  const state = {value: "visible"};
  return {
    addEventListener: (name, listener): void => {
      added.push(name);
      const set = listeners.get(name) ?? new Set<Listener>();
      set.add(listener);
      listeners.set(name, set);
    },
    added,
    dispatch: (name): void => {
      for (const listener of [...(listeners.get(name) ?? [])]) {
        listener();
      }
    },
    removed,
    removeEventListener: (name, listener): void => {
      removed.push(name);
      listeners.get(name)?.delete(listener);
    },
    state,
    visibilityState: (): string => state.value,
  };
};

interface Harness {
  persister: ReturnType<typeof createEncryptedIndexedDbPersister>;
  store: SyncStore;
  shared: Map<string, unknown>;
  setManyCalls: {count: number};
  failNext: {value: boolean};
  /** Resolves on the next call to the storage write (before it can fail). */
  nextWrite: () => Promise<void>;
  failures: unknown[];
}

const makeHarness = (
  options: {lifecycleTarget?: FakeTarget; omitTarget?: boolean} = {}
): Harness => {
  const shared = new Map<string, unknown>();
  const store = createSyncStore({collections: ["todos"]});
  store.setLastUserId({userId: "u1"});
  const setManyCalls = {count: 0};
  const failNext = {value: false};
  const failures: unknown[] = [];
  let wake: (() => void) | undefined;
  let written = new Promise<void>((resolve) => {
    wake = resolve;
  });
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
  const idbSetManyImpl = async ({
    databaseName,
    entries,
  }: {
    databaseName: string;
    entries: Array<{key: string; value: unknown}>;
  }): Promise<void> => {
    setManyCalls.count += 1;
    wake?.();
    written = new Promise<void>((resolve) => {
      wake = resolve;
    });
    if (failNext.value) {
      failNext.value = false;
      throw new Error("quota exceeded");
    }
    for (const {key, value} of entries) {
      shared.set(`${databaseName}/${key}`, value);
    }
  };
  const persister = createEncryptedIndexedDbPersister({
    codec: identityCodec,
    databaseName: DB,
    getOwnerUserId: (): string | undefined => store.getLastUserId(),
    idbGetImpl,
    idbSetImpl,
    idbSetManyImpl,
    onSaveFailure: (error: unknown): void => {
      failures.push(error);
    },
    saveDebounceMs: DEBOUNCE_MS,
    store: store.raw,
    ...(options.lifecycleTarget && !options.omitTarget
      ? {lifecycleTarget: options.lifecycleTarget}
      : {}),
  } as Parameters<typeof createEncryptedIndexedDbPersister>[0]);
  return {
    failNext,
    failures,
    nextWrite: (): Promise<void> => written,
    persister,
    setManyCalls,
    shared,
    store,
  };
};

const addTodo = (store: SyncStore, id: string): void => {
  store.raw.setRow("todos", id, {
    awaitingServerDelta: false,
    data: JSON.stringify({title: id}),
    deleted: false,
    deletedAt: "",
    pendingMutationId: "",
    seq: 0,
    stream: "",
  });
};

/** Starts a debounced save without awaiting it; a rejection is swallowed here. */
const startSave = (harness: Harness): Promise<void> => {
  addTodo(harness.store, "t1");
  return Promise.resolve(harness.persister.save()).then(
    () => undefined,
    () => undefined
  );
};

describe("flush when the page is hidden", () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it("a hidden visibilitychange writes the pending row before the debounce elapses", async () => {
    const target = makeTarget();
    const harness = makeHarness({lifecycleTarget: target});
    // Registration first, so a missing listener fails here and does not wait on a write.
    expect(target.added).toContain("visibilitychange");
    const written = harness.nextWrite();
    const saving = startSave(harness);
    jest.advanceTimersByTime(10);
    target.state.value = "hidden";
    target.dispatch("visibilitychange");
    await written;
    expect(harness.setManyCalls.count).toBe(1);
    expect(harness.shared.has(CONTENT_KEY)).toBe(true);
    await saving;
  });

  it("a visible visibilitychange does not write", async () => {
    const target = makeTarget();
    const harness = makeHarness({lifecycleTarget: target});
    const saving = startSave(harness);
    jest.advanceTimersByTime(10);
    target.state.value = "visible";
    target.dispatch("visibilitychange");
    // Drain as many microtasks as a hidden flush needs to reach the write
    // (Roast: two were too few to catch a handler that ignores the state).
    for (let i = 0; i < 10; i++) {
      await Promise.resolve();
    }
    expect(target.added).toContain("visibilitychange");
    expect(harness.setManyCalls.count).toBe(0);
    jest.advanceTimersByTime(DEBOUNCE_MS);
    await saving;
  });

  it("pagehide writes the pending row", async () => {
    const target = makeTarget();
    const harness = makeHarness({lifecycleTarget: target});
    expect(target.added).toContain("pagehide");
    const saving = startSave(harness);
    jest.advanceTimersByTime(10);
    target.dispatch("pagehide");
    for (let i = 0; i < 10; i++) {
      await Promise.resolve();
    }
    expect(target.added).toContain("pagehide");
    expect(harness.setManyCalls.count).toBe(1);
    expect(harness.shared.has(CONTENT_KEY)).toBe(true);
    await saving;
  });

  it("an event with no pending change causes no write", async () => {
    const target = makeTarget();
    const harness = makeHarness({lifecycleTarget: target});
    target.state.value = "hidden";
    target.dispatch("visibilitychange");
    target.dispatch("pagehide");
    for (let i = 0; i < 10; i++) {
      await Promise.resolve();
    }
    expect(harness.setManyCalls.count).toBe(0);
    // Both events must be wired for "0 writes" to mean something.
    expect(target.added.sort()).toEqual(["pagehide", "visibilitychange"]);
  });

  it("after destroy() neither event writes and both listeners are removed", async () => {
    const target = makeTarget();
    const harness = makeHarness({lifecycleTarget: target});
    expect(target.added.sort()).toEqual(["pagehide", "visibilitychange"]);
    harness.persister.destroy();
    addTodo(harness.store, "t1");
    target.state.value = "hidden";
    target.dispatch("visibilitychange");
    target.dispatch("pagehide");
    for (let i = 0; i < 10; i++) {
      await Promise.resolve();
    }
    expect(harness.setManyCalls.count).toBe(0);
    expect(target.removed.sort()).toEqual(["pagehide", "visibilitychange"]);
  });

  it("creating a persister with no lifecycleTarget and no document does not throw", () => {
    expect(typeof (globalThis as {document?: unknown}).document).toBe("undefined");
    expect(() => makeHarness()).not.toThrow();
  });

  it("a failing hidden flush reports once to onSaveFailure and leaves no unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const target = makeTarget();
      const harness = makeHarness({lifecycleTarget: target});
      expect(target.added).toContain("visibilitychange");
      harness.failNext.value = true;
      const saving = startSave(harness);
      jest.advanceTimersByTime(10);
      target.state.value = "hidden";
      target.dispatch("visibilitychange");
      await saving;
      for (let i = 0; i < 10; i++) {
        await Promise.resolve();
      }
      expect(target.added).toContain("visibilitychange");
      expect(harness.setManyCalls.count).toBe(1);
      expect(harness.failures).toHaveLength(1);
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("an injected lifecycleTarget receives both events even when document exists", () => {
    const g = globalThis as unknown as Record<string, unknown>;
    const saved = {addEventListener: g.addEventListener, document: g.document};
    const globalAdded: string[] = [];
    try {
      g.document = {
        addEventListener: (name: string): void => {
          globalAdded.push(name);
        },
        removeEventListener: (): void => {},
        visibilityState: "visible",
      };
      g.addEventListener = (name: string): void => {
        globalAdded.push(name);
      };
      const target = makeTarget();
      makeHarness({lifecycleTarget: target});
      expect(target.added).toEqual(["visibilitychange", "pagehide"]);
      expect(globalAdded).toEqual([]);
    } finally {
      g.addEventListener = saved.addEventListener;
      if (saved.document === undefined) {
        delete g.document;
      } else {
        g.document = saved.document;
      }
    }
  });

  it("without lifecycleTarget, visibilitychange goes to document and pagehide to globalThis", () => {
    const g = globalThis as unknown as Record<string, unknown>;
    const saved = {
      addEventListener: g.addEventListener,
      document: g.document,
      removeEventListener: g.removeEventListener,
    };
    const docAdded: string[] = [];
    const winAdded: string[] = [];
    const docRemoved: string[] = [];
    const winRemoved: string[] = [];
    try {
      g.document = {
        addEventListener: (name: string): void => {
          docAdded.push(name);
        },
        removeEventListener: (name: string): void => {
          docRemoved.push(name);
        },
        visibilityState: "visible",
      };
      g.addEventListener = (name: string): void => {
        winAdded.push(name);
      };
      g.removeEventListener = (name: string): void => {
        winRemoved.push(name);
      };
      const harness = makeHarness();
      expect(docAdded).toEqual(["visibilitychange"]);
      expect(winAdded).toEqual(["pagehide"]);
      harness.persister.destroy();
      expect(docRemoved).toEqual(["visibilitychange"]);
      expect(winRemoved).toEqual(["pagehide"]);
    } finally {
      g.addEventListener = saved.addEventListener;
      g.removeEventListener = saved.removeEventListener;
      if (saved.document === undefined) {
        delete g.document;
      } else {
        g.document = saved.document;
      }
    }
  });
});
