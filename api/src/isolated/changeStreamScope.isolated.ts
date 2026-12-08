/**
 * Real change stream scoped by `buildChangeStreamPipeline`: a write to an unsynced
 * collection never reaches the stream. Isolated because change streams need a replica set,
 * so `useMongoTopology` swaps the default connection to an in-memory one for this process.
 */
import {afterAll, describe, expect, it} from "bun:test";
import mongoose, {model, Schema} from "mongoose";

import {createdUpdatedPlugin, isDeletedPlugin} from "../plugins";
import * as watcher from "../realtime/changeStreamWatcher";
import {syncPlugin} from "../sync/syncSeqPlugin";
import {useMongoTopology} from "../tests/mongoTopology";

useMongoTopology({topology: "replicaSet"});

const scopeTodoSchema = new Schema({
  ownerId: {description: "The owning user", type: String},
  title: {description: "The todo title", required: true, type: String},
});
scopeTodoSchema.plugin(isDeletedPlugin);
scopeTodoSchema.plugin(createdUpdatedPlugin);
scopeTodoSchema.plugin(syncPlugin);
const IntTodoModel = model("IntTodo", scopeTodoSchema);

// Unsynced: never registered with the sync registry.
const AuditRowModel = model(
  "AuditRow",
  new Schema({action: {description: "What happened", type: String}})
);

describe("scoped change stream (real replica set)", () => {
  afterAll(async () => {
    await IntTodoModel.collection.deleteMany({});
    await AuditRowModel.collection.deleteMany({});
  });

  it("delivers the synced write and never the unsynced one", async () => {
    const todoCollection = IntTodoModel.collection.collectionName;
    const db = mongoose.connection.db;
    if (!db) {
      throw new Error("expected a connected database");
    }
    const stream = db.watch(
      watcher.buildChangeStreamPipeline({collections: [todoCollection], ignored: []}),
      {fullDocument: "updateLookup"}
    );
    try {
      // Iterator mode: the first tryNext establishes the cursor (returns null, nothing yet),
      // so the writes below happen after the stream is open without any sleep.
      expect(await stream.tryNext()).toBeNull();

      await AuditRowModel.create({action: "unsynced write"});
      await IntTodoModel.create({ownerId: "u1", title: "synced write"});

      // The unsynced row was written first: had the pipeline let it through, it would be
      // the first event here.
      const first = (await stream.next()) as {ns?: {coll?: string}};
      expect(first.ns?.coll).toBe(todoCollection);
      expect(await stream.tryNext()).toBeNull();
    } finally {
      await stream.close();
    }
  });
});
