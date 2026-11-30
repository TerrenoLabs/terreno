#!/usr/bin/env bun
/**
 * `bun run demo:web-checks [--only=<Component>] [--base-url=<url>]`
 *
 * Opens every stable registered demo story alone in Chromium (`/dev/<Component>?story=<name>`),
 * runs axe against the story root, then runs the story's declarative `interactions`. Serious and
 * critical axe violations fail; moderate ones are warnings. Excluded stories are skipped and
 * reported with their reason. Reuses a demo already serving on the base URL, otherwise serves the
 * static export in `demo/dist` (build it with `bun run --cwd demo export`).
 */
import {spawn} from "node:child_process";
import {existsSync, mkdirSync, writeFileSync} from "node:fs";
import {join, resolve} from "node:path";
import AxeBuilder from "@axe-core/playwright";
import {type Browser, chromium, type Locator, type Page} from "@playwright/test";
import {DateTime} from "luxon";

import {unexpectedPageErrors} from "../../demo/e2e/pageErrors.ts";
import {
  classifyViolations,
  describeStep,
  formatViolation,
  parseWebCheckArgs,
  type StepTarget,
  type StoryCheckResult,
  selectStories,
  stepToAction,
  storyUrl,
  summarizeStoryResults,
  type WebStepAction,
  type WebStoryManifestEntry,
} from "./webStoryChecks.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const DIST_DIR = join(REPO_ROOT, "demo/dist");
const OUTPUT_DIR = join(REPO_ROOT, "demo/web-checks-output");
// Set by the demo /dev layout (`demo/storyManifest.ts`).
const STORY_MANIFEST_GLOBAL = "__TERRENO_DEMO_STORY_MANIFEST__";
const STORY_ROOT_TEST_ID = "demo-preview-root";
const WCAG_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
const VIEWPORT = {height: 900, width: 1280};
const LOAD_TIMEOUT_MS = 60_000;
const STEP_TIMEOUT_MS = 10_000;

interface StartedServer {
  pid: number;
}

const isServerUp = async (baseUrl: string): Promise<boolean> => {
  try {
    const response = await fetch(`${baseUrl}/dev`, {method: "GET"});
    return response.ok;
  } catch {
    return false;
  }
};

const stopServer = ({pid}: StartedServer): void => {
  try {
    process.kill(-pid, "SIGTERM");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
      throw error;
    }
  }
};

const startServerIfNeeded = async (baseUrl: string): Promise<StartedServer | undefined> => {
  if (await isServerUp(baseUrl)) {
    return undefined;
  }
  if (!existsSync(join(DIST_DIR, "index.html"))) {
    throw new Error(
      `No demo at ${baseUrl} and no static export in demo/dist. Run \`bun run --cwd demo export\` first.`
    );
  }
  const port = new URL(baseUrl).port || "80";
  const child = spawn("bunx", ["serve", DIST_DIR, "-l", port], {
    cwd: REPO_ROOT,
    detached: true,
    stdio: "ignore",
  });
  if (child.pid === undefined) {
    throw new Error("Failed to start bunx serve for demo/dist");
  }
  const started = {pid: child.pid};
  const deadline = DateTime.utc().plus({seconds: 30});
  while (DateTime.utc() < deadline) {
    if (await isServerUp(baseUrl)) {
      return started;
    }
    await Bun.sleep(500);
  }
  stopServer(started);
  throw new Error(`demo/dist did not start serving at ${baseUrl} within 30s`);
};

const readManifest = async ({
  baseUrl,
  browser,
}: {
  baseUrl: string;
  browser: Browser;
}): Promise<WebStoryManifestEntry[]> => {
  const page = await browser.newPage();
  try {
    await page.goto(`${baseUrl}/dev`, {timeout: LOAD_TIMEOUT_MS});
    await page.waitForFunction(
      (key) => Array.isArray((globalThis as Record<string, unknown>)[key]),
      STORY_MANIFEST_GLOBAL,
      {timeout: LOAD_TIMEOUT_MS}
    );
    return (await page.evaluate(
      (key) => (globalThis as Record<string, unknown>)[key],
      STORY_MANIFEST_GLOBAL
    )) as WebStoryManifestEntry[];
  } finally {
    await page.close();
  }
};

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
  browser,
  entry,
}: {
  baseUrl: string;
  browser: Browser;
  entry: WebStoryManifestEntry;
}): Promise<StoryCheckResult> => {
  const result: StoryCheckResult = {errors: [], id: entry.id, warnings: []};
  const context = await browser.newContext({viewport: VIEWPORT});
  const page = await context.newPage();
  const pageErrors: string[] = [];
  page.on("pageerror", (error: Error) => pageErrors.push(error.message));
  try {
    await page.goto(storyUrl({baseUrl, entry}), {timeout: LOAD_TIMEOUT_MS});
    // The story name is a query param, so static HTML renders nothing for it. The story root
    // appearing proves the bundle hydrated and mounted the story.
    await page
      .getByTestId(STORY_ROOT_TEST_ID)
      .waitFor({state: "visible", timeout: LOAD_TIMEOUT_MS});
    await page.waitForLoadState("networkidle");

    const axe = await new AxeBuilder({page})
      .include(`[data-testid="${STORY_ROOT_TEST_ID}"]`)
      .withTags(WCAG_TAGS)
      .analyze();
    const {failures, warnings} = classifyViolations(axe.violations);
    result.errors.push(...failures.map(formatViolation));
    result.warnings.push(...warnings.map(formatViolation));

    for (const step of entry.interactions) {
      try {
        await runAction({action: stepToAction(step), page});
      } catch (error) {
        const message = (error as Error).message.split("\n")[0];
        result.errors.push(`step "${describeStep(step)}" failed: ${message}`);
        break;
      }
    }
  } catch (error) {
    result.errors.push(`story did not load: ${(error as Error).message.split("\n")[0]}`);
  } finally {
    for (const message of unexpectedPageErrors(pageErrors)) {
      result.errors.push(`page error: ${message}`);
    }
    if (result.errors.length > 0) {
      mkdirSync(OUTPUT_DIR, {recursive: true});
      const name = entry.id.replaceAll(/[^a-zA-Z0-9]+/g, "-");
      await page
        .screenshot({fullPage: true, path: join(OUTPUT_DIR, `${name}.png`)})
        .catch(() => {});
    }
    await context.close();
  }
  return result;
};

export const runWebStoryChecks = async (argv: string[]): Promise<number> => {
  const {baseUrl, only} = parseWebCheckArgs(argv);
  const server = await startServerIfNeeded(baseUrl);
  const browser = await chromium.launch();
  try {
    const manifest = await readManifest({baseUrl, browser});
    const {skipped, toRun} = selectStories({manifest, only});
    const results: StoryCheckResult[] = [];
    for (const entry of toRun) {
      results.push(await checkStory({baseUrl, browser, entry}));
    }
    const summary = summarizeStoryResults({results, skipped});
    mkdirSync(OUTPUT_DIR, {recursive: true});
    writeFileSync(
      join(OUTPUT_DIR, "report.json"),
      `${JSON.stringify({failedIds: summary.failedIds, only, results, skipped}, null, 2)}\n`
    );
    for (const line of summary.lines) {
      console.info(line);
    }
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
