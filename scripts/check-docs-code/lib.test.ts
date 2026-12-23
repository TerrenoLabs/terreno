import {describe, expect, setDefaultTimeout, test} from "bun:test";
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";

import {checkDocsCode, extractImports, resolvePackageExports} from "./lib";

const REPO_ROOT = path.resolve(import.meta.dir, "../..");

// Each CLI run builds a TS program over ~900 package sources: ~8s on a 1-vCPU CI executor.
setDefaultTimeout(30_000);
const FENCE = "```";

const block = ({info = "ts", body}: {info?: string; body: string}): string =>
  `${FENCE}${info}\n${body}\n${FENCE}\n`;

const exportsMap = (entries: Record<string, string[]>): Map<string, Set<string>> =>
  new Map(Object.entries(entries).map(([key, names]) => [key, new Set(names)]));

const check = ({
  markdown,
  exportsBySpecifier,
}: {
  markdown: string;
  exportsBySpecifier: Map<string, Set<string>>;
}): ReturnType<typeof checkDocsCode> =>
  checkDocsCode({
    allow: [],
    exportsBySpecifier,
    files: [{markdown, path: "doc.md"}],
    removedNames: [],
  });

describe("extractImports", (): void => {
  test("returns one entry per named import with a 1-based line", (): void => {
    const markdown = block({body: 'import {modelRouter, setupServer} from "@terreno/api";'});
    const imports = extractImports({markdown});
    expect(imports).toEqual([
      {line: 2, name: "modelRouter", specifier: "@terreno/api"},
      {line: 2, name: "setupServer", specifier: "@terreno/api"},
    ]);
  });

  test("line is 1-based relative to the markdown file, not the block", (): void => {
    const markdown = `# Title\n\nSome text.\n\n${block({body: 'import {A} from "@terreno/ui";'})}`;
    expect(extractImports({markdown})).toEqual([{line: 6, name: "A", specifier: "@terreno/ui"}]);
  });

  test("uses the exported name for aliases and strips type modifiers", (): void => {
    const markdown = block({body: 'import {Foo as Bar, type Baz} from "@terreno/api";'});
    expect(extractImports({markdown}).map((i) => i.name)).toEqual(["Foo", "Baz"]);
  });

  test("ignores comments inside an import list", (): void => {
    const markdown = block({
      body: 'import {\n  A, // note, with a comma\n  B,\n} from "@terreno/ui";',
    });
    expect(extractImports({markdown}).map((i) => i.name)).toEqual(["A", "B"]);
  });

  test("default, namespace and side-effect imports have a null name", (): void => {
    const markdown = block({
      body: 'import Api from "@terreno/api";\nimport * as Ui from "@terreno/ui";\nimport "@terreno/syncdb";',
    });
    const imports = extractImports({markdown});
    expect(imports.map((i) => [i.specifier, i.name])).toEqual([
      ["@terreno/api", null],
      ["@terreno/ui", null],
      ["@terreno/syncdb", null],
    ]);
  });

  test("ignores non-terreno specifiers", (): void => {
    const markdown = block({body: 'import React from "react";\nimport {z} from "zod";'});
    expect(extractImports({markdown})).toEqual([]);
  });

  test("includes create-terreno-app", (): void => {
    const markdown = block({body: 'import {x} from "create-terreno-app";'});
    expect(extractImports({markdown})).toEqual([
      {line: 2, name: "x", specifier: "create-terreno-app"},
    ]);
  });

  test("reads ts, tsx, typescript, js, jsx and javascript blocks", (): void => {
    for (const info of ["ts", "tsx", "typescript", "js", "jsx", "javascript"]) {
      const markdown = block({body: 'import {A} from "@terreno/ui";', info});
      expect(extractImports({markdown}), info).toHaveLength(1);
    }
  });

  test("skips bash blocks and blocks with no language", (): void => {
    const body = 'import {A} from "@terreno/ui";';
    expect(extractImports({markdown: block({body, info: "bash"})})).toEqual([]);
    expect(extractImports({markdown: block({body, info: ""})})).toEqual([]);
  });

  test("returns nothing for empty markdown", (): void => {
    expect(extractImports({markdown: ""})).toEqual([]);
  });

  test("a docs-code ignore comment directly above a block skips it", (): void => {
    const markdown = `<!-- docs-code: ignore -- shows the removed API -->\n${block({body: 'import {setupServer} from "@terreno/api";'})}`;
    expect(extractImports({markdown})).toEqual([]);
  });
});

describe("checkDocsCode", (): void => {
  test("flags an unknown export with kind, name and line", (): void => {
    const markdown = block({body: 'import {modelRouter, setupServer} from "@terreno/api";'});
    const violations = check({
      exportsBySpecifier: exportsMap({"@terreno/api": ["modelRouter"]}),
      markdown,
    });
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({
      file: "doc.md",
      kind: "unknown-export",
      line: 2,
      name: "setupServer",
      specifier: "@terreno/api",
    });
    expect(typeof violations[0].message).toBe("string");
  });

  test("aliases and type imports resolve by exported name", (): void => {
    const markdown = block({body: 'import {Foo as Bar, type Baz} from "@terreno/api";'});
    expect(
      check({exportsBySpecifier: exportsMap({"@terreno/api": ["Foo", "Baz"]}), markdown})
    ).toEqual([]);
  });

  test("comments with commas inside an import list produce no violations", (): void => {
    const markdown = block({
      body: 'import {\n  A, // note, with a comma\n  B,\n} from "@terreno/ui";',
    });
    expect(check({exportsBySpecifier: exportsMap({"@terreno/ui": ["A", "B"]}), markdown})).toEqual(
      []
    );
  });

  test("unknown package", (): void => {
    const markdown = block({body: 'import {x} from "@terreno/rtk";'});
    const violations = check({
      exportsBySpecifier: exportsMap({"@terreno/api": ["x"]}),
      markdown,
    });
    expect(violations).toHaveLength(1);
    expect(violations[0].kind).toBe("unknown-package");
    expect(violations[0].specifier).toBe("@terreno/rtk");
  });

  test("unknown subpath of a known package", (): void => {
    const markdown = block({body: 'import {x} from "@terreno/api/tests";'});
    const violations = check({
      exportsBySpecifier: exportsMap({"@terreno/api": ["x"], "@terreno/api/testing": ["x"]}),
      markdown,
    });
    expect(violations).toHaveLength(1);
    expect(violations[0].kind).toBe("unknown-subpath");
    expect(violations[0].specifier).toBe("@terreno/api/tests");
  });

  test("react and zod imports are ignored", (): void => {
    const markdown = block({body: 'import React from "react";\nimport {z} from "zod";'});
    expect(check({exportsBySpecifier: new Map(), markdown})).toEqual([]);
  });

  test("bash and unlabelled blocks are ignored", (): void => {
    const body = 'import {setupServer} from "@terreno/api";';
    const markdown = block({body, info: "bash"}) + block({body, info: ""});
    expect(check({exportsBySpecifier: exportsMap({"@terreno/api": []}), markdown})).toEqual([]);
  });

  test("an ignore comment with a reason suppresses the violation", (): void => {
    const markdown = `<!-- docs-code: ignore -- shows the removed API -->\n${block({body: 'import {setupServer} from "@terreno/api";'})}`;
    expect(check({exportsBySpecifier: exportsMap({"@terreno/api": []}), markdown})).toEqual([]);
  });

  test("an ignore comment without a reason is itself a violation", (): void => {
    const markdown = `<!-- docs-code: ignore -->\n${block({body: 'import {setupServer} from "@terreno/api";'})}`;
    const violations = check({exportsBySpecifier: exportsMap({"@terreno/api": []}), markdown});
    expect(violations.map((v) => v.kind)).toContain("ignore-without-reason");
  });

  test("an empty export set (non-TypeScript target) skips named-import checks", (): void => {
    const markdown = block({body: 'import {x} from "@terreno/ui/package.json";'});
    expect(
      check({exportsBySpecifier: exportsMap({"@terreno/ui/package.json": []}), markdown})
    ).toEqual([]);
  });

  test("reports the file path of each violation across files", (): void => {
    const bad = block({body: 'import {nope} from "@terreno/api";'});
    const violations = checkDocsCode({
      allow: [],
      exportsBySpecifier: exportsMap({"@terreno/api": ["ok"]}),
      files: [
        {markdown: bad, path: "a.md"},
        {markdown: "no code here", path: "b.md"},
        {markdown: bad, path: "c.md"},
      ],
      removedNames: [],
    });
    expect(violations.map((v) => v.file)).toEqual(["a.md", "c.md"]);
  });
});

describe("resolvePackageExports on the real repo", (): void => {
  const resolved = resolvePackageExports({repoRoot: REPO_ROOT});

  test("@terreno/api exports TerrenoApp, modelRouter and ModelRouterOptions but not setupServer", (): void => {
    const api = resolved.get("@terreno/api");
    expect(api).toBeDefined();
    expect(api?.has("TerrenoApp")).toBe(true);
    expect(api?.has("modelRouter")).toBe(true);
    expect(api?.has("ModelRouterOptions")).toBe(true);
    expect(api?.has("setupServer")).toBe(false);
  });

  test("@terreno/syncdb/react exports useQuery", (): void => {
    expect(resolved.get("@terreno/syncdb/react")?.has("useQuery")).toBe(true);
  });

  test("@terreno/syncdb/auth exports useSession", (): void => {
    expect(resolved.get("@terreno/syncdb/auth")?.has("useSession")).toBe(true);
  });

  test("@terreno/admin-backend (no exports map) exports AdminApp", (): void => {
    expect(resolved.get("@terreno/admin-backend")?.has("AdminApp")).toBe(true);
  });

  test("@terreno/admin-spa resolves and is non-empty", (): void => {
    const spa = resolved.get("@terreno/admin-spa");
    expect(spa).toBeDefined();
    expect(spa?.size).toBeGreaterThan(0);
  });

  test("@terreno/test/preload/memoryMongo resolves", (): void => {
    expect(resolved.has("@terreno/test/preload/memoryMongo")).toBe(true);
  });

  test("a wildcard subpath import resolves per import", (): void => {
    const markdown = block({body: 'import {MobileIcon} from "@terreno/ui/icons/MobileIcon";'});
    expect(check({exportsBySpecifier: resolved, markdown})).toEqual([]);
  });

  test("every star in a subpath pattern takes the same match", (): void => {
    const root = mkdtempSync(path.join(tmpdir(), "docs-code-stars-"));
    try {
      const write = (file: string, content: string): void => {
        mkdirSync(path.dirname(path.join(root, file)), {recursive: true});
        writeFileSync(path.join(root, file), content);
      };
      write("package.json", JSON.stringify({workspaces: ["fake"]}));
      write(
        "fake/package.json",
        JSON.stringify({exports: {"./icons/*": "./src/*/*.ts"}, name: "@terreno/fake"})
      );
      write("fake/src/a/a.ts", "export const A = 1;\n");
      write("fake/src/b/c.ts", "export const C = 1;\n");
      const specifiers = [...resolvePackageExports({repoRoot: root}).keys()].filter((key) =>
        key.startsWith("@terreno/fake/")
      );
      expect(specifiers).toEqual(["@terreno/fake/icons/a"]);
    } finally {
      rmSync(root, {force: true, recursive: true});
    }
  });

  test("a package.json subpath is not checked", (): void => {
    const markdown = block({body: 'import {x} from "@terreno/ui/package.json";'});
    expect(check({exportsBySpecifier: resolved, markdown})).toEqual([]);
  });

  test("the real map flags setupServer for @terreno/api", (): void => {
    const markdown = block({body: 'import {setupServer} from "@terreno/api";'});
    const violations = check({exportsBySpecifier: resolved, markdown});
    expect(violations.map((v) => v.kind)).toEqual(["unknown-export"]);
  });
});

describe("check.ts CLI", (): void => {
  const run = (args: string[]): ReturnType<typeof Bun.spawnSync> =>
    Bun.spawnSync(["bun", "scripts/check-docs-code/check.ts", ...args], {
      cwd: REPO_ROOT,
      stderr: "pipe",
      stdout: "pipe",
    });

  test("exits 1 and prints the violation line for a bad fixture", (): void => {
    const result = run(["--paths", "scripts/check-docs-code/__fixtures__/bad.md"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain(
      'scripts/check-docs-code/__fixtures__/bad.md:6: "setupServer" is not exported by @terreno/api'
    );
  });

  test("exits 0 for a clean fixture", (): void => {
    const result = run(["--paths", "scripts/check-docs-code/__fixtures__/clean.md"]);
    expect(result.exitCode).toBe(0);
  });

  test("--json prints the violations as a JSON array", (): void => {
    const result = run(["--paths", "scripts/check-docs-code/__fixtures__/bad.md", "--json"]);
    expect(result.exitCode).toBe(1);
    const parsed = JSON.parse(result.stdout.toString());
    expect(Array.isArray(parsed)).toBe(true);
    // T2: setupServer is also in REMOVED_NAMES, so the same line adds a removed-name violation.
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({kind: "unknown-export", line: 6, name: "setupServer"});
    expect(parsed[1]).toMatchObject({kind: "removed-name", line: 6, name: "setupServer"});
  });

  test("--paths accepts a comma-separated list of globs", (): void => {
    const result = run([
      "--paths",
      "scripts/check-docs-code/__fixtures__/clean.md,scripts/check-docs-code/__fixtures__/bad.md",
    ]);
    expect(result.exitCode).toBe(1);
  });
});
