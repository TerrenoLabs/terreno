#!/usr/bin/env bun
/**
 * `bun run demo:android-checks [--only=<Component>] [--shard=<i>/<n>] [--update] [--device=<serial>]`
 * `bun run demo:android-checks --seed-from=<downloaded artifact folder>`
 *
 * Runs the generated Maestro flow of every stable demo story (`.maestro/flows/demo/generated/`)
 * against the demo app installed on an Android device or emulator. Per story it:
 * 1. opens the story by deep link and checks each pre-press `expectRole` against the
 *    accessibility tree (`maestro hierarchy`),
 * 2. runs the flow (story root screenshot, then the interaction steps),
 * 3. compares the cropped PNG with `demo/rendered-snapshots/android/<Component>/<slug>.png`
 *    using the chart pixel matcher. A missing golden fails unless `--update` writes it.
 * Output (actual and diff PNGs, Maestro logs, and `report.json`, or `report-<i>-of-<n>.json`
 * with `--shard`) lands in `demo/android-checks-output/`.
 * `--shard` runs one deterministic slice for CircleCI parallelism. `--seed-from` needs no device:
 * it copies the `actual/` PNGs of a downloaded `demo-android-checks` artifact into the goldens.
 * Install the app first (docs/how-to/run-tests-locally.md).
 */
import {spawnSync} from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import {basename, dirname, join, relative, resolve} from "node:path";
import {DateTime} from "luxon";

import {
  type AndroidStoryOutcome,
  buildAndroidReport,
  checkStatus,
  checkStoriesSafely,
  findScreenshot,
  planGoldenSeed,
  renderStatus,
} from "./androidReport.ts";
import {compareSnapshotBuffers, snapshotAction} from "./demoSnapshots.ts";
import {REPO_ROOT} from "./demoWebServer.ts";
import {
  ANDROID_APP_ID,
  type AndroidFlowManifest,
  type AndroidStoryPlan,
  findRoleCheckFailure,
  GENERATED_MANIFEST,
  type HierarchyNode,
  isLaunchFailure,
  openWithOneRelaunch,
  parseAndroidCheckArgs,
  parseHierarchyOutput,
  selectAndroidStories,
  storyDeepLink,
} from "./maestroFlows.ts";
import {reportFileName, summarizeStoryResults} from "./webStoryChecks.ts";

const GENERATED_DIR = join(REPO_ROOT, ".maestro/flows/demo/generated");
const GOLDEN_ROOT = join(REPO_ROOT, "demo/rendered-snapshots/android");
const OUTPUT_DIR = join(REPO_ROOT, "demo/android-checks-output");
const STORY_ROOT_TEST_ID = "demo-preview-root";
const STORY_LOAD_TIMEOUT_SECONDS = 60;

const run = ({
  args,
  command,
  cwd = REPO_ROOT,
}: {
  args: string[];
  command: string;
  cwd?: string;
}): {output: string; status: number} => {
  const result = spawnSync(command, args, {cwd, encoding: "utf8"});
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

/**
 * Copies the PNG the flow's `takeScreenshot` wrote (see `findScreenshot`) to `actual/`; returns
 * whether it found one.
 */
const collectScreenshot = ({logDir, plan}: {logDir: string; plan: AndroidStoryPlan}): boolean => {
  const actualPath = join(OUTPUT_DIR, "actual", plan.golden);
  rmSync(actualPath, {force: true});
  const found = findScreenshot({
    files: readdirSync(logDir, {recursive: true}).map(String),
    golden: plan.golden,
  });
  if (!found) {
    return false;
  }
  writeFile({data: readFileSync(join(logDir, found)), path: actualPath});
  return true;
};

/** Returns the visual check's errors and warnings. */
const compareScreenshot = ({
  plan,
  update,
}: {
  plan: AndroidStoryPlan;
  update: boolean;
}): {errors: string[]; warnings: string[]} => {
  const actualPath = join(OUTPUT_DIR, "actual", plan.golden);
  const goldenPath = join(GOLDEN_ROOT, plan.golden);
  if (!existsSync(actualPath)) {
    return {
      errors: [`flow wrote no screenshot at ${relative(REPO_ROOT, actualPath)}`],
      warnings: [],
    };
  }
  const actual = readFileSync(actualPath);
  const action = snapshotAction({exists: existsSync(goldenPath), update});
  if (action === "write") {
    writeFile({data: actual, path: goldenPath});
    return {errors: [], warnings: [`wrote ${relative(REPO_ROOT, goldenPath)}`]};
  }
  if (action === "missing") {
    return {
      errors: [
        `golden ${relative(REPO_ROOT, goldenPath)} is missing; run with --update, or --seed-from=<CI artifact folder>`,
      ],
      warnings: [],
    };
  }
  const comparison = compareSnapshotBuffers({actual, expected: readFileSync(goldenPath)});
  if (comparison.diffPng) {
    writeFile({data: comparison.diffPng, path: join(OUTPUT_DIR, "diff", plan.golden)});
  }
  if (comparison.status === "mismatch") {
    return {
      errors: [`snapshot mismatch: ${comparison.message ?? "differs from golden"}`],
      warnings: [],
    };
  }
  return {errors: [], warnings: []};
};

const checkStory = ({
  device,
  plan,
  update,
}: {
  device: string | undefined;
  plan: AndroidStoryPlan;
  update: boolean;
}): AndroidStoryOutcome => {
  const accessibilityErrors: string[] = [];
  const launchWarnings: string[] = [];
  if (plan.roleChecks.length > 0) {
    try {
      // Same startup flake the flow retry below covers: the story never opened, so relaunch once.
      const {retried, value: tree} = openWithOneRelaunch(() => openStoryTree({device, plan}));
      if (retried) {
        launchWarnings.push(
          "accessibility tree: app did not open the story on the first launch; retried once"
        );
      }
      for (const check of plan.roleChecks) {
        const failure = findRoleCheckFailure({check, tree});
        if (failure) {
          accessibilityErrors.push(`accessibility tree: ${failure}`);
        }
      }
    } catch (error) {
      accessibilityErrors.push(`accessibility tree: ${(error as Error).message}`);
    }
  }

  const logDir = join(OUTPUT_DIR, "maestro", plan.golden.replace(/\.png$/, ""));
  rmSync(logDir, {force: true, recursive: true});
  mkdirSync(logDir, {recursive: true});
  // Maestro runs inside logDir so a screenshot written relative to its working directory (no
  // artifacts bundle) still lands where collectScreenshot looks.
  const runFlow = (): {output: string; status: number} =>
    run({
      args: [
        ...maestroArgs(device),
        "test",
        "--no-reinstall-driver",
        "--test-output-dir",
        logDir,
        join(GENERATED_DIR, plan.flow),
      ],
      command: "maestro",
      cwd: logDir,
    });
  let flow = runFlow();
  if (isLaunchFailure(flow)) {
    // The story never ran, so a second launch is a fresh attempt, not a retry of a failed check.
    writeFileSync(join(logDir, "maestro-first-launch.log"), flow.output);
    launchWarnings.push("app did not open the story on the first launch; retried once");
    flow = runFlow();
  }
  writeFileSync(join(logDir, "maestro.log"), flow.output);
  const interactionErrors =
    flow.status === 0
      ? []
      : [`flow failed (maestro exit ${flow.status}):\n${lastLines(flow.output)}`];
  const screenshotFound = collectScreenshot({logDir, plan});
  const visual = compareScreenshot({plan, update});
  return {
    accessibility: checkStatus({errors: accessibilityErrors, ran: plan.roleChecks.length > 0}),
    errors: [...accessibilityErrors, ...interactionErrors, ...visual.errors],
    id: plan.id,
    interaction: checkStatus({errors: interactionErrors, ran: true}),
    render: renderStatus({flowPassed: flow.status === 0, screenshotFound}),
    visual: checkStatus({errors: visual.errors, ran: true}),
    warnings: [...launchWarnings, ...plan.roleWarnings, ...visual.warnings],
  };
};

const listFiles = (dir: string): string[] => {
  return readdirSync(dir, {recursive: true})
    .map(String)
    .filter((path) => statSync(join(dir, path)).isFile());
};

/** Copies a downloaded CI artifact's `actual/` PNGs into the goldens; needs no device. */
const seedGoldens = ({
  manifest,
  seedFrom,
}: {
  manifest: AndroidFlowManifest;
  seedFrom: string;
}): number => {
  const source = resolve(seedFrom);
  if (!existsSync(source) || !statSync(source).isDirectory()) {
    throw new Error(`--seed-from: ${seedFrom} is not a folder`);
  }
  const {copies, unknown} = planGoldenSeed({
    files: listFiles(source),
    goldens: manifest.stories.map((plan) => plan.golden),
    root: basename(source),
  });
  for (const {from, to} of copies) {
    const target = join(GOLDEN_ROOT, to);
    mkdirSync(dirname(target), {recursive: true});
    copyFileSync(join(source, from), target);
  }
  for (const path of unknown) {
    console.warn(`Ignored ${path}: no generated story has that golden.`);
  }
  console.info(
    `Copied ${copies.length} of ${manifest.stories.length} Android goldens into ${relative(REPO_ROOT, GOLDEN_ROOT)}/.`
  );
  if (copies.length === 0) {
    console.error(
      "No actual/<Component>/<slug>.png files found. Point --seed-from at the downloaded demo-android-checks folder."
    );
    return 1;
  }
  return 0;
};

export const runAndroidStoryChecks = (argv: string[]): number => {
  const {device, only, seedFrom, shard, update} = parseAndroidCheckArgs(argv);
  const manifestPath = join(GENERATED_DIR, GENERATED_MANIFEST);
  if (!existsSync(manifestPath)) {
    throw new Error("No generated flows. Run `bun run demo:maestro:generate`.");
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as AndroidFlowManifest;
  if (seedFrom) {
    return seedGoldens({manifest, seedFrom});
  }
  const {plans, skipped} = selectAndroidStories({manifest, only, shard});
  // One line per story keeps CI's no-output timeout from killing a long shard. A story whose
  // Maestro or adb call cannot start fails alone; the rest still run and the report is written.
  const outcomes = checkStoriesSafely({
    check: (plan) => checkStory({device, plan, update}),
    onOutcome: ({index, outcome}) => {
      const status = outcome.errors.length > 0 ? "FAIL" : "PASS";
      console.info(`[${index + 1}/${plans.length}] ${status} ${outcome.id}`);
    },
    plans,
  });
  const summary = summarizeStoryResults({
    results: outcomes,
    skipped: skipped.map((story) => ({
      id: story.id,
      reason: story.platform === "android" ? `Android only: ${story.reason}` : story.reason,
    })),
  });
  mkdirSync(OUTPUT_DIR, {recursive: true});
  const report = buildAndroidReport({device, only, outcomes, shard, skipped, update});
  writeFileSync(join(OUTPUT_DIR, reportFileName(shard)), `${JSON.stringify(report, null, 2)}\n`);
  for (const line of summary.lines) {
    console.info(line);
  }
  if (shard) {
    console.info(`Shard ${shard.index}/${shard.total}: ${plans.length} stories ran.`);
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
