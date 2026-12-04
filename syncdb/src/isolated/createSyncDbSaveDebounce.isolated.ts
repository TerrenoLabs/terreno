/**
 * Isolated test (own `bun test` process): under plain Bun the default persister
 * factory resolves to the in-memory fallback, so `mock.module` swaps in the web
 * factory to make `createSyncDb({saveDebounceMs})` observable. The swap is global
 * for the process, so this must not share a test pass with the rest of the suite.
 */
import "fake-indexeddb/auto";

import {afterEach, describe, expect, it, mock} from "bun:test";

import * as defaultFactoryModule from "../persisters/defaultPersisterFactory";
import {createDefaultPersisterFactory as createWebPersisterFactory} from "../persisters/defaultPersisterFactory.web";

mock.module("../persisters/defaultPersisterFactory", () => ({
  ...defaultFactoryModule,
  createDefaultPersisterFactory: createWebPersisterFactory,
}));

import {createSyncDb, type SyncDbConfig} from "../client";
import {createAesGcmCodec} from "../crypto/aesGcmCodec";
import {createFakeTransport} from "../testing/fakeTransport";

let nameCounter = 0;

interface Harness {
  config: SyncDbConfig;
}

// A signed-in user with an HTTP channel that serves no streams, so start() settles
// without a server and the only storage writes are the ones under test.
const makeHarness = (overrides: Partial<SyncDbConfig> = {}): Harness => {
  nameCounter += 1;
  return {
    config: {
      authProvider: {
        getToken: async (): Promise<string> => "token",
        getUserId: async (): Promise<string> => "u1",
        onAuthChange: (): (() => void) => (): void => {},
      },
      collections: ["todos"],
      httpChannel: {
        fetchEntities: async () => ({entities: []}),
        fetchKeyMaterial: async () => {
          throw new Error("key material not expected in this test");
        },
        fetchSnapshotPage: async ({stream}) => ({
          cursor: 0,
          entities: [],
          frontierSeq: 0,
          hasMore: false,
          oldestRetainedSeq: 0,
          stream,
        }),
        fetchStreams: async () => [],
        sendMutation: async () => {
          throw new Error("HTTP mutate not expected in this test");
        },
      },
      name: `save-debounce-${nameCounter}`,
      reconcileIntervalMs: 0,
      transport: createFakeTransport(),
      ...overrides,
    },
  };
};
describe("createSyncDb saveDebounceMs", () => {
  const DEFAULT_DEBOUNCE_MS = 500;
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;

  afterEach(() => {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  });

  interface HeldTimer {
    fn: () => void;
    handle: ReturnType<typeof setTimeout>;
    fired: boolean;
  }

  interface DebounceHarness {
    config: SyncDbConfig;
    /** Starts the client, firing held debounce timers so a startup save cannot stall it. */
    start: (client: ReturnType<typeof createSyncDb>) => Promise<void>;
    /** How many default-length (500 ms) debounce timers the persister has armed so far. */
    armedCount: () => number;
    /** Debounce timers armed and neither fired nor cleared. */
    pendingCount: () => number;
    /** Fires every pending debounce timer, as if its delay had elapsed. */
    fireHeld: () => void;
    /** Number of "content" writes whose stored snapshot contains `marker`. */
    writesContaining: (marker: string) => number;
    /** Resolves once a "content" write containing `marker` has been stored. */
    whenWritten: (marker: string) => Promise<void>;
    /** Resolves when a debounce timer is next armed. */
    nextTimerArmed: () => Promise<void>;
  }

  // Debounce timers (the default 500 ms) are held and fired by hand; every other
  // timer runs for real, so the client's startup is not stalled by fake timers.
  // A write is identified by decoding the stored snapshot and looking for a
  // marker title, so a late startup save cannot be mistaken for the create's.
  const makeDebounceHarness = async (
    overrides: Partial<SyncDbConfig> = {}
  ): Promise<DebounceHarness> => {
    const key = await crypto.subtle.generateKey({length: 256, name: "AES-GCM"}, false, [
      "encrypt",
      "decrypt",
    ]);
    const codec = createAesGcmCodec({key});
    const snapshots: string[] = [];
    const waiters: Array<{marker: string; resolve: () => void}> = [];
    const held: HeldTimer[] = [];
    let armedTotal = 0;
    let wakeArmed: (() => void) | undefined;
    let armed = new Promise<void>((resolve) => {
      wakeArmed = resolve;
    });
    globalThis.setTimeout = ((fn: () => void, delay?: number, ...args: unknown[]) => {
      if (delay !== DEFAULT_DEBOUNCE_MS) {
        return realSetTimeout(fn, delay, ...args);
      }
      const handle = realSetTimeout(() => {}, 2 ** 30);
      held.push({fired: false, fn, handle});
      armedTotal += 1;
      wakeArmed?.();
      armed = new Promise<void>((resolve) => {
        wakeArmed = resolve;
      });
      return handle;
    }) as unknown as typeof setTimeout;
    globalThis.clearTimeout = ((handle: ReturnType<typeof setTimeout>) => {
      const entry = held.find((timer) => timer.handle === handle);
      if (entry) {
        entry.fired = true;
      }
      realClearTimeout(handle);
    }) as unknown as typeof clearTimeout;
    const fireHeld = (): void => {
      for (const timer of held.filter((entry) => !entry.fired)) {
        timer.fired = true;
        realClearTimeout(timer.handle);
        timer.fn();
      }
    };
    const harness = makeHarness({
      idbGetImpl: (async () => undefined) as unknown as SyncDbConfig["idbGetImpl"],
      idbSetImpl: (async ({key: name, value}: {key: string; value: unknown}) => {
        if (name !== "content") {
          return;
        }
        const text = await codec.decode(value as Uint8Array);
        snapshots.push(text);
        for (const waiter of waiters) {
          if (text.includes(waiter.marker)) {
            waiter.resolve();
          }
        }
      }) as unknown as SyncDbConfig["idbSetImpl"],
      keyProvider: {getKey: async (): Promise<CryptoKey> => key},
      // Left unset so createSyncDb builds the (swapped-in) default factory itself.
      persisterFactory: undefined,
      ...overrides,
    });
    return {
      armedCount: (): number => armedTotal,
      config: harness.config,
      fireHeld,
      nextTimerArmed: (): Promise<void> => armed,
      pendingCount: (): number => held.filter((entry) => !entry.fired).length,
      start: async (client): Promise<void> => {
        let isStarted = false;
        const started = client.start().then(() => {
          isStarted = true;
        });
        while (!isStarted) {
          fireHeld();
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        await started;
      },
      whenWritten: (marker: string): Promise<void> => {
        if (snapshots.some((text) => text.includes(marker))) {
          return Promise.resolve();
        }
        return new Promise<void>((resolve) => {
          waiters.push({marker, resolve});
        });
      },
      writesContaining: (marker: string): number =>
        snapshots.filter((text) => text.includes(marker)).length,
    };
  };

  it("saveDebounceMs: 0 writes a create to storage with no debounce timer armed", async () => {
    const debounce = await makeDebounceHarness({saveDebounceMs: 0});
    const client = createSyncDb(debounce.config);
    await debounce.start(client);
    client.mutate({
      collection: "todos",
      data: {title: "zero-debounce-marker"},
      operation: "create",
    });
    // With the default 500 ms the write waits on a debounce timer instead of happening now.
    expect(debounce.armedCount()).toBe(0);
    await debounce.whenWritten("zero-debounce-marker");
    expect(debounce.writesContaining("zero-debounce-marker")).toBeGreaterThanOrEqual(1);
    await client.stop();
  }, 2000);

  it("omitting saveDebounceMs keeps the 500 ms default: no write until it elapses", async () => {
    const debounce = await makeDebounceHarness();
    const client = createSyncDb(debounce.config);
    await debounce.start(client);
    client.mutate({
      collection: "todos",
      data: {title: "default-debounce-marker"},
      operation: "create",
    });
    // Let the save reach its debounce wait (real macrotask turns; no timer elapses).
    for (let i = 0; i < 10; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect(debounce.pendingCount()).toBeGreaterThanOrEqual(1);
    expect(debounce.writesContaining("default-debounce-marker")).toBe(0);
    debounce.fireHeld();
    await debounce.whenWritten("default-debounce-marker");
    expect(debounce.writesContaining("default-debounce-marker")).toBeGreaterThanOrEqual(1);
    await client.stop();
  }, 2000);
});
