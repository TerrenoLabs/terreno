// Runs the template's Playwright spec against the template packages themselves: starts the
// stack with `terreno dev` on a throwaway data directory, waits for the web app, runs
// `playwright test`, then stops the stack.
import {type ChildProcess, spawn} from "node:child_process";
import {mkdtempSync} from "node:fs";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";

const ROOT = resolve(import.meta.dir, "../..");
const TEMPLATE = resolve(ROOT, "create-terreno-app/template");
const WEB_URL = "http://localhost:8082";
const STARTUP_TIMEOUT_MS = 180_000;

const waitForWeb = async (stack: ChildProcess): Promise<void> => {
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (stack.exitCode !== null) {
      throw new Error(`terreno dev exited with ${stack.exitCode} before the web app was ready`);
    }
    try {
      const response = await fetch(WEB_URL);
      if (response.ok) {
        return;
      }
    } catch {
      // Not listening yet.
    }
    await Bun.sleep(1000);
  }
  throw new Error(`The web app did not answer at ${WEB_URL} within ${STARTUP_TIMEOUT_MS} ms`);
};

const run = async (): Promise<number> => {
  const dataDir = mkdtempSync(join(tmpdir(), "terreno-template-e2e-"));
  const stack = spawn(
    "bun",
    [
      resolve(ROOT, "cli/src/bin.ts"),
      "dev",
      "--backend",
      join(TEMPLATE, "backend"),
      "--frontend",
      join(TEMPLATE, "frontend"),
      "--data-dir",
      dataDir,
    ],
    {cwd: ROOT, stdio: "inherit"}
  );
  try {
    await waitForWeb(stack);
    const tests = spawn("bunx", ["playwright", "test"], {
      cwd: join(TEMPLATE, "frontend"),
      stdio: "inherit",
    });
    return await new Promise<number>((done) => tests.on("exit", (code) => done(code ?? 1)));
  } finally {
    stack.kill("SIGTERM");
  }
};

process.exit(await run());
