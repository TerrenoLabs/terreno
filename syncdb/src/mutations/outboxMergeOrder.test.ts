import "fake-indexeddb/auto";

import {describe, expect, it, spyOn} from "bun:test";

import {createLocalKeyProvider} from "../crypto/keyProviders";
import {createDefaultPersisterFactory} from "../persisters/defaultPersisterFactory.web";
import {createSyncStore, type SyncStore} from "../storage/store";
import {OUTBOX_TABLE} from "../storage/types";
import {createReplayCoordinator} from "../sync/replayCoordinator";
import {createFakeTransport} from "../testing/fakeTransport";
import {createOutbox, type Outbox, reconcileOutboxOrder} from "./outbox";

// Plan docs/plans/2026-11-13-syncdb-cross-tab-safety.md (T6).

const USER = "user-1";
const COUNTER = "outboxMaxEnqueueOrder";

const makeStore = (): SyncStore => createSyncStore({collections: ["todos"]});

/** Queue a row, then pin its order (as a merge of another tab's queue would leave it). */
const seedRow = ({
  outbox,
  store,
  mutationId,
  order,
  status = "queued",
}: {
  outbox: Outbox;
  store: SyncStore;
  mutationId: string;
  order: number;
  status?: "queued" | "inFlight";
}): void => {
  store.upsertEntity({
    collection: "todos",
    data: {title: mutationId},
    id: `e-${mutationId}`,
    pendingMutationId: mutationId,
  });
  outbox.enqueue({
    args: {title: mutationId},
    collection: "todos",
    entityId: `e-${mutationId}`,
    mutationId,
    operation: "create",
    userId: USER,
  });
  store.raw.setCell(OUTBOX_TABLE, mutationId, "enqueueOrder", order);
  if (status === "inFlight") {
    store.raw.setCell(OUTBOX_TABLE, mutationId, "status", "inFlight");
    store.raw.setCell(OUTBOX_TABLE, mutationId, "attemptCount", 1);
  }
};

const nextOrder = (outbox: Outbox, store: SyncStore, mutationId: string): number => {
  outbox.enqueue({
    args: {},
    collection: "todos",
    entityId: `e-${mutationId}`,
    mutationId,
    operation: "update",
    userId: USER,
  });
  return store.raw.getCell(OUTBOX_TABLE, mutationId, "enqueueOrder") as number;
};

describe("reconcileOutboxOrder", () => {
  it("raises a counter that is behind the highest row order, so the next enqueue gets 8", () => {
    const store = makeStore();
    const outbox = createOutbox({store});
    seedRow({mutationId: "m5", order: 5, outbox, store});
    seedRow({mutationId: "m6", order: 6, outbox, store});
    seedRow({mutationId: "m7", order: 7, outbox, store});
    store.raw.setValue(COUNTER, 5);

    reconcileOutboxOrder({store});

    expect(store.raw.getValue(COUNTER)).toBe(7);
    expect(nextOrder(outbox, store, "next")).toBe(8);
  });

  it("keeps a counter that is already ahead of every row (9 stays 9)", () => {
    const store = makeStore();
    const outbox = createOutbox({store});
    seedRow({mutationId: "m7", order: 7, outbox, store});
    store.raw.setValue(COUNTER, 9);

    reconcileOutboxOrder({store});

    expect(store.raw.getValue(COUNTER)).toBe(9);
  });

  it("leaves an empty outbox at 0, so the next enqueue gets 1", () => {
    const store = makeStore();
    const outbox = createOutbox({store});

    reconcileOutboxOrder({store});

    expect(store.raw.getValue(COUNTER)).toBe(0);
    expect(nextOrder(outbox, store, "first")).toBe(1);
  });
});

describe("replay order and in-flight rows after a merge", () => {
  it("sends equal orders in ascending mutationId order: mA before mB", async () => {
    const store = makeStore();
    const outbox = createOutbox({now: () => "2026-01-01T00:00:00.000Z", store});
    // mB is inserted first so insertion order alone would send it first.
    seedRow({mutationId: "mB", order: 5, outbox, store});
    seedRow({mutationId: "mA", order: 5, outbox, store});
    const transport = createFakeTransport();
    const coordinator = createReplayCoordinator({
      outbox,
      sendMutation: transport.sendMutation,
      store,
    });

    await coordinator.replay({userId: USER});

    expect(transport.sentMutations.map((sent) => sent.mutationId)).toEqual(["mA", "mB"]);
  });

  it("does not send a merged in-flight row it did not send, and sends it once after a fresh start", async () => {
    const store = makeStore();
    const outbox = createOutbox({store});
    seedRow({mutationId: "mX", order: 1, outbox, status: "inFlight", store});
    const transport = createFakeTransport();
    const coordinator = createReplayCoordinator({
      outbox,
      sendMutation: transport.sendMutation,
      store,
    });

    await coordinator.replay({userId: USER});
    expect(transport.sentMutations).toHaveLength(0);

    // Fresh start over the same store: client.start() runs startup recovery
    // (outbox.recoverStartupState) before its first replay.
    const restartedOutbox = createOutbox({store});
    restartedOutbox.recoverStartupState({userId: USER});
    const restartedTransport = createFakeTransport();
    const restarted = createReplayCoordinator({
      outbox: restartedOutbox,
      sendMutation: restartedTransport.sendMutation,
      store,
    });
    await restarted.replay({userId: USER});

    expect(restartedTransport.sentMutations.map((sent) => sent.mutationId)).toEqual(["mX"]);
  });

  it("ignores an ack for a row a merge already removed, with no throw and no warning", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      const store = makeStore();
      const outbox = createOutbox({store});
      seedRow({mutationId: "m1", order: 1, outbox, store});
      const transport = createFakeTransport();
      transport.respondWith((request) => {
        // Another tab's ack merged in while m1 was on the wire: the row is gone.
        store.raw.delRow(OUTBOX_TABLE, "m1");
        return {ack: {id: `e-m1`, mutationId: request.mutationId, seq: 1}, type: "ack"} as never;
      });
      const coordinator = createReplayCoordinator({
        outbox,
        sendMutation: transport.sendMutation,
        store,
      });

      await expect(coordinator.replay({userId: USER})).resolves.toBeDefined();

      expect(transport.sentMutations).toHaveLength(1);
      expect(warn).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });
});

// Added after Roast: a merge can also leave the in-flight row present but settled
// (another tab acked or requeued it), and the nack / transport-error paths need the
// same guard as the ack path.
describe("outcomes for a row another tab already settled", () => {
  const cases: Array<{
    name: string;
    settle: (store: SyncStore) => void;
    respond: (mutationId: string) => unknown;
    /** A requeued row is sent again in the same drain; its second send is acked. */
    sends?: number;
  }> = [
    {
      name: "an ack after a merge set the row to queued",
      respond: (mutationId) => ({ack: {id: "e-m1", mutationId, seq: 1}, type: "ack"}),
      sends: 2,
      settle: (store) => store.raw.setCell(OUTBOX_TABLE, "m1", "status", "queued"),
    },
    {
      name: "an ack after a merge set the row to acked",
      respond: (mutationId) => ({ack: {id: "e-m1", mutationId, seq: 1}, type: "ack"}),
      settle: (store) => store.raw.setCell(OUTBOX_TABLE, "m1", "status", "acked"),
    },
    {
      name: "a nack after a merge removed the row",
      respond: (mutationId) => ({
        nack: {code: "error", message: "boom", mutationId},
        type: "nack",
      }),
      settle: (store) => store.raw.delRow(OUTBOX_TABLE, "m1"),
    },
    {
      name: "a transport error after a merge removed the row",
      respond: () => {
        throw new Error("socket dropped");
      },
      settle: (store) => store.raw.delRow(OUTBOX_TABLE, "m1"),
    },
  ];

  for (const {name, respond, sends = 1, settle} of cases) {
    it(`ignores ${name}, with no throw and no warning`, async () => {
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      const error = spyOn(console, "error").mockImplementation(() => {});
      try {
        const store = makeStore();
        const outbox = createOutbox({store});
        seedRow({mutationId: "m1", order: 1, outbox, store});
        const transport = createFakeTransport();
        let merged = false;
        transport.respondWith((request) => {
          // The other tab's save merges in once, while the first send is on the wire.
          if (!merged) {
            merged = true;
            settle(store);
          }
          return respond(request.mutationId) as never;
        });
        const coordinator = createReplayCoordinator({
          outbox,
          sendMutation: transport.sendMutation,
          store,
        });

        await expect(coordinator.replay({userId: USER})).resolves.toBeDefined();

        expect(transport.sentMutations).toHaveLength(sends);
        expect(warn).not.toHaveBeenCalled();
        expect(error).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
        error.mockRestore();
      }
    });
  }
});

describe("a merge through the web persister factory, with reconcileOutboxOrder as onMerged", () => {
  it("raises the merging tab's counter to the highest merged order", async () => {
    const databaseName = `outbox-merge-order-${Date.now()}`;
    const keyProvider = createLocalKeyProvider();
    const makeTab = async (): Promise<{
      save: () => Promise<void>;
      store: SyncStore;
    }> => {
      const store = makeStore();
      store.setLastUserId({userId: USER});
      // The client passes the same handler (client.ts onMerged).
      const persister = createDefaultPersisterFactory({
        keyProvider,
        onMerged: (): void => reconcileOutboxOrder({store}),
        saveDebounceMs: 0,
      })({
        databaseName,
        store: store.raw,
      });
      await persister.load();
      return {save: async () => void (await persister.save()), store};
    };
    const a = await makeTab();
    const b = await makeTab();

    const outboxA = createOutbox({store: a.store});
    seedRow({mutationId: "m5", order: 5, outbox: outboxA, store: a.store});
    seedRow({mutationId: "m6", order: 6, outbox: outboxA, store: a.store});
    seedRow({mutationId: "m7", order: 7, outbox: outboxA, store: a.store});
    a.store.raw.setValue(COUNTER, 7);
    await a.save();

    // B writes its (lower) counter after A, so B's counter wins the cell merge.
    const until = Date.now() + 5;
    while (Date.now() < until) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    b.store.raw.setValue(COUNTER, 2);
    await b.save();

    expect(b.store.raw.hasRow(OUTBOX_TABLE, "m7")).toBe(true);
    expect(b.store.raw.getValue(COUNTER)).toBe(7);
  });
});
