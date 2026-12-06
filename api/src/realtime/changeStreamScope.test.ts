/**
 * Tests for scoping the change stream to synced collections:
 *   - buildChangeStreamPipeline (pure pipeline shape)
 *   - startChangeStreamWatcher (opens no stream without synced collections; passes the
 *     scoped pipeline to db.watch)
 *
 * The real-change-stream case lives in src/isolated/changeStreamScope.isolated.ts (needs a
 * replica set, which the default test Mongo may not be).
 */

import {afterEach, beforeAll, beforeEach, describe, expect, it, spyOn} from "bun:test";
import mongoose, {type Model, model, Schema} from "mongoose";
import type {Server} from "socket.io";

import type {ModelRouterOptions} from "../api";
import {logger} from "../logger";
import {createdUpdatedPlugin, type IsDeleted, isDeletedPlugin} from "../plugins";
import {clearSyncRegistry, registerSync} from "../sync/registry";
import {syncPlugin} from "../sync/syncSeqPlugin";
import {setupDb} from "../tests";
import * as watcher from "./changeStreamWatcher";

interface ScopeTodo extends IsDeleted {
  title: string;
  ownerId: string;
  _syncSeq?: number;
}

const scopeTodoSchema = new Schema<ScopeTodo>({
  ownerId: {description: "The owning user", type: String},
  title: {description: "The todo title", required: true, type: String},
});
scopeTodoSchema.plugin(isDeletedPlugin);
scopeTodoSchema.plugin(createdUpdatedPlugin);
scopeTodoSchema.plugin(syncPlugin);
const ScopeTodoModel = model<ScopeTodo>("ScopeTodo", scopeTodoSchema);

// A second synced model, ignored through config.ignoredCollections in one case.
const scopeIgnoredSchema = new Schema<ScopeTodo>({
  ownerId: {description: "The owning user", type: String},
  title: {description: "The row title", required: true, type: String},
});
scopeIgnoredSchema.plugin(isDeletedPlugin);
scopeIgnoredSchema.plugin(createdUpdatedPlugin);
scopeIgnoredSchema.plugin(syncPlugin);
const ScopeIgnoredModel = model<ScopeTodo>("ScopeIgnoredRow", scopeIgnoredSchema);

const permissiveOptions = {
  permissions: {
    create: [() => true],
    delete: [() => true],
    list: [() => true],
    read: [() => true],
    update: [() => true],
  },
} as unknown as ModelRouterOptions<unknown>;

const registerTodo = (): void => {
  registerSync({
    config: {scope: {type: "owner"}},
    model: ScopeTodoModel as unknown as Model<unknown>,
    options: permissiveOptions,
    routePath: "/scopeTodos",
  });
};

const todoCollection = (): string => ScopeTodoModel.collection.collectionName;

const createMockStream = () => ({
  close: async (): Promise<void> => {},
  on(): unknown {
    return this;
  },
});

const createMockIo = (): Server =>
  ({
    sockets: {adapter: {rooms: new Map()}, sockets: new Map()},
    to: () => ({emit: () => {}}),
  }) as unknown as Server;

const matchOf = (pipeline: Record<string, unknown>[]): Record<string, unknown> =>
  (pipeline[0] as {$match: Record<string, unknown>}).$match;

describe("buildChangeStreamPipeline", () => {
  it("matches the listed collections and the CRUD operation types", () => {
    const pipeline = watcher.buildChangeStreamPipeline({
      collections: ["todos", "projects"],
      ignored: ["sessions"],
    });

    expect(pipeline).toHaveLength(2);
    expect(matchOf(pipeline)).toEqual({
      "ns.coll": {$in: ["todos", "projects"]},
      operationType: {$in: ["insert", "update", "replace", "delete"]},
    });
  });

  it("subtracts ignored collections from the list", () => {
    const pipeline = watcher.buildChangeStreamPipeline({
      collections: ["todos", "sessions"],
      ignored: ["sessions"],
    });

    expect(matchOf(pipeline)["ns.coll"]).toEqual({$in: ["todos"]});
  });

  it("returns an empty $in list when every collection is ignored", () => {
    const pipeline = watcher.buildChangeStreamPipeline({
      collections: ["sessions"],
      ignored: ["sessions"],
    });

    expect(matchOf(pipeline)["ns.coll"]).toEqual({$in: []});
  });

  it("keeps the projection of the change document unchanged", () => {
    const pipeline = watcher.buildChangeStreamPipeline({collections: ["todos"], ignored: []});

    const project = (pipeline[1] as {$project: Record<string, unknown>}).$project;
    expect(Object.keys(project).sort()).toEqual([
      "documentKey",
      "fullDocument",
      "ns",
      "operationType",
      "updateDescription",
    ]);
  });
});

describe("startChangeStreamWatcher scope", () => {
  beforeAll(async () => {
    await setupDb();
  });

  beforeEach(() => {
    clearSyncRegistry();
  });

  afterEach(async () => {
    await watcher.stopChangeStreamWatcher();
    clearSyncRegistry();
  });

  it("opens no stream and does not throw when no collection is synced", () => {
    const watchSpy = spyOn(mongoose.connection.db as never, "watch" as never).mockImplementation(
      (() => createMockStream()) as never
    );
    try {
      expect(() => watcher.startChangeStreamWatcher(createMockIo(), {}, true)).not.toThrow();
      expect(watchSpy).toHaveBeenCalledTimes(0);
    } finally {
      watchSpy.mockRestore();
    }
  });

  it("logs that no stream was opened when debug is on and nothing is synced", () => {
    const infoSpy = spyOn(logger, "info");
    const watchSpy = spyOn(mongoose.connection.db as never, "watch" as never).mockImplementation(
      (() => createMockStream()) as never
    );
    try {
      watcher.startChangeStreamWatcher(createMockIo(), {}, true);

      const messages = infoSpy.mock.calls.map((call) => String(call[0]));
      expect(
        messages.filter((message) => message.includes("No synced collections registered"))
      ).toHaveLength(1);
    } finally {
      watchSpy.mockRestore();
      infoSpy.mockRestore();
    }
  });

  it("opens no stream when every synced collection is ignored", () => {
    registerTodo();
    const watchSpy = spyOn(mongoose.connection.db as never, "watch" as never).mockImplementation(
      (() => createMockStream()) as never
    );
    try {
      expect(() =>
        watcher.startChangeStreamWatcher(
          createMockIo(),
          {ignoredCollections: [todoCollection()]},
          true
        )
      ).not.toThrow();
      expect(watchSpy).toHaveBeenCalledTimes(0);
    } finally {
      watchSpy.mockRestore();
    }
  });

  it("passes the scoped pipeline to db.watch for the synced collections", () => {
    registerTodo();
    const watchSpy = spyOn(mongoose.connection.db as never, "watch" as never).mockImplementation(
      (() => createMockStream()) as never
    );
    try {
      watcher.startChangeStreamWatcher(createMockIo(), {}, true);

      expect(watchSpy).toHaveBeenCalledTimes(1);
      const pipeline = (watchSpy.mock.calls[0] as unknown[])[0] as Record<string, unknown>[];
      expect(matchOf(pipeline)).toEqual({
        "ns.coll": {$in: [todoCollection()]},
        operationType: {$in: ["insert", "update", "replace", "delete"]},
      });
    } finally {
      watchSpy.mockRestore();
    }
  });

  it("also subtracts config.ignoredCollections from the synced list", () => {
    registerTodo();
    registerSync({
      config: {scope: {type: "owner"}},
      model: ScopeIgnoredModel as unknown as Model<unknown>,
      options: permissiveOptions,
      routePath: "/scopeIgnoredRows",
    });
    const watchSpy = spyOn(mongoose.connection.db as never, "watch" as never).mockImplementation(
      (() => createMockStream()) as never
    );
    try {
      watcher.startChangeStreamWatcher(
        createMockIo(),
        {ignoredCollections: [ScopeIgnoredModel.collection.collectionName]},
        true
      );

      const pipeline = (watchSpy.mock.calls[0] as unknown[])[0] as Record<string, unknown>[];
      expect(matchOf(pipeline)["ns.coll"]).toEqual({$in: [todoCollection()]});
    } finally {
      watchSpy.mockRestore();
    }
  });
});
