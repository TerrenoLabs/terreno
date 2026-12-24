import {describe, it} from "bun:test";
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {assert} from "chai";

const SCRIPT_PATH = join(import.meta.dir, "prepare-package-publish.mjs");

describe("prepare-package-publish", () => {
  it("pins the gateway to the matching API for releases and manual builds", () => {
    const root = mkdtempSync(join(tmpdir(), "gateway-publish-"));
    try {
      for (const path of [
        "package.json",
        "CHANGELOG.md",
        "api/package.json",
        "mcp-gateway/package.json",
      ]) {
        const source = join(import.meta.dir, "../..", path);
        mkdirSync(join(root, path, ".."), {recursive: true});
        writeFileSync(join(root, path), readFileSync(source));
      }
      const manifest = join(root, "mcp-gateway/package.json");
      const original = readFileSync(manifest);
      for (const mode of ["release", "manual"]) {
        writeFileSync(manifest, original);
        const result = Bun.spawnSync(["bun", SCRIPT_PATH, "mcp-gateway", "58.5.0-rc.1", mode], {
          cwd: root,
        });
        assert.equal(result.exitCode, 0, result.stderr.toString());
        const pkg = JSON.parse(readFileSync(manifest, "utf8"));
        assert.equal(pkg.version, "58.5.0-rc.1");
        assert.equal(pkg.dependencies["@terreno/api"], pkg.version);
        assert.notInclude(JSON.stringify(pkg.dependencies), "catalog:");
      }
    } finally {
      rmSync(root, {force: true, recursive: true});
    }
  });

  it("pins the unscoped create-terreno-app dependency for MCP releases", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "prepare-package-publish-"));
    try {
      mkdirSync(join(repoRoot, "mcp-server"), {recursive: true});
      writeFileSync(
        join(repoRoot, "package.json"),
        JSON.stringify({catalog: {}, workspaces: ["api", "create-terreno-app", "mcp-server"]})
      );
      for (const [dir, name] of [
        ["api", "@terreno/api"],
        ["create-terreno-app", "create-terreno-app"],
      ]) {
        mkdirSync(join(repoRoot, dir), {recursive: true});
        writeFileSync(
          join(repoRoot, dir, "package.json"),
          JSON.stringify({name, publishConfig: {access: "public"}, version: "1.0.0"})
        );
      }
      writeFileSync(join(repoRoot, "CHANGELOG.md"), "# Changelog\n\n## [58.0.0] - 2026-10-26\n");
      writeFileSync(
        join(repoRoot, "mcp-server/package.json"),
        JSON.stringify({
          dependencies: {
            "@terreno/api": "workspace:*",
            "create-terreno-app": "workspace:*",
          },
          name: "@terreno/mcp",
          version: "1.0.0",
        })
      );

      const result = Bun.spawnSync({
        cmd: ["bun", SCRIPT_PATH, "mcp-server", "58.0.0", "release"],
        cwd: repoRoot,
        stderr: "pipe",
        stdout: "pipe",
      });
      assert.equal(result.exitCode, 0, result.stderr.toString());

      const publishedPackage = JSON.parse(
        readFileSync(join(repoRoot, "mcp-server/package.json"), "utf8")
      ) as {dependencies: Record<string, string>; version: string};
      assert.equal(publishedPackage.version, "58.0.0");
      assert.equal(publishedPackage.dependencies["@terreno/api"], "58.0.0");
      assert.equal(publishedPackage.dependencies["create-terreno-app"], "58.0.0");
      assert.include(
        readFileSync(join(repoRoot, "mcp-server/CHANGELOG.md"), "utf8"),
        "## [58.0.0]",
        "the root changelog ships inside the package"
      );
    } finally {
      rmSync(repoRoot, {force: true, recursive: true});
    }
  });

  it("stamps the release version into a Claude plugin manifest", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "prepare-package-publish-"));
    try {
      mkdirSync(join(repoRoot, "plugins/terreno-claude/.claude-plugin"), {recursive: true});
      writeFileSync(join(repoRoot, "package.json"), JSON.stringify({catalog: {}}));
      writeFileSync(join(repoRoot, "CHANGELOG.md"), "# Changelog\n");
      writeFileSync(
        join(repoRoot, "plugins/terreno-claude/package.json"),
        JSON.stringify({name: "@terreno/agent-plugin", version: "0.0.0"})
      );
      writeFileSync(
        join(repoRoot, "plugins/terreno-claude/.claude-plugin/plugin.json"),
        JSON.stringify({name: "terreno", skills: "./skills/"})
      );

      const result = Bun.spawnSync({
        cmd: ["bun", SCRIPT_PATH, "plugins/terreno-claude", "58.0.0", "release"],
        cwd: repoRoot,
        stderr: "pipe",
        stdout: "pipe",
      });
      assert.equal(result.exitCode, 0, result.stderr.toString());

      const manifest = JSON.parse(
        readFileSync(join(repoRoot, "plugins/terreno-claude/.claude-plugin/plugin.json"), "utf8")
      ) as {name: string; version: string};
      assert.equal(manifest.version, "58.0.0");
      assert.equal(manifest.name, "terreno");
    } finally {
      rmSync(repoRoot, {force: true, recursive: true});
    }
  });
  it("manual mode resolves @terreno/api to ^<latest> from the registry", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "prepare-package-publish-"));
    try {
      mkdirSync(join(repoRoot, "mcp-server"), {recursive: true});
      writeFileSync(join(repoRoot, "package.json"), JSON.stringify({catalog: {}}));
      writeFileSync(join(repoRoot, "CHANGELOG.md"), "# Changelog\n");
      writeFileSync(
        join(repoRoot, "mcp-server/package.json"),
        JSON.stringify({
          dependencies: {"@terreno/api": "workspace:*"},
          name: "@terreno/mcp",
          version: "1.0.0",
        })
      );
      // Stub the npm registry so the test does not need the network.
      const preload = join(repoRoot, "stub-fetch.mjs");
      writeFileSync(
        preload,
        'globalThis.fetch = async () => new Response(JSON.stringify({version: "57.9.1"}));\n'
      );
      const result = Bun.spawnSync({
        cmd: ["bun", "--preload", preload, SCRIPT_PATH, "mcp-server", "0.0.0-manual", "manual"],
        cwd: repoRoot,
        stderr: "pipe",
        stdout: "pipe",
      });
      assert.equal(result.exitCode, 0, result.stderr.toString());
      const published = JSON.parse(
        readFileSync(join(repoRoot, "mcp-server/package.json"), "utf8")
      ) as {dependencies: Record<string, string>};
      assert.equal(published.dependencies["@terreno/api"], "^57.9.1");
    } finally {
      rmSync(repoRoot, {force: true, recursive: true});
    }
  });

  describe("workspace dependency resolution", () => {
    const run = (
      dependencies: Record<string, string>,
      dependencyType = "dependencies",
      catalog: Record<string, string> = {}
    ): {exitCode: number; pkg: Record<string, Record<string, string>>; stderr: string} => {
      const repoRoot = mkdtempSync(join(tmpdir(), "prepare-package-publish-"));
      try {
        const workspaces = ["cli", "mcp-server", "create-terreno-app", "example-backend"];
        writeFileSync(join(repoRoot, "package.json"), JSON.stringify({catalog, workspaces}));
        writeFileSync(join(repoRoot, "CHANGELOG.md"), "# Changelog\n");
        const manifests: Record<string, Record<string, unknown>> = {
          cli: {name: "@terreno/cli", publishConfig: {access: "public"}},
          "create-terreno-app": {name: "create-terreno-app", publishConfig: {access: "public"}},
          "example-backend": {name: "@terreno/example-backend", private: true},
          "mcp-server": {name: "@terreno/mcp", publishConfig: {access: "public"}},
        };
        for (const [dir, manifest] of Object.entries(manifests)) {
          mkdirSync(join(repoRoot, dir), {recursive: true});
          writeFileSync(join(repoRoot, dir, "package.json"), JSON.stringify(manifest));
        }
        writeFileSync(
          join(repoRoot, "cli/package.json"),
          JSON.stringify({
            ...manifests.cli,
            [dependencyType]: dependencies,
            version: "1.0.0",
          })
        );
        const result = Bun.spawnSync({
          cmd: ["bun", SCRIPT_PATH, "cli", "58.1.0", "release"],
          cwd: repoRoot,
          stderr: "pipe",
          stdout: "pipe",
        });
        return {
          exitCode: result.exitCode,
          pkg: JSON.parse(readFileSync(join(repoRoot, "cli/package.json"), "utf8")),
          stderr: result.stderr.toString(),
        };
      } finally {
        rmSync(repoRoot, {force: true, recursive: true});
      }
    };

    it("resolves every public workspace dependency to the release version", () => {
      const result = run({"@terreno/mcp": "workspace:*", "create-terreno-app": "workspace:*"});
      assert.equal(result.exitCode, 0, result.stderr);
      assert.deepEqual(result.pkg.dependencies, {
        "@terreno/mcp": "58.1.0",
        "create-terreno-app": "58.1.0",
      });
    });

    it("resolves public workspaces in peerDependencies", () => {
      const result = run({"@terreno/mcp": "workspace:*"}, "peerDependencies");
      assert.equal(result.exitCode, 0, result.stderr);
      assert.equal(result.pkg.peerDependencies["@terreno/mcp"], "58.1.0");
    });

    it("rejects a private workspace dependency", () => {
      const result = run({"@terreno/example-backend": "workspace:*"});
      assert.notEqual(result.exitCode, 0);
      assert.include(result.stderr, "Unresolved workspace dependency @terreno/example-backend");
    });

    it("rejects a workspace dependency that is not a workspace", () => {
      const result = run({"left-pad": "workspace:*"});
      assert.notEqual(result.exitCode, 0);
      assert.include(result.stderr, "Unresolved workspace dependency left-pad");
    });

    it("rejects a workspace range other than workspace:*", () => {
      const result = run({"@terreno/mcp": "workspace:^"});
      assert.notEqual(result.exitCode, 0);
      assert.include(result.stderr, "workspace:^");
    });

    it("rejects an unresolved private workspace in peerDependencies", () => {
      const result = run({"@terreno/example-backend": "workspace:*"}, "peerDependencies");
      assert.notEqual(result.exitCode, 0);
      assert.include(result.stderr, "Unresolved workspace dependency @terreno/example-backend");
    });

    it("keeps devDependencies workspace references untouched", () => {
      const result = run({"@terreno/example-backend": "workspace:*"}, "devDependencies");
      assert.equal(result.exitCode, 0, result.stderr);
    });

    it("still resolves catalog entries and rejects unknown ones", () => {
      const known = run({typescript: "catalog:"}, "dependencies", {typescript: "^5.9.0"});
      assert.equal(known.exitCode, 0, known.stderr);
      assert.equal(known.pkg.dependencies.typescript, "^5.9.0");
      const unknown = run({nope: "catalog:"});
      assert.notEqual(unknown.exitCode, 0);
      assert.include(unknown.stderr, "Catalog entry not found");
    });
  });
});
