import {describe, expect, it} from "bun:test";
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";

import type {RunShardProcess} from "../testShards/lib";
import {
  atomPath,
  buildBunTasks,
  discoverAtoms,
  isIsolatedAtom,
  parseBunAtomsArgs,
  reportName,
  runBunTasks,
} from "./lib";

const withPackage = (files: string[], body: (cwd: string) => void): void => {
  const cwd = mkdtempSync(join(tmpdir(), "bun-atoms-"));
  try {
    for (const file of files) {
      mkdirSync(join(cwd, file, ".."), {recursive: true});
      writeFileSync(join(cwd, file), "");
    }
    body(cwd);
  } finally {
    rmSync(cwd, {force: true, recursive: true});
  }
};

describe("discoverAtoms", () => {
  it("lists test files and isolated files under src, sorted and package-relative", () => {
    withPackage(
      [
        "src/b.test.tsx",
        "src/a.test.ts",
        "src/nested/c.test.ts",
        "src/helper.ts",
        "src/x.isolated.ts",
        "src/isolated/y.isolated.tsx",
        "src/node_modules/dep/z.test.ts",
        "src/__snapshots__/a.test.ts.snap",
        "benchmarks/slow.test.ts",
      ],
      (cwd) => {
        expect(discoverAtoms({cwd}).atoms).toEqual([
          "src/a.test.ts",
          "src/b.test.tsx",
          "src/isolated/y.isolated.tsx",
          "src/nested/c.test.ts",
          "src/x.isolated.ts",
        ]);
      }
    );
  });

  it("returns nothing for a package without src", () => {
    withPackage(["README.md"], (cwd) => {
      expect(discoverAtoms({cwd}).atoms).toEqual([]);
    });
  });
});

describe("helpers", () => {
  it("detects isolated atoms", () => {
    expect(isIsolatedAtom("src/isolated/a.isolated.tsx")).toBe(true);
    expect(isIsolatedAtom("src/a.test.ts")).toBe(false);
  });

  it("passes atoms as explicit paths so Bun does not substring-match", () => {
    expect(atomPath("src/a.test.ts")).toBe("./src/a.test.ts");
    expect(atomPath("././src/a.test.ts")).toBe("./src/a.test.ts");
  });

  it("names reports uniquely", () => {
    expect(reportName({index: 2})).toBe("group-2");
    expect(reportName({atom: "src/isolated/a.isolated.ts", index: 0})).toBe(
      "isolated-src_isolated_a_isolated_ts"
    );
  });
});

describe("buildBunTasks", () => {
  it("runs one unsplit process when there are fewer files than groups", () => {
    const {tasks} = buildBunTasks({
      atoms: ["src/a.test.ts"],
      bunArgs: [],
      groups: 4,
      mode: "run",
      outDir: "/o",
    });
    expect(tasks.map((task) => task.args)).toEqual([
      ["test", "--reporter=junit", "--reporter-outfile=/o/group-1.xml", "./src/a.test.ts"],
    ]);
  });

  it("shards regular atoms with Bun's --shard and gives each isolated atom its own JUnit process", () => {
    const {tasks} = buildBunTasks({
      atoms: ["src/a.test.ts", "src/b.test.ts", "src/isolated/hooks.isolated.tsx"],
      bunArgs: ["--timeout=1"],
      groups: 2,
      mode: "run",
      outDir: "/out",
    });
    expect(tasks.map((task) => task.args)).toEqual([
      [
        "test",
        "--shard=1/2",
        "--timeout=1",
        "--reporter=junit",
        "--reporter-outfile=/out/group-1.xml",
        "./src/a.test.ts",
        "./src/b.test.ts",
      ],
      [
        "test",
        "--shard=2/2",
        "--timeout=1",
        "--reporter=junit",
        "--reporter-outfile=/out/group-2.xml",
        "./src/a.test.ts",
        "./src/b.test.ts",
      ],
      [
        "test",
        "--timeout=1",
        "--reporter=junit",
        "--reporter-outfile=/out/isolated-src_isolated_hooks_isolated_tsx.xml",
        "././src/isolated/hooks.isolated.tsx",
      ],
    ]);
    // admin-frontend's real-API isolated files keep the environment test-shards.ts gives them.
    expect(tasks[2].env).toEqual({ADMIN_USE_REAL_API: "1"});
  });

  it("writes one atom's LCOV straight into the output directory", () => {
    const {error, tasks} = buildBunTasks({
      atoms: ["src/a.test.ts"],
      bunArgs: [],
      groups: 4,
      mode: "analysis",
      outDir: "/lcov",
    });
    expect(error).toBeUndefined();
    expect(tasks[0].args).toEqual([
      "test",
      "--coverage",
      "--coverage-reporter=lcov",
      "--coverage-dir=/lcov",
      "./src/a.test.ts",
    ]);
  });

  it("rejects analysis of more than one atom", () => {
    const {error, tasks} = buildBunTasks({
      atoms: ["src/a.test.ts", "src/b.test.ts"],
      bunArgs: [],
      groups: 1,
      mode: "analysis",
      outDir: "/lcov",
    });
    expect(error).toBe("analysis covers one atom at a time, got 2");
    expect(tasks).toEqual([]);
  });
});

describe("runBunTasks", () => {
  it("returns 1 when any process fails and writes each process's output", async () => {
    const calls: {args: string[]; env: Record<string, string | undefined>}[] = [];
    const run: RunShardProcess = async ({args, env}) => {
      calls.push({args, env});
      return {exitCode: args.includes("bad") ? 1 : 0, output: "out"};
    };
    const written: string[] = [];
    const {exitCode} = await runBunTasks({
      cwd: "/pkg",
      env: {BASE: "1"},
      limit: 2,
      run,
      tasks: [
        {args: ["test", "good"], env: {}, label: "good"},
        {args: ["test", "bad"], env: {EXTRA: "1"}, label: "bad"},
      ],
      write: (text) => written.push(text),
    });
    expect(exitCode).toBe(1);
    expect(calls[1].env).toEqual({BASE: "1", EXTRA: "1"});
    expect(written.join("")).toContain("=== bad (exit 1) ===");
  });

  it("prints a heartbeat naming the processes still running", async () => {
    let finish: () => void = () => {};
    const run: RunShardProcess = () =>
      new Promise((resolve) => {
        finish = () => resolve({exitCode: 0, output: ""});
      });
    const written: string[] = [];
    const done = runBunTasks({
      cwd: "/pkg",
      env: {},
      heartbeatMs: 5,
      limit: 1,
      run,
      tasks: [{args: ["test"], env: {}, label: "shard 1/1"}],
      write: (text) => written.push(text),
    });
    while (!written.some((text) => text.startsWith("[testsuite] still running: shard 1/1"))) {
      await Bun.sleep(5);
    }
    finish();
    expect((await done).exitCode).toBe(0);
  });

  it("returns 0 when every process passes", async () => {
    const run: RunShardProcess = async () => ({exitCode: 0, output: ""});
    const {exitCode} = await runBunTasks({
      cwd: "/pkg",
      env: {},
      limit: 1,
      run,
      tasks: [{args: ["test"], env: {}, label: "one"}],
      write: () => {},
    });
    expect(exitCode).toBe(0);
  });
});

describe("parseBunAtomsArgs", () => {
  it("parses discover with no options", () => {
    expect(parseBunAtomsArgs({argv: ["discover"]})).toEqual({
      atoms: [],
      bunArgs: [],
      mode: "discover",
      outDir: undefined,
    });
  });

  it("parses run options, Bun arguments that start with dashes, and atoms", () => {
    expect(
      parseBunAtomsArgs({
        argv: [
          "run",
          "--out",
          "/o",
          "--bun-arg",
          "--preload",
          "--bun-arg",
          "./setup.ts",
          "src/a.test.ts",
        ],
      })
    ).toEqual({
      atoms: ["src/a.test.ts"],
      bunArgs: ["--preload", "./setup.ts"],
      mode: "run",
      outDir: "/o",
    });
  });

  it("reports usage errors", () => {
    expect(parseBunAtomsArgs({argv: []}).error).toContain("Unknown command");
    expect(parseBunAtomsArgs({argv: ["run"]}).error).toBe("run needs --out <dir>");
    expect(parseBunAtomsArgs({argv: ["analysis", "--out"]}).error).toBe("--out needs a value");
  });
});
