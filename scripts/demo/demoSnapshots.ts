/**
 * Pure logic for `bun run demo:snapshots:compare`: argument parsing, golden paths, the crop
 * rectangle, the pixel comparison verdict, and the summary. The Playwright driver lives in
 * `compareDemoSnapshots.ts`. Pixel matching reuses the chart matcher
 * (`scripts/charts/compareChartImages.ts`) so both harnesses share one tolerance.
 */
import {join} from "node:path";
import {PNG} from "pngjs";

import {diffPngBuffers, isChartVisualMatch} from "../charts/compareChartImages.ts";
import {
  defaultWebCheckArgs,
  parseSharedArg,
  type SkippedStory,
  type WebCheckArgs,
} from "./webStoryChecks.ts";

export interface SnapshotArgs extends WebCheckArgs {
  update: boolean;
}

export interface Rect {
  height: number;
  width: number;
  x: number;
  y: number;
}

type SnapshotStatus = "match" | "updated" | "missing" | "mismatch" | "error";

export interface SnapshotResult {
  diffCount?: number;
  id: string;
  message?: string;
  status: SnapshotStatus;
}

export interface SnapshotComparison {
  diffCount?: number;
  diffPng?: Buffer;
  message?: string;
  status: "match" | "mismatch";
}

export const parseSnapshotArgs = (argv: readonly string[]): SnapshotArgs => {
  let args: SnapshotArgs = {...defaultWebCheckArgs(), update: false};
  for (const arg of argv) {
    if (arg === "--update") {
      args = {...args, update: true};
      continue;
    }
    const next = parseSharedArg({arg, args});
    if (!next) {
      throw new Error(
        `Unknown argument ${arg}. Use --only=<Component>, --update, --shard=<i>/<n>, --concurrency=<n>, or --base-url=<url>.`
      );
    }
    args = {...args, ...next};
  }
  return args;
};

/** `IconPosition` -> `icon-position`; anything not alphanumeric becomes one dash. */
export const storySlug = (story: string): string => {
  return story
    .replaceAll(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replaceAll(/([A-Z]+)([A-Z][a-z])/g, "$1-$2")
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-+|-+$/g, "");
};

/** Goldens live at `<root>/<platform>/<Component>/<story-slug>.png`; platform defaults to web. */
export const goldenPath = ({
  component,
  platform = "web",
  root,
  story,
}: {
  component: string;
  platform?: "android" | "web";
  root: string;
  story: string;
}): string => {
  return join(root, platform, component, `${storySlug(story)}.png`);
};

/** The single-story dev route, pinned to the light theme with reduced motion. */
export const snapshotStoryUrl = ({
  baseUrl,
  entry,
}: {
  baseUrl: string;
  entry: {component: string; story: string};
}): string => {
  return `${baseUrl}/dev/${encodeURIComponent(entry.component)}?story=${encodeURIComponent(entry.story)}&theme=light&reducedMotion=1`;
};

export const snapshotAction = ({
  exists,
  update,
}: {
  exists: boolean;
  update: boolean;
}): "compare" | "missing" | "write" => {
  if (update) {
    return "write";
  }
  if (!exists) {
    return "missing";
  }
  return "compare";
};

export const compareSnapshotBuffers = ({
  actual,
  expected,
}: {
  actual: Buffer;
  expected: Buffer;
}): SnapshotComparison => {
  try {
    const {diffPng, result} = diffPngBuffers({actual, expected});
    if (
      isChartVisualMatch({diffCount: result.diffCount, pixelCount: result.width * result.height})
    ) {
      return {diffCount: result.diffCount, status: "match"};
    }
    return {
      diffCount: result.diffCount,
      diffPng,
      message: `${result.diffCount} pixels differ (${result.width}x${result.height})`,
      status: "mismatch",
    };
  } catch (error) {
    return {message: (error as Error).message, status: "mismatch"};
  }
};

/** Two crops are the same when every edge is within half a pixel. */
export const isSameClip = ({next, previous}: {next: Rect; previous?: Rect}): boolean => {
  if (!previous) {
    return false;
  }
  return (
    Math.abs(next.x - previous.x) < 0.5 &&
    Math.abs(next.y - previous.y) < 0.5 &&
    Math.abs(next.width - previous.width) < 0.5 &&
    Math.abs(next.height - previous.height) < 0.5
  );
};

/** True when two reads list the same rects, each within the sub-pixel jitter isSameClip allows. */
export const isSameLayout = ({next, previous}: {next: Rect[]; previous?: Rect[]}): boolean => {
  if (!previous || previous.length !== next.length) {
    return false;
  }
  return next.every((rect, index) => isSameClip({next: rect, previous: previous[index]}));
};

/**
 * `--update` keeps a golden whose pixels did not change, so re-encoding the same render does not
 * churn the PNG bytes in git.
 */
export const isPixelIdentical = ({
  actual,
  expected,
}: {
  actual: Buffer;
  expected: Buffer;
}): boolean => {
  // Exact, not the chart matcher: pixelmatch's threshold treats small colour changes as equal.
  try {
    const a = PNG.sync.read(actual);
    const b = PNG.sync.read(expected);
    return a.width === b.width && a.height === b.height && a.data.equals(b.data);
  } catch {
    return false;
  }
};

/**
 * The story root fills the viewport, so crop to the padded union of the rendered content
 * inside it. The pixel tolerance is a ratio, so a tight crop keeps small changes visible.
 */
/**
 * The part of `rect` its clipping ancestors (`overflow` other than visible) let paint. Content
 * scrolled out of view inside a fixed-height frame must not grow the crop, or the crop's size
 * depends on scroll position. A fully clipped rect comes back with zero size.
 */
export const visibleRect = ({clips, rect}: {clips: Rect[]; rect: Rect}): Rect => {
  let left = rect.x;
  let top = rect.y;
  let right = rect.x + rect.width;
  let bottom = rect.y + rect.height;
  for (const clip of clips) {
    left = Math.max(left, clip.x);
    top = Math.max(top, clip.y);
    right = Math.min(right, clip.x + clip.width);
    bottom = Math.min(bottom, clip.y + clip.height);
  }
  return {height: Math.max(0, bottom - top), width: Math.max(0, right - left), x: left, y: top};
};

export const contentClip = ({
  padding,
  rects,
  root,
}: {
  padding: number;
  rects: Rect[];
  root: Rect;
}): Rect => {
  const sized = rects.filter((rect) => rect.width > 0 && rect.height > 0);
  if (sized.length === 0) {
    return root;
  }
  const left = Math.max(root.x, Math.floor(Math.min(...sized.map((rect) => rect.x)) - padding));
  const top = Math.max(root.y, Math.floor(Math.min(...sized.map((rect) => rect.y)) - padding));
  const right = Math.min(
    root.x + root.width,
    Math.ceil(Math.max(...sized.map((rect) => rect.x + rect.width)) + padding)
  );
  const bottom = Math.min(
    root.y + root.height,
    Math.ceil(Math.max(...sized.map((rect) => rect.y + rect.height)) + padding)
  );
  return {height: bottom - top, width: right - left, x: left, y: top};
};

const FAILING_STATUSES = new Set<SnapshotStatus>(["missing", "mismatch", "error"]);

export const summarizeSnapshotResults = ({
  results,
  skipped,
}: {
  results: SnapshotResult[];
  skipped: SkippedStory[];
}): {exitCode: number; failedIds: string[]; lines: string[]} => {
  const lines: string[] = [];
  const failedIds: string[] = [];
  for (const result of results) {
    const suffix = result.message ? `: ${result.message}` : "";
    if (FAILING_STATUSES.has(result.status)) {
      failedIds.push(result.id);
      lines.push(`FAIL ${result.id}${suffix}`);
      continue;
    }
    lines.push(`${result.status === "updated" ? "UPDATED" : "PASS"} ${result.id}${suffix}`);
  }
  for (const story of skipped) {
    lines.push(`SKIP ${story.id}: ${story.reason}`);
  }
  if (results.length === 0) {
    lines.push("No stable stories ran.");
  }
  lines.push(
    `${results.length - failedIds.length} passed, ${failedIds.length} failed, ${skipped.length} skipped.`
  );
  const exitCode = failedIds.length > 0 || results.length === 0 ? 1 : 0;
  return {exitCode, failedIds, lines};
};
