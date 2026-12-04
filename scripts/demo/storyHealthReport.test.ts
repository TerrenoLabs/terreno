import {describe, expect, it} from "bun:test";

import type {AndroidChecksReport} from "./androidReport";
import {
  buildStoryHealth,
  failedStoryChecks,
  type SnapshotReport,
  storyHealthJUnit,
  storyHealthMarkdown,
  type WebCheckReport,
} from "./storyHealthReport";

const webReport: WebCheckReport = {
  results: [
    {
      checks: {accessibility: "pass", interaction: "pass", render: "pass"},
      errors: [],
      id: "Button / Sizes",
      warnings: ["axe moderate region: ...", "axe moderate x: ..."],
    },
    {
      checks: {accessibility: "not-run", interaction: "not-run", render: "fail"},
      errors: ["story did not load: timeout"],
      id: "Card / Plain",
      warnings: [],
    },
  ],
  skipped: [{id: "Chart / Live", reason: "animated"}],
};

const snapshotReport: SnapshotReport = {
  results: [
    {id: "Button / Sizes", status: "match"},
    {id: "Card / Plain", message: "12 pixels differ", status: "mismatch"},
  ],
  skipped: [{id: "Chart / Live", reason: "animated"}],
};

// A fixture shaped like one demo-android-checks shard's report-<i>-of-<n>.json.
const androidReport: AndroidChecksReport = {
  device: "emulator-5554",
  failedIds: ["Button / Sizes"],
  only: undefined,
  platform: "android",
  schemaVersion: 1,
  shard: {index: 1, total: 10},
  stories: {
    "Button / Sizes": {
      accessibility: "not-run",
      errors: ["snapshot mismatch: 40 pixels differ"],
      interaction: "pass",
      render: "pass",
      visual: "fail",
      warnings: [],
    },
    "Button / Variants": {
      accessibility: "pass",
      errors: [],
      interaction: "pass",
      render: "pass",
      visual: "pass",
      warnings: [],
    },
    "HtmlFrame / Invoice": {
      accessibility: "not-run",
      excludePlatform: "android",
      excludeReason: "iframe is web only",
      interaction: "not-run",
      render: "not-run",
      visual: "not-run",
    },
  },
  summary: {failed: 1, passed: 1, skipped: 1},
  update: false,
};

describe("buildStoryHealth", () => {
  it("merges web checks and snapshots into per-platform statuses", () => {
    const health = buildStoryHealth({
      commit: "abc123",
      snapshotReports: [snapshotReport],
      webReports: [webReport],
    });
    expect(health.version).toBe(1);
    expect(health.commit).toBe("abc123");
    expect(health.stories["Button / Sizes"]?.web).toEqual({
      accessibility: "pass",
      axeWarnings: 2,
      interaction: "pass",
      render: "pass",
      visual: "pass",
    });
    expect(health.stories["Card / Plain"]?.web).toMatchObject({
      accessibility: "not-run",
      interaction: "not-run",
      render: "fail",
      visual: "fail",
    });
    expect(health.stories["Card / Plain"]?.web?.failures).toEqual([
      "story did not load: timeout",
      "visual: 12 pixels differ",
    ]);
    expect(health.stories["Chart / Live"]?.web).toEqual({
      accessibility: "not-run",
      excludedReason: "animated",
      interaction: "not-run",
      render: "not-run",
      visual: "not-run",
    });
  });

  it("fills Button's android cells from an Android shard report", () => {
    const health = buildStoryHealth({
      androidReports: [androidReport],
      snapshotReports: [snapshotReport],
      webReports: [webReport],
    });
    expect(health.stories["Button / Variants"]?.android).toEqual({
      accessibility: "pass",
      interaction: "pass",
      render: "pass",
      visual: "pass",
    });
    expect(health.stories["Button / Sizes"]?.android).toEqual({
      accessibility: "not-run",
      failures: ["snapshot mismatch: 40 pixels differ"],
      interaction: "pass",
      render: "pass",
      visual: "fail",
    });
    // The web cells of the same story are untouched by the Android report.
    expect(health.stories["Button / Sizes"]?.web?.visual).toBe("pass");
    expect(health.stories["HtmlFrame / Invoice"]?.android).toEqual({
      accessibility: "not-run",
      excludedReason: "iframe is web only",
      interaction: "not-run",
      render: "not-run",
      visual: "not-run",
    });
    expect(health.stories["HtmlFrame / Invoice"]?.web).toBeUndefined();
  });

  it("reads render as not-run from an Android report row without it", () => {
    const {render: _render, ...row} = androidReport.stories["Button / Variants"] ?? {
      accessibility: "pass",
      interaction: "pass",
      render: "pass",
      visual: "pass",
    };
    const health = buildStoryHealth({
      androidReports: [{...androidReport, stories: {"Button / Variants": row}}],
      snapshotReports: [],
      webReports: [],
    });
    expect(health.stories["Button / Variants"]?.android?.render).toBe("not-run");
    expect(health.stories["Button / Variants"]?.android?.interaction).toBe("pass");
  });

  it("leaves android unset (read as not-run) when no Android report exists", () => {
    const health = buildStoryHealth({snapshotReports: [snapshotReport], webReports: [webReport]});
    expect(health.stories["Button / Sizes"]?.android).toBeUndefined();
  });

  it("merges every shard's reports", () => {
    const health = buildStoryHealth({
      snapshotReports: [
        {results: [{id: "A / one", status: "match"}], skipped: []},
        {results: [{id: "B / two", status: "updated"}], skipped: []},
      ],
      webReports: [
        {results: [{...webReport.results[0], id: "A / one"}], skipped: []},
        {results: [{...webReport.results[0], id: "B / two", warnings: []}], skipped: []},
      ],
    });
    expect(Object.keys(health.stories).sort()).toEqual(["A / one", "B / two"]);
    expect(health.stories["B / two"]?.web?.visual).toBe("pass");
    expect(health.stories["B / two"]?.web?.axeWarnings).toBeUndefined();
  });

  it("leaves visual not-run when only the web checks ran", () => {
    const health = buildStoryHealth({snapshotReports: [], webReports: [webReport]});
    expect(health.stories["Button / Sizes"]?.web?.visual).toBe("not-run");
  });

  it("derives statuses from errors for a report without per-check results", () => {
    const health = buildStoryHealth({
      snapshotReports: [],
      webReports: [{results: [{errors: ["boom"], id: "Old / one", warnings: []}], skipped: []}],
    });
    expect(health.stories["Old / one"]?.web).toMatchObject({
      accessibility: "fail",
      interaction: "fail",
      render: "fail",
    });
  });
});

describe("failedStoryChecks", () => {
  it("lists each failing story with its failed checks, sorted by id", () => {
    const health = buildStoryHealth({
      snapshotReports: [snapshotReport],
      webReports: [webReport],
    });
    expect(failedStoryChecks(health)).toEqual([
      {checks: ["render", "visual"], id: "Card / Plain", platform: "web"},
    ]);
  });

  it("lists failed Android checks under the android platform", () => {
    const health = buildStoryHealth({
      androidReports: [androidReport],
      snapshotReports: [],
      webReports: [],
    });
    expect(failedStoryChecks(health)).toEqual([
      {checks: ["visual"], id: "Button / Sizes", platform: "android"},
    ]);
  });
});

describe("storyHealthJUnit", () => {
  it("writes one testcase per story check with failures for failed ones", () => {
    const health = buildStoryHealth({
      snapshotReports: [snapshotReport],
      webReports: [webReport],
    });
    const xml = storyHealthJUnit(health);
    expect(xml).toStartWith('<?xml version="1.0" encoding="UTF-8"?>');
    expect(xml).toContain('<testsuite name="demo story health (web)"');
    expect(xml).toContain('classname="Button / Sizes" name="web render"');
    expect(xml).toMatch(/classname="Card \/ Plain" name="web visual"[^>]*><failure/);
    expect(xml).toMatch(
      /classname="Chart \/ Live" name="web render"[^>]*><skipped message="animated"/
    );
    expect(xml).toContain('failures="2"');
  });

  it("writes an android testsuite from Android reports", () => {
    const xml = storyHealthJUnit(
      buildStoryHealth({androidReports: [androidReport], snapshotReports: [], webReports: []})
    );
    expect(xml).toContain('<testsuite name="demo story health (android)"');
    expect(xml).not.toContain("(web)");
    expect(xml).toMatch(/classname="Button \/ Sizes" name="android visual"[^>]*><failure/);
  });

  it("escapes XML special characters", () => {
    const xml = storyHealthJUnit({
      stories: {
        'Odd <"&"> / one': {
          web: {
            accessibility: "pass",
            failures: ["<bad> & 'worse'"],
            interaction: "pass",
            render: "fail",
            visual: "pass",
          },
        },
      },
      version: 1,
    });
    expect(xml).toContain("Odd &lt;&quot;&amp;&quot;&gt; / one");
    expect(xml).toContain("&lt;bad&gt; &amp; &apos;worse&apos;");
  });
});

describe("storyHealthMarkdown", () => {
  it("names failed story ids and excluded reasons", () => {
    const health = buildStoryHealth({
      snapshotReports: [snapshotReport],
      webReports: [webReport],
    });
    const markdown = storyHealthMarkdown(health);
    expect(markdown).toContain("1 failed");
    expect(markdown).toContain("- `Card / Plain` (web): render, visual");
    expect(markdown).toContain("- `Chart / Live` (web): animated");
  });

  it("names Android failures and Android exclusions with their platform", () => {
    const health = buildStoryHealth({
      androidReports: [androidReport],
      snapshotReports: [],
      webReports: [],
    });
    const markdown = storyHealthMarkdown(health);
    expect(markdown).toContain("- `Button / Sizes` (android): visual");
    expect(markdown).toContain("- `HtmlFrame / Invoice` (android): iframe is web only");
    expect(markdown).toContain("3 stories, 1 failed, 1 excluded");
  });

  it("says when every story passed", () => {
    const health = buildStoryHealth({
      snapshotReports: [{results: [{id: "A / one", status: "match"}], skipped: []}],
      webReports: [{results: [{...webReport.results[0], id: "A / one"}], skipped: []}],
    });
    expect(storyHealthMarkdown(health)).toContain("No failed stories.");
  });
});
