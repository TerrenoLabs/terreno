import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, it} from "bun:test";
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";

import {MongoMemoryReplSet, MongoMemoryServer} from "mongodb-memory-server-core";
import {defaultMongoUri} from "../dev/mongo";
import type {CliIo} from "../io";
import {parseArgs} from "../parseArgs";
import {runDevCommand} from "./dev";

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 1));

describe("terreno dev MongoDB handling", () => {
  let replSet: MongoMemoryReplSet;
  let standalone: MongoMemoryServer;
  let root: string;
  let stdoutLines: string[];
  let stderrLines: string[];
  let spawns: Array<{env: Record<string, string>; exit: (code: number) => void}>;
  let signalHandler: ((signal: string) => void) | undefined;
  let env: Record<string, string>;

  const hostPort = (uri: string): string => {
    const url = new URL(uri.replace("mongodb://", "http://"));
    return `${url.hostname}:${url.port}`;
  };

  const deps = () => ({
    fetch: (async () => new Response("{}", {status: 200})) as unknown as typeof fetch,
    onSignal: (handler: (signal: string) => void): (() => void) => {
      signalHandler = handler;
      return (): void => {
        signalHandler = undefined;
      };
    },
    sleep: async (): Promise<void> => {
      await tick();
    },
    spawn: (options: {env: Record<string, string>}) => {
      let resolveExit: (code: number) => void = () => {};
      const exited = new Promise<number>((resolve) => {
        resolveExit = resolve;
      });
      spawns.push({env: options.env, exit: resolveExit});
      return {
        exited,
        kill: (): void => resolveExit(143),
      };
    },
  });

  const run = (args: string[]): Promise<number> => {
    const io: CliIo = {
      cwd: root,
      env,
      fetch: (async () => new Response()) as unknown as typeof fetch,
      stderr: (line: string) => {
        stderrLines.push(line);
      },
      stdout: (line: string) => {
        stdoutLines.push(line);
      },
    };
    return runDevCommand(parseArgs(["dev", ...args]), io, false, deps() as never);
  };

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({replSet: {count: 1, name: "rs0"}});
    standalone = await MongoMemoryServer.create();
  }, 120_000);

  afterAll(async () => {
    await replSet.stop();
    await standalone.stop();
  });

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "terreno-dev-mongo-cmd-"));
    mkdirSync(path.join(root, "backend"), {recursive: true});
    mkdirSync(path.join(root, "frontend"), {recursive: true});
    writeFileSync(
      path.join(root, "backend", "package.json"),
      JSON.stringify({scripts: {dev: "bun run src/index.ts"}})
    );
    writeFileSync(
      path.join(root, "frontend", "package.json"),
      JSON.stringify({scripts: {web: "expo start --web"}})
    );
    stdoutLines = [];
    stderrLines = [];
    spawns = [];
    signalHandler = undefined;
    env = {};
  });

  afterEach(() => {
    rmSync(root, {force: true, recursive: true});
  });

  it("exits 1 before starting children when MONGO_URI is a standalone server", async () => {
    env.MONGO_URI = standalone.getUri();
    const code = await run([]);
    expect(code).toBe(1);
    expect(stderrLines.join("\n")).toContain(
      `MongoDB at ${hostPort(standalone.getUri())} is a standalone server. Terreno sync and realtime need a replica set. Stop it and run terreno dev again (it starts one for you), or restart it with --replSet rs0 and run rs.initiate().`
    );
    expect(spawns.length).toBe(0);
  }, 30_000);

  it("reads MONGO_URI from backend/.env when the environment has none", async () => {
    writeFileSync(path.join(root, "backend", ".env"), `MONGO_URI=${standalone.getUri()}\n`);
    const code = await run([]);
    expect(code).toBe(1);
    expect(stderrLines.join("\n")).toContain("is a standalone server");
    expect(spawns.length).toBe(0);
  }, 30_000);

  it("exits 1 when the replica set name differs from replicaSet=", async () => {
    const base = replSet.getUri().split("?")[0];
    env.MONGO_URI = `${base}?replicaSet=other`;
    const code = await run([]);
    expect(code).toBe(1);
    expect(stderrLines.join("\n")).toContain(
      `MongoDB at ${hostPort(replSet.getUri())} is replica set "rs0" but MONGO_URI asks for "other". Change replicaSet= in backend/.env.`
    );
    expect(spawns.length).toBe(0);
  }, 30_000);

  it("exits 1 for an unreachable non-loopback host and starts nothing", async () => {
    env.MONGO_URI = "mongodb://db.internal.example:27017/app?replicaSet=rs0";
    const code = await run([]);
    expect(code).toBe(1);
    expect(stderrLines.join("\n")).toContain(
      "Cannot reach MongoDB at db.internal.example:27017. terreno dev only starts a local MongoDB; check MONGO_URI in backend/.env."
    );
    expect(spawns.length).toBe(0);
  }, 30_000);

  it("uses a running replica set, prints the banner, and passes MONGO_URI to the children", async () => {
    env.MONGO_URI = replSet.getUri();
    const result = run([]);
    for (let i = 0; i < 5000 && !stdoutLines.join("\n").includes("Ready"); i += 1) {
      await tick();
    }
    expect(stdoutLines.join("\n")).toContain(`Using MongoDB at ${hostPort(replSet.getUri())}`);
    expect(spawns.length).toBe(2);
    for (const spawned of spawns) {
      expect(spawned.env.MONGO_URI).toBe(replSet.getUri());
    }
    signalHandler?.("SIGINT");
    expect(await result).toBe(0);
  }, 30_000);
});

describe("terreno dev MongoDB URI resolution and managed run", () => {
  let root: string;
  let stdoutLines: string[];
  let spawns: Array<{env: Record<string, string>; exit: (code: number) => void}>;
  let signalHandler: ((signal: string) => void) | undefined;
  let env: Record<string, string>;
  let ensureCalls: Array<{dataDir: string; uri: string}>;
  let stopped: number;

  const run = (args: string[], managedUri: string): Promise<number> => {
    const io: CliIo = {
      cwd: root,
      env,
      fetch: (async () => new Response()) as unknown as typeof fetch,
      stderr: () => {},
      stdout: (line: string) => {
        stdoutLines.push(line);
      },
    };
    const deps = {
      ensureMongo: async (options: {dataDir: string; uri: string}) => {
        ensureCalls.push({dataDir: options.dataDir, uri: options.uri});
        return {
          managed: true,
          stop: async (): Promise<void> => {
            stopped += 1;
          },
          uri: managedUri,
        };
      },
      fetch: (async () => new Response("{}", {status: 200})) as unknown as typeof fetch,
      onSignal: (handler: (signal: string) => void): (() => void) => {
        signalHandler = handler;
        return (): void => {
          signalHandler = undefined;
        };
      },
      sleep: async (): Promise<void> => {
        await tick();
      },
      spawn: (options: {env: Record<string, string>}) => {
        let resolveExit: (code: number) => void = () => {};
        const exited = new Promise<number>((resolve) => {
          resolveExit = resolve;
        });
        spawns.push({env: options.env, exit: resolveExit});
        return {exited, kill: (): void => resolveExit(143)};
      },
    };
    return runDevCommand(parseArgs(["dev", ...args]), io, false, deps as never);
  };

  const finish = async (result: Promise<number>): Promise<number> => {
    for (let i = 0; i < 5000 && !stdoutLines.join("\n").includes("Ready"); i += 1) {
      await tick();
    }
    signalHandler?.("SIGINT");
    return await result;
  };

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "my-cool-app-"));
    mkdirSync(path.join(root, "backend"), {recursive: true});
    mkdirSync(path.join(root, "frontend"), {recursive: true});
    writeFileSync(
      path.join(root, "backend", "package.json"),
      JSON.stringify({scripts: {dev: "bun run src/index.ts"}})
    );
    writeFileSync(
      path.join(root, "frontend", "package.json"),
      JSON.stringify({scripts: {web: "expo start --web"}})
    );
    stdoutLines = [];
    spawns = [];
    ensureCalls = [];
    stopped = 0;
    signalHandler = undefined;
    env = {};
  });

  afterEach(() => {
    rmSync(root, {force: true, recursive: true});
  });

  it("defaultMongoUri uses the backend's parent directory name with hyphens as underscores", () => {
    expect(defaultMongoUri("/work/my-cool-app/backend")).toBe(
      "mongodb://127.0.0.1:27017/my_cool_app?replicaSet=rs0"
    );
    expect(defaultMongoUri("/work/plain/backend")).toBe(
      "mongodb://127.0.0.1:27017/plain?replicaSet=rs0"
    );
  });

  it("falls back to the default URI when neither the environment nor backend/.env sets one", async () => {
    const name = path.basename(root).replace(/-/g, "_");
    const code = await finish(run([], "mongodb://127.0.0.1:27017/x?replicaSet=rs0"));
    expect(code).toBe(0);
    expect(ensureCalls[0]?.uri).toBe(`mongodb://127.0.0.1:27017/${name}?replicaSet=rs0`);
  });

  it("prefers process.env.MONGO_URI over backend/.env", async () => {
    writeFileSync(
      path.join(root, "backend", ".env"),
      "MONGO_URI=mongodb://127.0.0.1:27018/fromfile?replicaSet=rs0\n"
    );
    env.MONGO_URI = "mongodb://127.0.0.1:27019/fromenv?replicaSet=rs0";
    await finish(run([], "mongodb://127.0.0.1:27019/fromenv?replicaSet=rs0"));
    expect(ensureCalls[0]?.uri).toBe("mongodb://127.0.0.1:27019/fromenv?replicaSet=rs0");
  });

  it("uses backend/.env when the environment has no MONGO_URI", async () => {
    writeFileSync(
      path.join(root, "backend", ".env"),
      "MONGO_URI=mongodb://127.0.0.1:27018/fromfile?replicaSet=rs0\n"
    );
    await finish(run([], "mongodb://127.0.0.1:27018/fromfile?replicaSet=rs0"));
    expect(ensureCalls[0]?.uri).toBe("mongodb://127.0.0.1:27018/fromfile?replicaSet=rs0");
  });

  it("passes the managed URI to both children, prints the Started banner, and stops mongod on exit", async () => {
    const managed = "mongodb://127.0.0.1:27123/app?replicaSet=rs0";
    env.MONGO_URI = "mongodb://localhost:27123/app?replicaSet=rs0";
    const code = await finish(run([], managed));
    expect(code).toBe(0);
    expect(stdoutLines.join("\n")).toContain(
      `Started MongoDB at 127.0.0.1:27123 (data in ${path.join(root, ".terreno", "dev", "mongo")})`
    );
    expect(spawns.length).toBe(2);
    for (const spawned of spawns) {
      expect(spawned.env.MONGO_URI).toBe(managed);
    }
    expect(stopped).toBe(1);
  });

  it("resolves --data-dir against the working directory", async () => {
    await finish(run(["--data-dir", "state"], "mongodb://127.0.0.1:27123/app?replicaSet=rs0"));
    expect(ensureCalls[0]?.dataDir).toBe(path.join(root, "state"));
  });
});
