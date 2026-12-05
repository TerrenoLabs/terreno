import {afterAll, beforeAll, describe, test} from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {dirname, join, resolve} from "node:path";
import {assert} from "chai";

import {generateAllFiles} from "../generate.js";
import {generateMcpServerFiles} from "../generateMcp.js";

/**
 * Type-checks a freshly generated app against this monorepo's workspace packages (AC10:
 * scaffolded apps build without rtk/Redux). The generated `frontend/` and `backend/` borrow
 * the workspace `node_modules`, so the sibling `@terreno/*` packages must be compiled first
 * (`bun run compile` at the repo root). The suite skips, and says why, when they are not.
 */

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const WORKSPACE_NODE_MODULES = join(REPO_ROOT, "node_modules");
const TSC = join(WORKSPACE_NODE_MODULES, ".bin", "tsc");
const REQUIRED_DIST = [
  "admin-backend/dist/index.d.ts",
  "admin-frontend/dist/index.d.ts",
  "admin-spa/src/dist/index.d.ts",
  "api/dist/index.d.ts",
  "api-health/dist/index.d.ts",
  "syncdb/dist/api/client.d.ts",
  "syncdb/dist/auth/auth.d.ts",
  "syncdb/dist/config/baseUrl.d.ts",
  "syncdb/dist/react/index.d.ts",
  "ui/dist/index.d.ts",
];
const COMPILE_TIMEOUT_MS = 240_000;

const missingDist = REQUIRED_DIST.filter((path) => !existsSync(join(REPO_ROOT, path)));
const canCompile = existsSync(TSC) && missingDist.length === 0;

if (!canCompile) {
  console.warn(
    `[generatedApp.compile] skipped: compile the workspace first (missing: ${
      existsSync(TSC) ? missingDist.join(", ") : TSC
    })`
  );
}

const runTsc = (projectDir: string): {exitCode: number; output: string} => {
  const result = Bun.spawnSync([TSC, "--noEmit", "-p", projectDir], {
    stderr: "pipe",
    stdout: "pipe",
  });
  return {
    exitCode: result.exitCode,
    output: `${result.stdout.toString()}${result.stderr.toString()}`,
  };
};

describe.skipIf(!canCompile)("generated app compiles", () => {
  let appDir = "";

  beforeAll(() => {
    appDir = mkdtempSync(join(tmpdir(), "create-terreno-app-compile-"));
    for (const file of generateAllFiles({appDisplayName: "Compile App", appName: "compile-app"})) {
      const target = join(appDir, file.path);
      mkdirSync(dirname(target), {recursive: true});
      writeFileSync(target, file.content);
    }
    for (const part of ["frontend", "backend"]) {
      symlinkSync(WORKSPACE_NODE_MODULES, join(appDir, part, "node_modules"), "dir");
    }
  });

  afterAll(() => {
    if (appDir) {
      rmSync(appDir, {force: true, recursive: true});
    }
  });

  test(
    "frontend type-checks with syncdb request client, session, and generated apiSdk",
    () => {
      const {exitCode, output} = runTsc(join(appDir, "frontend"));
      assert.equal(exitCode, 0, output);
    },
    COMPILE_TIMEOUT_MS
  );

  test(
    "backend type-checks",
    () => {
      const {exitCode, output} = runTsc(join(appDir, "backend"));
      assert.equal(exitCode, 0, output);
    },
    COMPILE_TIMEOUT_MS
  );
});

describe.skipIf(!canCompile)("generated minimal app compiles", () => {
  let appDir = "";

  beforeAll(() => {
    appDir = mkdtempSync(join(tmpdir(), "create-terreno-app-minimal-compile-"));
    for (const file of generateAllFiles({
      appDisplayName: "Minimal App",
      appName: "minimal-app",
      minimal: true,
    })) {
      const target = join(appDir, file.path);
      mkdirSync(dirname(target), {recursive: true});
      writeFileSync(target, file.content);
    }
    for (const part of ["frontend", "backend"]) {
      symlinkSync(WORKSPACE_NODE_MODULES, join(appDir, part, "node_modules"), "dir");
    }
  });

  afterAll(() => {
    if (appDir) {
      rmSync(appDir, {force: true, recursive: true});
    }
  });

  test(
    "minimal frontend type-checks",
    () => {
      const {exitCode, output} = runTsc(join(appDir, "frontend"));
      assert.equal(exitCode, 0, output);
    },
    COMPILE_TIMEOUT_MS
  );

  test(
    "minimal backend type-checks",
    () => {
      const {exitCode, output} = runTsc(join(appDir, "backend"));
      assert.equal(exitCode, 0, output);
    },
    COMPILE_TIMEOUT_MS
  );
});

describe.skipIf(!canCompile)("generated MCP server compiles", () => {
  let appDir = "";

  beforeAll(() => {
    appDir = mkdtempSync(join(tmpdir(), "create-terreno-app-mcp-compile-"));
    for (const file of generateMcpServerFiles({
      // Backticks, a backslash and an apostrophe must all survive as string literals.
      appDisplayName: "Compile `app` \\ it's",
      appName: "compile-mcp",
    })) {
      const target = join(appDir, file.path);
      mkdirSync(dirname(target), {recursive: true});
      writeFileSync(target, file.content);
    }
    symlinkSync(WORKSPACE_NODE_MODULES, join(appDir, "backend", "node_modules"), "dir");
  });

  afterAll(() => {
    if (appDir) {
      rmSync(appDir, {force: true, recursive: true});
    }
  });

  test(
    "MCP backend type-checks",
    () => {
      const {exitCode, output} = runTsc(join(appDir, "backend"));
      assert.equal(exitCode, 0, output);
    },
    COMPILE_TIMEOUT_MS
  );

  test(
    "the generated backend workflow's lint command passes on a fresh scaffold",
    () => {
      const result = Bun.spawnSync([join(WORKSPACE_NODE_MODULES, ".bin", "biome"), "check", "."], {
        cwd: join(appDir, "backend"),
        stderr: "pipe",
        stdout: "pipe",
      });
      const output = `${result.stdout.toString()}${result.stderr.toString()}`;
      assert.equal(result.exitCode, 0, output);
    },
    COMPILE_TIMEOUT_MS
  );

  test(
    "production refuses to start on the generated development .env",
    () => {
      const dotenv = readFileSync(join(appDir, "backend", ".env"), "utf8");
      const env: Record<string, string> = {PATH: process.env.PATH ?? ""};
      for (const line of dotenv.split("\n")) {
        const match = /^([A-Z_]+)=(.*)$/.exec(line);
        if (match) {
          env[match[1]] = match[2];
        }
      }
      env.NODE_ENV = "production";
      const result = Bun.spawnSync(["bun", "run", "src/server.ts"], {
        cwd: join(appDir, "backend"),
        env,
        stderr: "pipe",
        stdout: "pipe",
        timeout: 60_000,
      });
      const output = `${result.stdout.toString()}${result.stderr.toString()}`;
      assert.notEqual(result.exitCode, 0, output);
      assert.include(output, "generated development config");
    },
    COMPILE_TIMEOUT_MS
  );

  test(
    "production refuses a cleartext http PUBLIC_API_URL",
    () => {
      const env: Record<string, string> = {
        BETTER_AUTH_SECRET: "prod-better-auth-secret",
        NODE_ENV: "production",
        PATH: process.env.PATH ?? "",
        PUBLIC_API_URL: "http://mcp.example.com",
        REFRESH_TOKEN_SECRET: "prod-refresh-secret",
        SESSION_SECRET: "prod-session-secret",
        // Bun loads backend/.env on its own; override its development marker.
        TERRENO_DEV_ENV: "",
        TOKEN_SECRET: "prod-token-secret",
      };
      const result = Bun.spawnSync(["bun", "run", "src/server.ts"], {
        cwd: join(appDir, "backend"),
        env,
        stderr: "pipe",
        stdout: "pipe",
        timeout: 60_000,
      });
      const output = `${result.stdout.toString()}${result.stderr.toString()}`;
      assert.notEqual(result.exitCode, 0, output);
      assert.include(output, "PUBLIC_API_URL must be this server's public https origin", output);
    },
    COMPILE_TIMEOUT_MS
  );

  test(
    "the generated backend workflow's test command passes on a fresh scaffold",
    () => {
      const result = Bun.spawnSync(["bun", "test"], {
        cwd: join(appDir, "backend"),
        stderr: "pipe",
        stdout: "pipe",
      });
      const output = `${result.stdout.toString()}${result.stderr.toString()}`;
      assert.equal(result.exitCode, 0, output);
    },
    COMPILE_TIMEOUT_MS
  );
});
