import {describe, expect, it} from "bun:test";

import {
  classifyViolations,
  describeStep,
  formatViolation,
  missingStepsError,
  parseShard,
  parseWebCheckArgs,
  reportFileName,
  runPool,
  selectStories,
  shardStories,
  stepToAction,
  storyCheckStatuses,
  storyUrl,
  summarizeStoryResults,
  type WebStoryManifestEntry,
  withTimeout,
} from "./webStoryChecks";

const entry = (
  component: string,
  story: string,
  extra: Partial<WebStoryManifestEntry> = {}
): WebStoryManifestEntry => ({
  component,
  id: `${component} / ${story}`,
  interactions: [],
  stability: "stable",
  story,
  ...extra,
});

describe("parseWebCheckArgs", () => {
  it("reads --only and --base-url", () => {
    expect(parseWebCheckArgs(["--only=Button", "--base-url=http://localhost:9000/"])).toEqual({
      baseUrl: "http://localhost:9000",
      concurrency: 4,
      only: "Button",
      shard: undefined,
    });
  });

  it("defaults to every component on port 8085, unsharded, four pages at a time", () => {
    expect(parseWebCheckArgs([])).toEqual({
      baseUrl: "http://127.0.0.1:8085",
      concurrency: 4,
      only: undefined,
      shard: undefined,
    });
  });

  it("reads --shard and --concurrency", () => {
    const args = parseWebCheckArgs(["--shard=2/3", "--concurrency=6"]);
    expect(args.shard).toEqual({index: 2, total: 3});
    expect(args.concurrency).toBe(6);
  });

  it("rejects a zero or non-numeric --concurrency", () => {
    expect(() => parseWebCheckArgs(["--concurrency=0"])).toThrow(/--concurrency/);
    expect(() => parseWebCheckArgs(["--concurrency=lots"])).toThrow(/--concurrency/);
  });

  it("rejects an unknown flag", () => {
    expect(() => parseWebCheckArgs(["--onyl=Button"])).toThrow(/Unknown argument/);
  });

  it("rejects an empty --only", () => {
    expect(() => parseWebCheckArgs(["--only="])).toThrow(/--only/);
  });
});

describe("selectStories", () => {
  const manifest = [
    entry("Button", "Variants"),
    entry("Button", "Flaky", {excludeReason: "animates forever", stability: "exclude"}),
    entry("Badge", "Basic"),
  ];

  it("runs stable stories and reports excluded ones with their reason", () => {
    const selection = selectStories({manifest, only: "button"});
    expect(selection.toRun.map((story) => story.id)).toEqual(["Button / Variants"]);
    expect(selection.skipped).toEqual([{id: "Button / Flaky", reason: "animates forever"}]);
  });

  it("selects every component without --only", () => {
    expect(selectStories({manifest}).toRun.map((story) => story.id)).toEqual([
      "Button / Variants",
      "Badge / Basic",
    ]);
  });

  it("applies --only before the shard, so a component spreads over every shard", () => {
    const many = ["A", "B", "C", "D"].map((story) => entry("Button", story));
    const ids = [1, 2].map((index) =>
      selectStories({
        manifest: [...many, entry("Badge", "Basic")],
        only: "Button",
        shard: {index, total: 2},
      }).toRun.map((story) => story.id)
    );
    expect(ids).toEqual([
      ["Button / A", "Button / C"],
      ["Button / B", "Button / D"],
    ]);
  });

  it("fails when --only matches no component", () => {
    expect(() => selectStories({manifest, only: "Buton"})).toThrow(/No registered component/);
  });
});

describe("parseShard", () => {
  it("reads a 1-based index and a total", () => {
    expect(parseShard("1/4")).toEqual({index: 1, total: 4});
    expect(parseShard("4/4")).toEqual({index: 4, total: 4});
  });

  it("rejects malformed and out-of-range shards", () => {
    for (const value of ["0/4", "5/4", "1/0", "a/b", "2", "1/2/3", "-1/2"]) {
      expect(() => parseShard(value)).toThrow(/--shard/);
    }
  });
});

describe("shardStories", () => {
  const ids = ["C / 1", "A / 2", "B / 1", "A / 1", "D / 1"];
  const entries = ids.map((id) => {
    const [component, story] = id.split(" / ");
    return entry(component, story);
  });

  it("returns every story when there is no shard", () => {
    expect(shardStories({entries}).map((item) => item.id)).toEqual(ids);
  });

  it("splits by sorted story id so every story lands in exactly one shard", () => {
    const shards = [1, 2].map((index) =>
      shardStories({entries, shard: {index, total: 2}}).map((item) => item.id)
    );
    expect(shards).toEqual([
      ["A / 1", "B / 1", "D / 1"],
      ["A / 2", "C / 1"],
    ]);
  });

  it("does not depend on manifest order", () => {
    const reversed = [...entries].reverse();
    expect(
      shardStories({entries: reversed, shard: {index: 2, total: 2}}).map((item) => item.id)
    ).toEqual(["A / 2", "C / 1"]);
  });

  it("keeps shard sizes within one of each other", () => {
    const many = Array.from({length: 23}, (_, index) => entry("Comp", `Story${index}`));
    const sizes = [1, 2, 3, 4].map(
      (index) => shardStories({entries: many, shard: {index, total: 4}}).length
    );
    expect(sizes.reduce((sum, size) => sum + size, 0)).toBe(23);
    expect(Math.max(...sizes) - Math.min(...sizes)).toBeLessThanOrEqual(1);
  });
});

describe("missingStepsError", () => {
  it("fails a stable story that declares no interaction steps", () => {
    expect(missingStepsError(entry("Badge", "Basic"))).toMatch(/no interaction steps/);
  });

  it("passes a story with steps", () => {
    expect(
      missingStepsError(
        entry("Badge", "Basic", {interactions: [{action: "expectText", value: "New"}]})
      )
    ).toBeUndefined();
  });
});

describe("storyUrl", () => {
  it("opens the story in the isolated dev route", () => {
    expect(
      storyUrl({baseUrl: "http://127.0.0.1:8085", entry: entry("Table icon button", "A b")})
    ).toBe("http://127.0.0.1:8085/dev/Table%20icon%20button?story=A%20b");
  });
});

describe("stepToAction", () => {
  it("presses by testID", () => {
    expect(stepToAction({action: "press", targetTestID: "save"})).toEqual({
      kind: "press",
      target: {testID: "save"},
    });
  });

  it("presses by role and name", () => {
    expect(stepToAction({action: "press", name: "Save", role: "button"})).toEqual({
      kind: "press",
      target: {name: "Save", role: "button"},
    });
  });

  it("types a value into a testID", () => {
    expect(stepToAction({action: "type", targetTestID: "email", value: "a@b.co"})).toEqual({
      kind: "type",
      target: {testID: "email"},
      value: "a@b.co",
    });
  });

  it("expects text, optionally inside a testID", () => {
    expect(stepToAction({action: "expectText", value: "Saved"})).toEqual({
      kind: "expectText",
      value: "Saved",
    });
    expect(stepToAction({action: "expectText", targetTestID: "toast", value: "Saved"})).toEqual({
      kind: "expectText",
      target: {testID: "toast"},
      value: "Saved",
    });
  });

  it("expects a role with an accessible name", () => {
    expect(stepToAction({action: "expectRole", name: "Save", role: "button"})).toEqual({
      kind: "expectRole",
      name: "Save",
      role: "button",
    });
  });

  it("expects a role on a testID", () => {
    expect(stepToAction({action: "expectRole", role: "button", targetTestID: "save"})).toEqual({
      kind: "expectRole",
      role: "button",
      testID: "save",
    });
  });

  it("expects a testID to be visible, for elements with no role or text", () => {
    expect(stepToAction({action: "expectVisible", targetTestID: "icon-heart"})).toEqual({
      kind: "expectVisible",
      testID: "icon-heart",
    });
    expect(() => stepToAction({action: "expectVisible"})).toThrow(
      /expectVisible needs targetTestID/
    );
  });

  it("rejects steps missing what they need", () => {
    expect(() => stepToAction({action: "press"})).toThrow(/press needs targetTestID or role/);
    expect(() => stepToAction({action: "type", targetTestID: "email"})).toThrow(/type needs value/);
    expect(() => stepToAction({action: "type", value: "x"})).toThrow(/type needs targetTestID/);
    expect(() => stepToAction({action: "expectText"})).toThrow(/expectText needs value/);
    expect(() => stepToAction({action: "expectRole", name: "Save"})).toThrow(
      /expectRole needs role/
    );
  });
});

describe("classifyViolations", () => {
  const violation = (
    id: string,
    impact: string | null
  ): {help: string; id: string; impact: string | null; nodes: {target: string[]}[]} => ({
    help: `${id} help`,
    id,
    impact,
    nodes: [{target: [`#${id}`]}],
  });

  it("fails serious and critical violations and warns on moderate ones", () => {
    const result = classifyViolations([
      violation("button-name", "critical"),
      violation("color-contrast", "serious"),
      violation("heading-order", "moderate"),
      violation("region", "minor"),
    ]);
    expect(result.failures.map((item) => item.id)).toEqual(["button-name", "color-contrast"]);
    expect(result.warnings.map((item) => item.id)).toEqual(["heading-order"]);
  });

  it("warns on a violation with no impact rather than dropping it", () => {
    const result = classifyViolations([violation("mystery", null)]);
    expect(result.failures).toEqual([]);
    expect(result.warnings.map((item) => item.id)).toEqual(["mystery"]);
  });

  it("keeps the failing node targets for the report", () => {
    const [failure] = classifyViolations([violation("button-name", "serious")]).failures;
    expect(failure).toEqual({
      help: "button-name help",
      id: "button-name",
      impact: "serious",
      targets: ["#button-name"],
    });
  });
});

describe("summarizeStoryResults", () => {
  it("exits 1 when any story failed and lists the failed ids", () => {
    const summary = summarizeStoryResults({
      results: [
        {errors: [], id: "Button / Variants", warnings: []},
        {errors: ["axe serious button-name"], id: "Button / States", warnings: []},
      ],
      skipped: [{id: "Button / Flaky", reason: "animates forever"}],
    });
    expect(summary.exitCode).toBe(1);
    expect(summary.failedIds).toEqual(["Button / States"]);
    expect(summary.lines.join("\n")).toContain("SKIP Button / Flaky: animates forever");
    expect(summary.lines.join("\n")).toContain("FAIL Button / States");
  });

  it("exits 0 when only warnings remain", () => {
    const summary = summarizeStoryResults({
      results: [{errors: [], id: "Button / Variants", warnings: ["axe moderate heading-order"]}],
      skipped: [],
    });
    expect(summary.exitCode).toBe(0);
    expect(summary.lines.join("\n")).toContain(
      "WARN Button / Variants: axe moderate heading-order"
    );
  });

  it("fails when nothing ran", () => {
    expect(summarizeStoryResults({results: [], skipped: []}).exitCode).toBe(1);
  });
});

describe("describeStep", () => {
  it("names every field a failing step used", () => {
    expect(describeStep({action: "type", targetTestID: "email", value: "a@b.co"})).toBe(
      'type testID=email value="a@b.co"'
    );
    expect(describeStep({action: "expectRole", name: "Save", role: "button"})).toBe(
      'expectRole role=button name="Save"'
    );
  });
});

describe("formatViolation", () => {
  it("prints impact, rule, help, and targets", () => {
    expect(
      formatViolation({
        help: "Buttons need names",
        id: "button-name",
        impact: null,
        targets: ["#a", "#b"],
      })
    ).toBe("axe unknown button-name: Buttons need names (#a, #b)");
  });
});

describe("runPool", () => {
  it("keeps input order and never exceeds the concurrency", async () => {
    let inFlight = 0;
    let peak = 0;
    const results = await runPool({
      concurrency: 3,
      items: [30, 5, 20, 1, 10, 2, 8],
      work: async (delay) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await Bun.sleep(delay);
        inFlight -= 1;
        return delay * 2;
      },
    });
    expect(results).toEqual([60, 10, 40, 2, 20, 4, 16]);
    expect(peak).toBe(3);
  });

  it("sets up and tears down one lane per worker, no more than there are items", async () => {
    const events: string[] = [];
    await runPool({
      concurrency: 4,
      items: ["a", "b"],
      setupLane: async (lane) => {
        events.push(`up ${lane}`);
        return async () => {
          events.push(`down ${lane}`);
        };
      },
      work: async (item, lane) => `${item}${lane}`,
    });
    expect(events.sort()).toEqual(["down 0", "down 1", "up 0", "up 1"]);
  });
});

describe("withTimeout", () => {
  it("returns the result when the work finishes in time", async () => {
    expect(await withTimeout({label: "story", ms: 200, work: Promise.resolve(3)})).toBe(3);
  });

  it("rejects a hung story and runs the cleanup", async () => {
    let cleaned = false;
    const hung = new Promise<number>(() => {});
    await expect(
      withTimeout({
        label: "Badge / Basic",
        ms: 20,
        onTimeout: async () => {
          cleaned = true;
        },
        work: hung,
      })
    ).rejects.toThrow("Badge / Basic timed out after 20ms");
    expect(cleaned).toBe(true);
  });

  it("passes other errors through without cleanup", async () => {
    let cleaned = false;
    await expect(
      withTimeout({
        label: "story",
        ms: 200,
        onTimeout: async () => {
          cleaned = true;
        },
        work: Promise.reject(new Error("boom")),
      })
    ).rejects.toThrow("boom");
    expect(cleaned).toBe(false);
  });
});

describe("storyCheckStatuses", () => {
  const base = {
    axeDone: false,
    axeFailed: false,
    missingSteps: false,
    pageErrorCount: 0,
    rendered: false,
    stepFailed: false,
    stepsDone: false,
    stepsStarted: false,
  };

  it("passes every check for a story that rendered, had no serious axe findings, and ran its steps", () => {
    expect(
      storyCheckStatuses({
        ...base,
        axeDone: true,
        rendered: true,
        stepsDone: true,
        stepsStarted: true,
      })
    ).toEqual({accessibility: "pass", interaction: "pass", render: "pass"});
  });

  it("fails render and leaves the rest not-run when the story root never appeared", () => {
    expect(storyCheckStatuses(base)).toEqual({
      accessibility: "not-run",
      interaction: "not-run",
      render: "fail",
    });
  });

  it("fails render on a page error even when the root appeared", () => {
    expect(
      storyCheckStatuses({
        ...base,
        axeDone: true,
        pageErrorCount: 1,
        rendered: true,
        stepsDone: true,
        stepsStarted: true,
      }).render
    ).toBe("fail");
  });

  it("fails accessibility on serious findings and interaction on a failed or unfinished step", () => {
    expect(
      storyCheckStatuses({
        ...base,
        axeDone: true,
        axeFailed: true,
        rendered: true,
        stepFailed: true,
        stepsStarted: true,
      })
    ).toEqual({accessibility: "fail", interaction: "fail", render: "pass"});
    expect(
      storyCheckStatuses({...base, axeDone: true, rendered: true, stepsStarted: true}).interaction
    ).toBe("fail");
  });

  it("fails interaction and runs nothing else for a stable story with no steps", () => {
    expect(storyCheckStatuses({...base, missingSteps: true})).toEqual({
      accessibility: "not-run",
      interaction: "fail",
      render: "not-run",
    });
  });
});

describe("reportFileName", () => {
  it("names a shard's report after its shard so CI shards never collide", () => {
    expect(reportFileName(undefined)).toBe("report.json");
    expect(reportFileName({index: 2, total: 6})).toBe("report-2-of-6.json");
  });
});
