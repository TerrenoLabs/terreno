import {describe, test} from "bun:test";
import {assert} from "chai";

import {generateAllFiles} from "../generate.js";
import {parseCliArgs} from "../writeScaffold.js";

const ARGS = {appDisplayName: "Min App", appName: "min-app"};

const contentOf = (files: {path: string; content: string}[], path: string): string => {
  const file = files.find((candidate) => candidate.path === path);
  assert.isDefined(file, `${path} should be generated`);
  return file?.content ?? "";
};

describe("generateAllFiles minimal", () => {
  const minimal = generateAllFiles({...ARGS, minimal: true});
  const full = generateAllFiles(ARGS);

  test("no minimal path mentions todo", () => {
    const offenders = minimal.map((f) => f.path).filter((p) => p.toLowerCase().includes("todo"));
    assert.deepEqual(offenders, []);
  });

  test("no minimal file content mentions todo", () => {
    const offenders = minimal.filter((f) => /todo/i.test(f.content)).map((f) => f.path);
    assert.deepEqual(offenders, []);
  });

  test("minimal omits the generated synced SDK", () => {
    assert.notInclude(
      minimal.map((f) => f.path),
      "frontend/store/syncDbSdk.ts"
    );
  });

  test("minimal frontend package.json has no sync-sdk and sdk is api-sdk", () => {
    const pkg = JSON.parse(contentOf(minimal, "frontend/package.json"));
    assert.notProperty(pkg.scripts, "sync-sdk");
    assert.equal(pkg.scripts.sdk, "bun run api-sdk");
  });

  test("minimal syncdb has no synced collections", () => {
    assert.include(
      contentOf(minimal, "frontend/store/syncdb.ts"),
      "SYNC_COLLECTIONS: string[] = []"
    );
  });

  test("minimal server does not register the todo router", () => {
    assert.notInclude(contentOf(minimal, "backend/src/server.ts"), "todoRouter");
  });

  test("minimal seed does not mention todos", () => {
    assert.notMatch(contentOf(minimal, "backend/src/scripts/seed.ts"), /todo/i);
  });

  test("minimal home tab shows the welcome text", () => {
    assert.include(
      contentOf(minimal, "frontend/app/(tabs)/index.tsx"),
      "Your app is ready for development!"
    );
  });

  test("the welcome screen source file is not shipped as a route", () => {
    assert.notInclude(
      minimal.map((f) => f.path),
      "frontend/minimal/homeScreen.tsx"
    );
  });

  test("default and minimal false are the full scaffold", () => {
    const explicitFalse = generateAllFiles({...ARGS, minimal: false});
    assert.deepEqual(
      explicitFalse.map((f) => f.path),
      full.map((f) => f.path)
    );
    const paths = full.map((f) => f.path);
    assert.include(paths, "backend/src/models/todo.ts");
    assert.include(paths, "frontend/store/syncDbSdk.ts");
    assert.include(contentOf(full, "backend/src/server.ts"), "todoRouter");
    assert.include(contentOf(full, "frontend/package.json"), "sync-sdk");
  });

  test("neither variant contains example markers", () => {
    for (const files of [minimal, full]) {
      for (const file of files) {
        assert.notInclude(file.content, "terreno:example-start", file.path);
        assert.notInclude(file.content, "terreno:example-end", file.path);
      }
    }
  });
});

describe("parseCliArgs --minimal", () => {
  test("sets minimal", () => {
    const parsed = parseCliArgs(["my-app", "--yes", "--minimal"]);
    assert.deepEqual(parsed.errors, []);
    assert.isTrue((parsed as {minimal?: boolean}).minimal);
  });

  test("given twice is still true without errors", () => {
    const parsed = parseCliArgs(["my-app", "--yes", "--minimal", "--minimal"]);
    assert.deepEqual(parsed.errors, []);
    assert.isTrue((parsed as {minimal?: boolean}).minimal);
  });

  test("off by default", () => {
    assert.isNotTrue((parseCliArgs(["my-app", "--yes"]) as {minimal?: boolean}).minimal);
  });
});

describe("generateAllFiles minimal with JSX metacharacters in the display name", () => {
  test("home screen keeps the display name inside a string expression and transpiles", () => {
    const files = generateAllFiles({
      appDisplayName: "Sample <Studio> {x}",
      appName: "sample",
      minimal: true,
    });
    const home = contentOf(files, "frontend/app/(tabs)/index.tsx");
    assert.include(home, '{"Welcome to Sample <Studio> {x}"}');
    new Bun.Transpiler({loader: "tsx"}).transformSync(home);
  });
});
