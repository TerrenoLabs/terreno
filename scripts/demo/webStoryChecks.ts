/**
 * Pure logic for `bun run demo:web-checks`: argument parsing, story selection, mapping a
 * declarative interaction step to a browser action, and axe violation classification. The
 * Playwright driver lives in `runWebStoryChecks.ts`.
 */

const DEFAULT_WEB_CHECKS_PORT = 8085;
const DEFAULT_WEB_CHECKS_BASE_URL = `http://127.0.0.1:${DEFAULT_WEB_CHECKS_PORT}`;

export interface WebInteractionStep {
  action: "press" | "type" | "expectText" | "expectRole";
  name?: string;
  role?: string;
  targetTestID?: string;
  value?: string;
}

/** Mirrors `StoryManifestEntry` in `demo/storyManifest.ts`, read from the running demo. */
export interface WebStoryManifestEntry {
  component: string;
  excludeReason?: string;
  id: string;
  interactions: WebInteractionStep[];
  stability: "stable" | "exclude";
  story: string;
}

export interface WebCheckArgs {
  baseUrl: string;
  only: string | undefined;
}

export type StepTarget = {testID: string} | {name?: string; role: string};

export type WebStepAction =
  | {kind: "press"; target: StepTarget}
  | {kind: "type"; target: StepTarget; value: string}
  | {kind: "expectText"; target?: StepTarget; value: string}
  | {kind: "expectRole"; name?: string; role: string; testID?: string};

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

export interface StoryCheckResult {
  errors: string[];
  id: string;
  warnings: string[];
}

export interface SkippedStory {
  id: string;
  reason: string;
}

const FAILING_IMPACTS = new Set(["serious", "critical"]);
const IGNORED_IMPACTS = new Set(["minor"]);

export const parseWebCheckArgs = (argv: readonly string[]): WebCheckArgs => {
  let only: string | undefined;
  let baseUrl = process.env.DEMO_WEB_CHECKS_BASE_URL ?? DEFAULT_WEB_CHECKS_BASE_URL;
  for (const arg of argv) {
    if (arg.startsWith("--only=")) {
      only = arg.slice("--only=".length).trim();
      if (!only) {
        throw new Error("--only needs a component name, e.g. --only=Button");
      }
      continue;
    }
    if (arg.startsWith("--base-url=")) {
      baseUrl = arg.slice("--base-url=".length);
      continue;
    }
    throw new Error(`Unknown argument ${arg}. Use --only=<Component> or --base-url=<url>.`);
  }
  return {baseUrl: baseUrl.replace(/\/+$/, ""), only};
};

const normalizeName = (name: string): string => name.trim().toLowerCase();

/** Stable stories run; excluded stories are skipped and reported with their reason. */
export const selectStories = ({
  manifest,
  only,
}: {
  manifest: WebStoryManifestEntry[];
  only?: string;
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
  for (const entry of selected) {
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
