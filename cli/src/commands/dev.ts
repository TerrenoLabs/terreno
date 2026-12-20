import {existsSync, mkdirSync, readFileSync, writeFileSync} from "node:fs";
import path from "node:path";

import {parseEnvFile} from "../dev/envFile";
import {
  defaultMongoDeps,
  defaultMongoUri,
  ensureDevMongo,
  isLoopbackOnlyUri,
  mongoHostPort,
  pinSeedUri,
} from "../dev/mongo";
import {type DevDeps, processDeps, type SpawnedProcess} from "../dev/processes";
import type {CliIo} from "../io";
import {flagBoolean, flagString, type ParsedArgs} from "../parseArgs";

const DEFAULT_PORT = "4000";
const WEB_URL = "http://localhost:8082";
const HEALTH_INTERVAL_MS = 500;
const HEALTH_TIMEOUT_MS = 60_000;
const HEALTH_REQUEST_TIMEOUT_MS = 2_000;
const SIGNAL_GRACE_MS = 250;
const STOP_RETRY_MS = 2_000;
const STOP_KILL_MS = 10_000;

type DevEvent = {code: number; kind: "exit"} | {kind: "signal"};

const hasScript = (dir: string, script: string): boolean => {
  try {
    const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")) as {
      scripts?: Record<string, string>;
    };
    return typeof pkg.scripts?.[script] === "string";
  } catch {
    return false;
  }
};

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

/** Splits "host:port" or "[::1]:port" into its host and the rest of the display name. */
const hostOf = (hostPort: string): string => {
  const bracketed = /^\[([^\]]+)\]/.exec(hostPort);
  if (bracketed?.[1]) {
    return bracketed[1];
  }
  const index = hostPort.lastIndexOf(":");
  return index === -1 ? hostPort : hostPort.slice(0, index);
};

const databaseName = (uri: string): string => {
  const match = /^mongodb(?:\+srv)?:\/\/[^/]*\/([^?]*)/.exec(uri);
  return match?.[1] || "test";
};

const readEnvFile = (dir: string): Record<string, string> => {
  try {
    return parseEnvFile(readFileSync(path.join(dir, ".env"), "utf8"));
  } catch {
    return {};
  }
};

const childEnv = (env: NodeJS.ProcessEnv): Record<string, string> => {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string") {
      result[key] = value;
    }
  }
  return result;
};

/** Runs the backend and the web app together until one exits or the user interrupts. */
export const runDevCommand = async (
  parsed: ParsedArgs,
  io: CliIo,
  _json: boolean,
  deps: DevDeps = processDeps
): Promise<number> => {
  if (process.platform === "win32") {
    io.stderr("terreno dev is not supported on native Windows yet. Use WSL.");
    return 1;
  }

  const withWeb = !flagBoolean(parsed.flags, "no-web");
  const backendDir = path.resolve(io.cwd, flagString(parsed.flags, "backend") ?? "backend");
  const frontendDir = path.resolve(io.cwd, flagString(parsed.flags, "frontend") ?? "frontend");

  if (!existsSync(backendDir)) {
    io.stderr(
      `No backend found at ${backendDir}. Run terreno dev from your app root or pass --backend <dir>.`
    );
    return 1;
  }
  if (!hasScript(backendDir, "dev")) {
    io.stderr(`The backend at ${backendDir} has no "dev" script in its package.json.`);
    return 1;
  }
  if (withWeb) {
    if (!existsSync(frontendDir)) {
      io.stderr(
        `No frontend found at ${frontendDir}. Run terreno dev from your app root, pass --frontend <dir>, or use --no-web.`
      );
      return 1;
    }
    if (!hasScript(frontendDir, "web")) {
      io.stderr(`The frontend at ${frontendDir} has no "web" script in its package.json.`);
      return 1;
    }
  }

  const forceSeed = flagBoolean(parsed.flags, "seed");
  const skipSeed = flagBoolean(parsed.flags, "no-seed");
  if (forceSeed && skipSeed) {
    io.stderr("Pass --seed or --no-seed, not both.");
    return 1;
  }

  const port = io.env.PORT || readEnvFile(backendDir).PORT || DEFAULT_PORT;
  const apiUrl = `http://localhost:${port}`;
  const dataDir = path.resolve(
    io.cwd,
    flagString(parsed.flags, "data-dir") ?? path.join(".terreno", "dev")
  );
  const mongoUri =
    io.env.MONGO_URI || readEnvFile(backendDir).MONGO_URI || defaultMongoUri(backendDir);

  // Listen before MongoDB starts, so an interrupt while it boots still reaches mongo.stop().
  let settle!: (event: DevEvent) => void;
  const firstEvent = new Promise<DevEvent>((resolve) => {
    settle = resolve;
  });
  let signalled = false;
  const unsubscribe = deps.onSignal(() => {
    signalled = true;
    settle({kind: "signal"});
  });

  const ensureMongo =
    deps.ensureMongo ??
    ((options: Parameters<NonNullable<DevDeps["ensureMongo"]>>[0]) =>
      ensureDevMongo({...options, deps: defaultMongoDeps(options.spawn)}));
  let mongo: Awaited<ReturnType<typeof ensureDevMongo>>;
  try {
    mongo = await ensureMongo({
      dataDir,
      io,
      isCancelled: () => signalled,
      spawn: deps.spawn,
      uri: mongoUri,
    });
  } catch (error) {
    unsubscribe();
    if (signalled) {
      return 0;
    }
    io.stderr(error instanceof Error ? error.message : String(error));
    return 1;
  }
  if (signalled) {
    unsubscribe();
    await mongo.stop();
    return 0;
  }
  io.stdout(
    mongo.managed
      ? `Started MongoDB at ${mongoHostPort(mongo.uri)} (data in ${path.join(dataDir, "mongo")})`
      : `Using MongoDB at ${mongoHostPort(mongo.uri)}`
  );
  const baseEnv: Record<string, string> = {...childEnv(io.env), MONGO_URI: mongo.uri};

  const mongoAddress = mongoHostPort(mongo.uri);
  const mongoHost = hostOf(mongoAddress);
  const markerPath = path.join(dataDir, "seeded");
  const hasSeedScript = hasScript(backendDir, "seed");
  if (forceSeed && !(LOOPBACK_HOSTS.has(mongoHost) && isLoopbackOnlyUri(mongo.uri))) {
    io.stderr(
      `Refusing to seed a non-local database (${mongoHost}). Run the seed script yourself if you mean it.`
    );
    unsubscribe();
    await mongo.stop();
    return 1;
  }
  if (forceSeed && !hasSeedScript) {
    io.stderr(`The backend at ${backendDir} has no "seed" script in its package.json.`);
    unsubscribe();
    await mongo.stop();
    return 1;
  }
  const markerExists = existsSync(markerPath);
  const shouldSeed = hasSeedScript && !skipSeed && (forceSeed || (mongo.managed && !markerExists));
  if (hasSeedScript && !skipSeed && !forceSeed && !mongo.managed && !markerExists) {
    io.stdout(
      `Using your own MongoDB at ${mongoAddress}; not seeded. Run bun run seed (in backend/) for the test logins.`
    );
  }
  let seeded = false;

  const children: Array<{exited: Promise<number>; name: string; proc: SpawnedProcess}> = [];
  const killed = new Set<SpawnedProcess>();
  const exitedOnOwn = new Set<SpawnedProcess>();
  const start = (
    name: string,
    prefix: string,
    dir: string,
    script: string,
    env: Record<string, string>
  ): void => {
    const proc = deps.spawn({
      command: ["bun", "run", script],
      cwd: dir,
      env,
      onLine: (line) => io.stdout(`[${prefix}] ${line}`),
    });
    children.push({exited: proc.exited, name, proc});
    void proc.exited.then(async (code) => {
      if (killed.has(proc)) {
        return;
      }
      exitedOnOwn.add(proc);
      // Ctrl+C reaches the children too, and one can exit before this process sees the
      // signal. Give the signal a moment to land so the interrupt, not the exit, wins.
      await deps.sleep(SIGNAL_GRACE_MS);
      if (signalled) {
        return;
      }
      settle({code: code === 0 ? 1 : code, kind: "exit"});
    });
  };

  // A child can swallow SIGTERM while it boots, so repeat it, then force the exit.
  const waitForStop = async (procs: SpawnedProcess[]): Promise<void> => {
    let allExited = false;
    const done = Promise.all(procs.map((proc) => proc.exited)).then(() => {
      allExited = true;
    });
    // Most children exit at once; only start the retry timer for one that has not.
    await Promise.race([done, new Promise((resolve) => setTimeout(resolve, 0))]);
    for (let waited = 0; !allExited; waited += STOP_RETRY_MS) {
      await Promise.race([done, deps.sleep(STOP_RETRY_MS)]);
      if (allExited) {
        break;
      }
      const signal = waited + STOP_RETRY_MS >= STOP_KILL_MS ? "SIGKILL" : "SIGTERM";
      for (const proc of procs) {
        proc.kill(signal);
      }
    }
  };

  const stopAll = async (): Promise<void> => {
    for (const {proc} of children) {
      if (killed.has(proc) || exitedOnOwn.has(proc)) {
        continue;
      }
      killed.add(proc);
      proc.kill("SIGTERM");
    }
    await waitForStop(children.filter(({proc}) => killed.has(proc)).map(({proc}) => proc));
    await Promise.all(children.map((child) => child.exited));
  };

  let cancelled = false;

  try {
    if (shouldSeed) {
      io.stdout(`Seeding database ${databaseName(mongo.uri)} at ${mongoAddress}`);
      const seedProc = deps.spawn({
        command: ["bun", "run", "seed"],
        cwd: backendDir,
        env: {...baseEnv, MONGO_URI: pinSeedUri(mongo.uri)},
        onLine: (line) => io.stdout(`[seed] ${line}`),
      });
      const outcome = await Promise.race([
        seedProc.exited.then((code) => ({code, kind: "exit" as const})),
        firstEvent,
      ]);
      if (outcome.kind === "signal") {
        seedProc.kill("SIGTERM");
        await waitForStop([seedProc]);
        return 0;
      }
      if (signalled) {
        return 0;
      }
      if (outcome.code !== 0) {
        io.stdout(`The seed script exited with code ${outcome.code}.`);
        return outcome.code;
      }
      mkdirSync(dataDir, {recursive: true});
      writeFileSync(markerPath, "");
      seeded = true;
    }

    start("backend", "api", backendDir, "dev", baseEnv);
    if (withWeb) {
      start("web", "web", frontendDir, "web", {
        ...baseEnv,
        EXPO_PUBLIC_API_URL: baseEnv.EXPO_PUBLIC_API_URL || apiUrl,
      });
    }

    // Bounded by wall-clock time: a slow or hung /health request still counts toward the limit.
    const waitForHealth = async (): Promise<boolean> => {
      const now = deps.now ?? ((): number => performance.now());
      const deadline = now() + HEALTH_TIMEOUT_MS;
      while (!cancelled && now() < deadline) {
        try {
          const response = await deps.fetch(`http://127.0.0.1:${port}/health`, {
            signal: AbortSignal.timeout(HEALTH_REQUEST_TIMEOUT_MS),
          });
          if (response.ok) {
            return true;
          }
        } catch {
          // The backend is not listening yet.
        }
        await deps.sleep(HEALTH_INTERVAL_MS);
      }
      return false;
    };

    const health = waitForHealth().then((healthy) => ({healthy, kind: "health" as const}));
    const first = await Promise.race([firstEvent, health]);

    let result: DevEvent;
    if (first.kind === "health") {
      if (!first.healthy) {
        io.stderr("The backend did not answer /health within 60 s. Its output is above.");
        await stopAll();
        return 1;
      }
      io.stdout(
        withWeb
          ? `Ready. API ${apiUrl}  Web ${WEB_URL}  (Ctrl+C to stop)`
          : `Ready. API ${apiUrl}  (Ctrl+C to stop)`
      );
      if (seeded) {
        io.stdout("Seeded logins: test@example.com, admin@example.com");
      }
      result = await firstEvent;
    } else {
      result = first;
    }

    cancelled = true;
    await stopAll();
    return result.kind === "signal" ? 0 : result.code;
  } finally {
    cancelled = true;
    unsubscribe();
    await mongo.stop();
  }
};
