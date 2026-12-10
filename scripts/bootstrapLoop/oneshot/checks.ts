import {spawn} from "node:child_process";
import {mkdirSync, readFileSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import {errorCatalog} from "../../../api/src/errorCatalog";

import {builderEnv, runBuilder, UNATTENDED_NOTE} from "../agent";
import {ONESHOT_PROMPTS, type OneshotPrompt} from "./prompts";

export interface CheckResult {
  ok: boolean;
  output: string;
  /** Name of the failing feature or filter, matched against the last-error hint. */
  fault?: string;
}

export interface AgentResult {
  status: "ok" | "crash";
  transcript: string;
}

interface LastError {
  code?: string;
  hint?: string;
  output?: string;
}

export interface AgentInput {
  promptId: string;
  prompt: string;
  appDir: string;
  attempt: number;
}

export interface OneshotChecks {
  compile: (appDir: string) => Promise<CheckResult>;
  typecheck: (appDir: string) => Promise<CheckResult>;
  tests: (appDir: string) => Promise<CheckResult>;
  probe: (appDir: string, item: OneshotPrompt) => Promise<CheckResult>;
  lastError: (appDir: string) => Promise<LastError>;
}

export interface OneshotDeps {
  agent: (input: AgentInput) => Promise<AgentResult>;
  checks: OneshotChecks;
  commit: string;
  model: string;
  prepareApp: (input: {runDir: string; promptId: string; attempt: number}) => Promise<string>;
}

const sh = (
  command: string,
  cwd: string,
  timeoutMs = 10 * 60 * 1000
): Promise<{code: number; output: string}> =>
  new Promise((resolve) => {
    const child = spawn("sh", ["-c", command], {cwd, stdio: ["ignore", "pipe", "pipe"]});
    const chunks: string[] = [];
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (chunk) => chunks.push(String(chunk)));
    child.stderr.on("data", (chunk) => chunks.push(String(chunk)));
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({code: 127, output: error.message});
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({code: code ?? 1, output: chunks.join("").slice(-4000)});
    });
  });

const commandCheck =
  (command: string, subdir: string) =>
  async (appDir: string): Promise<CheckResult> => {
    const result = await sh(command, join(appDir, subdir));
    return {ok: result.code === 0, output: result.output};
  };

export const gitCommit = async (cwd: string): Promise<string> =>
  (await sh("git rev-parse --short HEAD", cwd)).output.trim() || "unknown";

const PLANT_FILE = join("example-backend", "src", "api", "todos.ts");
const PLANT_FROM = "create: [Permissions.IsAuthenticated],";
const PLANT_TO = "create: [Permissions.IsAdmin],";

/**
 * Plants P5's fault in one app copy: creating a todo needs an admin, so a signed-in user gets a
 * 403. It edits the copy's file only, never the repo's example-backend.
 */
export const plantBadPermission = (appDir: string): void => {
  const file = join(appDir, PLANT_FILE);
  const source = readFileSync(file, "utf8");
  if (!source.includes(PLANT_FROM)) {
    throw new Error(`could not plant the bad permission: ${PLANT_FROM} not found in ${file}`);
  }
  writeFileSync(file, source.replace(PLANT_FROM, PLANT_TO));
};

/** A fresh checkout of the Terreno commit per run, so no prompt sees another's edits. */
export const makePrepareApp =
  (repoRoot: string): OneshotDeps["prepareApp"] =>
  async ({runDir, promptId, attempt}) => {
    const planted = ONESHOT_PROMPTS.some((item) => item.id === promptId && item.planted);
    const dir = join(runDir, "apps", `${promptId}-attempt${attempt}`);
    mkdirSync(join(runDir, "apps"), {recursive: true});
    const added = await sh(`git worktree add --detach ${dir} HEAD`, repoRoot);
    if (added.code !== 0) {
      throw new Error(`could not copy the example app: ${added.output}`);
    }
    if (planted) {
      plantBadPermission(dir);
    }
    await sh("bun install", dir);
    return dir;
  };

export const realAgent = async (input: AgentInput): Promise<AgentResult> => {
  const result = await runBuilder({
    cwd: input.appDir,
    env: builderEnv("oneshot", process.env),
    prompt: `${input.prompt}\n\n${UNATTENDED_NOTE}`,
  });
  // A non-zero exit (including a spawn failure) is the crash signal.
  return {status: result.exitCode === 0 ? "ok" : "crash", transcript: result.output};
};

const lastErrorCheck = async (appDir: string): Promise<LastError> => {
  const result = await sh("terreno logs last-error", appDir, 60_000);
  const text = result.output;
  // Only a code the error catalog knows counts; any other kebab-case word is prose.
  const code = text.match(/\b[a-z]+(?:-[a-z]+)+\b/g)?.find((word) => word in errorCatalog);
  const hint = text.match(/hint[:=]\s*(.+)/i)?.[1] ?? text;
  return {code, hint, output: text};
};

/**
 * HTTP probe of the feature against the app's own backend. It needs `ONESHOT_MONGO_URI`
 * (a replica set); without it the probe fails and says so instead of guessing.
 */
const probeCheck = async (appDir: string, item: OneshotPrompt): Promise<CheckResult> => {
  const mongo = process.env.ONESHOT_MONGO_URI;
  if (!mongo) {
    return {fault: item.fault, ok: false, output: "ONESHOT_MONGO_URI is not set; cannot probe"};
  }
  const port = 4100 + Number(item.id.slice(1));
  const script = [
    // `export` so the server sees these over the app's .env (a bare assignment on its own line
    // only sets shell variables).
    `export MONGO_URI=${mongo}/oneshot-${item.id} PORT=${port} TOKEN_SECRET=oneshot TOKEN_ISSUER=oneshot`,
    `export REFRESH_TOKEN_SECRET=oneshot SESSION_SECRET=oneshot BETTER_AUTH_URL=http://localhost:${port}`,
    "bun run start & pid=$!",
    `for i in $(seq 1 240); do curl -sf localhost:${port}/health >/dev/null && break; sleep 1; done`,
    `bun ${join(__dirname, "probe.ts")} ${item.id} http://localhost:${port}; code=$?`,
    // `bun run` forks the server, so stop its child as well as the wrapper. SIGKILL: SIGTERM
    // waits on a graceful shutdown that can outlive the probe and hold its port.
    "pkill -KILL -P $pid; kill -KILL $pid; exit $code",
  ].join("\n");
  const result = await sh(script, join(appDir, "example-backend"), 8 * 60 * 1000);
  return {
    fault: item.fault,
    ok: result.code === 0,
    output: result.output,
  };
};

export const realChecks: OneshotChecks = {
  compile: commandCheck("bun run compile", "example-backend"),
  lastError: lastErrorCheck,
  probe: probeCheck,
  tests: commandCheck("bun test", "example-backend"),
  typecheck: commandCheck("bunx tsc --noEmit -p .", "example-frontend"),
};
