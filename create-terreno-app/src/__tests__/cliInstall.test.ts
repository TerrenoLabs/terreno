import {afterEach, beforeEach, describe, expect, test} from "bun:test";
import {existsSync, mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {runCli} from "../cli.js";

interface InstallCall {
  cwd: string;
}

describe("runCli install", () => {
  let parent: string;
  let errors: string[];
  let calls: InstallCall[];

  beforeEach(() => {
    parent = mkdtempSync(join(tmpdir(), "cta-install-"));
    errors = [];
    calls = [];
  });

  afterEach(() => {
    rmSync(parent, {force: true, recursive: true});
  });

  const run = (
    extra: string[],
    exitFor: (cwd: string) => number = () => 0
  ): ReturnType<typeof runCli> =>
    runCli({
      argv: ["my-app", "--yes", ...extra],
      cwd: parent,
      install: ({cwd}: {cwd: string}) => {
        calls.push({cwd});
        return {exitCode: exitFor(cwd)};
      },
      write: () => {},
      writeError: (line: string) => {
        errors.push(line);
      },
    } as Parameters<typeof runCli>[0]);

  test("installs in the app root, backend and frontend, in that order", () => {
    const result = run([]);
    const app = join(parent, "my-app");
    expect(calls.map((call) => call.cwd)).toEqual([
      app,
      join(app, "backend"),
      join(app, "frontend"),
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.success).toBe(true);
    expect(result.nextSteps).toEqual(["cd my-app", "bun run dev"]);
  });

  test("--no-install never calls the installer and lists the install steps", () => {
    const result = run(["--no-install"]);
    expect(calls).toEqual([]);
    expect(result.exitCode).toBe(0);
    expect(result.nextSteps).toEqual([
      "cd my-app",
      "bun install",
      "(cd backend && bun install)",
      "(cd frontend && bun install)",
      "bun run dev",
    ]);
  });

  test("a failed backend install exits 1, skips the frontend and keeps the files", () => {
    const result = run([], (cwd) => (cwd.endsWith("/backend") ? 1 : 0));
    const app = join(parent, "my-app");
    expect(result.exitCode).toBe(1);
    expect(result.success).toBe(false);
    expect(calls.map((call) => call.cwd)).toEqual([app, join(app, "backend")]);
    expect(errors).toContain(
      "bun install failed in my-app/backend. Fix the error above, then run: (cd my-app/backend && bun install)"
    );
    expect(existsSync(app)).toBe(true);
    expect(existsSync(join(app, "backend", "package.json"))).toBe(true);
  });
});
