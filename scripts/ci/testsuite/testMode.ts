#!/usr/bin/env bun
/**
 * Picks how a package CI job runs its tests:
 *
 * - `coverage`: the package's own files changed (or this is master), so run the full
 *   `test:coverage` gate (95% for this package), upload to Codecov, and gate new files.
 * - `testsuite`: every changed file is in another workspace package (or this package's suite
 *   config, docs, or changelog), so run the package's tests through
 *   `circleci testsuite run "<package>"` with no coverage gate.
 *
 * Usage (from the repo root): bun scripts/ci/testsuite/testMode.ts --package <dir>
 * Prints the mode. Any failure to read the diff prints `coverage`, the stricter mode.
 *
 * Docs: docs/how-to/smarter-testing.md
 */
import {execFileSync} from "node:child_process";
import {readFileSync} from "node:fs";

import {decideTestMode} from "./testModeLib";

const readArg = (name: string): string | undefined => {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
};

const git = (args: string[]): string => execFileSync("git", args, {encoding: "utf8"}).trim();

const main = (): void => {
  const pkg = readArg("--package");
  if (!pkg) {
    console.error("usage: testMode.ts --package <dir>");
    process.exit(2);
  }
  let changedFiles: string[] | undefined;
  try {
    const base = git(["merge-base", "origin/master", "HEAD"]);
    changedFiles = git(["diff", "--name-only", base, "HEAD"]).split("\n").filter(Boolean);
  } catch (error) {
    console.error(`Could not diff against origin/master: ${String(error)}`);
  }
  const rootPackage = JSON.parse(readFileSync("package.json", "utf8")) as {workspaces?: string[]};
  const {mode, reason} = decideTestMode({
    branch: process.env.CIRCLE_BRANCH,
    changedFiles,
    pkg,
    workspaceDirs: rootPackage.workspaces ?? [],
  });
  console.error(`[testMode] ${pkg}: ${mode} (${reason})`);
  process.stdout.write(`${mode}\n`);
};

main();
