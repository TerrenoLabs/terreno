import {describe, expect, test} from "bun:test";
import {existsSync} from "node:fs";
import {mkdtemp, readFile, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";

import {runBootstrapCommand} from "./commands/bootstrap";
import type {CliIo} from "./io";
import {parseArgs} from "./parseArgs";

const createIo = (cwd: string): CliIo => ({
  cwd,
  env: {},
  fetch: globalThis.fetch,
  stderr: (): void => {},
  stdout: (): void => {},
});

const bootstrap = async (extra: string[]): Promise<{exitCode: number; dir: string}> => {
  const dir = await mkdtemp(join(tmpdir(), "terreno-cli-minimal-"));
  const parsed = parseArgs([
    "bootstrap",
    "app",
    "--name",
    "min-app",
    "--display-name",
    "Min App",
    ...extra,
  ]);
  const exitCode = await runBootstrapCommand(parsed, createIo(dir), false);
  return {dir, exitCode};
};

describe("bootstrap app --minimal", () => {
  test("writes no Todo files", async () => {
    const {dir, exitCode} = await bootstrap(["--minimal"]);
    try {
      expect(exitCode).toBe(0);
      expect(existsSync(join(dir, "backend/src/models/todo.ts"))).toBe(false);
      expect(existsSync(join(dir, "frontend/store/syncDbSdk.ts"))).toBe(false);
      const syncdb = await readFile(join(dir, "frontend/store/syncdb.ts"), "utf8");
      expect(syncdb).toContain("SYNC_COLLECTIONS: string[] = []");
    } finally {
      await rm(dir, {force: true, recursive: true});
    }
  });

  test("without the flag writes the Todo example", async () => {
    const {dir, exitCode} = await bootstrap([]);
    try {
      expect(exitCode).toBe(0);
      expect(existsSync(join(dir, "backend/src/models/todo.ts"))).toBe(true);
    } finally {
      await rm(dir, {force: true, recursive: true});
    }
  });
});
