import {afterEach, beforeEach, describe, expect, it} from "bun:test";
import {existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";

import {ensureEnvFile} from "./ensureEnv";

const repoRoot = join(import.meta.dir, "..", "..", "..");

const git = (args: string[]): {code: number; out: string} => {
  const result = Bun.spawnSync(["git", ...args], {cwd: repoRoot});
  return {code: result.exitCode, out: result.stdout.toString().trim()};
};

describe("ensureEnvFile", () => {
  let dir = "";

  beforeEach((): void => {
    dir = mkdtempSync(join(tmpdir(), "ensure-env-"));
  });

  afterEach((): void => {
    rmSync(dir, {force: true, recursive: true});
  });

  it("creates .env from .env.example when .env is missing", (): void => {
    writeFileSync(join(dir, ".env.example"), "TOKEN_SECRET=example\nPORT=4000\n");

    const result = ensureEnvFile({dir});

    expect(result).toEqual({created: true});
    expect(readFileSync(join(dir, ".env"), "utf8")).toBe("TOKEN_SECRET=example\nPORT=4000\n");
  });

  it("never overwrites an existing .env", (): void => {
    writeFileSync(join(dir, ".env.example"), "TOKEN_SECRET=example\n");
    writeFileSync(join(dir, ".env"), "A=1");

    const result = ensureEnvFile({dir});

    expect(result).toEqual({created: false});
    expect(readFileSync(join(dir, ".env"), "utf8")).toBe("A=1");
  });

  it("does nothing and does not throw when neither file exists", (): void => {
    const result = ensureEnvFile({dir});

    expect(result).toEqual({created: false});
    expect(existsSync(join(dir, ".env"))).toBe(false);
  });

  it("is idempotent across two calls", (): void => {
    writeFileSync(join(dir, ".env.example"), "A=example\n");

    expect(ensureEnvFile({dir}).created).toBe(true);
    expect(ensureEnvFile({dir}).created).toBe(false);
    expect(readFileSync(join(dir, ".env"), "utf8")).toBe("A=example\n");
  });
});

describe("example-backend/.env tracking", () => {
  it("is not tracked by git", (): void => {
    expect(git(["ls-files", "example-backend/.env"]).out).toBe("");
  });

  it("is ignored by .gitignore", (): void => {
    expect(git(["check-ignore", "-q", "example-backend/.env"]).code).toBe(0);
  });

  it("keeps .env.example tracked", (): void => {
    expect(git(["ls-files", "example-backend/.env.example"]).out).toBe(
      "example-backend/.env.example"
    );
  });
});

describe("example-backend package scripts", () => {
  const pkg = JSON.parse(readFileSync(join(repoRoot, "example-backend", "package.json"), "utf8"));

  it("predev creates the env file", (): void => {
    expect(pkg.scripts.predev).toContain("ensureEnv");
  });

  it("preseed creates the env file", (): void => {
    expect(pkg.scripts.preseed).toContain("ensureEnv");
  });
});
