/**
 * Pure logic for `scripts/demo/writeStoryHealth.ts`: merges the web check, visual snapshot, and
 * Android reports (one per CI shard) into `demo/story-health.json`, and renders the CI summary
 * as JUnit XML (CircleCI's Tests tab) and Markdown.
 *
 * Web sources per check: render, interaction, and accessibility come from
 * `runWebStoryChecks.ts` (render = the story root appeared in Chromium with no unexpected page
 * error); visual comes from `compareDemoSnapshots.ts`. Android sources: every check comes from
 * `runAndroidStoryChecks.ts` (render = the story root showed, see `renderStatus` in
 * `androidReport.ts`). A platform with no report stays unset, which reads as not-run.
 * Type-only imports keep the CI writer free of `bun install`.
 */

import {
  healthForStory,
  type PlatformStoryHealth,
  STORY_HEALTH_CHECKS,
  STORY_HEALTH_PLATFORMS,
  type StoryHealthFile,
  type StoryHealthPlatform,
} from "../../demo/storyHealth.ts";
import type {AndroidChecksReport} from "./androidReport.ts";

type StoryHealthCheck = (typeof STORY_HEALTH_CHECKS)[number];

interface SkippedEntry {
  id: string;
  reason: string;
}

export interface WebCheckReport {
  results: {
    checks?: {
      accessibility: PlatformStoryHealth["accessibility"];
      interaction: PlatformStoryHealth["interaction"];
      render: PlatformStoryHealth["render"];
    };
    errors: string[];
    id: string;
    warnings: string[];
  }[];
  skipped: SkippedEntry[];
}

export interface SnapshotReport {
  results: {id: string; message?: string; status: string}[];
  skipped: SkippedEntry[];
}

export interface FailedStoryCheck {
  checks: StoryHealthCheck[];
  id: string;
  platform: StoryHealthPlatform;
}

const PASSING_SNAPSHOT_STATUSES = new Set(["match", "updated"]);

const sortedIds = (health: StoryHealthFile): string[] => {
  return Object.keys(health.stories).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
};

export const buildStoryHealth = ({
  androidReports = [],
  commit,
  snapshotReports,
  webReports,
}: {
  androidReports?: AndroidChecksReport[];
  commit?: string;
  snapshotReports: SnapshotReport[];
  webReports: WebCheckReport[];
}): StoryHealthFile => {
  const stories: StoryHealthFile["stories"] = {};
  const web = (id: string): PlatformStoryHealth => {
    stories[id] ??= {};
    // Every check starts not-run; the reports below fill in what ran.
    stories[id].web ??= healthForStory({health: undefined, id, platform: "web"});
    return stories[id].web;
  };
  const android = (id: string): PlatformStoryHealth => {
    stories[id] ??= {};
    stories[id].android ??= healthForStory({health: undefined, id, platform: "android"});
    return stories[id].android;
  };
  const addFailure = (health: PlatformStoryHealth, failure: string): void => {
    health.failures = [...(health.failures ?? []), failure];
  };

  for (const report of webReports) {
    for (const result of report.results) {
      const health = web(result.id);
      // Reports from before per-check results only say whether anything failed.
      const fallback = result.errors.length > 0 ? "fail" : "pass";
      health.render = result.checks?.render ?? fallback;
      health.interaction = result.checks?.interaction ?? fallback;
      health.accessibility = result.checks?.accessibility ?? fallback;
      if (result.warnings.length > 0) {
        health.axeWarnings = result.warnings.length;
      }
      for (const error of result.errors) {
        addFailure(health, error);
      }
    }
    for (const skipped of report.skipped) {
      web(skipped.id).excludedReason = skipped.reason;
    }
  }
  for (const report of snapshotReports) {
    for (const result of report.results) {
      const health = web(result.id);
      if (PASSING_SNAPSHOT_STATUSES.has(result.status)) {
        health.visual = "pass";
        continue;
      }
      health.visual = "fail";
      addFailure(health, `visual: ${result.message ?? result.status}`);
    }
    for (const skipped of report.skipped) {
      web(skipped.id).excludedReason = skipped.reason;
    }
  }

  for (const report of androidReports) {
    for (const [id, row] of Object.entries(report.stories)) {
      const health = android(id);
      if (row.excludeReason !== undefined) {
        // Skipped stories have every check not-run; only the reason is new.
        health.excludedReason = row.excludeReason;
        continue;
      }
      health.render = row.render ?? "not-run";
      health.interaction = row.interaction;
      health.accessibility = row.accessibility;
      health.visual = row.visual;
      for (const error of row.errors ?? []) {
        addFailure(health, error);
      }
    }
  }

  const file: StoryHealthFile = {stories, version: 1};
  if (commit) {
    file.commit = commit;
  }
  return file;
};

export const failedStoryChecks = (health: StoryHealthFile): FailedStoryCheck[] => {
  const failed: FailedStoryCheck[] = [];
  for (const id of sortedIds(health)) {
    for (const platform of STORY_HEALTH_PLATFORMS) {
      const result = health.stories[id]?.[platform];
      if (!result) {
        continue;
      }
      const checks = STORY_HEALTH_CHECKS.filter((check) => result[check] === "fail");
      if (checks.length > 0) {
        failed.push({checks, id, platform});
      }
    }
  }
  return failed;
};

const escapeXml = (value: string): string => {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
};

/** One testsuite per platform with results, one testcase per story and check. */
export const storyHealthJUnit = (health: StoryHealthFile): string => {
  const suites: string[] = [];
  for (const platform of STORY_HEALTH_PLATFORMS) {
    const cases: string[] = [];
    let failures = 0;
    let skipped = 0;
    for (const id of sortedIds(health)) {
      const result = health.stories[id]?.[platform];
      if (!result) {
        continue;
      }
      for (const check of STORY_HEALTH_CHECKS) {
        const open = `    <testcase classname="${escapeXml(id)}" name="${platform} ${check}"`;
        if (result[check] === "fail") {
          failures += 1;
          const message = (result.failures ?? []).join("\n") || `${check} failed`;
          cases.push(
            `${open}><failure message="${escapeXml(`${check} failed`)}">${escapeXml(message)}</failure></testcase>`
          );
          continue;
        }
        if (result[check] === "not-run") {
          skipped += 1;
          const reason = result.excludedReason ?? "not run";
          cases.push(`${open}><skipped message="${escapeXml(reason)}"/></testcase>`);
          continue;
        }
        cases.push(`${open}/>`);
      }
    }
    if (cases.length === 0) {
      continue;
    }
    suites.push(
      `  <testsuite name="demo story health (${platform})" tests="${cases.length}" failures="${failures}" skipped="${skipped}">\n${cases.join("\n")}\n  </testsuite>`
    );
  }
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="demo story health">\n${suites.join("\n")}\n</testsuites>\n`;
};

/** The check summary: failed story ids first, then excluded stories with their reasons. */
export const storyHealthMarkdown = (health: StoryHealthFile): string => {
  const failed = failedStoryChecks(health);
  const ids = sortedIds(health);
  const exclusions = ids.flatMap((id) =>
    STORY_HEALTH_PLATFORMS.flatMap((platform) => {
      const reason = health.stories[id]?.[platform]?.excludedReason;
      return reason ? [{id, platform, reason}] : [];
    })
  );
  const excluded = new Set(exclusions.map((exclusion) => exclusion.id));
  const lines = [
    "# Demo story health",
    "",
    `${ids.length} stories, ${failed.length} failed, ${excluded.size} excluded${health.commit ? ` (commit ${health.commit})` : ""}.`,
    "",
    "## Failed stories",
    "",
  ];
  if (failed.length === 0) {
    lines.push("No failed stories.");
  }
  for (const story of failed) {
    lines.push(`- \`${story.id}\` (${story.platform}): ${story.checks.join(", ")}`);
  }
  if (exclusions.length > 0) {
    lines.push("", "## Excluded stories", "");
    for (const {id, platform, reason} of exclusions) {
      lines.push(`- \`${id}\` (${platform}): ${reason}`);
    }
  }
  return `${lines.join("\n")}\n`;
};
