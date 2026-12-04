import {afterEach, beforeEach, describe, expect, it} from "bun:test";
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";

import type {CliIo} from "../io";
import {parseArgs} from "../parseArgs";
import {runCli} from "../runCli";
import {runDevCommand} from "./dev";

interface SpawnCall {
  command: string[];
  cwd: string;
  env: Record<string, string>;
  exit: (code: number) => void;
  kills: string[];
  onLine: (line: string) => void;
}

const stubFetch = (
  handler: (...args: Parameters<typeof fetch>) => Promise<Response>
): typeof fetch => Object.assign(handler, {preconnect: (): void => {}});

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 1));

const waitFor = async (check: () => boolean, label: string): Promise<void> => {
  for (let i = 0; i < 2000; i += 1) {
    if (check()) {
      return;
    }
    await tick();
  }
  throw new Error(`Timed out waiting for ${label}`);
};

describe("terreno dev", () => {
  let root: string;
  let stdoutLines: string[];
  let stderrLines: string[];
  let calls: SpawnCall[];
  let ignoreSigterm: Set<string>;
  let fetchUrls: string[];
  let signalHandler: ((signal: string) => void) | undefined;
  let slept: number;
  let clock: number;
  let fetchDelayMs: number;
  let fetchSignals: Array<AbortSignal | null | undefined>;
  let healthyAfter: number;
  let io: CliIo;
  const realPlatform = process.platform;

  const writeApp = (
    options: {backendScripts?: Record<string, string>; env?: string} = {}
  ): void => {
    mkdirSync(path.join(root, "backend"), {recursive: true});
    mkdirSync(path.join(root, "frontend"), {recursive: true});
    writeFileSync(
      path.join(root, "backend", "package.json"),
      JSON.stringify({
        name: "backend",
        scripts: options.backendScripts ?? {dev: "bun run src/index.ts"},
      })
    );
    writeFileSync(
      path.join(root, "frontend", "package.json"),
      JSON.stringify({name: "frontend", scripts: {web: "expo start --web"}})
    );
    if (options.env) {
      writeFileSync(path.join(root, "backend", ".env"), options.env);
    }
  };

  const deps = () => ({
    ensureMongo: async (options: {uri: string}) => ({
      managed: false,
      stop: async (): Promise<void> => {},
      uri: options.uri,
    }),
    fetch: stubFetch(async (input, init) => {
      fetchUrls.push(String(input));
      fetchSignals.push(init?.signal);
      clock += fetchDelayMs;
      if (healthyAfter >= 0 && fetchUrls.length >= healthyAfter) {
        return new Response(JSON.stringify({healthy: true}), {status: 200});
      }
      throw new Error("ECONNREFUSED");
    }),
    now: (): number => clock,
    onSignal: (handler: (signal: string) => void): (() => void) => {
      signalHandler = handler;
      return (): void => {
        signalHandler = undefined;
      };
    },
    sleep: async (ms: number): Promise<void> => {
      slept += ms;
      clock += ms;
      await tick();
    },
    spawn: (options: {
      command: string[];
      cwd: string;
      env: Record<string, string>;
      onLine: (line: string) => void;
    }) => {
      let resolveExit: (code: number) => void = () => {};
      const exited = new Promise<number>((resolve) => {
        resolveExit = resolve;
      });
      const call: SpawnCall = {...options, exit: resolveExit, kills: []};
      call.exit = (code: number): void => resolveExit(code);
      calls.push(call);
      return {
        exited,
        kill: (signal: string): void => {
          call.kills.push(signal);
          if (signal === "SIGTERM" && ignoreSigterm.has(options.command.join(" "))) {
            return;
          }
          resolveExit(143);
        },
      };
    },
  });

  const run = (args: string[]): Promise<number> =>
    runDevCommand(parseArgs(["dev", ...args]), io, false, deps() as never);

  const stdout = (): string => stdoutLines.join("\n");
  const stderr = (): string => stderrLines.join("\n");
  const byCwd = (dir: string): SpawnCall | undefined =>
    calls.find((c) => c.cwd === path.join(root, dir));

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "terreno-dev-"));
    stdoutLines = [];
    stderrLines = [];
    calls = [];
    ignoreSigterm = new Set();
    fetchUrls = [];
    signalHandler = undefined;
    slept = 0;
    clock = 0;
    fetchDelayMs = 0;
    fetchSignals = [];
    healthyAfter = 2;
    io = {
      cwd: root,
      env: {},
      fetch: stubFetch(async () => new Response()),
      stderr: (line: string) => {
        stderrLines.push(line);
      },
      stdout: (line: string) => {
        stdoutLines.push(line);
      },
    };
  });

  afterEach(() => {
    Object.defineProperty(process, "platform", {value: realPlatform});
    rmSync(root, {force: true, recursive: true});
  });

  it("starts backend and web, prefixes output, and prints the ready banner", async () => {
    writeApp();
    const result = run([]);
    await waitFor(() => stdout().includes("Ready"), "ready banner");

    expect(byCwd("backend")?.command).toEqual(["bun", "run", "dev"]);
    expect(byCwd("frontend")?.command).toEqual(["bun", "run", "web"]);
    expect(fetchUrls.length).toBe(2);
    expect(fetchUrls[0]).toBe("http://127.0.0.1:4000/health");
    expect(stdout()).toContain("http://localhost:4000");
    expect(stdout()).toContain("http://localhost:8082");

    byCwd("backend")?.onLine("listening");
    byCwd("frontend")?.onLine("bundled");
    expect(stdout()).toContain("[api] listening");
    expect(stdout()).toContain("[web] bundled");

    signalHandler?.("SIGINT");
    expect(await result).toBe(0);
  });

  it("polls health every 500 ms", async () => {
    writeApp();
    healthyAfter = 4;
    const result = run([]);
    await waitFor(() => stdout().includes("Ready"), "ready banner");
    expect(slept).toBe(1500);
    signalHandler?.("SIGINT");
    await result;
  });

  it("--no-web spawns only the backend and omits the web URL", async () => {
    writeApp();
    const result = run(["--no-web"]);
    await waitFor(() => stdout().includes("Ready"), "ready banner");
    expect(calls.length).toBe(1);
    expect(calls[0]?.command).toEqual(["bun", "run", "dev"]);
    expect(stdout()).not.toContain("8082");
    signalHandler?.("SIGINT");
    expect(await result).toBe(0);
  });

  it("honors --backend and --frontend directories", async () => {
    mkdirSync(path.join(root, "server"), {recursive: true});
    mkdirSync(path.join(root, "app"), {recursive: true});
    writeFileSync(path.join(root, "server", "package.json"), JSON.stringify({scripts: {dev: "x"}}));
    writeFileSync(path.join(root, "app", "package.json"), JSON.stringify({scripts: {web: "x"}}));
    const result = run(["--backend", "server", "--frontend", "app"]);
    await waitFor(() => stdout().includes("Ready"), "ready banner");
    expect(byCwd("server")).toBeDefined();
    expect(byCwd("app")).toBeDefined();
    signalHandler?.("SIGINT");
    await result;
  });

  it("exits 1 with a message when backend/ is missing", async () => {
    const code = await run([]);
    expect(code).toBe(1);
    expect(stderr()).toContain(
      `No backend found at ${path.join(root, "backend")}. Run terreno dev from your app root or pass --backend <dir>.`
    );
    expect(calls.length).toBe(0);
  });

  it("exits 1 naming the missing script when backend has no dev script", async () => {
    writeApp({backendScripts: {start: "x"}});
    const code = await run([]);
    expect(code).toBe(1);
    expect(stderr()).toContain("dev");
    expect(calls.length).toBe(0);
  });

  it("reads PORT from backend/.env for health, banner, and EXPO_PUBLIC_API_URL", async () => {
    writeApp({env: "PORT=4100\n"});
    const result = run([]);
    await waitFor(() => stdout().includes("Ready"), "ready banner");
    expect(fetchUrls[0]).toBe("http://127.0.0.1:4100/health");
    expect(stdout()).toContain("http://localhost:4100");
    expect(byCwd("frontend")?.env.EXPO_PUBLIC_API_URL).toBe("http://localhost:4100");
    signalHandler?.("SIGINT");
    await result;
  });

  it("sets EXPO_PUBLIC_API_URL to port 4000 by default", async () => {
    writeApp();
    const result = run([]);
    await waitFor(() => stdout().includes("Ready"), "ready banner");
    expect(byCwd("frontend")?.env.EXPO_PUBLIC_API_URL).toBe("http://localhost:4000");
    signalHandler?.("SIGINT");
    await result;
  });

  it("passes through an EXPO_PUBLIC_API_URL already in the environment", async () => {
    writeApp();
    io.env = {EXPO_PUBLIC_API_URL: "https://api.example.test"};
    const result = run([]);
    await waitFor(() => stdout().includes("Ready"), "ready banner");
    expect(byCwd("frontend")?.env.EXPO_PUBLIC_API_URL).toBe("https://api.example.test");
    signalHandler?.("SIGINT");
    await result;
  });

  it("stops web and returns the backend's exit code when it exits before health", async () => {
    writeApp();
    healthyAfter = -1;
    const result = run([]);
    await waitFor(() => calls.length === 2, "both spawns");
    byCwd("backend")?.exit(3);
    expect(await result).toBe(3);
    expect(byCwd("frontend")?.kills).toContain("SIGTERM");
  });

  it("returns 1 when a child exits 0 on its own, and stops the other", async () => {
    writeApp();
    const result = run([]);
    await waitFor(() => stdout().includes("Ready"), "ready banner");
    byCwd("frontend")?.exit(0);
    expect(await result).toBe(1);
    expect(byCwd("backend")?.kills).toContain("SIGTERM");
  });

  it("stops both and exits 1 when health never answers within 60 s", async () => {
    writeApp();
    healthyAfter = -1;
    const code = await run([]);
    expect(code).toBe(1);
    expect(stderr()).toContain(
      "The backend did not answer /health within 60 s. Its output is above."
    );
    expect(byCwd("backend")?.kills).toContain("SIGTERM");
    expect(byCwd("frontend")?.kills).toContain("SIGTERM");
    expect(slept).toBeGreaterThanOrEqual(59_500);
    expect(slept).toBeLessThanOrEqual(61_000);
  });

  it("counts slow /health requests toward the 60 s limit and bounds each request", async () => {
    writeApp();
    healthyAfter = -1;
    fetchDelayMs = 10_000;
    const code = await run([]);
    expect(code).toBe(1);
    expect(stderr()).toContain("The backend did not answer /health within 60 s.");
    expect(fetchUrls.length).toBeLessThanOrEqual(6);
    expect(fetchSignals.every((signal) => signal instanceof AbortSignal)).toBe(true);
  });

  it("returns 0 when Ctrl+C also makes a child exit non-zero", async () => {
    writeApp();
    const result = run([]);
    await waitFor(() => stdout().includes("Ready"), "ready banner");
    // The child sees Ctrl+C and exits before this process's own SIGINT handler runs.
    byCwd("backend")?.exit(130);
    for (let i = 0; i < 5; i += 1) {
      await Promise.resolve();
    }
    signalHandler?.("SIGINT");
    expect(await result).toBe(0);
    expect(byCwd("frontend")?.kills).toEqual(["SIGTERM"]);
  });

  it("exits 1 when the frontend is missing or has no web script", async () => {
    writeApp();
    rmSync(path.join(root, "frontend"), {force: true, recursive: true});
    expect(await run([])).toBe(1);
    expect(stderr()).toContain("No frontend found at");

    writeApp();
    writeFileSync(path.join(root, "frontend", "package.json"), JSON.stringify({scripts: {}}));
    expect(await run([])).toBe(1);
    expect(stderr()).toContain('has no "web" script');
    expect(calls).toEqual([]);
  });

  it("treats an unreadable backend package.json as having no dev script", async () => {
    writeApp();
    writeFileSync(path.join(root, "backend", "package.json"), "{not json");
    expect(await run([])).toBe(1);
    expect(stderr()).toContain('has no "dev" script');
  });

  it("--seed with no seed script exits 1 before spawning", async () => {
    writeApp();
    expect(await run(["--seed"])).toBe(1);
    expect(stderr()).toContain('has no "seed" script');
    expect(calls).toEqual([]);
  });

  it("exits 1 with the MongoDB error, or 0 when interrupted while MongoDB starts", async () => {
    writeApp();
    const failing = {
      ...deps(),
      ensureMongo: async (): Promise<never> => {
        throw new Error("mongod exited before it was ready.");
      },
    };
    expect(await runDevCommand(parseArgs(["dev"]), io, false, failing as never)).toBe(1);
    expect(stderr()).toContain("mongod exited before it was ready.");

    const interrupted = {
      ...deps(),
      ensureMongo: async (options: {isCancelled: () => boolean}): Promise<never> => {
        signalHandler?.("SIGINT");
        expect(options.isCancelled()).toBe(true);
        throw new Error("Cancelled while waiting for MongoDB to become a primary.");
      },
    };
    expect(await runDevCommand(parseArgs(["dev"]), io, false, interrupted as never)).toBe(0);
    expect(calls).toEqual([]);
  });

  it("stops MongoDB and spawns nothing when interrupted just as MongoDB is ready", async () => {
    writeApp();
    let stopped = false;
    const lateSignal = {
      ...deps(),
      ensureMongo: async (options: {uri: string}) => {
        signalHandler?.("SIGINT");
        return {
          managed: true,
          stop: async (): Promise<void> => {
            stopped = true;
          },
          uri: options.uri,
        };
      },
    };
    expect(await runDevCommand(parseArgs(["dev"]), io, false, lateSignal as never)).toBe(0);
    expect(stopped).toBe(true);
    expect(calls).toEqual([]);
  });

  it("uses the real clock when no fake clock is injected", async () => {
    writeApp();
    healthyAfter = 1;
    const {now: _now, ...realClock} = deps();
    const result = runDevCommand(parseArgs(["dev"]), io, false, realClock as never);
    await waitFor(() => stdout().includes("Ready"), "ready banner");
    signalHandler?.("SIGINT");
    expect(await result).toBe(0);
  });

  describe("seeding", () => {
    const managedDeps = () => ({
      ...deps(),
      ensureMongo: async (options: {uri: string}) => ({
        managed: true,
        stop: async (): Promise<void> => {},
        uri: options.uri,
      }),
    });
    const runManaged = (args: string[] = []): Promise<number> =>
      runDevCommand(parseArgs(["dev", ...args]), io, false, managedDeps() as never);
    const seedCall = (): SpawnCall | undefined => calls.find((c) => c.command.includes("seed"));
    const seedScripts = {dev: "bun run src/index.ts", seed: "bun run src/scripts/seed.ts"};

    it("seeds a managed database, then starts the app and lists the logins", async () => {
      writeApp({backendScripts: seedScripts});
      io.env.MONGO_URI = "mongodb://127.0.0.1:27017/my_app?replicaSet=rs0";
      const result = runManaged();
      await waitFor(() => seedCall() !== undefined, "seed spawn");
      expect(stdout()).toContain("Seeding database my_app at 127.0.0.1:27017");
      expect(seedCall()?.env.MONGO_URI).toContain("directConnection=true");
      seedCall()?.onLine("created users");
      seedCall()?.exit(0);
      await waitFor(() => stdout().includes("Seeded logins"), "seeded banner");
      expect(stdout()).toContain("[seed] created users");
      expect(stdout()).toContain("Started MongoDB at 127.0.0.1:27017");
      signalHandler?.("SIGINT");
      expect(await result).toBe(0);
    });

    it("returns the seed script's exit code and starts nothing else", async () => {
      writeApp({backendScripts: seedScripts});
      const result = runManaged();
      await waitFor(() => seedCall() !== undefined, "seed spawn");
      seedCall()?.exit(2);
      expect(await result).toBe(2);
      expect(stdout()).toContain("The seed script exited with code 2.");
      expect(calls.length).toBe(1);
    });

    it("stops the seed and returns 0 when interrupted while seeding", async () => {
      writeApp({backendScripts: seedScripts});
      const result = runManaged();
      await waitFor(() => seedCall() !== undefined, "seed spawn");
      signalHandler?.("SIGINT");
      expect(await result).toBe(0);
      expect(seedCall()?.kills).toEqual(["SIGTERM"]);
    });

    it("forces a seed that ignores SIGTERM to exit when interrupted", async () => {
      writeApp({backendScripts: seedScripts});
      ignoreSigterm.add("bun run seed");
      const result = runManaged();
      await waitFor(() => seedCall() !== undefined, "seed spawn");
      signalHandler?.("SIGINT");
      expect(await result).toBe(0);
      expect(seedCall()?.kills[0]).toBe("SIGTERM");
      expect(seedCall()?.kills.at(-1)).toBe("SIGKILL");
    });

    it("--seed refuses a non-loopback database", async () => {
      writeApp({backendScripts: seedScripts});
      io.env.MONGO_URI = "mongodb://[2001:db8::1]:27017/app?replicaSet=rs0";
      expect(await run(["--seed"])).toBe(1);
      expect(stderr()).toContain("Refusing to seed a non-local database (2001:db8::1)");
      expect(calls).toEqual([]);
    });
  });

  it("SIGTERM stops both children and returns 0", async () => {
    writeApp();
    const result = run([]);
    await waitFor(() => stdout().includes("Ready"), "ready banner");
    signalHandler?.("SIGTERM");
    expect(await result).toBe(0);
    expect(byCwd("backend")?.kills).toEqual(["SIGTERM"]);
    expect(byCwd("frontend")?.kills).toEqual(["SIGTERM"]);
  });

  it("refuses native Windows without spawning", async () => {
    writeApp();
    Object.defineProperty(process, "platform", {value: "win32"});
    const code = await run([]);
    expect(code).toBe(1);
    expect(stderr()).toContain("terreno dev is not supported on native Windows yet. Use WSL.");
    expect(calls.length).toBe(0);
  });

  it("lists the flags in `terreno help dev` and the top-level help", async () => {
    const helpIo = {...io};
    expect(await runCli(["help", "dev"], helpIo)).toBe(0);
    const help = stdoutLines.join("\n");
    expect(help).toContain("--backend");
    expect(help).toContain("--frontend");
    expect(help).toContain("--no-web");

    stdoutLines.length = 0;
    expect(await runCli(["dev", "--help"], helpIo)).toBe(0);
    expect(stdoutLines.join("\n")).toContain("--no-web");

    stdoutLines.length = 0;
    expect(await runCli(["--help"], helpIo)).toBe(0);
    expect(stdoutLines.join("\n")).toMatch(/dev .*(backend|web)/i);
  });
});
