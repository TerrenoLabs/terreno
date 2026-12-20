import {afterEach, beforeEach, describe, expect, it} from "bun:test";
import {existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";

import type {CliIo} from "../io";
import {parseArgs} from "../parseArgs";
import {runCli} from "../runCli";
import {runDevCommand} from "./dev";

interface Spawned {
  command: string[];
  cwd: string;
  env?: Record<string, string>;
  exit: (code: number) => void;
  onLine: (line: string) => void;
}

const MANAGED_URI = "mongodb://127.0.0.1:27123/seed_app?replicaSet=rs0";
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 1));

const waitFor = async (check: () => boolean, label: string): Promise<void> => {
  for (let i = 0; i < 3000; i += 1) {
    if (check()) {
      return;
    }
    await tick();
  }
  throw new Error(`Timed out waiting for ${label}`);
};

describe("terreno dev seeding", () => {
  let root: string;
  let stdoutLines: string[];
  let stderrLines: string[];
  let spawns: Spawned[];
  let stopped: number;
  let signalHandler: ((signal: string) => void) | undefined;
  // How the fake seed process behaves: an exit code, or "hang" until killed.
  let seedBehavior: number | "hang";

  const isSeed = (spawned: Spawned): boolean => spawned.command.join(" ") === "bun run seed";
  const seedSpawns = (): Spawned[] => spawns.filter(isSeed);
  const stdout = (): string => stdoutLines.join("\n");
  const marker = (): string => path.join(root, ".terreno", "dev", "seeded");

  const writeApp = (scripts: Record<string, string> = {dev: "x", seed: "bun run src/seed.ts"}) => {
    mkdirSync(path.join(root, "backend"), {recursive: true});
    mkdirSync(path.join(root, "frontend"), {recursive: true});
    writeFileSync(path.join(root, "backend", "package.json"), JSON.stringify({scripts}));
    writeFileSync(
      path.join(root, "frontend", "package.json"),
      JSON.stringify({scripts: {web: "expo start --web"}})
    );
  };

  const run = (
    args: string[],
    options: {managed?: boolean; uri?: string} = {}
  ): Promise<number> => {
    const io: CliIo = {
      cwd: root,
      env: {},
      fetch: (async () => new Response()) as unknown as typeof fetch,
      stderr: (line: string) => {
        stderrLines.push(line);
      },
      stdout: (line: string) => {
        stdoutLines.push(line);
      },
    };
    const deps = {
      ensureMongo: async () => ({
        managed: options.managed ?? true,
        stop: async (): Promise<void> => {
          stopped += 1;
        },
        uri: options.uri ?? MANAGED_URI,
      }),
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
      spawn: (spawnOptions: {
        command: string[];
        cwd: string;
        env?: Record<string, string>;
        onLine: (line: string) => void;
      }) => {
        let resolveExit: (code: number) => void = () => {};
        const exited = new Promise<number>((resolve) => {
          resolveExit = resolve;
        });
        const spawned: Spawned = {
          command: spawnOptions.command,
          cwd: spawnOptions.cwd,
          env: spawnOptions.env,
          exit: resolveExit,
          onLine: spawnOptions.onLine,
        };
        spawns.push(spawned);
        if (isSeed(spawned) && seedBehavior !== "hang") {
          const code = seedBehavior;
          queueMicrotask(() => {
            spawnOptions.onLine("created users");
            resolveExit(code);
          });
        }
        return {exited, kill: (): void => resolveExit(143)};
      },
    };
    return runDevCommand(parseArgs(["dev", ...args]), io, false, deps as never);
  };

  // Lets a run that reaches the ready banner finish through a SIGINT.
  const runToReady = async (args: string[], options = {}): Promise<number> => {
    const result = run(args, options);
    await waitFor(() => stdout().includes("Ready") || stderrLines.length > 0, "ready or an error");
    signalHandler?.("SIGINT");
    return await result;
  };

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "terreno-dev-seed-"));
    stdoutLines = [];
    stderrLines = [];
    spawns = [];
    stopped = 0;
    signalHandler = undefined;
    seedBehavior = 0;
    writeApp();
  });

  afterEach(() => {
    rmSync(root, {force: true, recursive: true});
  });

  it("seeds a managed database before the backend and web, lists the logins, writes the marker", async () => {
    const code = await runToReady([]);
    expect(code).toBe(0);
    expect(spawns.map((spawned) => spawned.command[2])).toEqual(["seed", "dev", "web"]);
    expect(seedSpawns()[0]?.cwd).toBe(path.join(root, "backend"));
    expect(stdout()).toContain("[seed] created users");
    expect(stdout()).toContain("Seeded logins");
    expect(stdout()).toContain("test@example.com");
    expect(stdout()).toContain("admin@example.com");
    expect(existsSync(marker())).toBe(true);
  });

  it("does not seed again when the marker exists", async () => {
    mkdirSync(path.join(root, ".terreno", "dev"), {recursive: true});
    writeFileSync(marker(), "");
    const code = await runToReady([]);
    expect(code).toBe(0);
    expect(seedSpawns().length).toBe(0);
    expect(stdout()).not.toContain("test@example.com");
    expect(stdout()).not.toContain("Seeded logins");
  });

  it("skips quietly when the backend has no seed script and writes no marker", async () => {
    writeApp({dev: "bun run src/index.ts"});
    const code = await runToReady([]);
    expect(code).toBe(0);
    expect(seedSpawns().length).toBe(0);
    expect(stderrLines).toEqual([]);
    expect(existsSync(marker())).toBe(false);
  });

  it("does not seed with --no-seed and writes no marker", async () => {
    const code = await runToReady(["--no-seed"]);
    expect(code).toBe(0);
    expect(seedSpawns().length).toBe(0);
    expect(existsSync(marker())).toBe(false);
  });

  it("says the database is not seeded when Mongo is not managed on loopback", async () => {
    const code = await runToReady([], {
      managed: false,
      uri: "mongodb://127.0.0.1:27017/mine?replicaSet=rs0",
    });
    expect(code).toBe(0);
    expect(seedSpawns().length).toBe(0);
    expect(stdout()).toContain(
      "Using your own MongoDB at 127.0.0.1:27017; not seeded. Run bun run seed (in backend/) for the test logins."
    );
    expect(stdout()).not.toContain("Seeded logins");
    expect(existsSync(marker())).toBe(false);
  });

  it("--seed forces a seed on an unmanaged loopback database and announces it", async () => {
    const code = await runToReady(["--seed"], {
      managed: false,
      uri: "mongodb://127.0.0.1:27017/mine?replicaSet=rs0",
    });
    expect(code).toBe(0);
    expect(seedSpawns().length).toBe(1);
    expect(stdout()).toContain("Seeding database mine at 127.0.0.1:27017");
    expect(stdout()).toContain("[seed]");
    expect(spawns.map((spawned) => spawned.command[2])).toEqual(["seed", "dev", "web"]);
  });

  it("--seed refuses a non-loopback database and spawns nothing", async () => {
    const code = await run(["--seed"], {
      managed: false,
      uri: "mongodb://db.internal.example:27017/app?replicaSet=rs0",
    });
    expect(code).toBe(1);
    expect(stderrLines.join("\n")).toContain(
      "Refusing to seed a non-local database (db.internal.example). Run the seed script yourself if you mean it."
    );
    expect(spawns.length).toBe(0);
    expect(existsSync(marker())).toBe(false);
  });

  it("--seed refuses a replica-set URI that lists a remote member after a loopback one", async () => {
    const code = await run(["--seed"], {
      managed: false,
      uri: "mongodb://127.0.0.1:27017,db.internal.example:27017/app?replicaSet=rs0",
    });
    expect(code).toBe(1);
    expect(stderrLines.join("\n")).toContain("Refusing to seed a non-local database");
    expect(spawns.length).toBe(0);
  });

  it("--seed pins the seed process to a direct connection", async () => {
    await runToReady(["--seed"]);
    const seedSpawn = seedSpawns()[0];
    expect(seedSpawn?.env?.MONGO_URI).toBe(`${MANAGED_URI}&directConnection=true`);
  });

  it("--seed --no-seed exits 1 with a clear message", async () => {
    const code = await run(["--seed", "--no-seed"]);
    expect(code).toBe(1);
    expect(stderrLines.join("\n")).toContain("Pass --seed or --no-seed, not both.");
    expect(spawns.length).toBe(0);
  });

  it("stops the run with the seed's exit code, stops managed mongod, and seeds again next time", async () => {
    seedBehavior = 2;
    const code = await run([]);
    expect(code).toBe(2);
    expect(spawns.map((spawned) => spawned.command[2])).toEqual(["seed"]);
    expect(stopped).toBe(1);
    expect(existsSync(marker())).toBe(false);

    seedBehavior = 0;
    spawns = [];
    stdoutLines = [];
    const next = await runToReady([]);
    expect(next).toBe(0);
    expect(seedSpawns().length).toBe(1);
    expect(existsSync(marker())).toBe(true);
  });

  it("writes no marker when interrupted during the seed, so the next run seeds again", async () => {
    seedBehavior = "hang";
    const result = run([]);
    await waitFor(() => seedSpawns().length === 1 && signalHandler !== undefined, "running seed");
    signalHandler?.("SIGINT");
    await result;
    expect(existsSync(marker())).toBe(false);
    expect(spawns.some((spawned) => spawned.command[2] === "dev")).toBe(false);
    expect(stopped).toBe(1);

    seedBehavior = 0;
    spawns = [];
    stdoutLines = [];
    await runToReady([]);
    expect(seedSpawns().length).toBe(1);
  });

  it("--seed seeds again when the marker exists, and rewrites it", async () => {
    mkdirSync(path.join(root, ".terreno", "dev"), {recursive: true});
    writeFileSync(marker(), "stale");
    const code = await runToReady(["--seed"]);
    expect(code).toBe(0);
    expect(seedSpawns().length).toBe(1);
    expect(existsSync(marker())).toBe(true);
  });

  it("honours --data-dir for the marker", async () => {
    await runToReady(["--data-dir", "state"]);
    expect(existsSync(path.join(root, "state", "seeded"))).toBe(true);
  });

  it("accepts --seed through runCli", async () => {
    const io: CliIo = {
      cwd: root,
      env: {},
      fetch: (async () => new Response()) as unknown as typeof fetch,
      stderr: (line: string) => {
        stderrLines.push(line);
      },
      stdout: (line: string) => {
        stdoutLines.push(line);
      },
    };
    const code = await runCli(["dev", "--seed", "--no-seed"], io);
    expect(code).toBe(1);
    expect(stderrLines.join("\n")).toContain("Pass --seed or --no-seed, not both.");
  });
});
