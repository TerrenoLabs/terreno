/** See testMode.ts. Kept separate so the decision is unit-tested without git. */

export type TestMode = "coverage" | "testsuite";

/** Repo files that change how every package's coverage gate behaves. */
const SHARED_COVERAGE_FILES = [
  /^bun\.lock$/,
  /^package\.json$/,
  /^scripts\/check-coverage\.ts$/,
  /^scripts\/upload-codecov\.sh$/,
  // Off on the CI probe branch only: #1775 itself changes scripts/ci/testShards/lib.ts.
];

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const decideTestMode = ({
  branch,
  changedFiles,
  pkg,
}: {
  branch?: string;
  /** Files changed since the merge base with master, or undefined when the diff failed. */
  changedFiles?: readonly string[];
  pkg: string;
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
  const pkgDir = escapeRegExp(pkg.replace(/\/+$/, ""));
  const own = new RegExp(`^${pkgDir}/`);
  // A suite file change alters how `circleci testsuite` runs, not the package's code, so it
  // does not trigger the coverage gate; the testsuite run then exercises the changed suite.
  const suiteConfig = new RegExp(`^${pkgDir}/\\.circleci/`);
  const ownFile = changedFiles.find(
    (file) =>
      (own.test(file) && !suiteConfig.test(file)) ||
      SHARED_COVERAGE_FILES.some((pattern) => pattern.test(file))
  );
  if (ownFile) {
    return {mode: "coverage", reason: `${ownFile} changed`};
  }
  return {mode: "testsuite", reason: "only upstream packages changed"};
};
