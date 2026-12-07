#!/usr/bin/env bun
/**
 * Fails when a fenced code block in the checked markdown imports a name that no
 * `@terreno/*` package exports, or when a file names a removed API outside an allow entry.
 * `--paths <glob[,glob]>` overrides the configured include list for one run; `--json`
 * prints the violations as a JSON array.
 */
import {readFileSync} from "node:fs";
import {dirname, join} from "node:path";
import {fileURLToPath} from "node:url";

import {ALLOW_GLOB, include, REMOVED_NAMES} from "./config";
import {
  type AllowEntry,
  checkDocsCode,
  DocsCodeConfigError,
  resolvePackageExports,
  type Violation,
} from "./lib";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");

interface CliOptions {
  globs: string[];
  isJson: boolean;
}

const parseArgs = (argv: string[]): CliOptions => {
  const pathsIndex = argv.indexOf("--paths");
  const pathsValue = pathsIndex === -1 ? undefined : argv[pathsIndex + 1];
  if (pathsIndex !== -1 && !pathsValue) {
    console.error("check-docs-code: --paths needs a comma-separated list of globs");
    process.exit(2);
  }
  const globs = pathsValue
    ? pathsValue
        .split(",")
        .map((glob) => glob.trim())
        .filter(Boolean)
    : include;
  return {globs, isJson: argv.includes("--json")};
};

const collectFiles = (globs: string[]): string[] => {
  const files = new Set<string>();
  for (const glob of globs) {
    const pattern = glob.replace(/^\.\//, "");
    for (const found of new Bun.Glob(pattern).scanSync({
      cwd: REPO_ROOT,
      dot: true,
      onlyFiles: true,
    })) {
      if (!found.split("/").includes("node_modules")) {
        files.add(found);
      }
    }
  }
  return [...files].sort();
};

const loadAllowEntries = (): AllowEntry[] =>
  [...new Bun.Glob(ALLOW_GLOB).scanSync({cwd: REPO_ROOT, onlyFiles: true})]
    .sort()
    .flatMap((path) => JSON.parse(readFileSync(join(REPO_ROOT, path), "utf8")) as AllowEntry[]);

const formatViolation = (violation: Violation): string =>
  `${violation.file}:${violation.line}: ${violation.message}`;

const main = (): void => {
  const {globs, isJson} = parseArgs(process.argv.slice(2));
  const paths = collectFiles(globs);
  if (paths.length === 0) {
    console.error(`check-docs-code: no files match ${globs.join(", ")}`);
    process.exit(2);
  }

  let exportsBySpecifier: Map<string, Set<string>>;
  try {
    exportsBySpecifier = resolvePackageExports({repoRoot: REPO_ROOT});
  } catch (error) {
    if (error instanceof DocsCodeConfigError) {
      console.error(error.message);
      process.exit(1);
    }
    throw error;
  }

  const files = paths.map((path) => ({
    markdown: readFileSync(join(REPO_ROOT, path), "utf8"),
    path,
  }));
  const violations = checkDocsCode({
    allow: loadAllowEntries(),
    exportsBySpecifier,
    files,
    removedNames: REMOVED_NAMES,
  });

  if (isJson) {
    console.info(JSON.stringify(violations, null, 2));
  }
  if (violations.length === 0) {
    if (!isJson) {
      console.info(`check-docs-code: OK (${files.length} files)`);
    }
    return;
  }
  for (const violation of violations) {
    console.error(formatViolation(violation));
  }
  console.error(
    `check-docs-code: ${violations.length} violation(s) in ${files.length} files. Fix the import or name, mark the block with <!-- docs-code: ignore -- <reason> -->, or add an entry to scripts/check-docs-code/allow/*.json for a history page.`
  );
  process.exit(1);
};

main();
