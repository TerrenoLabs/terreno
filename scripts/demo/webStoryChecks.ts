/**
 * Pure logic for `bun run demo:web-checks`: argument parsing, story selection, mapping a
 * declarative interaction step to a browser action, and axe violation classification. The
 * Playwright driver lives in `runWebStoryChecks.ts`.
 */

const DEFAULT_WEB_CHECKS_PORT = 8085;
const DEFAULT_WEB_CHECKS_BASE_URL = `http://127.0.0.1:${DEFAULT_WEB_CHECKS_PORT}`;

export interface WebInteractionStep {
  action: "press" | "type" | "expectText" | "expectRole" | "expectVisible";
  name?: string;
  role?: string;
  targetTestID?: string;
  value?: string;
}

/** Mirrors `StoryManifestEntry` in `demo/storyManifest.ts`, read from the running demo. */
export interface WebStoryManifestEntry {
  /** Skips the story on Android only (`scripts/demo/maestroFlows.ts`); the web checks ignore it. */
  androidExcludeReason?: string;
  component: string;
  excludeReason?: string;
  id: string;
  interactions: WebInteractionStep[];
  stability: "stable" | "exclude";
  story: string;
}

export interface Shard {
  /** 1-based. */
  index: number;
  total: number;
}

export interface WebCheckArgs {
  baseUrl: string;
  /** Browser pages that check stories at the same time. */
  concurrency: number;
  only: string | undefined;
  shard: Shard | undefined;
}

const DEFAULT_CONCURRENCY = 4;

export type StepTarget = {testID: string} | {name?: string; role: string};

export type WebStepAction =
  | {kind: "press"; target: StepTarget}
  | {kind: "type"; target: StepTarget; value: string}
  | {kind: "expectText"; target?: StepTarget; value: string}
  | {kind: "expectRole"; name?: string; role: string; testID?: string}
  | {kind: "expectVisible"; testID: string};

export interface AxeViolationInput {
  help: string;
  id: string;
  impact?: string | null;
  nodes: {target: unknown[]}[];
}

export interface ClassifiedViolation {
  help: string;
  id: string;
  impact: string | null;
  targets: string[];
}

type CheckStatus = "pass" | "fail" | "not-run";

/** Per-check verdicts that `scripts/demo/writeStoryHealth.ts` merges into story health. */
export interface StoryCheckStatuses {
  accessibility: CheckStatus;
  interaction: CheckStatus;
  render: CheckStatus;
}

export interface StoryCheckResult {
  checks?: StoryCheckStatuses;
  errors: string[];
  id: string;
  warnings: string[];
}

/** How far a story got in the browser; `storyCheckStatuses` turns it into verdicts. */
export interface StoryCheckProgress {
  axeDone: boolean;
  /** Axe reported serious or critical violations. */
  axeFailed: boolean;
  missingSteps: boolean;
  pageErrorCount: number;
  /** The story root became visible: the bundle hydrated and mounted the story. */
  rendered: boolean;
  stepFailed: boolean;
  stepsDone: boolean;
  stepsStarted: boolean;
}

export interface SkippedStory {
  id: string;
  reason: string;
}

const FAILING_IMPACTS = new Set(["serious", "critical"]);
const IGNORED_IMPACTS = new Set(["minor"]);

/** `--shard=<i>/<n>`: the i-th (1-based) of n deterministic slices of the story ids. */
export const parseShard = (value: string): Shard => {
  const match = /^(\d+)\/(\d+)$/.exec(value.trim());
  const index = match ? Number(match[1]) : Number.NaN;
  const total = match ? Number(match[2]) : Number.NaN;
  if (!match || total < 1 || index < 1 || index > total) {
    throw new Error(`--shard needs <index>/<total> with 1 <= index <= total, got "${value}"`);
  }
  return {index, total};
};

const parseConcurrency = (value: string): number => {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`--concurrency needs a positive integer, got "${value}"`);
  }
  return parsed;
};

/**
 * Reads the flags both demo web harnesses share. Returns undefined for an argument it does not
 * know, so each harness can add its own.
 */
export const parseSharedArg = ({
  arg,
  args,
}: {
  arg: string;
  args: WebCheckArgs;
}): WebCheckArgs | undefined => {
  if (arg.startsWith("--only=")) {
    const only = arg.slice("--only=".length).trim();
    if (!only) {
      throw new Error("--only needs a component name, e.g. --only=Button");
    }
    return {...args, only};
  }
  if (arg.startsWith("--base-url=")) {
    return {...args, baseUrl: arg.slice("--base-url=".length).replace(/\/+$/, "")};
  }
  if (arg.startsWith("--shard=")) {
    return {...args, shard: parseShard(arg.slice("--shard=".length))};
  }
  if (arg.startsWith("--concurrency=")) {
    return {...args, concurrency: parseConcurrency(arg.slice("--concurrency=".length))};
  }
  return undefined;
};

export const defaultWebCheckArgs = (): WebCheckArgs => ({
  baseUrl: (process.env.DEMO_WEB_CHECKS_BASE_URL ?? DEFAULT_WEB_CHECKS_BASE_URL).replace(
    /\/+$/,
    ""
  ),
  concurrency: DEFAULT_CONCURRENCY,
  only: undefined,
  shard: undefined,
});

export const parseWebCheckArgs = (argv: readonly string[]): WebCheckArgs => {
  let args = defaultWebCheckArgs();
  for (const arg of argv) {
    const next = parseSharedArg({arg, args});
    if (!next) {
      throw new Error(
        `Unknown argument ${arg}. Use --only=<Component>, --shard=<i>/<n>, --concurrency=<n>, or --base-url=<url>.`
      );
    }
    args = next;
  }
  return args;
};

/**
 * Sorts by story id and deals the stories round-robin, so shard sizes differ by at most one and
 * the split does not depend on registration order.
 */
export const shardStories = <T extends {id: string}>({
  entries,
  shard,
}: {
  entries: T[];
  shard?: Shard;
}): T[] => {
  if (!shard) {
    return entries;
  }
  const sorted = [...entries].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return sorted.filter((_, position) => position % shard.total === shard.index - 1);
};

/** A stable story must prove it rendered something; an empty step list fails it. */
export const missingStepsError = (entry: WebStoryManifestEntry): string | undefined => {
  if (entry.stability === "exclude" || entry.interactions.length > 0) {
    return undefined;
  }
  return 'stable story has no interaction steps; add `interactions` or mark it `stability: "exclude"` with an `excludeReason`';
};

const normalizeName = (name: string): string => name.trim().toLowerCase();

/** Stable stories in this shard run; excluded ones are skipped and reported with their reason. */
export const selectStories = ({
  manifest,
  only,
  shard,
}: {
  manifest: WebStoryManifestEntry[];
  only?: string;
  shard?: Shard;
}): {skipped: SkippedStory[]; toRun: WebStoryManifestEntry[]} => {
  const selected =
    only === undefined
      ? manifest
      : manifest.filter((entry) => normalizeName(entry.component) === normalizeName(only));
  if (only !== undefined && selected.length === 0) {
    throw new Error(`No registered component named "${only}".`);
  }
  const toRun: WebStoryManifestEntry[] = [];
  const skipped: SkippedStory[] = [];
  // Filter by --only first, then shard, so a component's stories spread over every shard.
  for (const entry of shardStories({entries: selected, shard})) {
    if (entry.stability === "exclude") {
      skipped.push({id: entry.id, reason: entry.excludeReason?.trim() || "no reason given"});
      continue;
    }
    toRun.push(entry);
  }
  return {skipped, toRun};
};

/** The dev route renders one story with no demo-page chrome around it. */
export const storyUrl = ({
  baseUrl,
  entry,
}: {
  baseUrl: string;
  entry: WebStoryManifestEntry;
}): string => {
  return `${baseUrl}/dev/${encodeURIComponent(entry.component)}?story=${encodeURIComponent(entry.story)}`;
};

const stepTarget = (step: WebInteractionStep): StepTarget | undefined => {
  if (step.targetTestID) {
    return {testID: step.targetTestID};
  }
  if (step.role) {
    return step.name === undefined ? {role: step.role} : {name: step.name, role: step.role};
  }
  return undefined;
};

export const stepToAction = (step: WebInteractionStep): WebStepAction => {
  const target = stepTarget(step);
  if (step.action === "press") {
    if (!target) {
      throw new Error("press needs targetTestID or role");
    }
    return {kind: "press", target};
  }
  if (step.action === "type") {
    if (step.value === undefined) {
      throw new Error("type needs value");
    }
    if (!target) {
      throw new Error("type needs targetTestID or role");
    }
    return {kind: "type", target, value: step.value};
  }
  if (step.action === "expectText") {
    if (step.value === undefined) {
      throw new Error("expectText needs value");
    }
    return target
      ? {kind: "expectText", target, value: step.value}
      : {kind: "expectText", value: step.value};
  }
  if (step.action === "expectVisible") {
    if (!step.targetTestID) {
      throw new Error("expectVisible needs targetTestID");
    }
    return {kind: "expectVisible", testID: step.targetTestID};
  }
  if (!step.role) {
    throw new Error("expectRole needs role");
  }
  if (step.targetTestID) {
    return {kind: "expectRole", role: step.role, testID: step.targetTestID};
  }
  return step.name === undefined
    ? {kind: "expectRole", role: step.role}
    : {kind: "expectRole", name: step.name, role: step.role};
};

export const describeStep = (step: WebInteractionStep): string => {
  const parts: string[] = [step.action];
  if (step.targetTestID) {
    parts.push(`testID=${step.targetTestID}`);
  }
  if (step.role) {
    parts.push(`role=${step.role}`);
  }
  if (step.name !== undefined) {
    parts.push(`name="${step.name}"`);
  }
  if (step.value !== undefined) {
    parts.push(`value="${step.value}"`);
  }
  return parts.join(" ");
};

/** Serious and critical fail the story, moderate (and unknown) warn, minor is ignored. */
export const classifyViolations = (
  violations: AxeViolationInput[]
): {failures: ClassifiedViolation[]; warnings: ClassifiedViolation[]} => {
  const failures: ClassifiedViolation[] = [];
  const warnings: ClassifiedViolation[] = [];
  for (const violation of violations) {
    const impact = violation.impact ?? null;
    if (impact !== null && IGNORED_IMPACTS.has(impact)) {
      continue;
    }
    const classified: ClassifiedViolation = {
      help: violation.help,
      id: violation.id,
      impact,
      targets: violation.nodes.flatMap((node) => node.target.map(String)),
    };
    if (impact !== null && FAILING_IMPACTS.has(impact)) {
      failures.push(classified);
      continue;
    }
    warnings.push(classified);
  }
  return {failures, warnings};
};

export const formatViolation = (violation: ClassifiedViolation): string => {
  return `axe ${violation.impact ?? "unknown"} ${violation.id}: ${violation.help} (${violation.targets.join(", ")})`;
};

export const summarizeStoryResults = ({
  results,
  skipped,
}: {
  results: StoryCheckResult[];
  skipped: SkippedStory[];
}): {exitCode: number; failedIds: string[]; lines: string[]} => {
  const lines: string[] = [];
  const failedIds: string[] = [];
  for (const result of results) {
    if (result.errors.length > 0) {
      failedIds.push(result.id);
      lines.push(`FAIL ${result.id}`);
      for (const error of result.errors) {
        lines.push(`  - ${error}`);
      }
    } else {
      lines.push(`PASS ${result.id}`);
    }
    for (const warning of result.warnings) {
      lines.push(`WARN ${result.id}: ${warning}`);
    }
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

/**
 * Runs `work` over `items` with at most `concurrency` calls in flight. Each lane gets its own
 * index so a caller can hold one browser page per lane. Results keep the input order.
 */
export const runPool = async <T, R>({
  concurrency,
  items,
  setupLane,
  work,
}: {
  concurrency: number;
  items: T[];
  setupLane?: (lane: number) => Promise<() => Promise<void>>;
  work: (item: T, lane: number) => Promise<R>;
}): Promise<R[]> => {
  const results: R[] = new Array(items.length);
  let next = 0;
  const laneCount = Math.max(1, Math.min(concurrency, items.length));
  const runLane = async (lane: number): Promise<void> => {
    const teardown = setupLane ? await setupLane(lane) : undefined;
    try {
      while (next < items.length) {
        const position = next;
        next += 1;
        results[position] = await work(items[position], lane);
      }
    } finally {
      await teardown?.();
    }
  };
  await Promise.all(Array.from({length: laneCount}, (_, lane) => runLane(lane)));
  return results;
};

/**
 * Rejects with `<label> timed out after <ms>ms` when `work` has not settled in time, then runs
 * `onTimeout` (for example closing the page, which aborts whatever is still pending on it).
 */
export const withTimeout = async <T>({
  label,
  ms,
  onTimeout,
  work,
}: {
  label: string;
  ms: number;
  onTimeout?: () => Promise<void>;
  work: Promise<T>;
}): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${ms}ms`));
    }, ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } catch (error) {
    if ((error as Error).message.endsWith(`timed out after ${ms}ms`)) {
      await onTimeout?.().catch(() => {});
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
};

/**
 * Render passes when the story root appeared with no unexpected page error; accessibility and
 * interaction are not-run when the story never got that far, and fail when they started but did
 * not finish (a timeout mid-way).
 */
export const storyCheckStatuses = (progress: StoryCheckProgress): StoryCheckStatuses => {
  if (progress.missingSteps) {
    return {accessibility: "not-run", interaction: "fail", render: "not-run"};
  }
  const render: CheckStatus = progress.rendered && progress.pageErrorCount === 0 ? "pass" : "fail";
  let accessibility: CheckStatus = "not-run";
  if (progress.axeDone) {
    accessibility = progress.axeFailed ? "fail" : "pass";
  } else if (progress.rendered) {
    accessibility = "fail";
  }
  let interaction: CheckStatus = "not-run";
  if (progress.stepsStarted) {
    interaction = progress.stepFailed || !progress.stepsDone ? "fail" : "pass";
  }
  return {accessibility, interaction, render};
};

/** A sharded run names its report after the shard, so CI shards can be merged without clashing. */
export const reportFileName = (shard: Shard | undefined): string => {
  return shard ? `report-${shard.index}-of-${shard.total}.json` : "report.json";
};
