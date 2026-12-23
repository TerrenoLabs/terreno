import {describe, expect, setDefaultTimeout, test} from "bun:test";
import path from "node:path";

import {checkDocsCode} from "./lib";

const REPO_ROOT = path.resolve(import.meta.dir, "../..");

setDefaultTimeout(30_000);
const FENCE = "```";

interface RemovedName {
  name: string;
  replacement: string;
}
interface AllowEntry {
  path: string;
  names: string[];
  reason: string;
}

const REMOVED: RemovedName[] = [
  {name: "setupServer", replacement: "TerrenoApp"},
  {name: "findOneOrThrow", replacement: "findExactlyOne or findOneOrNone"},
  {name: "modelInterfaces", replacement: "src/types/models/<name>Types.ts"},
  {name: "@terreno/rtk", replacement: "@terreno/syncdb"},
];

const run = ({
  markdown,
  file = "docs/how-to/x.md",
  allow = [],
  removedNames = REMOVED,
  exports = {},
}: {
  markdown: string;
  file?: string;
  allow?: AllowEntry[];
  removedNames?: RemovedName[];
  exports?: Record<string, string[]>;
}): ReturnType<typeof checkDocsCode> =>
  checkDocsCode({
    allow,
    exportsBySpecifier: new Map(Object.entries(exports).map(([k, v]) => [k, new Set(v)])),
    files: [{markdown, path: file}],
    removedNames,
  });

describe("checkDocsCode removed names", (): void => {
  test("prose use of a removed name is a removed-name violation with its line", (): void => {
    const violations = run({markdown: "# Title\n\nCall `setupServer` to start\n"});
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({
      file: "docs/how-to/x.md",
      kind: "removed-name",
      line: 3,
      name: "setupServer",
    });
    expect(violations[0].message).toBe('"setupServer" was removed; use TerrenoApp');
  });

  test("a block under a docs-code ignore comment skips removed names", (): void => {
    const markdown = `<!-- docs-code: ignore -- shows the removed API -->\n${FENCE}ts\nsetupServer();\n${FENCE}\n\nCall \`setupServer\` to start\n`;
    const violations = run({markdown});
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({kind: "removed-name", line: 6, name: "setupServer"});
  });

  test("an ignore comment without a reason does not skip removed names", (): void => {
    const markdown = `<!-- docs-code: ignore -->\n${FENCE}ts\nsetupServer();\n${FENCE}\n`;
    const kinds = run({markdown}).map((v) => v.kind);
    expect(kinds).toContain("removed-name");
    expect(kinds).toContain("ignore-without-reason");
  });

  test("setupServerless and mysetupServer do not match (whole word)", (): void => {
    expect(run({markdown: "setupServerless and mysetupServer\n"})).toEqual([]);
  });

  test("findOneOrThrow inside a fenced ts block is a violation", (): void => {
    const markdown = `${FENCE}ts\nconst u = await User.findOneOrThrow({});\n${FENCE}\n`;
    const violations = run({markdown});
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({kind: "removed-name", line: 2, name: "findOneOrThrow"});
    expect(violations[0].message).toBe(
      '"findOneOrThrow" was removed; use findExactlyOne or findOneOrNone'
    );
  });

  test("a removed name in a bash block is still a violation", (): void => {
    const markdown = `${FENCE}bash\n# setupServer\n${FENCE}\n`;
    expect(run({markdown}).map((v) => v.name)).toEqual(["setupServer"]);
  });

  test("modelInterfaces matches inside a path such as src/modelInterfaces.ts", (): void => {
    const violations = run({markdown: "Types live in src/modelInterfaces.ts\n"});
    expect(violations.map((v) => v.name)).toEqual(["modelInterfaces"]);
    expect(violations[0].message).toBe(
      '"modelInterfaces" was removed; use src/types/models/<name>Types.ts'
    );
  });

  test("each occurrence on a different line is reported with its own line", (): void => {
    const violations = run({markdown: "setupServer\nok\nsetupServer\n"});
    expect(violations.map((v) => v.line)).toEqual([1, 3]);
  });

  test("an empty registry reports nothing", (): void => {
    expect(run({markdown: "setupServer\n", removedNames: []})).toEqual([]);
  });

  test("@terreno/rtk matches as a whole token, not as a prefix of @terreno/rtk-foo", (): void => {
    expect(run({markdown: "see @terreno/rtk-foo for details\n"})).toEqual([]);
    expect(run({markdown: "see `@terreno/rtk` for details\n"}).map((v) => v.name)).toEqual([
      "@terreno/rtk",
    ]);
  });
});

describe("checkDocsCode allowlist", (): void => {
  const rtkEntry: AllowEntry = {
    names: ["@terreno/rtk"],
    path: "docs/how-to/migrate-rtk-to-syncdb.md",
    reason: "migration guide",
  };

  test("@terreno/rtk in an allowed migration page is no violation", (): void => {
    expect(
      run({
        allow: [rtkEntry],
        file: "docs/how-to/migrate-rtk-to-syncdb.md",
        markdown: "Replace `@terreno/rtk` with syncdb.\n",
      })
    ).toEqual([]);
  });

  test("the same text in docs/reference/ui.md is a violation", (): void => {
    const violations = run({
      allow: [rtkEntry],
      file: "docs/reference/ui.md",
      markdown: "Replace `@terreno/rtk` with syncdb.\n",
    });
    expect(violations.map((v) => [v.kind, v.name])).toEqual([["removed-name", "@terreno/rtk"]]);
  });

  test("an allow entry also suppresses unknown-package for that name's import", (): void => {
    const markdown = `${FENCE}ts\nimport {x} from "@terreno/rtk";\n${FENCE}\n`;
    expect(
      run({allow: [rtkEntry], file: "docs/how-to/migrate-rtk-to-syncdb.md", markdown})
    ).toEqual([]);
    // Control: the same import elsewhere reports unknown-package and the removed name.
    const kinds = run({file: "docs/how-to/other.md", markdown}).map((v) => v.kind);
    expect(kinds).toContain("unknown-package");
    expect(kinds).toContain("removed-name");
  });

  test("an allow entry suppresses unknown-export and removed-name for an allowed export", (): void => {
    const markdown = `${FENCE}ts\nimport {setupServer} from "@terreno/api";\n${FENCE}\n`;
    const entry: AllowEntry = {
      names: ["setupServer"],
      path: "docs/how-to/upgrade-terreno.md",
      reason: "history",
    };
    expect(
      run({
        allow: [entry],
        exports: {"@terreno/api": ["modelRouter"]},
        file: "docs/how-to/upgrade-terreno.md",
        markdown,
      })
    ).toEqual([]);
  });

  test("a name not in the entry's names is still a violation in that path", (): void => {
    const violations = run({
      allow: [rtkEntry],
      file: "docs/how-to/migrate-rtk-to-syncdb.md",
      markdown: "Call `setupServer` to start\n",
    });
    expect(violations.map((v) => v.name)).toEqual(["setupServer"]);
  });

  test("allow paths are globs relative to the repo root", (): void => {
    const entry: AllowEntry = {
      names: ["setupServer"],
      path: "docs/explanation/announcements/**",
      reason: "history",
    };
    const markdown = "setupServer was removed\n";
    expect(
      run({allow: [entry], file: "docs/explanation/announcements/2026/post.md", markdown})
    ).toEqual([]);
    expect(run({allow: [entry], file: "docs/explanation/other.md", markdown})).toHaveLength(1);
  });

  test("an allow entry for another path does not apply", (): void => {
    const entry: AllowEntry = {names: ["setupServer"], path: "docs/a.md", reason: "r"};
    expect(run({allow: [entry], file: "docs/b.md", markdown: "setupServer\n"})).toHaveLength(1);
  });
});

describe("check.ts CLI removed names", (): void => {
  test("exits 1 and prints the removed-name line for prose use", (): void => {
    const result = Bun.spawnSync(
      [
        "bun",
        "scripts/check-docs-code/check.ts",
        "--paths",
        "scripts/check-docs-code/__fixtures__/removed.md",
      ],
      {cwd: REPO_ROOT, stderr: "pipe", stdout: "pipe"}
    );
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain(
      'scripts/check-docs-code/__fixtures__/removed.md:5: "setupServer" was removed; use TerrenoApp'
    );
  });
});
