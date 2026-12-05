/**
 * Schema and reader for `demo/story-health.json`, the per-story proof results that CI writes
 * (`scripts/demo/writeStoryHealth.ts`) and the component page shows. The committed file is an
 * empty stub, so a build without CI results shows every check as not-run.
 */

export type StoryCheckStatus = "pass" | "fail" | "not-run";

export const STORY_HEALTH_CHECKS = ["render", "interaction", "accessibility", "visual"] as const;
type StoryHealthCheck = (typeof STORY_HEALTH_CHECKS)[number];

export const STORY_HEALTH_PLATFORMS = ["web", "android"] as const;
export type StoryHealthPlatform = (typeof STORY_HEALTH_PLATFORMS)[number];

export interface PlatformStoryHealth {
  accessibility: StoryCheckStatus;
  /** Moderate (and unknown-impact) axe findings: warnings, not failures. */
  axeWarnings?: number;
  /** Set when the story is `stability: "exclude"`; every check is then not-run. */
  excludedReason?: string;
  /** Short reasons for the failed checks, for the CI summary. */
  failures?: string[];
  interaction: StoryCheckStatus;
  render: StoryCheckStatus;
  visual: StoryCheckStatus;
}

export interface StoryHealthFile {
  /** Commit the results were produced from. */
  commit?: string;
  /** Story id (`<Component> / <story>`) -> platform -> results. */
  stories: Record<string, Partial<Record<StoryHealthPlatform, PlatformStoryHealth>>>;
  version: 1;
}

const STATUSES = new Set<string>(["pass", "fail", "not-run"]);

const notRunHealth = (): PlatformStoryHealth => ({
  accessibility: "not-run",
  interaction: "not-run",
  render: "not-run",
  visual: "not-run",
});

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return typeof value === "object" && value !== null && !Array.isArray(value);
};

const parsePlatform = (raw: unknown): PlatformStoryHealth | undefined => {
  if (!isRecord(raw)) {
    return undefined;
  }
  const health = notRunHealth();
  for (const check of STORY_HEALTH_CHECKS) {
    const status = raw[check];
    if (typeof status === "string" && STATUSES.has(status)) {
      health[check] = status as StoryCheckStatus;
    }
  }
  if (typeof raw.axeWarnings === "number") {
    health.axeWarnings = raw.axeWarnings;
  }
  if (typeof raw.excludedReason === "string") {
    health.excludedReason = raw.excludedReason;
  }
  if (Array.isArray(raw.failures)) {
    health.failures = raw.failures.filter((item): item is string => typeof item === "string");
  }
  return health;
};

/** Reads an untrusted health file; anything malformed reads as no results at all. */
export const parseStoryHealth = (raw: unknown): StoryHealthFile | undefined => {
  if (!isRecord(raw) || !isRecord(raw.stories)) {
    return undefined;
  }
  const stories: StoryHealthFile["stories"] = {};
  for (const [id, platforms] of Object.entries(raw.stories)) {
    if (!isRecord(platforms)) {
      continue;
    }
    const entry: Partial<Record<StoryHealthPlatform, PlatformStoryHealth>> = {};
    for (const platform of STORY_HEALTH_PLATFORMS) {
      const parsed = parsePlatform(platforms[platform]);
      if (parsed) {
        entry[platform] = parsed;
      }
    }
    stories[id] = entry;
  }
  const file: StoryHealthFile = {stories, version: 1};
  if (typeof raw.commit === "string") {
    file.commit = raw.commit;
  }
  return file;
};

/** One story's results on one platform; a missing file, story, or platform is all not-run. */
export const healthForStory = ({
  health,
  id,
  platform,
}: {
  health: StoryHealthFile | undefined;
  id: string;
  platform: StoryHealthPlatform;
}): PlatformStoryHealth => {
  return health?.stories[id]?.[platform] ?? notRunHealth();
};

/** Same slug as the visual golden file name (`scripts/demo/demoSnapshots.ts` `storySlug`). */
export const storyHealthSlug = (story: string): string => {
  return story
    .replaceAll(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replaceAll(/([A-Z]+)([A-Z][a-z])/g, "$1-$2")
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-+|-+$/g, "");
};
