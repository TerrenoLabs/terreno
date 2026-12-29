import {afterEach, beforeEach, describe, expect, it, spyOn} from "bun:test";

import {createSyncDb, type SyncDbConfig} from "./client";
import {memoryPersisterFactory} from "./persisters/memoryPersister";
import {createFakeTransport} from "./testing/fakeTransport";
import type {AuthProvider} from "./types";

let nameCounter = 0;
const uniqueName = (): string => {
  nameCounter += 1;
  return `signout-warning-${nameCounter}-${Math.random().toString(36).slice(2)}`;
};

const makeAuthProvider = (userId: string | null): AuthProvider => ({
  getToken: async (): Promise<string> => "token",
  getUserId: async (): Promise<string | null> => userId,
  onAuthChange: (): (() => void) => () => {},
});

const makeConfig = (overrides: Partial<SyncDbConfig> = {}): SyncDbConfig => ({
  authProvider: makeAuthProvider("u1"),
  collections: ["todos"],
  name: uniqueName(),
  persisterFactory: memoryPersisterFactory,
  reconcileIntervalMs: 0,
  transport: createFakeTransport(),
  ...overrides,
});

const warnedAboutWipe = (calls: unknown[][]): unknown[][] =>
  calls.filter((args) => args.some((arg) => String(arg).includes("wipeOnSignOut")));

describe("createSyncDb signOut wipeOnSignOut warning", () => {
  let warnSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    warnSpy = spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  it("keeps data and warns once when wipeOnSignOut is unset", async () => {
    const name = uniqueName();
    const client = createSyncDb(makeConfig({name}));
    await client.start();
    client.store.upsertEntity({collection: "todos", data: {title: "kept"}, id: "t1"});

    await client.signOut();

    const warnings = warnedAboutWipe(warnSpy.mock.calls);
    expect(warnings).toHaveLength(1);
    expect(warnings[0].join(" ")).toContain("59");

    const reopened = createSyncDb(makeConfig({name}));
    await reopened.start();
    expect(reopened.store.listEntities({collection: "todos"})).toHaveLength(1);
    expect(reopened.store.getLastUserId()).toBe("u1");
    await reopened.stop();
  });

  it("warns once per client across repeated signOut calls", async () => {
    const client = createSyncDb(makeConfig());
    await client.start();

    await client.signOut();
    await client.signOut();

    expect(warnedAboutWipe(warnSpy.mock.calls)).toHaveLength(1);
  });

  it("wipes with no warning when wipeOnSignOut is true", async () => {
    const client = createSyncDb(makeConfig({wipeOnSignOut: true}));
    await client.start();
    client.store.upsertEntity({collection: "todos", data: {title: "gone"}, id: "t1"});

    await client.signOut();

    expect(client.store.listEntities({collection: "todos", includeDeleted: true})).toEqual([]);
    expect(warnedAboutWipe(warnSpy.mock.calls)).toHaveLength(0);
  });

  it("keeps data with no warning when wipeOnSignOut is false", async () => {
    const client = createSyncDb(makeConfig({wipeOnSignOut: false}));
    await client.start();
    client.store.upsertEntity({collection: "todos", data: {title: "kept"}, id: "t1"});

    await client.signOut();

    expect(client.store.listEntities({collection: "todos"})).toHaveLength(1);
    expect(warnedAboutWipe(warnSpy.mock.calls)).toHaveLength(0);
  });

  it("does not warn when no user is signed in", async () => {
    const client = createSyncDb(makeConfig());

    await client.signOut();

    expect(warnedAboutWipe(warnSpy.mock.calls)).toHaveLength(0);
  });
});
