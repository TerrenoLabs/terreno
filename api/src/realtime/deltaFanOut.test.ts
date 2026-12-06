/**
 * Delta fan-out (T3): the room's sockets are grouped by authorization input, so the read check
 * and serialization run once per user, groups run with bounded concurrency, and the
 * history-lost resync hint stays local to this instance.
 */

import {afterEach, beforeAll, beforeEach, describe, expect, it, mock, spyOn} from "bun:test";
import {EventEmitter} from "node:events";
import {waitUntil} from "@terreno/test";
import mongoose, {type Model, model, Schema} from "mongoose";
import type {Server} from "socket.io";

import type {ModelRouterOptions} from "../api";
import {logger} from "../logger";
import {Permissions} from "../permissions";
import {createdUpdatedPlugin, type IsDeleted, isDeletedPlugin} from "../plugins";
import {clearAdminBroadcastScopes, registerAdminBroadcastScope} from "../sync/adminBroadcastScope";
import {clearSyncRegistry, registerSync, type SyncRegistryEntry} from "../sync/registry";
import {syncRoomForStream} from "../sync/socketHandlers";
import {adminBroadcastStream, resolveStreamForDoc} from "../sync/streams";
import {syncPlugin} from "../sync/syncSeqPlugin";
import {setupDb} from "../tests";
import {
  type AuthorizedEmitEntry,
  emitPayloadToAuthorizedRoom,
  emitSyncDeltaForChange,
  SYNC_RESYNC_EVENT,
  startChangeStreamWatcher,
  stopChangeStreamWatcher,
} from "./changeStreamWatcher";
import type {DecodedRealtimeToken} from "./socketUser";

const ROOM = "sync:fanout|broadcast";

interface FakeSocket {
  id: string;
  decodedToken?: DecodedRealtimeToken;
  data?: {fullUser?: unknown};
  emit: ReturnType<typeof mock>;
}

interface SocketSpec {
  token?: DecodedRealtimeToken;
  fullUser?: Record<string, unknown>;
}

interface FakeIo {
  io: Server;
  localEmit: ReturnType<typeof mock>;
  topLevelEmit: ReturnType<typeof mock>;
  addSocket: (spec?: SocketSpec, room?: string) => FakeSocket;
  sockets: FakeSocket[];
}

const makeFakeIo = (): FakeIo => {
  const rooms = new Map<string, Set<string>>();
  const socketMap = new Map<string, FakeSocket>();
  const sockets: FakeSocket[] = [];
  const localEmit = mock(() => {});
  const topLevelEmit = mock(() => {});
  const addSocket = (spec: SocketSpec = {}, room = ROOM): FakeSocket => {
    const id = `socket-${sockets.length + 1}`;
    const socket: FakeSocket = {
      data: spec.fullUser ? {fullUser: spec.fullUser} : {},
      decodedToken: spec.token,
      emit: mock(() => {}),
      id,
    };
    if (!rooms.has(room)) {
      rooms.set(room, new Set());
    }
    rooms.get(room)?.add(id);
    socketMap.set(id, socket);
    sockets.push(socket);
    return socket;
  };
  const io = {
    emit: topLevelEmit,
    local: {emit: localEmit},
    sockets: {adapter: {rooms}, sockets: socketMap},
    to: () => ({emit: () => {}}),
  } as unknown as Server;
  return {addSocket, io, localEmit, sockets, topLevelEmit};
};

const fullUserOf = (id: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  _id: id,
  admin: false,
  id,
  ...extra,
});

const makeEntry = (read: AuthorizedEmitEntry["options"]["permissions"]["read"]) =>
  ({
    collectionTag: "fanout",
    modelName: "FanOutTodo",
    options: {permissions: {read}},
  }) satisfies AuthorizedEmitEntry;

const run = (
  io: Server,
  entry: AuthorizedEmitEntry,
  buildPayload: (user: unknown) => unknown
): Promise<void> =>
  emitPayloadToAuthorizedRoom({
    buildPayload: buildPayload as never,
    entry,
    eventName: "sync:delta",
    fullDocument: {_id: "doc-1", title: "t"},
    io,
    logDebug: () => {},
    room: ROOM,
  });

const idOf = (user: unknown): string | undefined => (user as {id?: string} | undefined)?.id;

describe("emitPayloadToAuthorizedRoom grouping", () => {
  let errorSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    errorSpy = spyOn(logger, "error").mockImplementation((() => {}) as never);
  });

  afterEach(() => {
    errorSpy.mockRestore();
  });

  it("waits for in-flight user loads before grouping, so a loading socket is keyed by its user", async () => {
    const {addSocket, io, sockets} = makeFakeIo();
    const token = {admin: false, id: "u1"} as DecodedRealtimeToken;
    const loading = addSocket({token});
    addSocket({token});
    let releaseLoad: () => void = () => {};
    (loading.data as {fullUserLoad?: Promise<void>}).fullUserLoad = new Promise<void>((resolve) => {
      releaseLoad = () => {
        (loading.data as {fullUser?: unknown}).fullUser = fullUserOf("u1");
        resolve();
      };
    });
    const read = mock(() => true);

    const done = run(io, makeEntry([read]), () => ({ok: true}));
    releaseLoad();
    await done;

    // One check for the loaded user, one for the token-only socket: never merged.
    expect(read).toHaveBeenCalledTimes(2);
    for (const socket of sockets) {
      expect(socket.emit).toHaveBeenCalledTimes(1);
    }
  });

  it("runs the admin broadcast scope once per user in an admin room and skips denied users", async () => {
    const adminRoom = "sync:fanout|admin";
    const {addSocket, io} = makeFakeIo();
    const a1 = addSocket({fullUser: fullUserOf("A", {admin: true})}, adminRoom);
    const a2 = addSocket({fullUser: fullUserOf("A", {admin: true})}, adminRoom);
    const b = addSocket({fullUser: fullUserOf("B", {admin: true})}, adminRoom);
    const listPermission = mock(() => true);
    const queryFilter = mock((user?: unknown) => (idOf(user) === "B" ? null : {}));
    registerAdminBroadcastScope("FanOutTodo", {
      listPermissions: [listPermission],
      queryFilter,
      readPermissions: [() => true],
    });
    try {
      await emitPayloadToAuthorizedRoom({
        buildPayload: () => ({ok: true}),
        entry: makeEntry([() => true]),
        eventName: "sync:delta",
        fullDocument: {_id: "doc-1", title: "t"},
        io,
        logDebug: () => {},
        room: adminRoom,
      });
    } finally {
      clearAdminBroadcastScopes();
    }

    expect(queryFilter).toHaveBeenCalledTimes(2);
    expect(a1.emit).toHaveBeenCalledTimes(1);
    expect(a2.emit).toHaveBeenCalledTimes(1);
    expect(b.emit).toHaveBeenCalledTimes(0);
  });

  it("checks and builds once per user and emits once on every socket", async () => {
    const {addSocket, io, sockets} = makeFakeIo();
    addSocket({fullUser: fullUserOf("A")});
    addSocket({fullUser: fullUserOf("A")});
    addSocket({fullUser: fullUserOf("A")});
    addSocket({fullUser: fullUserOf("B")});
    const read = mock(() => true);
    const buildPayload = mock((user: unknown) => ({visibleTo: idOf(user)}));

    await run(io, makeEntry([read]), buildPayload);

    expect(read).toHaveBeenCalledTimes(2);
    expect(buildPayload).toHaveBeenCalledTimes(2);
    for (const socket of sockets) {
      expect(socket.emit).toHaveBeenCalledTimes(1);
      expect((socket.emit.mock.calls[0] as unknown[])[0]).toBe("sync:delta");
    }
    expect((sockets[0].emit.mock.calls[0] as unknown[])[1]).toEqual({visibleTo: "A"});
    expect((sockets[2].emit.mock.calls[0] as unknown[])[1]).toEqual({visibleTo: "A"});
    expect((sockets[3].emit.mock.calls[0] as unknown[])[1]).toEqual({visibleTo: "B"});
  });

  it("denies read per user: user A's sockets receive, user B's socket does not", async () => {
    const {addSocket, io, sockets} = makeFakeIo();
    addSocket({fullUser: fullUserOf("A")});
    addSocket({fullUser: fullUserOf("A")});
    addSocket({fullUser: fullUserOf("A")});
    addSocket({fullUser: fullUserOf("B")});
    const read = mock((_method: unknown, user?: {id?: string}) => user?.id !== "B");

    await run(io, makeEntry([read]), (user) => ({visibleTo: idOf(user)}));

    expect(sockets[0].emit).toHaveBeenCalledTimes(1);
    expect(sockets[1].emit).toHaveBeenCalledTimes(1);
    expect(sockets[2].emit).toHaveBeenCalledTimes(1);
    expect(sockets[3].emit).not.toHaveBeenCalled();
  });

  it("drops only user A's group when building A's payload throws, and logs one error", async () => {
    const {addSocket, io, sockets} = makeFakeIo();
    addSocket({fullUser: fullUserOf("A")});
    addSocket({fullUser: fullUserOf("A")});
    addSocket({fullUser: fullUserOf("A")});
    addSocket({fullUser: fullUserOf("B")});

    await run(io, makeEntry([() => true]), (user) => {
      if (idOf(user) === "A") {
        throw new Error("cannot serialize for A");
      }
      return {visibleTo: idOf(user)};
    });

    expect(sockets[0].emit).not.toHaveBeenCalled();
    expect(sockets[1].emit).not.toHaveBeenCalled();
    expect(sockets[2].emit).not.toHaveBeenCalled();
    expect(sockets[3].emit).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  it("does not group two sockets that have no user", async () => {
    const {addSocket, io, sockets} = makeFakeIo();
    addSocket();
    addSocket();
    const read = mock(() => true);

    await run(io, makeEntry([read]), () => ({ok: true}));

    expect(read).toHaveBeenCalledTimes(2);
    expect(sockets[0].emit).toHaveBeenCalledTimes(1);
    expect(sockets[1].emit).toHaveBeenCalledTimes(1);
  });

  it("does not group two full-user sockets whose user has no id", async () => {
    const {addSocket, io, sockets} = makeFakeIo();
    addSocket({fullUser: {email: "a@example.com"}});
    addSocket({fullUser: {email: "b@example.com"}});
    const read = mock(() => true);

    await run(io, makeEntry([read]), () => ({ok: true}));

    expect(read).toHaveBeenCalledTimes(2);
    expect(sockets[0].emit).toHaveBeenCalledTimes(1);
    expect(sockets[1].emit).toHaveBeenCalledTimes(1);
  });

  it("never shares a group between token-only sockets with the same id but different admin claims", async () => {
    const {addSocket, io, sockets} = makeFakeIo();
    addSocket({token: {admin: true, id: "u1"}});
    addSocket({token: {admin: false, id: "u1"}});
    const read = mock((method: unknown, user?: unknown) =>
      Permissions.IsAdmin(method as never, user as never)
    );

    await run(io, makeEntry([read]), () => ({ok: true}));

    expect(read).toHaveBeenCalledTimes(2);
    expect(sockets[0].emit).toHaveBeenCalledTimes(1);
    expect(sockets[1].emit).not.toHaveBeenCalled();
  });

  it("never shares a group between token-only sockets with the same id but different isAnonymous claims", async () => {
    const {addSocket, io} = makeFakeIo();
    addSocket({token: {id: "u1", isAnonymous: true}});
    addSocket({token: {id: "u1", isAnonymous: false}});
    const read = mock(() => true);

    await run(io, makeEntry([read]), () => ({ok: true}));

    expect(read).toHaveBeenCalledTimes(2);
  });

  it("never shares a group between a full-user socket and a token-only socket with the same id", async () => {
    const {addSocket, io, sockets} = makeFakeIo();
    addSocket({fullUser: fullUserOf("u1"), token: {id: "u1"}});
    addSocket({token: {id: "u1"}});
    const read = mock(() => true);

    await run(io, makeEntry([read]), () => ({ok: true}));

    expect(read).toHaveBeenCalledTimes(2);
    expect(sockets[0].emit).toHaveBeenCalledTimes(1);
    expect(sockets[1].emit).toHaveBeenCalledTimes(1);
  });

  it("groups token-only sockets with identical id, admin and isAnonymous claims", async () => {
    const {addSocket, io, sockets} = makeFakeIo();
    addSocket({token: {admin: false, id: "u1"}});
    addSocket({token: {admin: false, id: "u1"}});
    const read = mock(() => true);

    await run(io, makeEntry([read]), () => ({ok: true}));

    expect(read).toHaveBeenCalledTimes(1);
    expect(sockets[0].emit).toHaveBeenCalledTimes(1);
    expect(sockets[1].emit).toHaveBeenCalledTimes(1);
  });

  it("resolves only after every group has been emitted", async () => {
    const {addSocket, io, sockets} = makeFakeIo();
    for (let i = 0; i < 20; i++) {
      addSocket({fullUser: fullUserOf(`user-${i}`)});
    }

    await run(io, makeEntry([() => true]), (user) => ({visibleTo: idOf(user)}));

    for (const socket of sockets) {
      expect(socket.emit).toHaveBeenCalledTimes(1);
    }
  });

  it("does not let a slow user's check delay another user's emit", async () => {
    const {addSocket, io, sockets} = makeFakeIo();
    addSocket({fullUser: fullUserOf("A")});
    addSocket({fullUser: fullUserOf("B")});
    let releaseA: () => void = () => {};
    const gateA = new Promise<boolean>((resolve) => {
      releaseA = () => resolve(true);
    });
    const read = mock((_method: unknown, user?: {id?: string}) =>
      user?.id === "A" ? gateA : true
    );

    const pending = run(io, makeEntry([read]), (user) => ({visibleTo: idOf(user)}));
    try {
      await waitUntil(() => sockets[1].emit.mock.calls.length === 1, {
        label: "user B's emit while A's check is unresolved",
      });
      expect(sockets[0].emit).not.toHaveBeenCalled();
    } finally {
      releaseA();
    }
    await pending;
    expect(sockets[0].emit).toHaveBeenCalledTimes(1);
  });

  it("runs at most 16 permission checks at once across 40 users", async () => {
    const {addSocket, io, sockets} = makeFakeIo();
    for (let i = 0; i < 40; i++) {
      addSocket({fullUser: fullUserOf(`user-${i}`)});
    }
    const releases: Array<() => void> = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const read = mock(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise<void>((resolve) => releases.push(resolve));
      inFlight -= 1;
      return true;
    });

    let finished = false;
    const pending = run(io, makeEntry([read]), () => ({ok: true})).then(() => {
      finished = true;
    });
    try {
      await waitUntil(() => inFlight >= 16, {label: "16 checks in flight"});
      // Let any (forbidden) 17th check start before measuring.
      for (let i = 0; i < 5; i++) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      expect(inFlight).toBe(16);
    } finally {
      // Release checks as they start until the whole fan-out is done.
      while (!finished) {
        for (const release of releases.splice(0)) {
          release();
        }
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }
    await pending;

    expect(maxInFlight).toBe(16);
    expect(read).toHaveBeenCalledTimes(40);
    for (const socket of sockets) {
      expect(socket.emit).toHaveBeenCalledTimes(1);
    }
  });
});

describe("history-lost resync hint", () => {
  interface HintDoc extends IsDeleted {
    title: string;
  }
  class MockStream extends EventEmitter {
    resumeToken: unknown;
    async close(): Promise<void> {
      queueMicrotask(() => this.emit("close"));
    }
  }
  const schema = new Schema<HintDoc>({title: {description: "t", type: String}});
  schema.plugin(isDeletedPlugin);
  schema.plugin(createdUpdatedPlugin);
  schema.plugin(syncPlugin);
  const HintModel: Model<HintDoc> = model<HintDoc>("FanOutHintDoc", schema);
  let watchSpy: ReturnType<typeof spyOn>;
  const streams: MockStream[] = [];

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
    await stopChangeStreamWatcher();
    clearSyncRegistry();
    watchSpy.mockRestore();
  });

  it("is emitted once through io.local.emit and never through top-level io.emit", async () => {
    registerSync({
      config: {scope: {type: "broadcast"}},
      model: HintModel as unknown as Model<unknown>,
      options: {permissions: {read: [() => true]}} as unknown as ModelRouterOptions<unknown>,
      routePath: "/fanouthint",
    });
    const {io, localEmit, topLevelEmit} = makeFakeIo();
    startChangeStreamWatcher(io, {}, true);

    streams[0].emit(
      "error",
      Object.assign(new Error("resume point may no longer be in the oplog"), {
        code: 286,
        codeName: "ChangeStreamHistoryLost",
      })
    );
    await waitUntil(() => watchSpy.mock.calls.length >= 2, {
      label: "the token-less reopen",
      timeoutMs: 3000,
    });

    expect(localEmit).toHaveBeenCalledTimes(1);
    expect(localEmit).toHaveBeenCalledWith(SYNC_RESYNC_EVENT, {reason: "history_lost"});
    expect(SYNC_RESYNC_EVENT).toBe("sync:resync-required");
    expect(topLevelEmit).toHaveBeenCalledTimes(0);
  }, 10_000);
});

describe("emitSyncDeltaForChange serialization", () => {
  const scope = {type: "broadcast"} as const;
  const doc = {_id: "fanout-doc-1", _syncSeq: 7, title: "hello"};
  const stream = resolveStreamForDoc({collectionTag: "fanoutsync", doc, scope});
  const room = syncRoomForStream(stream);
  const change = {
    documentKey: {_id: "fanout-doc-1"},
    fullDocument: doc,
    ns: {coll: "fanoutsync"},
    operationType: "insert",
  } as unknown as Parameters<typeof emitSyncDeltaForChange>[0]["change"];

  const makeSyncEntry = (overrides: {
    syncResponseHandler?: (...args: never[]) => unknown;
    routerResponseHandler?: (...args: never[]) => unknown;
  }): SyncRegistryEntry =>
    ({
      collectionName: "fanoutsyncs",
      collectionTag: "fanoutsync",
      config: {
        scope,
        ...(overrides.syncResponseHandler ? {responseHandler: overrides.syncResponseHandler} : {}),
      },
      modelName: "FanOutSync",
      options: {
        permissions: {read: [() => true]},
        ...(overrides.routerResponseHandler
          ? {responseHandler: overrides.routerResponseHandler}
          : {}),
      },
      routePath: "/fanoutsync",
    }) as unknown as SyncRegistryEntry;

  const addThreeUsers = (fake: FakeIo): void => {
    for (const id of ["A", "B", "C"]) {
      fake.addSocket({fullUser: fullUserOf(id)}, room);
    }
  };

  beforeAll(async () => {
    await setupDb();
  });

  it("serializes once per change with a sync responseHandler and no router handler", async () => {
    const fake = makeFakeIo();
    addThreeUsers(fake);
    const syncHandler = mock((plain: Record<string, unknown>) => ({...plain, shaped: true}));

    await emitSyncDeltaForChange({
      change,
      docId: "fanout-doc-1",
      entry: makeSyncEntry({syncResponseHandler: syncHandler as never}),
      io: fake.io,
      logDebug: () => {},
    });

    expect(syncHandler).toHaveBeenCalledTimes(1);
    for (const socket of fake.sockets) {
      expect(socket.emit).toHaveBeenCalledTimes(1);
    }
  });

  it("reuses the serialized data for the admin-broadcast stream", async () => {
    const fake = makeFakeIo();
    addThreeUsers(fake);
    const adminRoom = syncRoomForStream(adminBroadcastStream("fanoutsync"));
    const adminSocket = fake.addSocket({fullUser: fullUserOf("Admin", {admin: true})}, adminRoom);
    const syncHandler = mock((plain: Record<string, unknown>) => ({...plain, shaped: true}));
    const entry = makeSyncEntry({syncResponseHandler: syncHandler as never});
    (entry.config as {adminBroadcast?: boolean}).adminBroadcast = true;

    await emitSyncDeltaForChange({
      change,
      docId: "fanout-doc-1",
      entry,
      io: fake.io,
      logDebug: () => {},
    });

    expect(syncHandler).toHaveBeenCalledTimes(1);
    expect(adminSocket.emit).toHaveBeenCalledTimes(1);
    for (const socket of fake.sockets) {
      expect(socket.emit).toHaveBeenCalledTimes(1);
    }
  });

  it("serializes once per user when a modelRouter responseHandler is present", async () => {
    const fake = makeFakeIo();
    addThreeUsers(fake);
    const routerHandler = mock((d: unknown) => d);

    await emitSyncDeltaForChange({
      change,
      docId: "fanout-doc-1",
      entry: makeSyncEntry({routerResponseHandler: routerHandler as never}),
      io: fake.io,
      logDebug: () => {},
    });

    expect(routerHandler).toHaveBeenCalledTimes(3);
    for (const socket of fake.sockets) {
      expect(socket.emit).toHaveBeenCalledTimes(1);
    }
  });

  it("emits the sync:delta payload unchanged", async () => {
    const fake = makeFakeIo();
    addThreeUsers(fake);

    await emitSyncDeltaForChange({
      change,
      docId: "fanout-doc-1",
      entry: makeSyncEntry({}),
      io: fake.io,
      logDebug: () => {},
    });

    const [event, payload] = fake.sockets[0].emit.mock.calls[0] as [string, unknown];
    expect(event).toBe("sync:delta");
    const literal = {
      collection: "fanoutsync",
      data: {_id: "fanout-doc-1", _syncSeq: 7, id: "fanout-doc-1", title: "hello"},
      frontierSeq: 0,
      id: "fanout-doc-1",
      method: "create",
      seq: 7,
      stream,
    };
    expect(payload).toEqual(literal);
    // Wire bytes as emitted before grouping: delta fields, then `data` last, `id` appended
    // to the document by ensureApiId. A string, because lint sorts object-literal keys.
    expect(JSON.stringify(payload)).toBe(
      '{"collection":"fanoutsync","frontierSeq":0,"id":"fanout-doc-1","method":"create",' +
        '"seq":7,"stream":"fanoutsync|all","data":{"_id":"fanout-doc-1","_syncSeq":7,' +
        '"title":"hello","id":"fanout-doc-1"}}'
    );
    for (const socket of fake.sockets) {
      expect((socket.emit.mock.calls[0] as unknown[])[1]).toEqual(literal);
    }
  });
});
