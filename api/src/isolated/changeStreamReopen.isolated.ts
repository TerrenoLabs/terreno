/**
 * Real change stream reopened when a synced collection registers after the watcher started.
 * Isolated because change streams need a replica set (see changeStreamScope.isolated.ts).
 */
import {afterAll, afterEach, beforeEach, describe, expect, it} from "bun:test";
import {waitUntil} from "@terreno/test";
import {type Model, model, Schema} from "mongoose";
import type {Server} from "socket.io";

import type {ModelRouterOptions} from "../api";
import {createdUpdatedPlugin, isDeletedPlugin} from "../plugins";
import * as watcher from "../realtime/changeStreamWatcher";
import {clearSyncRegistry, registerSync} from "../sync/registry";
import {syncPlugin} from "../sync/syncSeqPlugin";
import {useMongoTopology} from "../tests/mongoTopology";

useMongoTopology({topology: "replicaSet"});

const makeModel = (name: string): Model<{ownerId?: string; title: string}> => {
  const schema = new Schema({
    ownerId: {description: "The owning user", type: String},
    title: {description: "The title", required: true, type: String},
  });
  schema.plugin(isDeletedPlugin);
  schema.plugin(createdUpdatedPlugin);
  schema.plugin(syncPlugin);
  return model(name, schema) as unknown as Model<{ownerId?: string; title: string}>;
};

const ReopenA = makeModel("ReopenRealA");
const ReopenB = makeModel("ReopenRealB");

const permissiveOptions = {
  permissions: {
    create: [() => true],
    delete: [() => true],
    list: [() => true],
    read: [() => true],
    update: [() => true],
  },
} as unknown as ModelRouterOptions<unknown>;

const register = (target: Model<unknown>, tag: string): void => {
  registerSync({
    config: {scope: {type: "owner"}},
    model: target as unknown as Model<unknown>,
    options: permissiveOptions,
    routePath: `/${tag}`,
  });
};

interface Delta {
  collection: string;
  data?: {title?: string};
}

// One admin socket that is a member of every room, so every delta reaches it.
const createIo = (): {io: Server; deltas: Delta[]} => {
  const deltas: Delta[] = [];
  const socket = {
    decodedToken: {admin: true, id: "admin"},
    emit: (event: string, payload: Delta): void => {
      if (event === "sync:delta") {
        deltas.push(payload);
      }
    },
    id: "socket-1",
  };
  const rooms = {get: () => new Set(["socket-1"])};
  const io = {
    emit: () => {},
    sockets: {adapter: {rooms}, sockets: new Map([["socket-1", socket]])},
  } as unknown as Server;
  return {deltas, io};
};

const titlesFor = (deltas: Delta[], tag: string): string[] =>
  deltas.filter((delta) => delta.collection === tag).map((delta) => delta.data?.title ?? "");

describe("change stream reopen (real replica set)", () => {
  beforeEach(() => {
    clearSyncRegistry();
  });

  afterEach(async () => {
    await watcher.stopChangeStreamWatcher();
    clearSyncRegistry();
  });

  afterAll(async () => {
    await ReopenA.collection.deleteMany({});
    await ReopenB.collection.deleteMany({});
  });

  it("delivers a delta for a collection registered after the watcher started", async () => {
    const {deltas, io} = createIo();
    register(ReopenA as never, "reopenRealA");
    watcher.startChangeStreamWatcher(io, {}, false);
    await watcher.changeStreamOpened();

    register(ReopenB as never, "reopenRealB");
    await watcher.changeStreamOpened();
    await ReopenB.create({ownerId: "u1", title: "b1"});

    await waitUntil(() => titlesFor(deltas, "reopenRealB").length >= 1, {
      label: "the delta for b1",
      timeoutMs: 8000,
    });
    expect(titlesFor(deltas, "reopenRealB")).toEqual(["b1"]);
  }, 30_000);

  it("opens a stream for the first synced collection registered after start", async () => {
    const {deltas, io} = createIo();
    watcher.startChangeStreamWatcher(io, {}, false);
    await watcher.changeStreamOpened();

    register(ReopenA as never, "reopenRealA");
    await watcher.changeStreamOpened();
    await ReopenA.create({ownerId: "u1", title: "a-first"});

    await waitUntil(() => titlesFor(deltas, "reopenRealA").length >= 1, {
      label: "the delta for a-first",
      timeoutMs: 8000,
    });
    expect(titlesFor(deltas, "reopenRealA")).toEqual(["a-first"]);
  }, 30_000);

  it("resumes the widened stream from the narrower one without replaying delivered events", async () => {
    const {deltas, io} = createIo();
    register(ReopenA as never, "reopenRealA");
    watcher.startChangeStreamWatcher(io, {}, false);
    await watcher.changeStreamOpened();

    await ReopenA.create({ownerId: "u1", title: "a1"});
    await waitUntil(() => titlesFor(deltas, "reopenRealA").length >= 1, {
      label: "the delta for a1",
      timeoutMs: 8000,
    });

    register(ReopenB as never, "reopenRealB");
    await watcher.changeStreamOpened();
    await ReopenB.create({ownerId: "u1", title: "b1"});
    await waitUntil(() => titlesFor(deltas, "reopenRealB").length >= 1, {
      label: "the delta for b1",
      timeoutMs: 8000,
    });
    // A sentinel after b1: a replayed a1 or a duplicated b1 would have arrived before it.
    await ReopenB.create({ownerId: "u1", title: "b2"});
    await waitUntil(() => titlesFor(deltas, "reopenRealB").includes("b2"), {
      label: "the delta for b2",
      timeoutMs: 8000,
    });

    expect(titlesFor(deltas, "reopenRealA")).toEqual(["a1"]);
    expect(titlesFor(deltas, "reopenRealB")).toEqual(["b1", "b2"]);
  }, 30_000);
});
