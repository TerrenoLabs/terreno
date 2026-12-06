import {afterAll, afterEach, beforeAll, describe, expect, it} from "bun:test";
import {mkdtempSync, readFileSync, rmSync} from "node:fs";
import net from "node:net";
import {tmpdir} from "node:os";
import path from "node:path";

import {MongoMemoryReplSet, MongoMemoryServer} from "mongodb-memory-server-core";

import type {CliIo} from "../io";
import {defaultMongoDeps, ensureDevMongo, isLoopbackOnlyUri, pinSeedUri, probeMongo} from "./mongo";

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const {port} = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
    server.on("error", reject);
  });

interface FakeSpawn {
  command: string[];
  kills: string[];
}

describe("probeMongo / ensureDevMongo", () => {
  let replSet: MongoMemoryReplSet;
  let standalone: MongoMemoryServer;
  let dataDir: string;
  let stdoutLines: string[];
  const cleanups: Array<() => Promise<void>> = [];

  const io = (): CliIo => ({
    cwd: dataDir,
    env: {},
    fetch: (async () => new Response()) as unknown as typeof fetch,
    stderr: () => {},
    stdout: (line: string) => {
      stdoutLines.push(line);
    },
  });

  const portOf = (uri: string): number =>
    Number(new URL(uri.replace("mongodb://", "http://")).port);

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({replSet: {count: 1, name: "rs0"}});
    standalone = await MongoMemoryServer.create();
  }, 120_000);

  afterAll(async () => {
    await replSet.stop();
    await standalone.stop();
  });

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) {
      await cleanup();
    }
    rmSync(dataDir, {force: true, recursive: true});
  });

  const setup = (): void => {
    dataDir = mkdtempSync(path.join(tmpdir(), "terreno-dev-mongo-"));
    stdoutLines = [];
  };

  /** A spawner that brings up a real replica set on the port mongod was asked to use. */
  const fakeDeps = (
    calls: FakeSpawn[],
    resolveBinary = async (): Promise<string> => "/fake/mongod"
  ) => ({
    resolveBinary,
    spawn: (options: {command: string[]}) => {
      const call: FakeSpawn = {command: options.command, kills: []};
      calls.push(call);
      const portIndex = options.command.indexOf("--port");
      const port = Number(options.command[portIndex + 1]);
      const started = MongoMemoryReplSet.create({
        instanceOpts: [{port}],
        replSet: {count: 1, name: "rs0"},
      });
      let resolveExit: (code: number) => void = () => {};
      const exited = new Promise<number>((resolve) => {
        resolveExit = resolve;
      });
      cleanups.push(async () => {
        await (await started).stop();
      });
      return {
        exited,
        kill: (signal: string): void => {
          call.kills.push(signal);
          void started.then((set) => set.stop()).then(() => resolveExit(0));
        },
      };
    },
  });

  it("classifies a replica set named rs0", async () => {
    setup();
    const result = await probeMongo({uri: replSet.getUri()});
    expect(result.kind).toBe("replicaSet");
    expect(result.setName).toBe("rs0");
  });

  it("classifies a standalone server", async () => {
    setup();
    const result = await probeMongo({uri: standalone.getUri()});
    expect(result.kind).toBe("standalone");
  });

  it("classifies a set whose name differs from replicaSet= as wrongSetName", async () => {
    setup();
    const base = replSet.getUri().split("?")[0];
    const result = await probeMongo({uri: `${base}?replicaSet=other`});
    expect(result.kind).toBe("wrongSetName");
    expect(result.setName).toBe("rs0");
  });

  it("classifies a closed port as unreachable", async () => {
    setup();
    const port = await freePort();
    const result = await probeMongo({uri: `mongodb://127.0.0.1:${port}/app?replicaSet=rs0`});
    expect(result.kind).toBe("unreachable");
  }, 20_000);

  it("uses a running replica set without spawning anything", async () => {
    setup();
    const calls: FakeSpawn[] = [];
    let resolved = 0;
    const result = await ensureDevMongo({
      dataDir,
      deps: fakeDeps(calls, async () => {
        resolved += 1;
        return "/fake/mongod";
      }),
      io: io(),
      uri: replSet.getUri(),
    });
    expect(result.managed).toBe(false);
    expect(calls.length).toBe(0);
    expect(resolved).toBe(0);
    await result.stop();
    // stop() on an unmanaged instance must not touch the server.
    expect((await probeMongo({uri: replSet.getUri()})).kind).toBe("replicaSet");
  }, 30_000);

  it("starts mongod with replica set args when nothing listens on a loopback port", async () => {
    setup();
    const port = await freePort();
    const calls: FakeSpawn[] = [];
    let resolved = 0;
    const deps = fakeDeps(calls, async () => {
      resolved += 1;
      return "/fake/mongod";
    });
    const result = await ensureDevMongo({
      dataDir,
      deps,
      io: io(),
      uri: `mongodb://127.0.0.1:${port}/myapp?replicaSet=rs0`,
    });
    expect(result.managed).toBe(true);
    expect(resolved).toBe(1);
    expect(calls.length).toBe(1);
    const command = calls[0]?.command ?? [];
    expect(command[0]).toBe("/fake/mongod");
    expect(command.join(" ")).toContain("--replSet rs0");
    expect(command.join(" ")).toContain(`--port ${port}`);
    expect(command.join(" ")).toContain(`--dbpath ${path.join(dataDir, "mongo")}`);
    expect(command.join(" ")).toContain("--bind_ip 127.0.0.1");
    expect(result.uri).toBe(`mongodb://127.0.0.1:${port}/myapp?replicaSet=rs0`);
    await result.stop();
    expect(calls[0]?.kills).toEqual(["SIGTERM"]);
  }, 60_000);

  it("rewrites a localhost host to 127.0.0.1 and keeps port, database, and options", async () => {
    setup();
    const port = await freePort();
    const calls: FakeSpawn[] = [];
    const result = await ensureDevMongo({
      dataDir,
      deps: fakeDeps(calls),
      io: io(),
      uri: `mongodb://localhost:${port}/terreno-example?replicaSet=rs0`,
    });
    expect(result.managed).toBe(true);
    expect(result.uri).toBe(`mongodb://127.0.0.1:${port}/terreno-example?replicaSet=rs0`);
    expect(portOf(result.uri)).toBe(port);
    await result.stop();
  }, 60_000);

  it("prints the one-time download notice before resolving the binary", async () => {
    setup();
    const port = await freePort();
    const calls: FakeSpawn[] = [];
    let sawNoticeBeforeResolve = false;
    const result = await ensureDevMongo({
      dataDir,
      deps: fakeDeps(calls, async () => {
        sawNoticeBeforeResolve = stdoutLines.includes(
          "Downloading MongoDB (one time, about 100 MB)..."
        );
        return "/fake/mongod";
      }),
      io: io(),
      uri: `mongodb://127.0.0.1:${port}/app?replicaSet=rs0`,
    });
    expect(sawNoticeBeforeResolve).toBe(true);
    await result.stop();
  }, 60_000);

  it("never starts mongod for a non-loopback host", async () => {
    setup();
    const calls: FakeSpawn[] = [];
    let resolved = 0;
    const attempt = ensureDevMongo({
      dataDir,
      deps: fakeDeps(calls, async () => {
        resolved += 1;
        return "/fake/mongod";
      }),
      io: io(),
      uri: "mongodb://db.internal.example:27017/app?replicaSet=rs0",
    });
    await expect(attempt).rejects.toThrow(
      "Cannot reach MongoDB at db.internal.example:27017. terreno dev only starts a local MongoDB; check MONGO_URI in backend/.env."
    );
    expect(calls.length).toBe(0);
    expect(resolved).toBe(0);
  }, 30_000);

  it("never starts mongod for an unreachable mongodb+srv URI", async () => {
    setup();
    const calls: FakeSpawn[] = [];
    const attempt = ensureDevMongo({
      dataDir,
      deps: fakeDeps(calls),
      io: io(),
      uri: "mongodb+srv://cluster.invalid.example/app",
    });
    await expect(attempt).rejects.toThrow("terreno dev only starts a local MongoDB");
    expect(calls.length).toBe(0);
  }, 30_000);

  it("reports a binary download failure with the cause", async () => {
    setup();
    const port = await freePort();
    const calls: FakeSpawn[] = [];
    const attempt = ensureDevMongo({
      dataDir,
      deps: fakeDeps(calls, async () => {
        throw new Error("offline");
      }),
      io: io(),
      uri: `mongodb://127.0.0.1:${port}/app?replicaSet=rs0`,
    });
    await expect(attempt).rejects.toThrow(
      "Could not download a MongoDB binary for this platform (offline). Install MongoDB yourself and start it with --replSet rs0, or set MONGO_URI to a replica set."
    );
    expect(calls.length).toBe(0);
  }, 30_000);
});

describe("isLoopbackOnlyUri / pinSeedUri", () => {
  it("accepts only loopback hosts and rejects SRV and mixed host lists", () => {
    expect(isLoopbackOnlyUri("mongodb://127.0.0.1:27017/app?replicaSet=rs0")).toBe(true);
    expect(isLoopbackOnlyUri("mongodb://u:p@localhost:1,[::1]:2/app")).toBe(true);
    expect(isLoopbackOnlyUri("mongodb://127.0.0.1:27017,db.example:27017/app")).toBe(false);
    expect(isLoopbackOnlyUri("mongodb+srv://localhost/app")).toBe(false);
    expect(isLoopbackOnlyUri("mongodb://db.example/app")).toBe(false);
  });

  it("adds directConnection=true once", () => {
    expect(pinSeedUri("mongodb://127.0.0.1:1/app")).toBe(
      "mongodb://127.0.0.1:1/app?directConnection=true"
    );
    expect(pinSeedUri("mongodb://127.0.0.1:1/app?replicaSet=rs0")).toBe(
      "mongodb://127.0.0.1:1/app?replicaSet=rs0&directConnection=true"
    );
    expect(pinSeedUri("mongodb://h/app?directConnection=false")).toBe(
      "mongodb://h/app?directConnection=false"
    );
  });
});

describe("ensureDevMongo cancellation", () => {
  it("stops the mongod it started when cancelled while waiting for the primary", async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), "terreno-dev-cancel-"));
    const port = await freePort();
    const kills: string[] = [];
    let cancelled = false;
    const deps = {
      resolveBinary: async (): Promise<string> => "/fake/mongod",
      spawn: () => {
        let resolveExit: (code: number) => void = () => {};
        const exited = new Promise<number>((resolve) => {
          resolveExit = resolve;
        });
        setTimeout(() => {
          cancelled = true;
        }, 100);
        return {
          exited,
          kill: (signal: string): void => {
            kills.push(signal);
            resolveExit(143);
          },
        };
      },
    };
    await expect(
      ensureDevMongo({
        dataDir,
        deps: deps as never,
        io: {cwd: dataDir, env: {}, fetch, stderr: () => {}, stdout: () => {}} as never,
        isCancelled: () => cancelled,
        uri: `mongodb://127.0.0.1:${port}/app?replicaSet=rs0`,
      })
    ).rejects.toThrow("Cancelled");
    expect(kills).toEqual(["SIGTERM"]);
    rmSync(dataDir, {force: true, recursive: true});
  }, 30_000);
});

describe("ensureDevMongo when mongod exits early", () => {
  it("reports the early exit and keeps mongod's output in mongod.log", async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), "terreno-dev-exit-"));
    const port = await freePort();
    const deps = {
      resolveBinary: async (): Promise<string> => "/fake/mongod",
      spawn: (options: {onLine: (line: string) => void}) => {
        options.onLine("Address already in use");
        return {exited: Promise.resolve(48), kill: (): void => {}};
      },
    };
    await expect(
      ensureDevMongo({
        dataDir,
        deps: deps as never,
        io: {cwd: dataDir, env: {}, fetch, stderr: () => {}, stdout: () => {}} as never,
        uri: `mongodb://127.0.0.1:${port}/app?replicaSet=rs0`,
      })
    ).rejects.toThrow("mongod exited before it was ready");
    expect(readFileSync(path.join(dataDir, "mongod.log"), "utf8")).toContain(
      "Address already in use"
    );
    rmSync(dataDir, {force: true, recursive: true});
  }, 30_000);
});

describe("defaultMongoDeps", () => {
  it("resolves the mongod binary from mongodb-memory-server's cache", async () => {
    const spawn = (): never => {
      throw new Error("not used");
    };
    const deps = defaultMongoDeps(spawn);
    expect(deps.spawn).toBe(spawn);
    expect(path.basename(await deps.resolveBinary())).toContain("mongod");
  }, 120_000);
});
