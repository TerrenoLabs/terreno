/** See testMode.ts. Kept separate so the decision is unit-tested without git. */

export type TestMode = "coverage" | "testsuite";

/** Paths that never change what a package's tests or coverage measure. */
const NEUTRAL_PATHS = [/^docs\//, /^changelog\//];

/**
 * Picks the test mode for one package job. `testsuite` needs positive evidence: every changed
 * file must sit in another workspace package, in this package's own `.circleci/` suite config,
 * or in a neutral path. Anything else (this package's code, root config, CI scripts, the
 * lockfile) keeps the coverage gate.
 */
export const decideTestMode = ({
  branch,
  changedFiles,
  pkg,
  workspaceDirs,
}: {
  branch?: string;
  /** Files changed since the merge base with master, or undefined when the diff failed. */
  changedFiles?: readonly string[];
  pkg: string;
  /** Workspace package directories from the root package.json `workspaces`. */
  workspaceDirs: readonly string[];
}): {mode: TestMode; reason: string} => {
  if (branch === "master") {
    return {mode: "coverage", reason: "master keeps the Codecov baseline"};
  }
  if (!changedFiles) {
    return {mode: "coverage", reason: "no diff against master"};
  }
  if (changedFiles.length === 0) {
    // A tag build, or a manual pipeline whose head is master: no evidence of an upstream-only change.
    return {mode: "coverage", reason: "nothing changed since master"};
  }
  const pkgDir = pkg.replace(/\/+$/, "");
  const upstreamDirs = new Set(workspaceDirs.filter((dir) => dir !== pkgDir));
  // A suite file change alters how `circleci testsuite` runs, not the package's code; the
  // testsuite run then exercises the changed suite.
  const isUpstreamOnly = (file: string): boolean =>
    upstreamDirs.has(file.split("/")[0]) ||
    file.startsWith(`${pkgDir}/.circleci/`) ||
    NEUTRAL_PATHS.some((pattern) => pattern.test(file));
  const strictFile = changedFiles.find((file) => !isUpstreamOnly(file));
  if (strictFile) {
    return {mode: "coverage", reason: `${strictFile} changed`};
  }
  return {mode: "testsuite", reason: "only upstream packages changed"};
};
