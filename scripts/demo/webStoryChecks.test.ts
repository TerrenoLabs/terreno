import {describe, expect, it} from "bun:test";

import {
  classifyViolations,
  describeStep,
  formatViolation,
  parseWebCheckArgs,
  selectStories,
  stepToAction,
  storyUrl,
  summarizeStoryResults,
  type WebStoryManifestEntry,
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
      only: "Button",
    });
  });

  it("defaults to every component on port 8085", () => {
    expect(parseWebCheckArgs([])).toEqual({baseUrl: "http://127.0.0.1:8085", only: undefined});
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

  it("fails when --only matches no component", () => {
    expect(() => selectStories({manifest, only: "Buton"})).toThrow(/No registered component/);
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
