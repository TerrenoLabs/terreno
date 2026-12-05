/**
 * Reopening the change stream when a synced collection registers late, against a mocked
 * `db.watch`. The real-stream cases live in src/isolated/changeStreamReopen.isolated.ts.
 */

import {afterEach, beforeAll, beforeEach, describe, expect, it, spyOn} from "bun:test";
import {EventEmitter} from "node:events";
import {waitUntil} from "@terreno/test";
import mongoose, {type Model, model, Schema} from "mongoose";
import type {Server} from "socket.io";

import type {ModelRouterOptions} from "../api";
import {registerCollection, replaceCollectionOptions} from "../collectionRegistry";
import {logger} from "../logger";
import {createdUpdatedPlugin, type IsDeleted, isDeletedPlugin} from "../plugins";
import {clearSyncRegistry, registerSync} from "../sync/registry";
import {syncPlugin} from "../sync/syncSeqPlugin";
import {setupDb} from "../tests";
import * as watcher from "./changeStreamWatcher";

interface ReopenDoc extends IsDeleted {
  title: string;
  ownerId: string;
  _syncSeq?: number;
}

const makeModel = (name: string): Model<ReopenDoc> => {
  const schema = new Schema<ReopenDoc>({
    ownerId: {description: "The owning user", type: String},
    title: {description: "The title", required: true, type: String},
  });
  schema.plugin(isDeletedPlugin);
  schema.plugin(createdUpdatedPlugin);
  schema.plugin(syncPlugin);
  return model<ReopenDoc>(name, schema);
};

const ModelA = makeModel("ReopenMockA");
const ModelB = makeModel("ReopenMockB");
const ModelC = makeModel("ReopenMockC");
const ModelD = makeModel("ReopenMockD");

const permissiveOptions = {
  permissions: {
    create: [() => true],
    delete: [() => true],
    list: [() => true],
    read: [() => true],
    update: [() => true],
  },
} as unknown as ModelRouterOptions<unknown>;

const register = (target: Model<ReopenDoc>, routePath: string): void => {
  registerSync({
    config: {scope: {type: "owner"}},
    model: target as unknown as Model<unknown>,
    options: permissiveOptions,
    routePath,
  });
};

class MockStream extends EventEmitter {
  resumeToken: unknown;
  closed = false;

  // Like the driver, closing emits "close" asynchronously.
  async close(): Promise<void> {
    this.closed = true;
    queueMicrotask(() => this.emit("close"));
  }
}

const createMockIo = (): {io: Server; emitted: Array<{args: unknown[]}>} => {
  const emitted: Array<{args: unknown[]}> = [];
  const io = {
    emit: () => {},
    local: {
      emit: (...args: unknown[]) => {
        emitted.push({args});
      },
    },
    sockets: {adapter: {rooms: new Map()}, sockets: new Map()},
    to: () => ({emit: () => {}}),
  } as unknown as Server;
  return {emitted, io};
};

// Lets queued microtasks and I/O callbacks run; not a timer wait.
const drain = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
};

const collectionOf = (target: Model<ReopenDoc>): string => target.collection.collectionName;

// The first argument of db.watch is the pipeline; its first stage is the $match.
const pipelineOf = (call: unknown): {$match: {"ns.coll": {$in: string[]}}} =>
  ((call as unknown[][])[0][0] as unknown[])[0] as {$match: {"ns.coll": {$in: string[]}}};

const optionsOf = (call: unknown): Record<string, unknown> =>
  (call as unknown[][])[0][1] as Record<string, unknown>;

describe("change stream reopen on registry change", () => {
  const streams: MockStream[] = [];
  let watchSpy: ReturnType<typeof spyOn>;

  beforeAll(async () => {
    await setupDb();
  });

  beforeEach(() => {
    clearSyncRegistry();
    streams.length = 0;
    watchSpy = spyOn(mongoose.connection.db as never, "watch" as never).mockImplementation(((
      ..._args: unknown[]
    ) => {
      const stream = new MockStream();
      streams.push(stream);
      return stream;
    }) as never);
  });

  afterEach(async () => {
    await watcher.stopChangeStreamWatcher();
    clearSyncRegistry();
    watchSpy.mockRestore();
  });

  it("widens the pipeline and closes the old stream when a collection registers late", async () => {
    register(ModelA, "/reopenA");
    watcher.startChangeStreamWatcher(createMockIo().io, {}, true);
    expect(watchSpy).toHaveBeenCalledTimes(1);

    register(ModelB, "/reopenB");
    await waitUntil(() => watchSpy.mock.calls.length === 2, {label: "a second db.watch call"});

    expect(pipelineOf([watchSpy.mock.calls[1]]).$match["ns.coll"]).toEqual({
      $in: [collectionOf(ModelA), collectionOf(ModelB)],
    });
    expect(streams[0].closed).toBe(true);
    expect(streams[1].closed).toBe(false);
  });

  it("logs a warning and still reopens when closing the previous stream fails", async () => {
    const warnSpy = spyOn(logger, "warn");
    try {
      register(ModelA, "/reopenA");
      watcher.startChangeStreamWatcher(createMockIo().io, {}, true);
      streams[0].close = async (): Promise<void> => {
        throw new Error("close boom");
      };

      register(ModelB, "/reopenB");
      await waitUntil(() => watchSpy.mock.calls.length === 2, {label: "a second db.watch call"});
      await waitUntil(
        () =>
          warnSpy.mock.calls.some((call) =>
            String(call[0]).includes("Failed to close the previous change stream")
          ),
        {label: "the close failure warning"}
      );
      expect(streams[1].closed).toBe(false);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("opens a stream when the first synced collection registers after start", async () => {
    watcher.startChangeStreamWatcher(createMockIo().io, {}, true);
    expect(watchSpy).toHaveBeenCalledTimes(0);

    register(ModelA, "/reopenA");
    await waitUntil(() => watchSpy.mock.calls.length === 1, {label: "the first db.watch call"});

    expect(pipelineOf([watchSpy.mock.calls[0]]).$match["ns.coll"]).toEqual({
      $in: [collectionOf(ModelA)],
    });
  });

  it("reopens once when several collections register in the same tick", async () => {
    register(ModelA, "/reopenA");
    watcher.startChangeStreamWatcher(createMockIo().io, {}, true);

    register(ModelB, "/reopenB");
    register(ModelC, "/reopenC");
    register(ModelD, "/reopenD");
    await waitUntil(() => watchSpy.mock.calls.length >= 2, {label: "the reopen"});
    await drain();

    expect(watchSpy).toHaveBeenCalledTimes(2);
    expect(pipelineOf([watchSpy.mock.calls[1]]).$match["ns.coll"].$in.sort()).toEqual(
      [ModelA, ModelB, ModelC, ModelD].map(collectionOf).sort()
    );
  });

  it("does not reopen when new options leave the watched list unchanged", async () => {
    register(ModelA, "/reopenA");
    watcher.startChangeStreamWatcher(createMockIo().io, {}, true);
    register(ModelB, "/reopenB");
    // Proves the reopen path is live before asserting the no-op below.
    await waitUntil(() => watchSpy.mock.calls.length === 2, {label: "the reopen"});

    replaceCollectionOptions("/reopenA", {...permissiveOptions, sync: {scope: {type: "owner"}}});
    await drain();

    expect(watchSpy).toHaveBeenCalledTimes(2);
    expect(streams[1].closed).toBe(false);
  });

  it("does not reopen when a non-synced collection registers", async () => {
    register(ModelA, "/reopenA");
    watcher.startChangeStreamWatcher(createMockIo().io, {}, true);
    register(ModelB, "/reopenB");
    await waitUntil(() => watchSpy.mock.calls.length === 2, {label: "the reopen"});

    registerCollection({
      model: ModelC as unknown as Model<unknown>,
      options: permissiveOptions,
      routePath: "/reopenPlainC",
    });
    await drain();

    expect(watchSpy).toHaveBeenCalledTimes(2);
  });

  it("does not open a stream after stopChangeStreamWatcher", async () => {
    register(ModelA, "/reopenA");
    watcher.startChangeStreamWatcher(createMockIo().io, {}, true);
    register(ModelB, "/reopenB");
    await waitUntil(() => watchSpy.mock.calls.length === 2, {label: "the reopen"});
    await watcher.stopChangeStreamWatcher();

    register(ModelC, "/reopenC");
    await drain();

    expect(watchSpy).toHaveBeenCalledTimes(2);
  });

  it("closes the stream and does not reopen when the registry is cleared", async () => {
    register(ModelA, "/reopenA");
    watcher.startChangeStreamWatcher(createMockIo().io, {}, true);

    expect(() => clearSyncRegistry()).not.toThrow();
    await waitUntil(() => streams[0].closed, {label: "the old stream to close"});
    await drain();

    expect(watchSpy).toHaveBeenCalledTimes(1);
  });

  it("passes the driver resumeToken as resumeAfter on reopen", async () => {
    register(ModelA, "/reopenA");
    watcher.startChangeStreamWatcher(createMockIo().io, {}, true);
    streams[0].resumeToken = {_data: "driver-token"};

    register(ModelB, "/reopenB");
    await waitUntil(() => watchSpy.mock.calls.length === 2, {label: "the reopen"});

    expect(optionsOf([watchSpy.mock.calls[1]]).resumeAfter).toEqual({_data: "driver-token"});
  });

  it("prefers the driver resumeToken over the last event _id", async () => {
    register(ModelA, "/reopenA");
    watcher.startChangeStreamWatcher(createMockIo().io, {}, true);
    streams[0].emit("change", {_id: {_data: "event-id"}, operationType: "invalidate"});
    streams[0].resumeToken = {_data: "driver-token"};

    register(ModelB, "/reopenB");
    await waitUntil(() => watchSpy.mock.calls.length === 2, {label: "the reopen"});

    expect(optionsOf([watchSpy.mock.calls[1]]).resumeAfter).toEqual({_data: "driver-token"});
  });

  it("falls back to the last event _id when the driver has no resumeToken", async () => {
    register(ModelA, "/reopenA");
    watcher.startChangeStreamWatcher(createMockIo().io, {}, true);
    streams[0].emit("change", {_id: {_data: "event-id"}, operationType: "invalidate"});

    register(ModelB, "/reopenB");
    await waitUntil(() => watchSpy.mock.calls.length === 2, {label: "the reopen"});

    expect(optionsOf([watchSpy.mock.calls[1]]).resumeAfter).toEqual({_data: "event-id"});
  });

  it("omits resumeAfter when no token exists yet", async () => {
    register(ModelA, "/reopenA");
    watcher.startChangeStreamWatcher(createMockIo().io, {}, true);

    register(ModelB, "/reopenB");
    await waitUntil(() => watchSpy.mock.calls.length === 2, {label: "the reopen"});

    expect("resumeAfter" in optionsOf([watchSpy.mock.calls[1]])).toBe(false);
  });

  it("falls back to no token and emits the resync hint when MongoDB rejects the token", async () => {
    const {emitted, io} = createMockIo();
    register(ModelA, "/reopenA");
    watcher.startChangeStreamWatcher(io, {}, true);
    streams[0].resumeToken = {_data: "stale-token"};

    register(ModelB, "/reopenB");
    await waitUntil(() => watchSpy.mock.calls.length === 2, {label: "the reopen"});
    expect(optionsOf([watchSpy.mock.calls[1]]).resumeAfter).toEqual({_data: "stale-token"});

    const rejection = Object.assign(new Error("resume point may no longer be in the oplog"), {
      code: 286,
      codeName: "ChangeStreamHistoryLost",
    });
    streams[1].emit("error", rejection);

    await waitUntil(() => watchSpy.mock.calls.length === 3, {
      label: "the token-less reopen",
      timeoutMs: 3000,
    });
    expect("resumeAfter" in optionsOf([watchSpy.mock.calls[2]])).toBe(false);
    expect(
      emitted.filter(
        (entry) =>
          entry.args[0] === watcher.SYNC_RESYNC_EVENT &&
          (entry.args[1] as {reason?: string}).reason === "history_lost"
      )
    ).toHaveLength(1);
  }, 10_000);

  it("ignores a change event from a replaced stream", async () => {
    const LateModel = makeModel("ReopenStaleChangeC");
    register(ModelA, "/reopenA");
    watcher.startChangeStreamWatcher(createMockIo().io, {}, true);
    register(ModelB, "/reopenB");
    await waitUntil(() => watchSpy.mock.calls.length === 2, {label: "the first reopen"});

    streams[1].emit("change", {_id: {_data: "live-token"}, operationType: "invalidate"});
    // A buffered event from the replaced stream arrives after the live one.
    streams[0].emit("change", {_id: {_data: "stale-token"}, operationType: "invalidate"});

    register(LateModel, "/reopenStaleChangeC");
    await waitUntil(() => watchSpy.mock.calls.length === 3, {label: "the second reopen"});

    expect(optionsOf([watchSpy.mock.calls[2]]).resumeAfter).toEqual({_data: "live-token"});
  });

  it("ignores a history-lost error from a replaced stream", async () => {
    const LateModel = makeModel("ReopenStaleErrorC");
    const {emitted, io} = createMockIo();
    register(ModelA, "/reopenA");
    watcher.startChangeStreamWatcher(io, {}, true);
    register(ModelB, "/reopenB");
    await waitUntil(() => watchSpy.mock.calls.length === 2, {label: "the first reopen"});
    streams[1].emit("change", {_id: {_data: "live-token"}, operationType: "invalidate"});

    const rejection = Object.assign(new Error("resume point may no longer be in the oplog"), {
      code: 286,
      codeName: "ChangeStreamHistoryLost",
    });
    streams[0].emit("error", rejection);
    await drain();

    expect(emitted.filter((entry) => entry.args[0] === watcher.SYNC_RESYNC_EVENT)).toHaveLength(0);
    expect(watchSpy).toHaveBeenCalledTimes(2);

    register(LateModel, "/reopenStaleErrorC");
    await waitUntil(() => watchSpy.mock.calls.length === 3, {label: "the second reopen"});
    expect(optionsOf([watchSpy.mock.calls[2]]).resumeAfter).toEqual({_data: "live-token"});
  });

  it("logs no 'Change stream closed' warning and schedules no backoff on a registry reopen", async () => {
    const warnSpy = spyOn(logger, "warn");
    try {
      register(ModelA, "/reopenA");
      watcher.startChangeStreamWatcher(createMockIo().io, {}, true);

      register(ModelB, "/reopenB");
      await waitUntil(() => watchSpy.mock.calls.length === 2, {label: "the reopen"});
      // The old stream's own close event arrives after the reopen.
      streams[0].emit("close");
      await drain();

      const messages = warnSpy.mock.calls.map((call) => String(call[0]));
      expect(messages.filter((message) => message.includes("Change stream closed"))).toEqual([]);
      expect(messages.filter((message) => message.includes("reopening in"))).toEqual([]);
      expect(watchSpy).toHaveBeenCalledTimes(2);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("does not throw out of registerCollection when the reopen's db.watch throws", async () => {
    register(ModelA, "/reopenA");
    watcher.startChangeStreamWatcher(createMockIo().io, {}, true);
    watchSpy.mockImplementation((() => {
      throw new Error("watch failed");
    }) as never);

    expect(() => register(ModelB, "/reopenB")).not.toThrow();
    // The reopen was attempted (and failed) rather than skipped.
    await waitUntil(() => watchSpy.mock.calls.length >= 2, {label: "the failing reopen attempt"});
  });

  it("lets a registry reopen supersede a pending backoff restart (one live stream)", async () => {
    // Capture the backoff timer's callback instead of waiting for it.
    const timerCallbacks: Array<() => void> = [];
    const realSetTimeout = globalThis.setTimeout;
    const timeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
      callback: () => void,
      delay?: number
    ) => {
      // Only the watcher's backoff (250 ms and up) is captured; short polls run normally.
      if ((delay ?? 0) < 250) {
        return realSetTimeout(callback, delay);
      }
      timerCallbacks.push(callback);
      return realSetTimeout(() => {}, 0);
    }) as never);
    try {
      register(ModelA, "/reopenA");
      watcher.startChangeStreamWatcher(createMockIo().io, {}, false);
      streams[0].emit("error", new Error("network blip"));
      expect(timerCallbacks).toHaveLength(1);

      register(ModelB, "/reopenB");
      await waitUntil(() => watchSpy.mock.calls.length === 2, {label: "the registry reopen"});

      // The restart scheduled before the reopen fires late: it must not open a third stream.
      for (const callback of timerCallbacks) {
        callback();
      }
      await drain();

      expect(watchSpy).toHaveBeenCalledTimes(2);
      expect(streams.filter((stream) => !stream.closed)).toHaveLength(1);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it("never reuses the rejected driver token after history loss, even when close follows", async () => {
    const timerCallbacks: Array<() => void> = [];
    const realSetTimeout = globalThis.setTimeout;
    const timeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
      callback: () => void,
      delay?: number
    ) => {
      // Only the watcher's backoff (250 ms and up) is captured; short polls run normally.
      if ((delay ?? 0) < 250) {
        return realSetTimeout(callback, delay);
      }
      timerCallbacks.push(callback);
      return realSetTimeout(() => {}, 0);
    }) as never);
    try {
      register(ModelA, "/reopenA");
      watcher.startChangeStreamWatcher(createMockIo().io, {}, false);
      // Like the driver: the cursor still holds the token it was asked to resume from.
      streams[0].resumeToken = {_data: "stale-token"};
      const rejection = Object.assign(new Error("resume point may no longer be in the oplog"), {
        code: 286,
        codeName: "ChangeStreamHistoryLost",
      });
      streams[0].emit("error", rejection);
      streams[0].emit("close");

      for (const callback of timerCallbacks) {
        callback();
      }
      await drain();

      expect(watchSpy).toHaveBeenCalledTimes(2);
      expect("resumeAfter" in optionsOf([watchSpy.mock.calls[1]])).toBe(false);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it("changeStreamOpened stays pending until the driver reports the cursor", async () => {
    register(ModelA, "/reopenA");
    watcher.startChangeStreamWatcher(createMockIo().io, {}, false);
    let settled = false;
    const opened = watcher.changeStreamOpened().then(() => {
      settled = true;
    });
    await drain();
    expect(settled).toBe(false);

    streams[0].emit("resumeTokenChanged", {_data: "first-batch"});
    await opened;
    expect(settled).toBe(true);
  });

  it("changeStreamOpened settles when the stream closes before it opens", async () => {
    register(ModelA, "/reopenA");
    watcher.startChangeStreamWatcher(createMockIo().io, {}, false);
    let settled = false;
    void watcher.changeStreamOpened().then(() => {
      settled = true;
    });

    streams[0].emit("close");

    await waitUntil(() => settled, {label: "changeStreamOpened to settle", timeoutMs: 500});
  });

  it("changeStreamOpened settles when the stream errors before it opens", async () => {
    register(ModelA, "/reopenA");
    watcher.startChangeStreamWatcher(createMockIo().io, {}, false);
    let settled = false;
    void watcher.changeStreamOpened().then(() => {
      settled = true;
    });

    streams[0].emit("error", new Error("aggregate failed"));

    await waitUntil(() => settled, {label: "changeStreamOpened to settle", timeoutMs: 500});
  });

  it("changeStreamOpened waits for a reopen queued in the same tick", async () => {
    register(ModelA, "/reopenA");
    watcher.startChangeStreamWatcher(createMockIo().io, {}, false);
    streams[0].emit("resumeTokenChanged", {_data: "first-batch"});
    await watcher.changeStreamOpened();

    register(ModelB, "/reopenB");
    let settled = false;
    const opened = watcher.changeStreamOpened().then(() => {
      settled = true;
    });
    await drain();
    expect(watchSpy).toHaveBeenCalledTimes(2);
    expect(settled).toBe(false);

    streams[1].emit("resumeTokenChanged", {_data: "widened-first-batch"});
    await opened;
    expect(settled).toBe(true);
  });

  it("changeStreamOpened resolves immediately when no stream is needed", async () => {
    watcher.startChangeStreamWatcher(createMockIo().io, {}, true);

    await expect(watcher.changeStreamOpened()).resolves.toBeUndefined();
  });
});
