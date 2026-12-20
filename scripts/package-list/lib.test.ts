import {describe, it} from "bun:test";
import {mkdirSync, mkdtempSync, readFileSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import {fileURLToPath} from "node:url";
import {assert} from "chai";

import {
  readWorkspacePackages,
  renderLockstepNames,
  renderPackageBullets,
  replaceRegion,
  type WorkspacePackage,
} from "./lib";

const HERE = dirname(fileURLToPath(import.meta.url));
const REAL_REPO_ROOT = join(HERE, "../..");
const GENERATE_PATH = join(HERE, "generate.ts");

const API: WorkspacePackage = {
  description: "REST API framework",
  dir: "api",
  isPublished: true,
  name: "@terreno/api",
};
const DEMO: WorkspacePackage = {
  description: "Demo app",
  dir: "demo",
  isPublished: false,
  name: "demo",
};

const writeJson = (path: string, value: unknown): void => {
  mkdirSync(dirname(path), {recursive: true});
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
};

interface FixturePackage {
  dir: string;
  manifest: Record<string, unknown>;
}

const writeRepo = (packages: FixturePackage[]): string => {
  const repoRoot = mkdtempSync(join(tmpdir(), "package-list-"));
  writeJson(join(repoRoot, "package.json"), {
    name: "root",
    private: true,
    workspaces: packages.map((pkg) => pkg.dir),
  });
  for (const pkg of packages) {
    writeJson(join(repoRoot, pkg.dir, "package.json"), pkg.manifest);
  }
  return repoRoot;
};

describe("renderPackageBullets", () => {
  it("renders one bullet per package with dir, description, and name", (): void => {
    assert.equal(
      renderPackageBullets({packages: [API, DEMO]}),
      "- **api/** — REST API framework (`@terreno/api`)\n- **demo/** — Demo app (`demo`)"
    );
  });

  it("leaves the website package out", (): void => {
    const website: WorkspacePackage = {
      description: "Terreno documentation site",
      dir: "website",
      isPublished: false,
      name: "website",
    };
    const bullets = renderPackageBullets({packages: [API, website]});
    assert.equal(bullets, "- **api/** — REST API framework (`@terreno/api`)");
    assert.notInclude(bullets, "website");
  });

  it("drops the shared npm tagline from descriptions", (): void => {
    const tagged: WorkspacePackage = {
      ...API,
      description:
        "REST API framework — part of Terreno, the batteries-included TypeScript framework for universal apps.",
    };
    assert.equal(
      renderPackageBullets({packages: [tagged]}),
      "- **api/** — REST API framework (`@terreno/api`)"
    );
  });

  it("renders an empty string for no packages", (): void => {
    assert.equal(renderPackageBullets({packages: []}), "");
  });
});

describe("renderLockstepNames", () => {
  it("lists only published names in backticks", (): void => {
    assert.equal(renderLockstepNames({packages: [API, DEMO]}), "`@terreno/api`");
  });

  it("comma-separates and sorts names", (): void => {
    const ui: WorkspacePackage = {
      description: "UI",
      dir: "ui",
      isPublished: true,
      name: "@terreno/ui",
    };
    assert.equal(renderLockstepNames({packages: [ui, API]}), "`@terreno/api`, `@terreno/ui`");
  });
});

describe("replaceRegion", () => {
  const start = (id: string): string => `<!-- terreno:${id}:start -->`;
  const end = (id: string): string => `<!-- terreno:${id}:end -->`;

  it("replaces only the text between the markers", (): void => {
    const content = `a\n${start("x")}\nold\n${end("x")}\nb`;
    assert.equal(
      replaceRegion({body: "new", content, id: "x"}),
      `a\n${start("x")}\nnew\n${end("x")}\nb`
    );
  });

  it("leaves other regions alone", (): void => {
    const content = `${start("x")}\nold\n${end("x")}\n${start("y")}\nkeep\n${end("y")}`;
    assert.equal(
      replaceRegion({body: "new", content, id: "x"}),
      `${start("x")}\nnew\n${end("x")}\n${start("y")}\nkeep\n${end("y")}`
    );
  });

  it("throws when the end marker is missing", (): void => {
    assert.throws(
      () => replaceRegion({body: "new", content: `a\n${start("x")}\nold\nb`, id: "x"}),
      "region x not found"
    );
  });

  it("throws when the start marker is missing", (): void => {
    assert.throws(
      () => replaceRegion({body: "new", content: `a\nold\n${end("x")}\nb`, id: "x"}),
      "region x not found"
    );
  });

  it("throws when the region id is absent", (): void => {
    assert.throws(
      () => replaceRegion({body: "new", content: `${start("x")}\nold\n${end("x")}`, id: "y"}),
      "region y not found"
    );
  });
});

describe("readWorkspacePackages", () => {
  it("reads dir, name, description, and isPublished sorted by dir", (): void => {
    const repoRoot = writeRepo([
      {dir: "demo", manifest: {description: "Demo app", name: "demo", private: true}},
      {dir: "api", manifest: {description: "REST API framework", name: "@terreno/api"}},
    ]);
    assert.deepEqual(readWorkspacePackages({repoRoot}), [API, DEMO]);
  });

  it("treats private: false as published", (): void => {
    const repoRoot = writeRepo([
      {
        dir: "api",
        manifest: {description: "REST API framework", name: "@terreno/api", private: false},
      },
    ]);
    assert.isTrue(readWorkspacePackages({repoRoot})[0]?.isPublished);
  });

  it("skips the scaffold's template workspaces", (): void => {
    const repoRoot = writeRepo([
      {dir: "api", manifest: {description: "REST API framework", name: "@terreno/api"}},
      {dir: "create-terreno-app/template/backend", manifest: {name: "backend", private: true}},
    ]);
    assert.deepEqual(readWorkspacePackages({repoRoot}), [API]);
  });

  it("throws when a workspace package.json has no description", (): void => {
    const repoRoot = writeRepo([
      {dir: "api", manifest: {description: "REST API framework", name: "@terreno/api"}},
      {dir: "demo", manifest: {name: "demo", private: true}},
    ]);
    assert.throws(() => readWorkspacePackages({repoRoot}), "demo/package.json has no description");
  });

  it("throws when the description is empty", (): void => {
    const repoRoot = writeRepo([{dir: "demo", manifest: {description: "", name: "demo"}}]);
    assert.throws(() => readWorkspacePackages({repoRoot}), "demo/package.json has no description");
  });

  it("reads the real repo: 17 published packages including cli and create-terreno-app", (): void => {
    const published = readWorkspacePackages({repoRoot: REAL_REPO_ROOT}).filter(
      (pkg) => pkg.isPublished
    );
    const names = published.map((pkg) => pkg.name);
    assert.lengthOf(published, 17);
    assert.include(names, "@terreno/cli");
    assert.include(names, "create-terreno-app");
    assert.notInclude(names, "@terreno/rtk");
  });
});

describe("generate.ts --check", () => {
  const BULLETS =
    "- **api/** — REST API framework (`@terreno/api`)\n- **demo/** — Demo app (`demo`)";
  const LOCKSTEP = "`@terreno/api`";
  const bulletsRegion = (body: string): string =>
    `<!-- terreno:package-bullets:start -->\n${body}\n<!-- terreno:package-bullets:end -->`;
  const lockstepRegion = (body: string): string =>
    `<!-- terreno:lockstep-names:start -->\n${body}\n<!-- terreno:lockstep-names:end -->`;

  const writeDoc = (repoRoot: string, path: string, body: string): void => {
    mkdirSync(dirname(join(repoRoot, path)), {recursive: true});
    writeFileSync(join(repoRoot, path), `# Doc\n\n${body}\n\nend\n`);
  };

  // A tree where every generated region already matches the manifests.
  const writeCurrentTree = (): string => {
    const repoRoot = writeRepo([
      {dir: "api", manifest: {description: "REST API framework", name: "@terreno/api"}},
      {dir: "demo", manifest: {description: "Demo app", name: "demo", private: true}},
    ]);
    writeDoc(repoRoot, "README.md", bulletsRegion(BULLETS));
    writeDoc(repoRoot, ".rulesync/rules/00-root.md", bulletsRegion(BULLETS));
    writeDoc(repoRoot, "CHANGELOG.md", lockstepRegion(LOCKSTEP));
    writeDoc(repoRoot, "docs/explanation/versioning-policy.md", lockstepRegion(LOCKSTEP));
    return repoRoot;
  };

  // Assumes the generator takes the repo root as `--root <dir>`.
  const run = (repoRoot: string, args: string[]): {code: number | null; stderr: string} => {
    const result = Bun.spawnSync(["bun", GENERATE_PATH, ...args, "--root", repoRoot], {
      stderr: "pipe",
      stdout: "pipe",
    });
    return {code: result.exitCode, stderr: result.stderr.toString()};
  };

  it("exits 0 when every region matches", (): void => {
    const result = run(writeCurrentTree(), ["--check"]);
    assert.equal(result.code, 0, result.stderr);
  });

  it("exits 1 and names README.md when its region differs", (): void => {
    const repoRoot = writeCurrentTree();
    writeDoc(repoRoot, "README.md", bulletsRegion("- **api/** — edited by hand (`@terreno/api`)"));
    const result = run(repoRoot, ["--check"]);
    assert.equal(result.code, 1);
    assert.include(result.stderr, "README.md");
    assert.notInclude(result.stderr, "CHANGELOG.md");
  });

  it("exits 1 and names CHANGELOG.md when its lockstep region differs", (): void => {
    const repoRoot = writeCurrentTree();
    writeDoc(repoRoot, "CHANGELOG.md", lockstepRegion("`@terreno/rtk`"));
    const result = run(repoRoot, ["--check"]);
    assert.equal(result.code, 1);
    assert.include(result.stderr, "CHANGELOG.md");
  });

  it("exits 1 when a workspace is added without regenerating", (): void => {
    const repoRoot = writeCurrentTree();
    writeJson(join(repoRoot, "package.json"), {
      name: "root",
      private: true,
      workspaces: ["api", "demo", "extra"],
    });
    writeJson(join(repoRoot, "extra/package.json"), {
      description: "Extra package",
      name: "@terreno/extra",
    });
    const result = run(repoRoot, ["--check"]);
    assert.equal(result.code, 1);
    assert.include(result.stderr, "README.md");
  });

  it("rewrites a stale region when run without --check, after which --check exits 0", (): void => {
    const repoRoot = writeCurrentTree();
    writeDoc(repoRoot, "README.md", bulletsRegion("stale"));
    assert.equal(run(repoRoot, ["--check"]).code, 1);
    assert.equal(run(repoRoot, []).code, 0);
    assert.include(readFileSync(join(repoRoot, "README.md"), "utf8"), BULLETS);
    assert.equal(run(repoRoot, ["--check"]).code, 0);
  });
});
