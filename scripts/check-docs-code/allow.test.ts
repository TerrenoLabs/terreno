import {describe, expect, setDefaultTimeout, test} from "bun:test";
import {readFileSync} from "node:fs";
import path from "node:path";

import {REMOVED_NAMES} from "./config";
import {checkDocsCode, resolvePackageExports} from "./lib";

const REPO_ROOT = path.resolve(import.meta.dir, "../..");

setDefaultTimeout(30_000);

interface AllowEntry {
  path: string;
  names: string[];
  reason: string;
}

const loadAllowFiles = (): {file: string; entries: AllowEntry[]}[] =>
  [...new Bun.Glob("allow/*.json").scanSync({cwd: import.meta.dir})].sort().map((file) => ({
    entries: JSON.parse(readFileSync(path.join(import.meta.dir, file), "utf8")) as AllowEntry[],
    file,
  }));

const allEntries = (): AllowEntry[] => loadAllowFiles().flatMap((f) => f.entries);

describe("REMOVED_NAMES", (): void => {
  test("holds exactly the five removed names with their replacements", (): void => {
    expect(REMOVED_NAMES).toEqual([
      {name: "setupServer", replacement: "TerrenoApp"},
      {name: "modelRouterOptions", replacement: "inline options or the `ModelRouterOptions` type"},
      {name: "findOneOrThrow", replacement: "`findExactlyOne` or `findOneOrNone`"},
      {name: "modelInterfaces", replacement: "src/types/models/<name>Types.ts"},
      {name: "@terreno/rtk", replacement: "@terreno/syncdb"},
    ]);
  });
});

describe("real allow/*.json", (): void => {
  test("history.json and rules.json exist and each file is a JSON array", (): void => {
    const files = loadAllowFiles();
    const names = files.map((f) => f.file);
    expect(names).toContain("allow/history.json");
    expect(names).toContain("allow/rules.json");
    for (const f of files) {
      expect(Array.isArray(f.entries), f.file).toBe(true);
    }
  });

  test("every entry has a path, a names array and a non-empty reason", (): void => {
    const entries = allEntries();
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      expect(entry.path.length, JSON.stringify(entry)).toBeGreaterThan(0);
      expect(Array.isArray(entry.names), entry.path).toBe(true);
      expect(entry.reason?.trim().length ?? 0, `${entry.path} needs a reason`).toBeGreaterThan(0);
    }
  });

  test("no docs/reference page other than legacy/ is allowed for @terreno/rtk", (): void => {
    const rtk = allEntries().filter((e) => e.names.includes("@terreno/rtk"));
    expect(rtk.length).toBeGreaterThan(0);
    for (const entry of rtk) {
      const isLegacy = entry.path.startsWith("docs/reference/legacy/");
      for (const probe of [
        "docs/reference/ui.md",
        "docs/reference/api.md",
        "docs/reference/syncdb.md",
        "docs/reference/admin-spa.md",
      ]) {
        expect(new Bun.Glob(entry.path).match(probe), `${entry.path} must not allow ${probe}`).toBe(
          false
        );
      }
      if (entry.path.startsWith("docs/reference/")) {
        expect(isLegacy, `${entry.path} is under docs/reference/ but not legacy/`).toBe(true);
      }
    }
  });

  test("history.json holds the six history and migration paths", (): void => {
    const history = loadAllowFiles().find((f) => f.file === "allow/history.json");
    const paths = (history?.entries ?? []).map((e) => e.path);
    for (const expected of [
      "docs/reference/legacy/**",
      "docs/how-to/migrate-rtk-to-syncdb.md",
      "docs/how-to/upgrade-terreno.md",
      "docs/explanation/announcements/**",
      "docs/explanation/versioning-policy.md",
      "mcp-server/src/docs/prompts/migrate-to-terreno-app.md",
    ]) {
      expect(paths).toContain(expected);
    }
  });

  test("rules.json allows @terreno/rtk in the three rule files", (): void => {
    const rules = loadAllowFiles().find((f) => f.file === "allow/rules.json");
    const entries = rules?.entries ?? [];
    for (const suffix of ["00-root.md", "01-claudecode-root.md", "syncdb/00-syncdb.md"]) {
      const entry = entries.find((e) => e.path.endsWith(suffix));
      expect(entry, suffix).toBeDefined();
      expect(entry?.path.startsWith(".rulesync/rules/"), suffix).toBe(true);
      expect(entry?.names, suffix).toContain("@terreno/rtk");
    }
  });
});

describe("real registry and allowlist together", (): void => {
  const exportsBySpecifier = resolvePackageExports({repoRoot: REPO_ROOT});
  const check = ({
    file,
    markdown,
  }: {
    file: string;
    markdown: string;
  }): ReturnType<typeof checkDocsCode> =>
    checkDocsCode({
      allow: allEntries(),
      exportsBySpecifier,
      files: [{markdown, path: file}],
      removedNames: REMOVED_NAMES,
    });

  test("an @terreno/rtk import on the migration page raises no unknown-package", (): void => {
    const markdown = '```ts\nimport {x} from "@terreno/rtk";\n```\n';
    expect(check({file: "docs/how-to/migrate-rtk-to-syncdb.md", markdown})).toEqual([]);
  });

  test("the same import in docs/reference/ui.md is flagged", (): void => {
    const markdown = '```ts\nimport {x} from "@terreno/rtk";\n```\n';
    const kinds = check({file: "docs/reference/ui.md", markdown}).map((v) => v.kind);
    expect(kinds).toContain("unknown-package");
    expect(kinds).toContain("removed-name");
  });

  test("the T1 scope (two root rules) has no violations", (): void => {
    for (const file of [".rulesync/rules/00-root.md", ".rulesync/rules/01-claudecode-root.md"]) {
      const markdown = readFileSync(path.join(REPO_ROOT, file), "utf8");
      expect(check({file, markdown}), file).toEqual([]);
    }
  });
});
