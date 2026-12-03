#!/usr/bin/env bun
/**
 * `bun run demo:snapshots:compare [--only=<Component>] [--update] [--shard=<i>/<n>]
 *   [--concurrency=<n>] [--base-url=<url>]`
 *
 * Opens every stable registered demo story alone in Chromium (`/dev/<Component>?story=<name>`),
 * crops a screenshot to the rendered content inside the story root, and compares it with the
 * golden at `demo/rendered-snapshots/web/<Component>/<story-slug>.png` using the chart pixel
 * matcher. A missing golden fails unless `--update` writes it. Excluded stories are skipped.
 * Actual and diff PNGs land in `demo/demo-snapshots-output/` (gitignored), mirroring the golden
 * tree. Reuses a demo already serving on the base URL, otherwise serves `demo/dist`.
 */
import {existsSync, mkdirSync, readFileSync, writeFileSync} from "node:fs";
import {dirname, join, relative} from "node:path";
import {type Browser, type BrowserContext, chromium, type Page} from "@playwright/test";
import {DateTime} from "luxon";

import {
  compareSnapshotBuffers,
  contentClip,
  goldenPath,
  isPixelIdentical,
  isSameClip,
  isSameLayout,
  parseSnapshotArgs,
  type Rect,
  type SnapshotResult,
  snapshotAction,
  snapshotStoryUrl,
  storySlug,
  summarizeSnapshotResults,
  visibleRect,
} from "./demoSnapshots.ts";
import {
  DEMO_LOAD_TIMEOUT_MS,
  REPO_ROOT,
  readStoryManifest,
  STORY_ROOT_TEST_ID,
  startServerIfNeeded,
  stopServer,
} from "./demoWebServer.ts";
import {
  reportFileName,
  runPool,
  selectStories,
  type WebStoryManifestEntry,
  withTimeout,
} from "./webStoryChecks.ts";

const SNAPSHOT_ROOT = join(REPO_ROOT, "demo/rendered-snapshots");
const OUTPUT_DIR = join(REPO_ROOT, "demo/demo-snapshots-output");
const VIEWPORT = {height: 900, width: 1280};
const CROP_PADDING_PX = 8;
const STORY_TIMEOUT_MS = 90_000;
const SETTLE_TIMEOUT_MS = 5000;
const SETTLE_POLL_MS = 250;
// Three equal reads in a row span 750ms, longer than Spinner's 300ms reveal delay.
const SETTLED_READS = 3;
// Every story renders as if it were this instant, so anything that reads the clock is stable.
const FIXED_TIME = "2026-01-15T12:00:00.000Z";
// Flags that make text rasterization ignore the host's fontconfig hinting and colour profile.
const CHROMIUM_ARGS = [
  "--font-render-hinting=none",
  "--disable-font-subpixel-positioning",
  "--disable-lcd-text",
  "--force-color-profile=srgb",
  "--disable-gpu",
];
// Components that set no fontFamily (react-native `Text`) fall back to react-native-web's system
// stack, which resolves to whatever the host has installed. Pin every family in that stack to
// Liberation Sans, which `playwright install --with-deps` installs on every Linux host.
const SYSTEM_FONT_FAMILIES = [
  "-apple-system",
  "BlinkMacSystemFont",
  "Segoe UI",
  "Roboto",
  "Helvetica",
  "Arial",
];
const PINNED_FONT_FACE = "Liberation Sans";
const DETERMINISM_CSS = `
*, *::before, *::after {
  animation-delay: 0s !important;
  animation-duration: 0s !important;
  animation-iteration-count: 1 !important;
  caret-color: transparent !important;
  scroll-behavior: auto !important;
  transition-delay: 0s !important;
  transition-duration: 0s !important;
}
${SYSTEM_FONT_FAMILIES.flatMap((family) => [
  `@font-face { font-family: "${family}"; font-weight: 100 600; src: local("${PINNED_FONT_FACE}"); }`,
  `@font-face { font-family: "${family}"; font-weight: 700 900; src: local("${PINNED_FONT_FACE} Bold"); }`,
]).join("\n")}
`;

const outputPath = ({kind, path}: {kind: "actual" | "diff"; path: string}): string => {
  return join(OUTPUT_DIR, kind, relative(SNAPSHOT_ROOT, path));
};

const writeFile = ({data, path}: {data: Buffer; path: string}): void => {
  mkdirSync(dirname(path), {recursive: true});
  writeFileSync(path, data);
};

/** Fails loudly when the pinned fallback face is missing, instead of rendering a host font. */
const preparePage = async (page: Page): Promise<void> => {
  await page.addStyleTag({content: DETERMINISM_CSS});
  const missing = await page.evaluate(
    async ({families}): Promise<string[]> => {
      const failed: string[] = [];
      for (const family of families) {
        for (const weight of ["400", "700"]) {
          try {
            const faces = await document.fonts.load(`${weight} 16px "${family}"`);
            if (faces.length === 0) {
              failed.push(`${family} ${weight}`);
            }
          } catch {
            failed.push(`${family} ${weight}`);
          }
        }
      }
      await document.fonts.ready;
      return failed;
    },
    {families: SYSTEM_FONT_FAMILIES}
  );
  if (missing.length > 0) {
    throw new Error(
      `local font "${PINNED_FONT_FACE}" is not installed (${missing.join(", ")}); install fonts-liberation`
    );
  }
};

const readContentRects = async (
  page: Page
): Promise<{layout: Rect[]; rects: Rect[]; root: Rect}> => {
  const {clipped, root} = await page.evaluate(
    (
      testId
    ): {
      clipped: {clips: Rect[]; rect: Rect}[];
      root: Rect;
    } => {
      const rootElement = document.querySelector(`[data-testid="${testId}"]`);
      if (!rootElement) {
        throw new Error(`story root ${testId} is not on the page`);
      }
      const toRect = (rect: DOMRect): Rect => ({
        height: rect.height,
        width: rect.width,
        x: rect.x,
        y: rect.y,
      });
      // Ancestors below the story root that clip their children, so scrolled-away content can be
      // cut out of each rect (see visibleRect).
      const clipsFor = (start: Element | null): Rect[] => {
        const clips: Rect[] = [];
        for (let el = start; el && el !== rootElement; el = el.parentElement) {
          const {overflowX, overflowY} = window.getComputedStyle(el);
          if (overflowX !== "visible" || overflowY !== "visible") {
            clips.push(toRect(el.getBoundingClientRect()));
          }
        }
        return clips;
      };
      const clipped: {clips: Rect[]; rect: Rect}[] = [];
      for (const element of rootElement.querySelectorAll("*")) {
        const style = window.getComputedStyle(element);
        if (style.visibility === "hidden" || style.display === "none") {
          continue;
        }
        // Text bounds by its glyphs (a text div is block-level and spans the frame); boxes count
        // only when they paint something (background, border, SVG, image). The flex wrappers
        // that fill the frame paint nothing, so they never widen the crop.
        const isFrame =
          element.getAttribute("data-testid") === "demo-preview-frame" || element === rootElement;
        const paintsBox =
          !isFrame &&
          (style.backgroundColor !== "rgba(0, 0, 0, 0)" ||
            Number.parseFloat(style.borderTopWidth) > 0 ||
            Number.parseFloat(style.borderLeftWidth) > 0 ||
            element instanceof SVGSVGElement ||
            element instanceof HTMLImageElement);
        if (paintsBox) {
          clipped.push({
            clips: clipsFor(element.parentElement),
            rect: toRect(element.getBoundingClientRect()),
          });
        }
      }
      const walker = document.createTreeWalker(rootElement, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const parent = node.parentElement;
        if (!node.textContent?.trim() || !parent || parent.checkVisibility() === false) {
          continue;
        }
        const range = document.createRange();
        range.selectNodeContents(node);
        clipped.push({clips: clipsFor(parent), rect: toRect(range.getBoundingClientRect())});
      }
      return {clipped, root: toRect(rootElement.getBoundingClientRect())};
    },
    STORY_ROOT_TEST_ID
  );
  // The unclipped positions change while a list scrolls inside its frame even when the crop does
  // not, so settling waits on them too.
  const layout = clipped.map(({rect}) => rect);
  return {layout, rects: clipped.map(visibleRect), root};
};

/** One deterministic context per lane: light theme, reduced motion, UTC, 1x pixels. */
const newSnapshotContext = (browser: Browser): Promise<BrowserContext> => {
  return browser.newContext({
    colorScheme: "light",
    deviceScaleFactor: 1,
    locale: "en-US",
    reducedMotion: "reduce",
    timezoneId: "UTC",
    viewport: VIEWPORT,
  });
};

/**
 * Some stories paint late: Spinner waits 300ms before it shows, images decode after network
 * idle, and async content lays out over a few frames. Poll until every image in the story has
 * loaded and the crop has stayed the same across consecutive reads, so the screenshot never
 * catches a half-rendered story.
 */
const waitForSettledClip = async (page: Page): Promise<Rect> => {
  const deadline = DateTime.utc().plus({milliseconds: SETTLE_TIMEOUT_MS});
  let previous: Rect | undefined;
  let previousLayout: Rect[] | undefined;
  let stableReads = 0;
  for (;;) {
    const {layout, rects, root} = await readContentRects(page);
    const imagesLoaded = await page.evaluate((testId): boolean => {
      const images = document.querySelectorAll<HTMLImageElement>(`[data-testid="${testId}"] img`);
      return [...images].every((image) => image.complete);
    }, STORY_ROOT_TEST_ID);
    const clip = contentClip({padding: CROP_PADDING_PX, rects, root});
    stableReads =
      isSameClip({next: clip, previous}) &&
      isSameLayout({next: layout, previous: previousLayout}) &&
      imagesLoaded &&
      rects.length > 0
        ? stableReads + 1
        : 0;
    previousLayout = layout;
    previous = clip;
    if (stableReads >= SETTLED_READS || DateTime.utc() > deadline) {
      return clip;
    }
    await Bun.sleep(SETTLE_POLL_MS);
  }
};

const captureStory = async ({
  baseUrl,
  context,
  entry,
}: {
  baseUrl: string;
  context: BrowserContext;
  entry: WebStoryManifestEntry;
}): Promise<Buffer> => {
  // A fresh page per story; the lane's context keeps the bundle in its HTTP cache.
  const page = await context.newPage();
  const capture = async (): Promise<Buffer> => {
    // Fixes Date.now/new Date without faking timers, so hydration still runs normally.
    await page.clock.setFixedTime(FIXED_TIME);
    await page.goto(snapshotStoryUrl({baseUrl, entry}), {timeout: DEMO_LOAD_TIMEOUT_MS});
    await page
      .getByTestId(STORY_ROOT_TEST_ID)
      .waitFor({state: "visible", timeout: DEMO_LOAD_TIMEOUT_MS});
    await page.waitForLoadState("networkidle");
    await preparePage(page);
    const clip = await waitForSettledClip(page);
    return await page.screenshot({
      animations: "disabled",
      caret: "hide",
      clip,
      type: "png",
    });
  };
  try {
    return await withTimeout({
      label: "story",
      ms: STORY_TIMEOUT_MS,
      onTimeout: () => page.close(),
      work: capture(),
    });
  } finally {
    await page.close();
  }
};

const snapshotStory = async ({
  baseUrl,
  context,
  entry,
  update,
}: {
  baseUrl: string;
  context: BrowserContext;
  entry: WebStoryManifestEntry;
  update: boolean;
}): Promise<SnapshotResult> => {
  const golden = goldenPath({component: entry.component, root: SNAPSHOT_ROOT, story: entry.story});
  let actual: Buffer;
  try {
    actual = await captureStory({baseUrl, context, entry});
  } catch (error) {
    return {
      id: entry.id,
      message: `story did not render: ${(error as Error).message.split("\n")[0]}`,
      status: "error",
    };
  }
  writeFile({data: actual, path: outputPath({kind: "actual", path: golden})});
  const action = snapshotAction({exists: existsSync(golden), update});
  if (action === "write") {
    if (existsSync(golden) && isPixelIdentical({actual, expected: readFileSync(golden)})) {
      return {id: entry.id, message: "unchanged", status: "match"};
    }
    writeFile({data: actual, path: golden});
    return {id: entry.id, message: `wrote ${relative(REPO_ROOT, golden)}`, status: "updated"};
  }
  if (action === "missing") {
    return {
      id: entry.id,
      message: `golden ${relative(REPO_ROOT, golden)} is missing; run with --update to create it`,
      status: "missing",
    };
  }
  const comparison = compareSnapshotBuffers({actual, expected: readFileSync(golden)});
  if (comparison.diffPng) {
    writeFile({data: comparison.diffPng, path: outputPath({kind: "diff", path: golden})});
  }
  return {
    diffCount: comparison.diffCount,
    id: entry.id,
    message: comparison.message,
    status: comparison.status,
  };
};

/** Two stories of one component must not share a golden file. */
const assertUniqueSlugs = (entries: WebStoryManifestEntry[]): void => {
  const seen = new Map<string, string>();
  for (const entry of entries) {
    const key = `${entry.component}/${storySlug(entry.story)}`;
    const previous = seen.get(key);
    if (previous) {
      throw new Error(`"${previous}" and "${entry.id}" both map to golden ${key}.png`);
    }
    seen.set(key, entry.id);
  }
};

export const compareDemoSnapshots = async (argv: string[]): Promise<number> => {
  const {baseUrl, concurrency, only, shard, update} = parseSnapshotArgs(argv);
  const server = await startServerIfNeeded({baseUrl});
  const browser = await chromium.launch({args: CHROMIUM_ARGS});
  try {
    const manifest = await readStoryManifest({baseUrl, browser});
    // Slugs must be unique across the whole catalog, not only within this shard.
    assertUniqueSlugs(selectStories({manifest, only}).toRun);
    const {skipped, toRun} = selectStories({manifest, only, shard});
    const started = DateTime.utc();
    const contexts: BrowserContext[] = [];
    const results: SnapshotResult[] = await runPool({
      concurrency,
      items: toRun,
      setupLane: async (lane) => {
        contexts[lane] = await newSnapshotContext(browser);
        return () => contexts[lane].close();
      },
      work: (entry, lane) => snapshotStory({baseUrl, context: contexts[lane], entry, update}),
    });
    const summary = summarizeSnapshotResults({results, skipped});
    mkdirSync(OUTPUT_DIR, {recursive: true});
    writeFileSync(
      join(OUTPUT_DIR, reportFileName(shard)),
      `${JSON.stringify({failedIds: summary.failedIds, only, results, shard, skipped, update}, null, 2)}\n`
    );
    for (const line of summary.lines) {
      console.info(line);
    }
    const seconds = DateTime.utc().diff(started, "seconds").seconds;
    console.info(
      `Captured ${results.length} stories in ${seconds.toFixed(1)}s with ${concurrency} pages${shard ? ` (shard ${shard.index}/${shard.total})` : ""}.`
    );
    if (summary.failedIds.length > 0) {
      console.info(
        "Actual and diff PNGs: demo/demo-snapshots-output/. See docs/how-to/compare-demo-snapshots.md."
      );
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
    process.exitCode = await compareDemoSnapshots(process.argv.slice(2));
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
