import "fake-indexeddb/auto";

import {describe, expect, it} from "bun:test";

import {createLocalKeyProvider} from "../crypto/keyProviders";
import {createOutbox} from "../mutations/outbox";
import {createSyncStore, type SyncStore} from "../storage/store";
import {OUTBOX_TABLE} from "../storage/types";
import {createDefaultPersisterFactory} from "./defaultPersisterFactory.web";

// Plan docs/plans/2026-11-13-syncdb-cross-tab-safety.md (T2): the web factory reports a
// merge that changed the store through `config.onMerged`, after the order is reconciled.

const USER = "user-1";
const COUNTER = "outboxMaxEnqueueOrder";

let dbCounter = 0;

interface Tab {
  save: () => Promise<void>;
  store: SyncStore;
}

const makeTab = async ({
  databaseName,
  onMerged,
  hookOnMerged,
}: {
  databaseName: string;
  onMerged?: () => void;
  /** Passed as the call-time `hooks.onMerged` instead of factory config. */
  hookOnMerged?: () => void;
}): Promise<Tab> => {
  const store = createSyncStore({collections: ["todos"]});
  store.setLastUserId({userId: USER});
  const persister = createDefaultPersisterFactory({
    keyProvider: createLocalKeyProvider(),
    onMerged,
    saveDebounceMs: 0,
  })({
    databaseName,
    store: store.raw,
    ...(hookOnMerged ? {hooks: {onMerged: hookOnMerged}} : {}),
  });
  await persister.load();
  return {save: async () => void (await persister.save()), store};
};

const queueRows = (store: SyncStore): void => {
  const outbox = createOutbox({store});
  for (const mutationId of ["m1", "m2"]) {
    store.upsertEntity({
      collection: "todos",
      data: {title: mutationId},
      id: `e-${mutationId}`,
      pendingMutationId: mutationId,
    });
    outbox.enqueue({
      args: {},
      collection: "todos",
      entityId: `e-${mutationId}`,
      mutationId,
      operation: "create",
      userId: USER,
    });
  }
};

/** Let the clock move so the next write is newer than the last one. */
const tick = async (): Promise<void> => {
  const until = Date.now() + 5;
  while (Date.now() < until) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
};

describe("web persister factory onMerged", () => {
  it("calls config.onMerged once when a save merges another tab's write, after the order is reconciled", async () => {
    dbCounter += 1;
    const databaseName = `on-merged-${dbCounter}-${Date.now()}`;
    const counterSeenInHook: unknown[] = [];
    let calls = 0;
    const a = await makeTab({databaseName});
    let b: Tab | undefined;
    b = await makeTab({
      databaseName,
      onMerged: (): void => {
        calls += 1;
        counterSeenInHook.push(b?.store.raw.getValue(COUNTER));
      },
    });
    queueRows(a.store);
    await a.save();
    await tick();
    b.store.raw.setValue(COUNTER, 0);

    await b.save();

    expect(b.store.raw.hasRow(OUTBOX_TABLE, "m2")).toBe(true);
    expect(calls).toBe(1);
    expect(counterSeenInHook).toEqual([2]);
  });

  it("does not call config.onMerged when the save has nothing to merge", async () => {
    dbCounter += 1;
    const databaseName = `on-merged-${dbCounter}-${Date.now()}`;
    let calls = 0;
    const a = await makeTab({
      databaseName,
      onMerged: (): void => {
        calls += 1;
      },
    });
    queueRows(a.store);

    await a.save();
    await a.save();

    expect(calls).toBe(0);
  });

  it("does not call config.onMerged again on a second save once the merge is done", async () => {
    dbCounter += 1;
    const databaseName = `on-merged-${dbCounter}-${Date.now()}`;
    let calls = 0;
    const a = await makeTab({databaseName});
    const b = await makeTab({
      databaseName,
      onMerged: (): void => {
        calls += 1;
      },
    });
    queueRows(a.store);
    await a.save();
    await b.save();
    expect(calls).toBe(1);

    await b.save();

    expect(calls).toBe(1);
  });

  it("prefers the call-time hooks.onMerged over config.onMerged", async () => {
    dbCounter += 1;
    const databaseName = `on-merged-${dbCounter}-${Date.now()}`;
    const calls = {config: 0, hook: 0};
    const a = await makeTab({databaseName});
    const b = await makeTab({
      databaseName,
      hookOnMerged: (): void => {
        calls.hook += 1;
      },
      onMerged: (): void => {
        calls.config += 1;
      },
    });
    queueRows(a.store);
    await a.save();

    await b.save();

    expect(calls).toEqual({config: 0, hook: 1});
  });
});
