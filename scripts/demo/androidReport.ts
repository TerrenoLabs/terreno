/**
 * Pure logic for the Android demo story run (`scripts/demo/runAndroidStoryChecks.ts`): the
 * per-story `report.json` the story health writer ingests, locating the PNG a Maestro
 * `takeScreenshot` wrote, and seeding goldens from a downloaded CircleCI artifact folder.
 * The report schema is documented in docs/reference/test.md ("Android report").
 */
import type {AndroidSkippedStory} from "./maestroFlows.ts";
import type {Shard} from "./webStoryChecks.ts";

export const ANDROID_REPORT_SCHEMA_VERSION = 1;

export type CheckStatus = "pass" | "fail" | "not-run";

/** What one story's Android run produced; the runner fills one per story it ran. */
export interface AndroidStoryOutcome {
  /** Role checks against `maestro hierarchy`; not-run when the story has none. */
  accessibility: CheckStatus;
  errors: string[];
  id: string;
  /** The Maestro flow (deep link, story root, steps) by its exit code. */
  interaction: CheckStatus;
  /** The story root showed: the flow passed or wrote its story root screenshot (`renderStatus`). */
  render: CheckStatus;
  /** The cropped PNG against its golden; a missing PNG or golden fails. */
  visual: CheckStatus;
  warnings: string[];
}

interface AndroidReportRow {
  accessibility: CheckStatus;
  errors?: string[];
  /** "android" for `androidExcludeReason`, "all" for `stability: "exclude"`. */
  excludePlatform?: "all" | "android";
  excludeReason?: string;
  interaction: CheckStatus;
  /** Optional when read, so a report written before the field existed still parses. */
  render?: CheckStatus;
  visual: CheckStatus;
  warnings?: string[];
}

export interface AndroidChecksReport {
  device: string | undefined;
  failedIds: string[];
  only: string | undefined;
  platform: "android";
  schemaVersion: number;
  shard: Shard | null;
  /** Keyed by catalog story id, `<Component> / <story>`. */
  stories: Record<string, AndroidReportRow>;
  summary: {failed: number; passed: number; skipped: number};
  update: boolean;
}

export const checkStatus = ({errors, ran}: {errors: string[]; ran: boolean}): CheckStatus => {
  if (!ran) {
    return "not-run";
  }
  return errors.length > 0 ? "fail" : "pass";
};

/**
 * Android render. Every generated flow waits for `demo-preview-root` (`extendedWaitUntil`) and
 * then takes the cropped screenshot before any step, so a screenshot on disk, or a passing
 * flow, means the story root rendered. Neither means the flow stopped before the root showed.
 */
export const renderStatus = ({
  flowPassed,
  screenshotFound,
}: {
  flowPassed: boolean;
  screenshotFound: boolean;
}): CheckStatus => {
  return flowPassed || screenshotFound ? "pass" : "fail";
};

/**
 * A story whose run threw (Maestro or adb could not start, or a later step threw): it fails on
 * interaction so the run goes on and still writes report.json. The other checks read not-run.
 */
export const failedStoryOutcome = ({
  error,
  id,
}: {
  error: unknown;
  id: string;
}): AndroidStoryOutcome => {
  const message = error instanceof Error ? error.message : String(error);
  return {
    accessibility: "not-run",
    errors: [`runner error: ${message}`],
    id,
    interaction: "fail",
    render: "not-run",
    visual: "not-run",
    warnings: [],
  };
};

/**
 * Runs `check` for each story in order. A story whose run throws (Maestro or adb could not
 * start, or a later step threw) becomes `failedStoryOutcome` and the rest still run, so the
 * caller always gets an outcome per story and can write report.json.
 */
export const checkStoriesSafely = <Plan extends {id: string}>({
  check,
  onOutcome,
  plans,
}: {
  check: (plan: Plan) => AndroidStoryOutcome;
  onOutcome?: ({index, outcome}: {index: number; outcome: AndroidStoryOutcome}) => void;
  plans: Plan[];
}): AndroidStoryOutcome[] => {
  return plans.map((plan, index) => {
    let outcome: AndroidStoryOutcome;
    try {
      outcome = check(plan);
    } catch (error) {
      outcome = failedStoryOutcome({error, id: plan.id});
    }
    onOutcome?.({index, outcome});
    return outcome;
  });
};

export const buildAndroidReport = ({
  device,
  only,
  outcomes,
  shard,
  skipped,
  update,
}: {
  device: string | undefined;
  only: string | undefined;
  outcomes: AndroidStoryOutcome[];
  shard: Shard | undefined;
  skipped: AndroidSkippedStory[];
  update: boolean;
}): AndroidChecksReport => {
  const stories: Record<string, AndroidReportRow> = {};
  const failedIds: string[] = [];
  for (const outcome of outcomes) {
    stories[outcome.id] = {
      accessibility: outcome.accessibility,
      errors: outcome.errors,
      interaction: outcome.interaction,
      render: outcome.render,
      visual: outcome.visual,
      warnings: outcome.warnings,
    };
    if (outcome.errors.length > 0) {
      failedIds.push(outcome.id);
    }
  }
  for (const story of skipped) {
    stories[story.id] = {
      accessibility: "not-run",
      excludePlatform: story.platform ?? "all",
      excludeReason: story.reason,
      interaction: "not-run",
      render: "not-run",
      visual: "not-run",
    };
  }
  return {
    device,
    failedIds,
    only,
    platform: "android",
    schemaVersion: ANDROID_REPORT_SCHEMA_VERSION,
    shard: shard ?? null,
    stories,
    summary: {
      failed: failedIds.length,
      passed: outcomes.length - failedIds.length,
      skipped: skipped.length,
    },
    update,
  };
};

const toPosix = (path: string): string => path.split("\\").join("/");

const sortedPaths = (files: string[]): string[] => {
  return [...files].sort((a, b) =>
    toPosix(a) < toPosix(b) ? -1 : toPosix(a) > toPosix(b) ? 1 : 0
  );
};

/**
 * Picks the PNG a flow's `takeScreenshot: {path: "<Component>/<slug>"}` wrote, from the files
 * under the run's output folder (relative paths). Maestro 2.11 writes
 * `<session>/<flow name>/takeScreenshot/<Component>/<slug>.png`; `--flatten-debug-output` drops
 * the session folder, a repeated flow name suffixes the flow folder, and without an artifacts
 * bundle Maestro writes `<Component>/<slug>.png` relative to its working directory (the runner
 * starts Maestro inside the output folder so that case lands there too).
 */
export const findScreenshot = ({
  files,
  golden,
}: {
  files: string[];
  golden: string;
}): string | undefined => {
  const sorted = sortedPaths(files);
  const inTakeScreenshot = sorted.filter((file) => {
    const path = toPosix(file);
    return path === `takeScreenshot/${golden}` || path.endsWith(`/takeScreenshot/${golden}`);
  });
  if (inTakeScreenshot.length > 0) {
    return inTakeScreenshot.at(-1);
  }
  return sorted
    .filter((file) => {
      const path = toPosix(file);
      return path === golden || path.endsWith(`/${golden}`);
    })
    .at(-1);
};

/**
 * Plans copying CI PNGs into `demo/rendered-snapshots/android/`. `files` are paths relative to
 * the downloaded folder; only PNGs under an `actual/` folder whose remaining path is a generated
 * story's golden are copied (diff PNGs and Maestro's own copies are ignored). Several containers'
 * artifacts can sit side by side: each golden is copied once, from the first path in sorted order.
 * `root` is the downloaded folder's own name, so pointing at the `actual/` folder itself works.
 */
export const planGoldenSeed = ({
  files,
  goldens,
  root,
}: {
  files: string[];
  goldens: string[];
  root?: string;
}): {copies: {from: string; to: string}[]; unknown: string[]} => {
  const known = new Set(goldens);
  const copies: {from: string; to: string}[] = [];
  const unknown: string[] = [];
  const copied = new Set<string>();
  for (const file of sortedPaths(files)) {
    const segments = [...(root ? [root] : []), ...toPosix(file).split("/")];
    const actualIndex = segments.lastIndexOf("actual");
    if (actualIndex === -1 || !file.toLowerCase().endsWith(".png")) {
      continue;
    }
    const golden = segments.slice(actualIndex + 1).join("/");
    if (!known.has(golden)) {
      unknown.push(file);
      continue;
    }
    if (copied.has(golden)) {
      continue;
    }
    copied.add(golden);
    copies.push({from: file, to: golden});
  }
  return {copies, unknown};
};
