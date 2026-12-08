#!/usr/bin/env bun
/**
 * Bun commands for CircleCI Smarter Testing suites. Run from a package directory:
 *
 *   bun ../scripts/ci/testsuite/bunAtoms.ts discover
 *   bun ../scripts/ci/testsuite/bunAtoms.ts run --out <junit dir> [--bun-arg <arg>]... <atom>...
 *   bun ../scripts/ci/testsuite/bunAtoms.ts analysis --out <lcov dir> [--bun-arg <arg>]... <atom>
 *
 * The package's own flags and environment come from `SUITE_PACKAGES` (packages.ts), keyed by
 * the package directory name.
 *
 * Docs: docs/how-to/smarter-testing.md
 */
import {mkdirSync} from "node:fs";
import {availableParallelism} from "node:os";
import {basename} from "node:path";

import {resolveShardCount, spawnBun} from "../testShards/lib";
import {buildBunTasks, discoverAtoms, parseBunAtomsArgs, runBunTasks} from "./lib";
import {SUITE_PACKAGES} from "./packages";

const readStdinAtoms = async (): Promise<string[]> => {
  if (process.stdin.isTTY) {
    return [];
  }
  const text = await Bun.stdin.text();
  return text
    .split(/\s+/)
    .map((line) => line.trim())
    .filter(Boolean);
};

const main = async (): Promise<void> => {
  const parsed = parseBunAtomsArgs({argv: process.argv.slice(2)});
  if (parsed.error || !parsed.mode) {
    console.error(parsed.error);
    process.exit(2);
  }
  const cwd = process.cwd();
  if (parsed.mode === "discover") {
    process.stdout.write(`${discoverAtoms({cwd}).atoms.join("\n")}\n`);
    return;
  }
  const atoms = parsed.atoms.length > 0 ? parsed.atoms : await readStdinAtoms();
  if (atoms.length === 0) {
    console.info("No test atoms selected.");
    return;
  }
  const {error, total} = resolveShardCount({cpuCount: availableParallelism(), env: process.env});
  if (error) {
    console.error(error);
    process.exit(2);
  }
  const suitePackage = SUITE_PACKAGES[basename(cwd)];
  if (!suitePackage) {
    console.error(
      `No SUITE_PACKAGES entry for ${basename(cwd)} (scripts/ci/testsuite/packages.ts)`
    );
    process.exit(2);
  }
  const outDir = parsed.outDir as string;
  mkdirSync(outDir, {recursive: true});
  const {error: taskError, tasks} = buildBunTasks({
    atoms,
    bunArgs: [...suitePackage.bunArgs, ...parsed.bunArgs],
    groups: total,
    mode: parsed.mode,
    outDir,
  });
  if (taskError) {
    console.error(taskError);
    process.exit(2);
  }
  const {exitCode} = await runBunTasks({
    cwd,
    env: {...process.env, ...suitePackage.env},
    limit: total,
    run: spawnBun,
    tasks,
  });
  process.exit(exitCode);
};

void main();
