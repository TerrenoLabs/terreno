#!/usr/bin/env bun
import {readFileSync, writeFileSync} from "node:fs";
import {dirname, join, resolve} from "node:path";
import {fileURLToPath} from "node:url";

import {REGION_FILES, readWorkspacePackages, renderRegionBodies, replaceRegion} from "./lib";

const DEFAULT_REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");

const getRepoRoot = (): string => {
  const rootIndex = process.argv.indexOf("--root");
  if (rootIndex === -1) {
    return DEFAULT_REPO_ROOT;
  }
  const root = process.argv[rootIndex + 1];
  if (!root) {
    console.error("package-list: --root needs a directory");
    process.exit(1);
  }
  return resolve(root);
};

const main = (): void => {
  const isCheck = process.argv.includes("--check");
  const repoRoot = getRepoRoot();
  const bodies = renderRegionBodies({packages: readWorkspacePackages({repoRoot})});

  const stalePaths: string[] = [];
  for (const {id, path} of REGION_FILES) {
    const filePath = join(repoRoot, path);
    const content = readFileSync(filePath, "utf8");
    const updated = replaceRegion({body: bodies[id] ?? "", content, id});
    if (updated === content) {
      continue;
    }
    stalePaths.push(path);
    if (!isCheck) {
      writeFileSync(filePath, updated);
    }
  }

  if (isCheck) {
    if (stalePaths.length > 0) {
      console.error(
        `check-package-lists: generated package lists are out of date in:\n${stalePaths
          .map((path) => `  ${path}`)
          .join("\n")}\nRun bun run packages:sync (then bun run rules) and commit the result.`
      );
      process.exit(1);
    }
    console.info("check-package-lists: OK — package lists match the workspace manifests");
    return;
  }

  if (stalePaths.length === 0) {
    console.info("packages:sync: package lists already match the workspace manifests");
    return;
  }
  console.info(`packages:sync: rewrote ${stalePaths.join(", ")}`);
};

main();
