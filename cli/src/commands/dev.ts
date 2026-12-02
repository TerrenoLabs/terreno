import {existsSync, readFileSync} from "node:fs";
import path from "node:path";

import {parseEnvFile} from "../dev/envFile";
import {defaultMongoDeps, defaultMongoUri, ensureDevMongo, mongoHostPort} from "../dev/mongo";
import {type DevDeps, processDeps, type SpawnedProcess} from "../dev/processes";
import type {CliIo} from "../io";
import {flagBoolean, flagString, type ParsedArgs} from "../parseArgs";

const DEFAULT_PORT = "4000";
const WEB_URL = "http://localhost:8082";
const HEALTH_INTERVAL_MS = 500;
const HEALTH_TIMEOUT_MS = 60_000;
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

  const port = io.env.PORT || readEnvFile(backendDir).PORT || DEFAULT_PORT;
  const apiUrl = `http://localhost:${port}`;
  const dataDir = path.resolve(
    io.cwd,
    flagString(parsed.flags, "data-dir") ?? path.join(".terreno", "dev")
  );
  const mongoUri =
    io.env.MONGO_URI || readEnvFile(backendDir).MONGO_URI || defaultMongoUri(backendDir);

  let mongo: Awaited<ReturnType<typeof ensureDevMongo>>;
  try {
    mongo = deps.ensureMongo
      ? await deps.ensureMongo({dataDir, io, spawn: deps.spawn, uri: mongoUri})
      : await ensureDevMongo({
          dataDir,
          deps: defaultMongoDeps(deps.spawn),
          io,
          uri: mongoUri,
        });
  } catch (error) {
    io.stderr(error instanceof Error ? error.message : String(error));
    return 1;
  }
  io.stdout(
    mongo.managed
      ? `Started MongoDB at ${mongoHostPort(mongo.uri)} (data in ${path.join(dataDir, "mongo")})`
      : `Using MongoDB at ${mongoHostPort(mongo.uri)}`
  );
  const baseEnv: Record<string, string> = {...childEnv(io.env), MONGO_URI: mongo.uri};

  const children: Array<{exited: Promise<number>; name: string; proc: SpawnedProcess}> = [];
  const killed = new Set<SpawnedProcess>();
  const exitedOnOwn = new Set<SpawnedProcess>();
  let settle: (event: DevEvent) => void = () => {};
  const firstEvent = new Promise<DevEvent>((resolve) => {
    settle = resolve;
  });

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
    void proc.exited.then((code) => {
      if (killed.has(proc)) {
        return;
      }
      exitedOnOwn.add(proc);
      settle({code: code === 0 ? 1 : code, kind: "exit"});
    });
  };

  const stopAll = async (): Promise<void> => {
    for (const {proc} of children) {
      if (killed.has(proc) || exitedOnOwn.has(proc)) {
        continue;
      }
      killed.add(proc);
      proc.kill("SIGTERM");
    }
    // A child can swallow SIGTERM while it boots, so repeat it, then force the exit.
    const live = children.filter(({proc}) => killed.has(proc));
    let allExited = false;
    const done = Promise.all(live.map((child) => child.exited)).then(() => {
      allExited = true;
    });
    for (let waited = 0; !allExited; waited += STOP_RETRY_MS) {
      await Promise.race([done, new Promise((resolve) => setTimeout(resolve, STOP_RETRY_MS))]);
      if (allExited) {
        break;
      }
      const signal = waited + STOP_RETRY_MS >= STOP_KILL_MS ? "SIGKILL" : "SIGTERM";
      for (const {proc} of live) {
        proc.kill(signal);
      }
    }
    await Promise.all(children.map((child) => child.exited));
  };

  const unsubscribe = deps.onSignal(() => settle({kind: "signal"}));
  let cancelled = false;

  try {
    start("backend", "api", backendDir, "dev", baseEnv);
    if (withWeb) {
      start("web", "web", frontendDir, "web", {
        ...baseEnv,
        EXPO_PUBLIC_API_URL: baseEnv.EXPO_PUBLIC_API_URL || apiUrl,
      });
    }

    const waitForHealth = async (): Promise<boolean> => {
      for (let waited = 0; waited < HEALTH_TIMEOUT_MS && !cancelled; waited += HEALTH_INTERVAL_MS) {
        try {
          const response = await deps.fetch(`http://127.0.0.1:${port}/health`);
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
