import {describe, expect, it} from "bun:test";

import {createSyncStore, type SyncStore} from "../storage/store";
import {OUTBOX_TABLE} from "../storage/types";
import {createOutbox, type Outbox} from "./outbox";

// Plan docs/plans/2026-11-13-syncdb-cross-tab-safety.md (T2/T6): a row another tab
// marked inFlight and saved before it died must not stay stuck in this tab.

const USER = "user-1";

interface Tab {
  outbox: Outbox;
  store: SyncStore;
}

const makeTab = (): Tab => {
  const store = createSyncStore({collections: ["todos"]});
  return {outbox: createOutbox({store}), store};
};

/** Merge `from`'s content into `into`, as a tab does before saving. */
const mergeInto = ({from, into}: {from: Tab; into: Tab}): void => {
  into.store.raw.applyMergeableChanges(from.store.raw.getMergeableContent());
};

const enqueue = ({
  mutationId,
  outbox,
  userId = USER,
}: {
  mutationId: string;
  outbox: Outbox;
  userId?: string;
}): void => {
  outbox.enqueue({
    args: {title: mutationId},
    collection: "todos",
    entityId: `e-${mutationId}`,
    mutationId,
    operation: "create",
    userId,
  });
};

const statusOf = (tab: Tab, mutationId: string): unknown =>
  tab.store.raw.getCell(OUTBOX_TABLE, mutationId, "status");

const queuedIds = (tab: Tab, userId = USER): string[] =>
  tab.outbox.listQueued({userId}).map((mutation) => mutation.mutationId);

describe("Outbox.releaseForeignInFlight", () => {
  it("releases a row another tab marked inFlight: returns [M], queues it, keeps attemptCount", () => {
    const a = makeTab();
    const b = makeTab();
    enqueue({mutationId: "M", outbox: b.outbox});
    b.outbox.markInFlight({mutationId: "M"});
    const attemptsOnB = b.store.raw.getCell(OUTBOX_TABLE, "M", "attemptCount");
    mergeInto({from: b, into: a});
    expect(statusOf(a, "M")).toBe("inFlight");
    expect(queuedIds(a)).not.toContain("M");

    const released = a.outbox.releaseForeignInFlight({userId: USER});

    expect(released).toEqual(["M"]);
    expect(statusOf(a, "M")).toBe("queued");
    expect(queuedIds(a)).toContain("M");
    expect(attemptsOnB).toBe(1);
    expect(a.store.raw.getCell(OUTBOX_TABLE, "M", "attemptCount")).toBe(attemptsOnB);
  });

  it("keeps a row this outbox marked inFlight itself", () => {
    const a = makeTab();
    enqueue({mutationId: "own", outbox: a.outbox});
    a.outbox.markInFlight({mutationId: "own"});

    expect(a.outbox.releaseForeignInFlight({userId: USER})).toEqual([]);

    expect(statusOf(a, "own")).toBe("inFlight");
    expect(a.store.raw.getCell(OUTBOX_TABLE, "own", "attemptCount")).toBe(1);
  });

  it("releases only the foreign row when own and foreign inFlight rows are both present", () => {
    const a = makeTab();
    const b = makeTab();
    enqueue({mutationId: "foreign", outbox: b.outbox});
    b.outbox.markInFlight({mutationId: "foreign"});
    enqueue({mutationId: "own", outbox: a.outbox});
    a.outbox.markInFlight({mutationId: "own"});
    mergeInto({from: b, into: a});

    expect(a.outbox.releaseForeignInFlight({userId: USER})).toEqual(["foreign"]);

    expect(statusOf(a, "foreign")).toBe("queued");
    expect(statusOf(a, "own")).toBe("inFlight");
  });

  it("does not release another user's inFlight row", () => {
    const a = makeTab();
    const b = makeTab();
    enqueue({mutationId: "other", outbox: b.outbox, userId: "user-2"});
    b.outbox.markInFlight({mutationId: "other"});
    mergeInto({from: b, into: a});

    expect(a.outbox.releaseForeignInFlight({userId: USER})).toEqual([]);

    expect(statusOf(a, "other")).toBe("inFlight");
    expect(queuedIds(a, "user-2")).toEqual([]);
  });

  it("leaves queued, conflicted, and failed rows untouched", () => {
    const a = makeTab();
    enqueue({mutationId: "q", outbox: a.outbox});
    enqueue({mutationId: "c", outbox: a.outbox});
    a.outbox.markInFlight({mutationId: "c"});
    a.outbox.markConflicted({mutationId: "c"});
    enqueue({mutationId: "f", outbox: a.outbox});
    a.outbox.markInFlight({mutationId: "f"});
    a.outbox.markFailed({mutationId: "f"});

    expect(a.outbox.releaseForeignInFlight({userId: USER})).toEqual([]);

    expect(statusOf(a, "q")).toBe("queued");
    expect(statusOf(a, "c")).toBe("conflicted");
    expect(statusOf(a, "f")).toBe("failed");
  });

  it("treats a row this outbox marked inFlight, then queued, then saw inFlight from another tab, as foreign", () => {
    const a = makeTab();
    const b = makeTab();
    enqueue({mutationId: "M", outbox: a.outbox});
    a.outbox.markInFlight({mutationId: "M"});
    a.outbox.markQueued({mutationId: "M"});
    mergeInto({from: a, into: b});
    b.outbox.markInFlight({mutationId: "M"});
    mergeInto({from: b, into: a});
    expect(statusOf(a, "M")).toBe("inFlight");

    expect(a.outbox.releaseForeignInFlight({userId: USER})).toEqual(["M"]);

    expect(statusOf(a, "M")).toBe("queued");
  });

  it("does not release a row this outbox marked inFlight and later acked", () => {
    const a = makeTab();
    enqueue({mutationId: "M", outbox: a.outbox});
    a.outbox.markInFlight({mutationId: "M"});
    a.outbox.markAcked({mutationId: "M"});

    expect(a.outbox.releaseForeignInFlight({userId: USER})).toEqual([]);

    expect(statusOf(a, "M")).toBe("acked");
  });

  it("returns [] on the second call", () => {
    const a = makeTab();
    const b = makeTab();
    enqueue({mutationId: "M", outbox: b.outbox});
    b.outbox.markInFlight({mutationId: "M"});
    mergeInto({from: b, into: a});

    expect(a.outbox.releaseForeignInFlight({userId: USER})).toEqual(["M"]);
    expect(a.outbox.releaseForeignInFlight({userId: USER})).toEqual([]);
    expect(statusOf(a, "M")).toBe("queued");
  });

  it("returns [] for an empty outbox", () => {
    const a = makeTab();

    expect(a.outbox.releaseForeignInFlight({userId: USER})).toEqual([]);
  });
});
