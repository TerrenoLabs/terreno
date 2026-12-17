import {spawnSync} from "node:child_process";
import {existsSync, readFileSync} from "node:fs";
import {resolve} from "node:path";

import type {CliIo} from "../io";
import {printJson} from "../io";
import {flagBoolean, flagString, type ParsedArgs} from "../parseArgs";

interface DoctorProblem {
  code: string;
  fix: string;
  message: string;
  severity: "error" | "warning";
}

const REQUIRED_ENV = ["TOKEN_SECRET", "TOKEN_ISSUER", "REFRESH_TOKEN_SECRET", "SESSION_SECRET"];

// Runs in the project with bun: loads the app module and prints runDoctor's report as JSON.
const APP_SCRIPT = `
const {runDoctor} = await import("@terreno/api");
const mod = await import(process.argv[1]);
const app = mod.app ?? mod.default;
const problems = await runDoctor(app, {syncSdkPath: process.argv[3] || undefined, transport: process.argv[2]});
process.stdout.write(JSON.stringify(problems));
process.exit(0);
`;

const parseEnvFile = (path: string): Record<string, string> => {
  if (!existsSync(path)) {
    return {};
  }
  const values: Record<string, string> = {};
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (match) {
      values[match[1]] = match[2].trim().replace(/^["']|["']$/g, "");
    }
  }
  return values;
};

/** Without an app module, the project's `.env` and the shell are checked for required vars. */
const envProblems = (io: CliIo): DoctorProblem[] => {
  const env = {...parseEnvFile(resolve(io.cwd, ".env")), ...io.env};
  return REQUIRED_ENV.filter((name) => !env[name]).map((name) => ({
    code: "env-missing",
    fix: `Set ${name} in .env or the environment.`,
    message: `${name} must be set in env.`,
    severity: "error" as const,
  }));
};

const appProblems = (io: CliIo, parsed: ParsedArgs, appPath: string): DoctorProblem[] => {
  const result = spawnSync(
    "bun",
    [
      "--eval",
      APP_SCRIPT,
      resolve(io.cwd, appPath),
      flagString(parsed.flags, "transport") ?? "express",
      flagString(parsed.flags, "sync-sdk") ?? "",
    ],
    {cwd: io.cwd, encoding: "utf8", env: {...process.env, ...io.env}}
  );
  try {
    return JSON.parse(result.stdout) as DoctorProblem[];
  } catch {
    throw new Error(`Could not load the app from ${appPath}: ${result.stderr.trim()}`);
  }
};

export const runDoctorCommand = async (
  parsed: ParsedArgs,
  io: CliIo,
  json: boolean
): Promise<number> => {
  const appPath = flagString(parsed.flags, "app");
  const problems = appPath ? appProblems(io, parsed, appPath) : envProblems(io);
  const failed = problems.some((problem) => problem.severity === "error");
  if (json || flagBoolean(parsed.flags, "json")) {
    printJson(io, {ok: !failed, problems});
    return failed ? 1 : 0;
  }
  if (problems.length === 0) {
    io.stdout("No problems.");
    return 0;
  }
  for (const problem of problems) {
    io.stdout(`${problem.severity.toUpperCase()} ${problem.code}: ${problem.message}`);
    io.stdout(`  Fix: ${problem.fix}`);
  }
  return failed ? 1 : 0;
};
