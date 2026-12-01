#!/usr/bin/env bun
/**
 * `bun run demo:story-health [--web-dir=<dir>] [--snapshots-dir=<dir>] [--android-dir=<dir>]
 *   [--out=<file>] [--junit=<file>] [--summary=<file>]`
 *
 * Merges every `report*.json` that `demo:web-checks`, `demo:snapshots:compare`, and
 * `demo:android-checks` wrote (one per CI shard, `report-<i>-of-<n>.json`) into
 * `demo/story-health.json`, which the component page shows. Optionally writes JUnit XML
 * (CircleCI `store_test_results` lists failed story ids in the job's Tests tab) and a Markdown
 * summary. Exits 1 when a story failed or there is neither a web nor an Android report. Uses
 * only node built-ins, so CI runs it without `bun install`.
 */
import {existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync} from "node:fs";
import {dirname, join, resolve} from "node:path";

import type {AndroidChecksReport} from "./androidReport.ts";
import {
  buildStoryHealth,
  failedStoryChecks,
  type SnapshotReport,
  storyHealthJUnit,
  storyHealthMarkdown,
  type WebCheckReport,
} from "./storyHealthReport.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const REPORT_PATTERN = /^report(-\d+-of-\d+)?\.json$/;

interface StoryHealthArgs {
  androidDir: string;
  junit?: string;
  out: string;
  snapshotsDir: string;
  summary?: string;
  webDir: string;
}

const parseArgs = (argv: readonly string[]): StoryHealthArgs => {
  const args: StoryHealthArgs = {
    androidDir: join(REPO_ROOT, "demo/android-checks-output"),
    out: join(REPO_ROOT, "demo/story-health.json"),
    snapshotsDir: join(REPO_ROOT, "demo/demo-snapshots-output"),
    webDir: join(REPO_ROOT, "demo/web-checks-output"),
  };
  for (const arg of argv) {
    const [flag, ...rest] = arg.split("=");
    const value = rest.join("=");
    if (flag === "--web-dir" && value) {
      args.webDir = value;
    } else if (flag === "--snapshots-dir" && value) {
      args.snapshotsDir = value;
    } else if (flag === "--android-dir" && value) {
      args.androidDir = value;
    } else if (flag === "--out" && value) {
      args.out = value;
    } else if (flag === "--junit" && value) {
      args.junit = value;
    } else if (flag === "--summary" && value) {
      args.summary = value;
    } else {
      throw new Error(
        `Unknown argument ${arg}. Use --web-dir=, --snapshots-dir=, --android-dir=, --out=, --junit=, or --summary=.`
      );
    }
  }
  return args;
};

/** `report.json` (unsharded run) and `report-<i>-of-<n>.json` (CI shards), sorted by name. */
export const findReports = (dir: string): string[] => {
  if (!existsSync(dir)) {
    return [];
  }
  return readdirSync(dir)
    .filter((name) => REPORT_PATTERN.test(name))
    .sort()
    .map((name) => join(dir, name));
};

const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, "utf8")) as T;

const writeText = ({path, text}: {path: string; text: string}): void => {
  mkdirSync(dirname(path), {recursive: true});
  writeFileSync(path, text);
};

export const writeStoryHealth = (argv: readonly string[]): number => {
  const args = parseArgs(argv);
  const webPaths = findReports(args.webDir);
  const snapshotPaths = findReports(args.snapshotsDir);
  const androidPaths = findReports(args.androidDir);
  if (webPaths.length === 0 && androidPaths.length === 0) {
    console.error(
      `No report*.json in ${args.webDir} or ${args.androidDir}; run demo:web-checks or demo:android-checks.`
    );
    return 1;
  }
  const health = buildStoryHealth({
    androidReports: androidPaths.map((path) => readJson<AndroidChecksReport>(path)),
    commit: process.env.CIRCLE_SHA1,
    snapshotReports: snapshotPaths.map((path) => readJson<SnapshotReport>(path)),
    webReports: webPaths.map((path) => readJson<WebCheckReport>(path)),
  });
  writeText({path: args.out, text: `${JSON.stringify(health, null, 2)}\n`});
  if (args.junit) {
    writeText({path: args.junit, text: storyHealthJUnit(health)});
  }
  const markdown = storyHealthMarkdown(health);
  if (args.summary) {
    writeText({path: args.summary, text: markdown});
  }
  console.info(markdown);
  console.info(
    `Wrote ${args.out} from ${webPaths.length} web, ${snapshotPaths.length} snapshot, and ${androidPaths.length} Android reports.`
  );
  return failedStoryChecks(health).length > 0 ? 1 : 0;
};

if (import.meta.main) {
  try {
    process.exitCode = writeStoryHealth(process.argv.slice(2));
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
