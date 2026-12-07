import {afterAll, describe, expect, test} from "bun:test";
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
import {extractTitledBlocks, findSnippetPages} from "./docSnippets.js";

/**
 * Doc snippets stay true: every page with `backend/`-titled code blocks is overlaid on a freshly
 * generated app and type-checked with `tsc --noEmit -p backend`. Pages are discovered by
 * `findSnippetPages`, so titling a block on a new page adds a case without editing this file.
 * Compile cases skip, and say why, when the workspace packages are not compiled (same rule as
 * generatedApp.compile.test.ts).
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
// The Todo pages add Todo to an app made with `--minimal`; the default scaffold already ships it.
const MINIMAL_APP = {appDisplayName: "Doc Snippets", appName: "doc-snippets", minimal: true};
const CREATE_A_MODEL = "docs/how-to/create-a-model.md";
const TODO_TUTORIAL = "docs/tutorials/build-a-todo-app.md";

const missingDist = REQUIRED_DIST.filter((path) => !existsSync(join(REPO_ROOT, path)));
const canCompile = existsSync(TSC) && missingDist.length === 0;

if (!canCompile) {
  console.warn(
    `[docSnippets.compile] skipped: compile the workspace first (missing: ${
      existsSync(TSC) ? missingDist.join(", ") : TSC
    })`
  );
}

const tempDirs: string[] = [];
const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, {force: true, recursive: true});
  }
});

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

const fence = (info: string, code: string): string => `\`\`\`${info}\n${code}\`\`\`\n`;

const backendBlocksOf = (page: string): {path: string; code: string}[] =>
  extractTitledBlocks({markdown: readFileSync(join(REPO_ROOT, page), "utf8")}).filter((block) =>
    block.path.startsWith("backend/")
  );

/** A fresh generated app with the given blocks written over it. Only `backend/` blocks overlay. */
const makeOverlaidApp = (blocks: {path: string; code: string}[]): string => {
  const appDir = makeTempDir("create-terreno-app-doc-snippets-");
  for (const file of generateAllFiles(MINIMAL_APP)) {
    const target = join(appDir, file.path);
    mkdirSync(dirname(target), {recursive: true});
    writeFileSync(target, file.content);
  }
  for (const part of ["frontend", "backend"]) {
    symlinkSync(WORKSPACE_NODE_MODULES, join(appDir, part, "node_modules"), "dir");
  }
  for (const block of blocks) {
    if (!block.path.startsWith("backend/")) {
      continue;
    }
    const target = join(appDir, block.path);
    mkdirSync(dirname(target), {recursive: true});
    writeFileSync(target, block.code);
  }
  return appDir;
};

describe("extractTitledBlocks", () => {
  test("returns a titled block's path and code", () => {
    const markdown = fence(
      'typescript title="backend/src/models/todo.ts"',
      "export const a = 1;\n"
    );
    expect(extractTitledBlocks({markdown})).toEqual([
      {code: "export const a = 1;\n", path: "backend/src/models/todo.ts"},
    ]);
  });

  test("does not return a block with no title", () => {
    const markdown = fence("typescript", "export const a = 1;\n");
    expect(extractTitledBlocks({markdown})).toEqual([]);
  });

  test("two blocks with the same path yield one entry holding the later code", () => {
    const markdown = [
      fence('typescript title="backend/src/server.ts"', "export const first = 1;\n"),
      fence('typescript title="backend/src/server.ts"', "export const second = 2;\n"),
    ].join("\n");
    expect(extractTitledBlocks({markdown})).toEqual([
      {code: "export const second = 2;\n", path: "backend/src/server.ts"},
    ]);
  });

  test("finds the title among other info-string attributes", () => {
    const markdown = fence(
      'tsx showLineNumbers title="frontend/app/todos.tsx" {1,2}',
      "export const b = 2;\n"
    );
    expect(extractTitledBlocks({markdown})).toEqual([
      {code: "export const b = 2;\n", path: "frontend/app/todos.tsx"},
    ]);
  });

  test("keeps every distinct path, titled or not, in document order", () => {
    const markdown = [
      "Intro text.\n",
      fence('typescript title="backend/src/a.ts"', "export const a = 1;\n"),
      fence("bash", "bun install\n"),
      fence('typescript title="backend/src/b.ts"', "export const b = 2;\n"),
    ].join("\n");
    expect(extractTitledBlocks({markdown}).map((block) => block.path)).toEqual([
      "backend/src/a.ts",
      "backend/src/b.ts",
    ]);
  });

  test("returns nothing for empty markdown", () => {
    expect(extractTitledBlocks({markdown: ""})).toEqual([]);
  });
});

describe("findSnippetPages", () => {
  test("on the real repo includes create-a-model.md and excludes a page with no backend/ block", () => {
    const pages = findSnippetPages({repoRoot: REPO_ROOT});
    expect(pages).toContain(CREATE_A_MODEL);
    expect(pages).not.toContain("docs/how-to/README.md");
  });

  test("is sorted", () => {
    const pages = findSnippetPages({repoRoot: REPO_ROOT});
    expect(pages).toEqual([...pages].sort());
  });

  test("scans how-to, tutorials, reference and every */README.md, only for backend/ titles", () => {
    const root = makeTempDir("doc-snippets-pages-");
    const backendBlock = fence('typescript title="backend/src/x.ts"', "export const x = 1;\n");
    const frontendBlock = fence('tsx title="frontend/app/x.tsx"', "export const x = 1;\n");
    const files: Record<string, string> = {
      "api/README.md": backendBlock,
      "docs/explanation/skipped.md": backendBlock,
      "docs/how-to/frontend-only.md": frontendBlock,
      "docs/how-to/no-blocks.md": "# nothing here\n",
      "docs/how-to/z-page.md": backendBlock,
      "docs/reference/r-page.md": backendBlock,
      "docs/tutorials/t-page.md": backendBlock,
      "ui/README.md": frontendBlock,
    };
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), {recursive: true});
      writeFileSync(join(root, path), content);
    }
    expect(findSnippetPages({repoRoot: root})).toEqual([
      "api/README.md",
      "docs/how-to/z-page.md",
      "docs/reference/r-page.md",
      "docs/tutorials/t-page.md",
    ]);
  });
});

describe("create-a-model.md snippets", () => {
  test("yields the types, model, and route blocks", () => {
    const paths = backendBlocksOf(CREATE_A_MODEL).map((block) => block.path);
    expect(paths).toContain("backend/src/types/models/todoTypes.ts");
    expect(paths).toContain("backend/src/models/todo.ts");
    expect(paths).toContain("backend/src/api/todos.ts");
  });
});

describe("build-a-todo-app.md snippets", () => {
  test("yields at least three backend blocks", () => {
    expect(backendBlocksOf(TODO_TUTORIAL).length).toBeGreaterThanOrEqual(3);
  });
});

/**
 * A doc's full `backend/src/server.ts` must stay the scaffold's file plus the lines that
 * register `todoRouter`; otherwise a scaffold change would leave a stale copy that still compiles.
 * Runs of blank lines collapse: stripping the scaffold's example block can leave two in a row.
 */
const comparableServer = (code: string): string =>
  code
    .split("\n")
    .filter((line) => !line.includes("todoRouter"))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/Starting .*?server on port/, "Starting server on port");

describe("doc server.ts copies match the scaffold", () => {
  const scaffoldServer = generateAllFiles(MINIMAL_APP).find(
    (file) => file.path === "backend/src/server.ts"
  );

  test("the scaffold has a backend/src/server.ts", () => {
    expect(scaffoldServer).toBeDefined();
  });

  // Pages that show the whole scaffold server.ts; other pages show short excerpts.
  for (const page of [CREATE_A_MODEL, TODO_TUTORIAL]) {
    const server = backendBlocksOf(page).find((block) => block.path === "backend/src/server.ts");
    test(`${page} has a full backend/src/server.ts block`, () => {
      expect(server).toBeDefined();
    });
    if (!server) {
      continue;
    }
    test(`${page} differs from the scaffold only by registering todoRouter`, () => {
      expect(comparableServer(server.code)).toBe(comparableServer(scaffoldServer?.content ?? ""));
    });
  }

  test("a doc copy missing a scaffold line is reported", () => {
    const scaffold = scaffoldServer?.content ?? "";
    const stale = scaffold.replace(/\n[^\n]*\.register\([^\n]*/, "");
    expect(comparableServer(stale)).not.toBe(comparableServer(scaffold));
  });
});

describe.skipIf(!canCompile)("doc backend snippets compile in a generated app", () => {
  for (const page of findSnippetPages({repoRoot: REPO_ROOT})) {
    test(
      `${page} backend blocks type-check`,
      () => {
        const appDir = makeOverlaidApp(backendBlocksOf(page));
        const {exitCode, output} = runTsc(join(appDir, "backend"));
        assert.equal(exitCode, 0, output);
      },
      COMPILE_TIMEOUT_MS
    );
  }

  test(
    "frontend/-titled blocks are not overlaid onto the app",
    () => {
      const appDir = makeOverlaidApp([
        {code: "this is not valid typescript ((\n", path: "frontend/app/broken.tsx"},
      ]);
      expect(existsSync(join(appDir, "frontend", "app", "broken.tsx"))).toBe(false);
    },
    COMPILE_TIMEOUT_MS
  );

  test(
    "create-a-model overlay with syncPlugin swapped for setupServer fails tsc",
    () => {
      const blocks = backendBlocksOf(CREATE_A_MODEL);
      const model = blocks.find((block) => block.path === "backend/src/models/todo.ts");
      expect(model?.code).toContain("syncPlugin");
      const mutated = blocks.map((block) =>
        block.path === "backend/src/models/todo.ts"
          ? {...block, code: block.code.replaceAll("syncPlugin", "setupServer")}
          : block
      );
      const appDir = makeOverlaidApp(mutated);
      const {exitCode} = runTsc(join(appDir, "backend"));
      assert.notEqual(exitCode, 0, "tsc must reject a model that uses the removed setupServer");
    },
    COMPILE_TIMEOUT_MS
  );
});
