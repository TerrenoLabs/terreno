import {describe, test} from "bun:test";
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {assert} from "chai";

import {runCli} from "../cli.js";
import {parseCliArgs} from "../writeScaffold.js";

const withTmpDir = (run: (parentDir: string) => void): void => {
  const parentDir = mkdtempSync(join(tmpdir(), "create-terreno-app-mcp-"));
  try {
    run(parentDir);
  } finally {
    rmSync(parentDir, {force: true, recursive: true});
  }
};

const silent = (): void => {};

describe("parseCliArgs --mcp", () => {
  test("sets mcp true when --mcp is passed", () => {
    const parsed = parseCliArgs(["my-mcp", "--mcp", "--yes"]);
    assert.isTrue(parsed.mcp);
    assert.isEmpty(parsed.errors);
  });

  test("rejects the Expo flags with --mcp", () => {
    const parsed = parseCliArgs(["my-mcp", "--mcp", "--yes", "--bundle-id", "com.example.mcp"]);
    assert.include(
      parsed.errors,
      "--expo, --bundle-id, --expo-account and --expo-platform cannot be used with --mcp"
    );
  });

  test("defaults mcp to false", () => {
    const parsed = parseCliArgs(["my-app", "--yes"]);
    assert.isFalse(parsed.mcp);
  });
});

describe("runCli --mcp", () => {
  test("writes the MCP scaffold without a frontend", () => {
    withTmpDir((parentDir) => {
      const result = runCli({
        argv: ["my-mcp", "--mcp", "--yes"],
        cwd: parentDir,
        write: silent,
        writeError: silent,
      });
      assert.equal(result.exitCode, 0);
      assert.isTrue(result.success);
      assert.isTrue(existsSync(join(parentDir, "my-mcp/backend/src/server.ts")));
      assert.isFalse(existsSync(join(parentDir, "my-mcp/frontend")));
    });
  });

  test("prints MCP next steps that mention the console and never the frontend", () => {
    withTmpDir((parentDir) => {
      const lines: string[] = [];
      const result = runCli({
        argv: ["my-mcp", "--mcp", "--yes"],
        cwd: parentDir,
        write: (line) => lines.push(line),
        writeError: silent,
      });
      const steps = result.nextSteps.join("\n");
      assert.include(steps, "my-mcp/backend");
      assert.include(steps, "bun install");
      assert.include(steps, "bun run seed");
      assert.include(steps, "bun run dev");
      assert.isTrue(
        result.nextSteps.some((step) => step.includes("http://localhost:4000/console"))
      );
      assert.notInclude(steps.toLowerCase(), "frontend");
      assert.notInclude(lines.join("\n").toLowerCase(), "frontend");
    });
  });

  test("keeps the full-app scaffold without --mcp", () => {
    withTmpDir((parentDir) => {
      const result = runCli({
        argv: ["my-mcp", "--yes", "--no-install"],
        cwd: parentDir,
        write: silent,
        writeError: silent,
      });
      assert.equal(result.exitCode, 0);
      assert.isTrue(existsSync(join(parentDir, "my-mcp/frontend")));
    });
  });

  test("still requires a display name with --mcp and no --yes", () => {
    const result = runCli({
      argv: ["my-mcp", "--mcp"],
      write: silent,
      writeError: silent,
    });
    assert.equal(result.exitCode, 1);
    assert.isFalse(result.success);
    assert.include(result.error ?? "", "--display-name");
    assert.notInclude(result.error ?? "", "Unknown option");
  });

  test("refuses a non-empty target and leaves its files untouched", () => {
    withTmpDir((parentDir) => {
      const targetPath = join(parentDir, "my-mcp");
      mkdirSync(targetPath, {recursive: true});
      writeFileSync(join(targetPath, "blocker.txt"), "stay", "utf8");
      const result = runCli({
        argv: ["my-mcp", "--mcp", "--yes"],
        cwd: parentDir,
        write: silent,
        writeError: silent,
      });
      assert.notEqual(result.exitCode, 0);
      assert.isFalse(result.success);
      assert.include(result.error ?? "", "not empty");
      assert.equal(readFileSync(join(targetPath, "blocker.txt"), "utf8"), "stay");
      assert.isFalse(existsSync(join(targetPath, "backend")));
    });
  });

  test("rejects an unexpected positional argument", () => {
    withTmpDir((parentDir) => {
      const result = runCli({
        argv: ["my-mcp", "--mcp", "extra"],
        cwd: parentDir,
        write: silent,
        writeError: silent,
      });
      assert.equal(result.exitCode, 1);
      assert.include(result.error ?? "", "Unexpected argument");
      assert.notInclude(result.error ?? "", "Unknown option");
      assert.isFalse(existsSync(join(parentDir, "my-mcp")));
    });
  });

  test("--mcp-server-url points .mcp.json at the docs MCP while the backend is the MCP scaffold", () => {
    withTmpDir((parentDir) => {
      const result = runCli({
        argv: ["my-mcp", "--mcp", "--yes", "--mcp-server-url", "https://docs.example"],
        cwd: parentDir,
        write: silent,
        writeError: silent,
      });
      assert.equal(result.exitCode, 0);
      const mcpJson = readFileSync(join(parentDir, "my-mcp/.mcp.json"), "utf8");
      assert.include(mcpJson, "https://docs.example/mcp");
      assert.isFalse(existsSync(join(parentDir, "my-mcp/frontend")));
      assert.isTrue(existsSync(join(parentDir, "my-mcp/backend/src/mcp/tools.ts")));
    });
  });
});
