#!/usr/bin/env bun
/**
 * `bun run demo:android-checks [--only=<Component>] [--update] [--device=<serial>]`
 *
 * Runs the generated Maestro flow of every stable demo story (`.maestro/flows/demo/generated/`)
 * against the demo app installed on an Android device or emulator. Per story it:
 * 1. opens the story by deep link and checks each pre-press `expectRole` against the
 *    accessibility tree (`maestro hierarchy`),
 * 2. runs the flow (story root screenshot, then the interaction steps),
 * 3. compares the cropped PNG with `demo/rendered-snapshots/android/<Component>/<slug>.png`
 *    using the chart pixel matcher. A missing golden fails unless `--update` writes it.
 * Output (actual and diff PNGs, Maestro logs, report.json) lands in `demo/android-checks-output/`.
 * Install the app first (docs/how-to/run-tests-locally.md).
 */
import {spawnSync} from "node:child_process";
import {existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {dirname, join, relative, sep} from "node:path";
import {DateTime} from "luxon";

import {compareSnapshotBuffers, snapshotAction} from "./demoSnapshots.ts";
import {REPO_ROOT} from "./demoWebServer.ts";
import {
  ANDROID_APP_ID,
  type AndroidFlowManifest,
  type AndroidStoryPlan,
  findRoleCheckFailure,
  GENERATED_MANIFEST,
  type HierarchyNode,
  parseAndroidCheckArgs,
  parseHierarchyOutput,
  selectAndroidStories,
  storyDeepLink,
} from "./maestroFlows.ts";
import {type StoryCheckResult, summarizeStoryResults} from "./webStoryChecks.ts";

const GENERATED_DIR = join(REPO_ROOT, ".maestro/flows/demo/generated");
const GOLDEN_ROOT = join(REPO_ROOT, "demo/rendered-snapshots/android");
const OUTPUT_DIR = join(REPO_ROOT, "demo/android-checks-output");
const STORY_ROOT_TEST_ID = "demo-preview-root";
const STORY_LOAD_TIMEOUT_SECONDS = 60;

const run = ({
  args,
  command,
}: {
  args: string[];
  command: string;
}): {output: string; status: number} => {
  const result = spawnSync(command, args, {cwd: REPO_ROOT, encoding: "utf8"});
  if (result.error) {
    throw new Error(`${command} failed to start: ${result.error.message}`);
  }
  return {output: `${result.stdout ?? ""}${result.stderr ?? ""}`, status: result.status ?? 1};
};

const deviceArgs = (device: string | undefined): string[] => (device ? ["-s", device] : []);
const maestroArgs = (device: string | undefined): string[] => (device ? ["--device", device] : []);

const lastLines = (output: string, count = 15): string => {
  return output.trim().split("\n").slice(-count).join("\n");
};

const hasNode = (node: HierarchyNode, testID: string): boolean => {
  if (node.attributes["resource-id"] === testID) {
    return true;
  }
  return node.children.some((child) => hasNode(child, testID));
};

/** Cold-starts the story by deep link and returns its accessibility tree once the root shows. */
const openStoryTree = ({
  device,
  plan,
}: {
  device: string | undefined;
  plan: AndroidStoryPlan;
}): HierarchyNode => {
  run({args: [...deviceArgs(device), "shell", "am", "force-stop", ANDROID_APP_ID], command: "adb"});
  const link = storyDeepLink(plan);
  const started = run({
    args: [
      ...deviceArgs(device),
      "shell",
      "am",
      "start",
      "-W",
      "-a",
      "android.intent.action.VIEW",
      "-d",
      `'${link}'`,
      ANDROID_APP_ID,
    ],
    command: "adb",
  });
  if (started.status !== 0) {
    throw new Error(`could not open ${link}: ${lastLines(started.output, 3)}`);
  }
  const deadline = DateTime.utc().plus({seconds: STORY_LOAD_TIMEOUT_SECONDS});
  let lastError = "";
  while (DateTime.utc() < deadline) {
    const dump = run({
      args: [...maestroArgs(device), "hierarchy", "--no-reinstall-driver"],
      command: "maestro",
    });
    try {
      const tree = parseHierarchyOutput(dump.output);
      if (hasNode(tree, STORY_ROOT_TEST_ID)) {
        return tree;
      }
      lastError = "story root not on screen yet";
    } catch (error) {
      lastError = (error as Error).message;
    }
    Bun.sleepSync(2000);
  }
  throw new Error(`story did not open within ${STORY_LOAD_TIMEOUT_SECONDS}s (${lastError})`);
};

const writeFile = ({data, path}: {data: Buffer; path: string}): void => {
  mkdirSync(dirname(path), {recursive: true});
  writeFileSync(path, data);
};

/** Maestro nests screenshots under `<run>/<flow name>/takeScreenshot/`; copy it to `actual/`. */
const collectScreenshot = ({logDir, plan}: {logDir: string; plan: AndroidStoryPlan}): void => {
  const actualPath = join(OUTPUT_DIR, "actual", plan.golden);
  rmSync(actualPath, {force: true});
  const suffix = `takeScreenshot/${plan.golden}`;
  const found = readdirSync(logDir, {recursive: true})
    .map(String)
    .find((path) => path.split(sep).join("/").endsWith(suffix));
  if (found) {
    writeFile({data: readFileSync(join(logDir, found)), path: actualPath});
  }
};

const compareScreenshot = ({
  plan,
  result,
  update,
}: {
  plan: AndroidStoryPlan;
  result: StoryCheckResult;
  update: boolean;
}): void => {
  const actualPath = join(OUTPUT_DIR, "actual", plan.golden);
  const goldenPath = join(GOLDEN_ROOT, plan.golden);
  if (!existsSync(actualPath)) {
    result.errors.push(`flow wrote no screenshot at ${relative(REPO_ROOT, actualPath)}`);
    return;
  }
  const actual = readFileSync(actualPath);
  const action = snapshotAction({exists: existsSync(goldenPath), update});
  if (action === "write") {
    writeFile({data: actual, path: goldenPath});
    result.warnings.push(`wrote ${relative(REPO_ROOT, goldenPath)}`);
    return;
  }
  if (action === "missing") {
    result.errors.push(
      `golden ${relative(REPO_ROOT, goldenPath)} is missing; run with --update to create it`
    );
    return;
  }
  const comparison = compareSnapshotBuffers({actual, expected: readFileSync(goldenPath)});
  if (comparison.diffPng) {
    writeFile({data: comparison.diffPng, path: join(OUTPUT_DIR, "diff", plan.golden)});
  }
  if (comparison.status === "mismatch") {
    result.errors.push(`snapshot mismatch: ${comparison.message ?? "differs from golden"}`);
  }
};

const checkStory = ({
  device,
  plan,
  update,
}: {
  device: string | undefined;
  plan: AndroidStoryPlan;
  update: boolean;
}): StoryCheckResult => {
  const result: StoryCheckResult = {errors: [], id: plan.id, warnings: [...plan.roleWarnings]};
  if (plan.roleChecks.length > 0) {
    try {
      const tree = openStoryTree({device, plan});
      for (const check of plan.roleChecks) {
        const failure = findRoleCheckFailure({check, tree});
        if (failure) {
          result.errors.push(`accessibility tree: ${failure}`);
        }
      }
    } catch (error) {
      result.errors.push(`accessibility tree: ${(error as Error).message}`);
    }
  }

  const logDir = join(OUTPUT_DIR, "maestro", plan.golden.replace(/\.png$/, ""));
  rmSync(logDir, {force: true, recursive: true});
  mkdirSync(logDir, {recursive: true});
  const flow = run({
    args: [
      ...maestroArgs(device),
      "test",
      "--no-reinstall-driver",
      "--test-output-dir",
      logDir,
      join(GENERATED_DIR, plan.flow),
    ],
    command: "maestro",
  });
  writeFileSync(join(logDir, "maestro.log"), flow.output);
  if (flow.status !== 0) {
    result.errors.push(`flow failed (maestro exit ${flow.status}):\n${lastLines(flow.output)}`);
  }
  collectScreenshot({logDir, plan});
  compareScreenshot({plan, result, update});
  return result;
};

export const runAndroidStoryChecks = (argv: string[]): number => {
  const {device, only, update} = parseAndroidCheckArgs(argv);
  const manifestPath = join(GENERATED_DIR, GENERATED_MANIFEST);
  if (!existsSync(manifestPath)) {
    throw new Error("No generated flows. Run `bun run demo:maestro:generate --only=<Component>`.");
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as AndroidFlowManifest;
  const {plans, skipped} = selectAndroidStories({manifest, only});
  const results = plans.map((plan) => checkStory({device, plan, update}));
  const summary = summarizeStoryResults({results, skipped});
  mkdirSync(OUTPUT_DIR, {recursive: true});
  writeFileSync(
    join(OUTPUT_DIR, "report.json"),
    `${JSON.stringify({device, failedIds: summary.failedIds, only, results, skipped, update}, null, 2)}\n`
  );
  for (const line of summary.lines) {
    console.info(line);
  }
  if (summary.failedIds.length > 0) {
    console.info(
      "Actual and diff PNGs and Maestro logs: demo/android-checks-output/. See docs/how-to/run-tests-locally.md."
    );
  }
  return summary.exitCode;
};

if (import.meta.main) {
  try {
    process.exitCode = runAndroidStoryChecks(process.argv.slice(2));
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
