import {describe, it} from "bun:test";
import {spawnSync} from "node:child_process";
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import {assert} from "chai";

const repositoryRoot = join(import.meta.dir, "../..");
const qualityCheckScript = join(repositoryRoot, ".rulesync/hooks/quality-check.sh");

const writeMarker = (path: string): void => {
  mkdirSync(dirname(path), {recursive: true});
  writeFileSync(path, "{}\n");
};

const runHook = ({
  command,
  depsRoot,
  installStatus = 0,
  prepushStatus = 0,
  toolInput,
}: {
  command?: string;
  depsRoot?: string;
  installStatus?: number;
  prepushStatus?: number;
  toolInput?: Record<string, string>;
}): {status: number | null; stderr: string} => {
  const script = `
bun() {
  if [[ "$*" == "install --frozen-lockfile" ]]; then
    echo "install output" >&2
    return "$INSTALL_STATUS"
  fi
  if [[ "$*" == "run prepush" ]]; then
    echo "prepush output"
    return "$PREPUSH_STATUS"
  fi
  return 99
}
export -f bun
exec "$QUALITY_CHECK_SCRIPT" claudecode
`;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    INSTALL_STATUS: String(installStatus),
    PREPUSH_STATUS: String(prepushStatus),
    QUALITY_CHECK_SCRIPT: qualityCheckScript,
  };
  if (depsRoot) {
    env.QUALITY_CHECK_DEPS_ROOT = depsRoot;
  } else {
    delete env.QUALITY_CHECK_DEPS_ROOT;
  }
  const result = spawnSync("bash", ["-c", script], {
    cwd: repositoryRoot,
    encoding: "utf8",
    env,
    input: JSON.stringify({tool_input: toolInput ?? {command}}),
  });

  return {status: result.status, stderr: result.stderr};
};

describe("quality-check hook", (): void => {
  it("ignores commands that do not create a PR", (): void => {
    for (const command of ["git push", "gh pr view 12", 'grep -r "gh pr create" docs']) {
      const result = runHook({command, prepushStatus: 99});

      assert.equal(result.status, 0, command);
      assert.equal(result.stderr, "", command);
    }
  });

  it("ignores file writes that mention gh pr create", (): void => {
    const result = runHook({prepushStatus: 99, toolInput: {content: "gh pr create"}});

    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
  });

  it("blocks PR creation when prepush fails", (): void => {
    for (const command of [
      "gh pr create --fill",
      "brewery forge pr create --title t --body b",
      "forge pr create --draft",
      "git push -u origin HEAD && gh pr create --draft",
      "cd /workspace\ngh pr create",
      "GH_TOKEN=abc gh pr create",
    ]) {
      const result = runHook({command, prepushStatus: 1});

      assert.equal(result.status, 2, command);
      assert.include(result.stderr, "prepush output");
      assert.include(result.stderr, "PR blocked: bun run prepush failed");
    }
  });

  it("allows PR creation when prepush passes", (): void => {
    const result = runHook({command: "gh pr create --fill"});

    assert.equal(result.status, 0, result.stderr);
  });

  it("installs when a workspace package is not linked, and blocks if that fails", (): void => {
    const depsRoot = mkdtempSync(join(tmpdir(), "quality-check-deps-"));
    try {
      writeMarker(join(depsRoot, "node_modules/typescript/package.json"));
      const result = runHook({command: "gh pr create", depsRoot, installStatus: 1});

      assert.equal(result.status, 2);
      assert.include(result.stderr, "install output");
      assert.include(result.stderr, "bun install --frozen-lockfile failed");
    } finally {
      rmSync(depsRoot, {recursive: true});
    }
  });
});
