#!/usr/bin/env bun
/**
 * `bun run demo:web-checks [--only=<Component>] [--shard=<i>/<n>] [--concurrency=<n>] [--base-url=<url>]`
 *
 * Opens every stable registered demo story alone in Chromium (`/dev/<Component>?story=<name>`),
 * runs axe against the story root, then runs the story's declarative `interactions`. Serious and
 * critical axe violations fail; moderate ones are warnings. Excluded stories are skipped and
 * reported with their reason. Reuses a demo already serving on the base URL, otherwise serves the
 * static export in `demo/dist` (build it with `bun run --cwd demo export`).
 *
 * A stable story with no steps fails. One Chromium serves `--concurrency` pages at once (default
 * 4), and `--shard` checks one deterministic slice of the story ids for CircleCI parallelism.
 */
import {mkdirSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import AxeBuilder from "@axe-core/playwright";
import {type BrowserContext, chromium, type Locator, type Page} from "@playwright/test";
import {DateTime} from "luxon";

import {unexpectedPageErrors} from "../../demo/e2e/pageErrors.ts";
import {
  DEMO_LOAD_TIMEOUT_MS,
  REPO_ROOT,
  readStoryManifest,
  STORY_ROOT_TEST_ID,
  startServerIfNeeded,
  stopServer,
} from "./demoWebServer.ts";
import {
  classifyViolations,
  describeStep,
  formatViolation,
  missingStepsError,
  parseWebCheckArgs,
  reportFileName,
  runPool,
  type StepTarget,
  type StoryCheckProgress,
  type StoryCheckResult,
  selectStories,
  stepToAction,
  storyCheckStatuses,
  storyUrl,
  summarizeStoryResults,
  type WebStepAction,
  type WebStoryManifestEntry,
  withTimeout,
} from "./webStoryChecks.ts";

const OUTPUT_DIR = join(REPO_ROOT, "demo/web-checks-output");
const WCAG_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
const VIEWPORT = {height: 900, width: 1280};
const LOAD_TIMEOUT_MS = DEMO_LOAD_TIMEOUT_MS;
const STEP_TIMEOUT_MS = 10_000;
const STORY_TIMEOUT_MS = 90_000;

const locate = ({root, target}: {root: Locator; target: StepTarget}): Locator => {
  if ("testID" in target) {
    return root.getByTestId(target.testID);
  }
  return root.getByRole(target.role as Parameters<Locator["getByRole"]>[0], {
    exact: true,
    name: target.name,
  });
};

const runAction = async ({action, page}: {action: WebStepAction; page: Page}): Promise<void> => {
  // Steps search the whole page, not only the story root, so a modal or toast a press opens
  // through a portal is still reachable.
  const root = page.locator("body");
  if (action.kind === "press") {
    await locate({root, target: action.target}).first().click({timeout: STEP_TIMEOUT_MS});
    return;
  }
  if (action.kind === "type") {
    await locate({root, target: action.target})
      .first()
      .fill(action.value, {timeout: STEP_TIMEOUT_MS});
    return;
  }
  if (action.kind === "expectText") {
    const scope = action.target ? locate({root, target: action.target}).first() : root;
    await scope
      .getByText(action.value)
      .first()
      .waitFor({state: "visible", timeout: STEP_TIMEOUT_MS});
    return;
  }
  if (action.kind === "expectVisible") {
    await root
      .getByTestId(action.testID)
      .first()
      .waitFor({state: "visible", timeout: STEP_TIMEOUT_MS});
    return;
  }
  if (action.testID) {
    const element = root.getByTestId(action.testID).first();
    await element.waitFor({state: "visible", timeout: STEP_TIMEOUT_MS});
    const role = await element.getAttribute("role");
    if (role !== action.role) {
      throw new Error(
        `expected role "${action.role}" on ${action.testID}, found "${role ?? "none"}"`
      );
    }
    return;
  }
  await locate({root, target: {name: action.name, role: action.role}})
    .first()
    .waitFor({state: "visible", timeout: STEP_TIMEOUT_MS});
};

const checkStory = async ({
  baseUrl,
  context,
  entry,
}: {
  baseUrl: string;
  context: BrowserContext;
  entry: WebStoryManifestEntry;
}): Promise<StoryCheckResult> => {
  const result: StoryCheckResult = {errors: [], id: entry.id, warnings: []};
  const progress: StoryCheckProgress = {
    axeDone: false,
    axeFailed: false,
    missingSteps: false,
    pageErrorCount: 0,
    rendered: false,
    stepFailed: false,
    stepsDone: false,
    stepsStarted: false,
  };
  const missingSteps = missingStepsError(entry);
  if (missingSteps) {
    result.errors.push(missingSteps);
    result.checks = storyCheckStatuses({...progress, missingSteps: true});
    return result;
  }
  // A fresh page per story keeps listeners, portals, and timers from leaking between stories;
  // the shared context keeps the HTTP cache warm, so the bundle is not fetched again.
  const page = await context.newPage();
  const pageErrors: string[] = [];
  page.on("pageerror", (error: Error) => pageErrors.push(error.message));
  const exercise = async (): Promise<void> => {
    await page.goto(storyUrl({baseUrl, entry}), {timeout: LOAD_TIMEOUT_MS});
    // The story name is a query param, so static HTML renders nothing for it. The story root
    // appearing proves the bundle hydrated and mounted the story.
    await page
      .getByTestId(STORY_ROOT_TEST_ID)
      .waitFor({state: "visible", timeout: LOAD_TIMEOUT_MS});
    progress.rendered = true;
    await page.waitForLoadState("networkidle");

    // Iframe content is skipped: axe waits forever to inject into a sandboxed srcdoc frame
    // (HtmlFrame), which hung the run.
    const axe = await new AxeBuilder({page})
      .include(`[data-testid="${STORY_ROOT_TEST_ID}"]`)
      .exclude("iframe")
      .setLegacyMode(true)
      .withTags(WCAG_TAGS)
      .analyze();
    const {failures, warnings} = classifyViolations(axe.violations);
    result.errors.push(...failures.map(formatViolation));
    result.warnings.push(...warnings.map(formatViolation));
    progress.axeDone = true;
    progress.axeFailed = failures.length > 0;

    progress.stepsStarted = true;
    for (const step of entry.interactions) {
      try {
        await runAction({action: stepToAction(step), page});
      } catch (error) {
        const message = (error as Error).message.split("\n")[0];
        result.errors.push(`step "${describeStep(step)}" failed: ${message}`);
        progress.stepFailed = true;
        break;
      }
    }
    progress.stepsDone = true;
  };
  try {
    // A story that hangs (an iframe axe cannot enter, a busy loop) fails instead of stalling
    // its lane; closing the page aborts whatever is still pending on it.
    await withTimeout({
      label: "story",
      ms: STORY_TIMEOUT_MS,
      onTimeout: () => page.close(),
      work: exercise(),
    });
  } catch (error) {
    result.errors.push(`story did not load: ${(error as Error).message.split("\n")[0]}`);
  } finally {
    const unexpected = unexpectedPageErrors(pageErrors);
    for (const message of unexpected) {
      result.errors.push(`page error: ${message}`);
    }
    progress.pageErrorCount = unexpected.length;
    result.checks = storyCheckStatuses(progress);
    if (result.errors.length > 0) {
      mkdirSync(OUTPUT_DIR, {recursive: true});
      const name = entry.id.replaceAll(/[^a-zA-Z0-9]+/g, "-");
      await page
        .screenshot({fullPage: true, path: join(OUTPUT_DIR, `${name}.png`)})
        .catch(() => {});
    }
    await page.close();
  }
  return result;
};

export const runWebStoryChecks = async (argv: string[]): Promise<number> => {
  const {baseUrl, concurrency, only, shard} = parseWebCheckArgs(argv);
  const server = await startServerIfNeeded({baseUrl});
  const browser = await chromium.launch();
  try {
    const manifest = await readStoryManifest({baseUrl, browser});
    const {skipped, toRun} = selectStories({manifest, only, shard});
    const started = DateTime.utc();
    const contexts: BrowserContext[] = [];
    const results = await runPool({
      concurrency,
      items: toRun,
      setupLane: async (lane) => {
        contexts[lane] = await browser.newContext({viewport: VIEWPORT});
        return () => contexts[lane].close();
      },
      work: (entry, lane) => checkStory({baseUrl, context: contexts[lane], entry}),
    });
    const summary = summarizeStoryResults({results, skipped});
    mkdirSync(OUTPUT_DIR, {recursive: true});
    writeFileSync(
      join(OUTPUT_DIR, reportFileName(shard)),
      `${JSON.stringify({failedIds: summary.failedIds, only, results, shard, skipped}, null, 2)}\n`
    );
    for (const line of summary.lines) {
      console.info(line);
    }
    const seconds = DateTime.utc().diff(started, "seconds").seconds;
    console.info(
      `Checked ${results.length} stories in ${seconds.toFixed(1)}s with ${concurrency} pages${shard ? ` (shard ${shard.index}/${shard.total})` : ""}.`
    );
    return summary.exitCode;
  } finally {
    await browser.close();
    if (server) {
      stopServer(server);
    }
  }
};

if (import.meta.main) {
  try {
    process.exitCode = await runWebStoryChecks(process.argv.slice(2));
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
