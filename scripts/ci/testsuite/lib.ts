/**
 * Bun adapter for CircleCI Smarter Testing (`circleci testsuite`).
 *
 * The testsuite CLI has no Bun runner, so each package's `.circleci/test-suites.yml` calls
 * `scripts/ci/testsuite/bunAtoms.ts` for its `discover`, `run`, and `analysis` commands. A test
 * atom is a test file path relative to the package (`src/foo.test.ts`), which is the `file`
 * attribute Bun writes in its JUnit report.
 *
 * Isolated files (`*.isolated.ts(x)`) each run in a `bun test` process of their own, the same
 * as `scripts/test-shards.ts --isolated`. See docs/explanation/test-isolation.md.
 *
 * Docs: docs/how-to/smarter-testing.md
 */
import {existsSync, readdirSync} from "node:fs";
import {join} from "node:path";

import {findIsolatedFiles, isolatedFileEnv, type RunShardProcess, runPool} from "../testShards/lib";

const SKIPPED_DIRS = new Set(["node_modules", "dist", "__snapshots__", "coverage"]);

const isRegularTestFile = (name: string): boolean => /\.test\.tsx?$/.test(name);

export const isIsolatedAtom = (atom: string): boolean => /\.isolated\.tsx?$/.test(atom);

/** Lists every test atom of the package in `cwd`: regular test files plus isolated files. */
export const discoverAtoms = ({cwd}: {cwd: string}): {atoms: string[]} => {
  const atoms: string[] = [];
  const walk = (relativeDir: string): void => {
    const dir = join(cwd, relativeDir);
    if (!existsSync(dir)) {
      return;
    }
    for (const entry of readdirSync(dir, {withFileTypes: true})) {
      const relativePath = `${relativeDir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name)) {
          walk(relativePath);
        }
        continue;
      }
      if (isRegularTestFile(entry.name)) {
        atoms.push(relativePath);
      }
    }
  };
  walk("src");
  for (const file of findIsolatedFiles(cwd)) {
    atoms.push(file.replace(/^(\.\/)+/, ""));
  }
  return {atoms: [...new Set(atoms)].sort()};
};

/**
 * Bun treats a bare positional as a substring filter (`src/a.test.ts` also matches
 * `src/a.test.tsx`), so pass every atom as an explicit `./` path.
 */
export const atomPath = (atom: string): string => `./${atom.replace(/^(\.\/)+/, "")}`;

/** A file name for one process's report, unique within the output directory. */
export const reportName = ({atom, index}: {atom?: string; index: number}): string =>
  atom ? `isolated-${atom.replace(/[^A-Za-z0-9]+/g, "_")}` : `group-${index}`;

export type BunAtomsMode = "run" | "analysis";

export interface BunTask {
  args: string[];
  env: Record<string, string>;
  label: string;
}

/**
 * Builds the `bun test` processes for one `run` or `analysis` call. Regular atoms share
 * `groups` `--shard` processes; each isolated atom gets its own. `run` writes one JUnit report per process
 * into `outDir`. `analysis` covers exactly one atom (the testsuite CLI analyzes LCOV one atom at
 * a time) and writes `<outDir>/lcov.info`.
 */
export const buildBunTasks = ({
  atoms,
  bunArgs,
  groups,
  mode,
  outDir,
}: {
  atoms: readonly string[];
  bunArgs: readonly string[];
  groups: number;
  mode: BunAtomsMode;
  outDir: string;
}): {error?: string; tasks: BunTask[]} => {
  if (mode === "analysis" && atoms.length !== 1) {
    return {error: `analysis covers one atom at a time, got ${atoms.length}`, tasks: []};
  }
  const reportArgs = (name: string): string[] =>
    mode === "run"
      ? ["--reporter=junit", `--reporter-outfile=${join(outDir, `${name}.xml`)}`]
      : ["--coverage", "--coverage-reporter=lcov", `--coverage-dir=${outDir}`];
  const regular = atoms.filter((atom) => !isIsolatedAtom(atom));
  const isolated = atoms.filter(isIsolatedAtom);
  // Split with Bun's own `--shard`, as `test-shards.ts` does, so a full run groups files the
  // same way `test:ci` does. Some suites only pass with that grouping.
  const total = Math.max(1, Math.min(groups, regular.length));
  const tasks: BunTask[] =
    regular.length === 0
      ? []
      : Array.from({length: total}, (_, offset) => {
          const index = offset + 1;
          const shardArgs = total === 1 ? [] : [`--shard=${index}/${total}`];
          return {
            args: [
              "test",
              ...shardArgs,
              ...bunArgs,
              ...reportArgs(reportName({index})),
              ...regular.map(atomPath),
            ],
            env: {},
            label: total === 1 ? `${regular.length} test file(s)` : `shard ${index}/${total}`,
          };
        });
  for (const atom of isolated) {
    tasks.push({
      args: ["test", ...bunArgs, ...reportArgs(reportName({atom, index: 0})), `././${atom}`],
      env: isolatedFileEnv({file: `././${atom}`}).env,
      label: atom,
    });
  }
  return {tasks};
};

/**
 * Runs the tasks at most `limit` at a time and returns 1 when any process failed. Output is held
 * per process so logs never interleave, so a heartbeat names the running processes once a
 * minute: CircleCI kills a job that prints nothing for ten minutes.
 */
export const runBunTasks = async ({
  cwd,
  env,
  heartbeatMs = 60_000,
  limit,
  run,
  tasks,
  write = (text) => {
    process.stdout.write(text);
  },
}: {
  cwd: string;
  env: Record<string, string | undefined>;
  heartbeatMs?: number;
  limit: number;
  run: RunShardProcess;
  tasks: readonly BunTask[];
  write?: (text: string) => void;
}): Promise<{exitCode: number}> => {
  const running = new Set<string>();
  const startedAt = performance.now();
  const heartbeat = setInterval(() => {
    const seconds = Math.round((performance.now() - startedAt) / 1000);
    write(`[testsuite] still running: ${[...running].join(", ")} (${seconds}s)\n`);
  }, heartbeatMs);
  try {
    const results = await runPool(
      tasks.map((task) => async () => {
        running.add(task.label);
        const {exitCode, output} = await run({args: task.args, cwd, env: {...env, ...task.env}});
        running.delete(task.label);
        write(`\n=== ${task.label} (exit ${exitCode}) ===\n${output}`);
        return exitCode;
      }),
      limit
    );
    return {exitCode: results.every((code) => code === 0) ? 0 : 1};
  } finally {
    clearInterval(heartbeat);
  }
};

/**
 * Parses `bunAtoms.ts <discover|run|analysis> [--out <dir>] [--bun-arg <arg>]... [atom...]`.
 * Atoms come from the arguments, or from stdin (one per line) when there are none.
 */
export const parseBunAtomsArgs = ({
  argv,
}: {
  argv: readonly string[];
}): {
  atoms: string[];
  bunArgs: string[];
  error?: string;
  mode?: "discover" | BunAtomsMode;
  outDir?: string;
} => {
  const [command, ...rest] = argv;
  const atoms: string[] = [];
  const bunArgs: string[] = [];
  let outDir: string | undefined;
  if (command !== "discover" && command !== "run" && command !== "analysis") {
    return {
      atoms,
      bunArgs,
      error: `Unknown command "${command ?? ""}": use discover, run, or analysis`,
    };
  }
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === "--out" || arg === "--bun-arg") {
      const value = rest[index + 1];
      if (value === undefined) {
        return {atoms, bunArgs, error: `${arg} needs a value`};
      }
      if (arg === "--out") {
        outDir = value;
      } else {
        bunArgs.push(value);
      }
      index += 1;
      continue;
    }
    atoms.push(arg);
  }
  if (command !== "discover" && !outDir) {
    return {atoms, bunArgs, error: `${command} needs --out <dir>`};
  }
  return {atoms, bunArgs, mode: command, outDir};
};
