import {describe, expect, it} from "bun:test";

import {
  ANDROID_REPORT_SCHEMA_VERSION,
  type AndroidStoryOutcome,
  buildAndroidReport,
  checkStatus,
  checkStoriesSafely,
  failedStoryOutcome,
  findScreenshot,
  planGoldenSeed,
  renderStatus,
} from "./androidReport.ts";

describe("check status", () => {
  it("is not-run when the check did not run, else pass or fail by its errors", () => {
    expect(checkStatus({errors: [], ran: false})).toBe("not-run");
    expect(checkStatus({errors: ["boom"], ran: false})).toBe("not-run");
    expect(checkStatus({errors: [], ran: true})).toBe("pass");
    expect(checkStatus({errors: ["boom"], ran: true})).toBe("fail");
  });
});

describe("render status", () => {
  it("passes once the story root showed: the flow passed or its screenshot exists", () => {
    expect(renderStatus({flowPassed: true, screenshotFound: true})).toBe("pass");
    expect(renderStatus({flowPassed: false, screenshotFound: true})).toBe("pass");
    expect(renderStatus({flowPassed: true, screenshotFound: false})).toBe("pass");
  });

  it("fails when the flow failed before its story root screenshot", () => {
    expect(renderStatus({flowPassed: false, screenshotFound: false})).toBe("fail");
  });
});

describe("failed story outcome", () => {
  it("records a runner error (Maestro could not start) as a failed story instead of throwing", () => {
    const outcome = failedStoryOutcome({
      error: new Error("maestro failed to start: spawn maestro ENOENT"),
      id: "Button / Sizes",
    });
    expect(outcome).toEqual({
      accessibility: "not-run",
      errors: ["runner error: maestro failed to start: spawn maestro ENOENT"],
      id: "Button / Sizes",
      interaction: "fail",
      render: "not-run",
      visual: "not-run",
      warnings: [],
    });
    const report = buildAndroidReport({
      device: undefined,
      only: undefined,
      outcomes: [outcome],
      shard: undefined,
      skipped: [],
      update: false,
    });
    expect(report.failedIds).toEqual(["Button / Sizes"]);
  });

  it("accepts a thrown non-Error value", () => {
    expect(failedStoryOutcome({error: "boom", id: "A / one"}).errors).toEqual([
      "runner error: boom",
    ]);
  });
});

describe("checking every story", () => {
  const passed = (id: string): AndroidStoryOutcome => ({
    accessibility: "not-run",
    errors: [],
    id,
    interaction: "pass",
    render: "pass",
    visual: "pass",
    warnings: [],
  });

  it("records a story whose run throws as failed and keeps checking the rest", () => {
    const plans = [{id: "A / one"}, {id: "B / two"}, {id: "C / three"}];
    const checked: string[] = [];
    const reported: number[] = [];
    const outcomes = checkStoriesSafely({
      check: (plan) => {
        checked.push(plan.id);
        if (plan.id === "B / two") {
          throw new Error("maestro failed to start: spawn maestro ENOENT");
        }
        return passed(plan.id);
      },
      onOutcome: ({index}) => {
        reported.push(index);
      },
      plans,
    });
    expect(checked).toEqual(["A / one", "B / two", "C / three"]);
    expect(reported).toEqual([0, 1, 2]);
    expect(outcomes[0]).toEqual(passed("A / one"));
    expect(outcomes[1]).toEqual(
      failedStoryOutcome({
        error: new Error("maestro failed to start: spawn maestro ENOENT"),
        id: "B / two",
      })
    );
    expect(outcomes[2]).toEqual(passed("C / three"));
  });
});

describe("screenshot locator", () => {
  const golden = "Button/loading.png";

  it("finds the Maestro 2.11 layout: <session>/<flow name>/takeScreenshot/<path>.png", () => {
    const files = [
      "maestro.log",
      "2026-12-01_101500/Button _ Loading/screenshots/step-005-takeScreenshot.png",
      "2026-12-01_101500/Button _ Loading/takeScreenshot/Button/loading.png",
      "2026-12-01_101500/Button _ Loading/commands.json",
    ];
    expect(findScreenshot({files, golden})).toBe(
      "2026-12-01_101500/Button _ Loading/takeScreenshot/Button/loading.png"
    );
  });

  it("finds it with --flatten-debug-output (no session folder)", () => {
    expect(
      findScreenshot({files: ["Button _ Loading/takeScreenshot/Button/loading.png"], golden})
    ).toBe("Button _ Loading/takeScreenshot/Button/loading.png");
  });

  it("finds it when a name collision suffixes the flow folder", () => {
    expect(
      findScreenshot({
        files: ["run/Button _ Loading-2/takeScreenshot/Button/loading.png"],
        golden,
      })
    ).toBe("run/Button _ Loading-2/takeScreenshot/Button/loading.png");
  });

  it("falls back to the working-directory path Maestro uses without an artifacts bundle", () => {
    expect(findScreenshot({files: ["maestro.log", "Button/loading.png"], golden})).toBe(
      "Button/loading.png"
    );
  });

  it("prefers the takeScreenshot folder over another file with the same name", () => {
    expect(
      findScreenshot({
        files: ["copy/Button/loading.png", "run/flow/takeScreenshot/Button/loading.png"],
        golden,
      })
    ).toBe("run/flow/takeScreenshot/Button/loading.png");
  });

  it("matches Windows separators", () => {
    expect(
      findScreenshot({files: ["run\\flow\\takeScreenshot\\Button\\loading.png"], golden})
    ).toBe("run\\flow\\takeScreenshot\\Button\\loading.png");
  });

  it("does not match another story whose slug ends the same way", () => {
    expect(
      findScreenshot({files: ["run/flow/takeScreenshot/Button/not-loading.png"], golden})
    ).toBeUndefined();
    expect(
      findScreenshot({files: ["run/flow/takeScreenshot/IconButton/loading.png"], golden})
    ).toBeUndefined();
  });

  it("returns undefined when the flow wrote no screenshot", () => {
    expect(findScreenshot({files: ["maestro.log"], golden})).toBeUndefined();
  });
});

describe("android report", () => {
  it("records each story's render, interaction, accessibility, and visual status by story id", () => {
    const report = buildAndroidReport({
      device: "emulator-5554",
      only: undefined,
      outcomes: [
        {
          accessibility: "pass",
          errors: [],
          id: "Button / Variants",
          interaction: "pass",
          render: "pass",
          visual: "pass",
          warnings: [],
        },
        {
          accessibility: "not-run",
          errors: ["golden demo/rendered-snapshots/android/Button/sizes.png is missing"],
          id: "Button / Sizes",
          interaction: "pass",
          render: "pass",
          visual: "fail",
          warnings: ["role warning"],
        },
      ],
      shard: {index: 1, total: 4},
      skipped: [
        {id: "HtmlFrame / Invoice", platform: "android", reason: "iframe is web only"},
        {id: "Badge / Badges", reason: "axe contrast"},
      ],
      update: false,
    });
    expect(report.platform).toBe("android");
    expect(report.schemaVersion).toBe(ANDROID_REPORT_SCHEMA_VERSION);
    expect(report.shard).toEqual({index: 1, total: 4});
    expect(report.failedIds).toEqual(["Button / Sizes"]);
    expect(report.stories["Button / Variants"]).toEqual({
      accessibility: "pass",
      errors: [],
      interaction: "pass",
      render: "pass",
      visual: "pass",
      warnings: [],
    });
    expect(report.stories["Button / Sizes"]?.visual).toBe("fail");
    expect(report.stories["Button / Sizes"]?.accessibility).toBe("not-run");
    expect(report.stories["HtmlFrame / Invoice"]).toEqual({
      accessibility: "not-run",
      excludePlatform: "android",
      excludeReason: "iframe is web only",
      interaction: "not-run",
      render: "not-run",
      visual: "not-run",
    });
    expect(report.stories["Badge / Badges"]).toEqual({
      accessibility: "not-run",
      excludePlatform: "all",
      excludeReason: "axe contrast",
      interaction: "not-run",
      render: "not-run",
      visual: "not-run",
    });
    expect(report.summary).toEqual({failed: 1, passed: 1, skipped: 2});
  });

  it("never lists an excluded story as failed", () => {
    const report = buildAndroidReport({
      device: undefined,
      only: "HtmlFrame",
      outcomes: [],
      shard: undefined,
      skipped: [{id: "HtmlFrame / Invoice", platform: "android", reason: "web only"}],
      update: false,
    });
    expect(report.failedIds).toEqual([]);
    expect(report.shard).toBeNull();
  });
});

describe("golden seeding from a CI artifact folder", () => {
  const goldens = ["Button/loading.png", "Button/sizes.png", "Date & Time field/default.png"];

  it("copies actual/ PNGs that match a generated story's golden", () => {
    const plan = planGoldenSeed({
      files: [
        "actual/Button/loading.png",
        "actual/Date & Time field/default.png",
        "diff/Button/sizes.png",
        "maestro/Button/loading/run/Button _ Loading/takeScreenshot/Button/loading.png",
        "report.json",
      ],
      goldens,
    });
    expect(plan.copies).toEqual([
      {from: "actual/Button/loading.png", to: "Button/loading.png"},
      {from: "actual/Date & Time field/default.png", to: "Date & Time field/default.png"},
    ]);
    expect(plan.unknown).toEqual([]);
  });

  it("merges a folder holding several shards' artifacts and copies each golden once", () => {
    const plan = planGoldenSeed({
      files: [
        "1/demo-android-checks/actual/Button/sizes.png",
        "0/demo-android-checks/actual/Button/loading.png",
        "3/demo-android-checks/actual/Button/loading.png",
      ],
      goldens,
    });
    expect(plan.copies).toEqual([
      {from: "0/demo-android-checks/actual/Button/loading.png", to: "Button/loading.png"},
      {from: "1/demo-android-checks/actual/Button/sizes.png", to: "Button/sizes.png"},
    ]);
  });

  it("accepts the actual/ folder itself and Windows separators", () => {
    expect(
      planGoldenSeed({files: ["Button\\loading.png"], goldens, root: "actual"}).copies
    ).toEqual([{from: "Button\\loading.png", to: "Button/loading.png"}]);
  });

  it("reports actual PNGs that match no generated story instead of copying them", () => {
    const plan = planGoldenSeed({files: ["actual/Button/removed.png"], goldens});
    expect(plan.copies).toEqual([]);
    expect(plan.unknown).toEqual(["actual/Button/removed.png"]);
  });
});
