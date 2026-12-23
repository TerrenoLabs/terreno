import {describe, expect, it} from "bun:test";

import {
  healthForStory,
  type PlatformStoryHealth,
  parseStoryHealth,
  storyHealthSlug,
} from "./storyHealth";

describe("parseStoryHealth", () => {
  it("returns undefined for a missing or malformed file", () => {
    expect(parseStoryHealth(undefined)).toBeUndefined();
    expect(parseStoryHealth(null)).toBeUndefined();
    expect(parseStoryHealth("nope")).toBeUndefined();
    expect(parseStoryHealth({stories: []})).toBeUndefined();
  });

  it("keeps known statuses and turns unknown ones into not-run", () => {
    const health = parseStoryHealth({
      stories: {
        "Button / Sizes": {
          web: {
            accessibility: "pass",
            axeWarnings: 2,
            interaction: "fail",
            render: "pass",
            visual: "broken",
          },
        },
      },
      version: 1,
    });
    expect(health?.stories["Button / Sizes"]?.web).toEqual({
      accessibility: "pass",
      axeWarnings: 2,
      interaction: "fail",
      render: "pass",
      visual: "not-run",
    });
  });

  it("keeps an excluded reason", () => {
    const health = parseStoryHealth({
      stories: {"Chart / Live": {web: {excludedReason: "animated"}}},
      version: 1,
    });
    expect(health?.stories["Chart / Live"]?.web?.excludedReason).toBe("animated");
    expect(health?.stories["Chart / Live"]?.web?.render).toBe("not-run");
  });

  it("keeps the commit and failure reasons and skips malformed stories", () => {
    const health = parseStoryHealth({
      commit: "abc123",
      stories: {
        "Button / Sizes": {web: {failures: ["visual: 3 pixels differ", 4], visual: "fail"}},
        "Card / Plain": "nope",
      },
      version: 1,
    });
    expect(health?.commit).toBe("abc123");
    expect(health?.stories["Button / Sizes"]?.web?.failures).toEqual(["visual: 3 pixels differ"]);
    expect(health?.stories["Card / Plain"]).toBeUndefined();
  });
});

describe("healthForStory", () => {
  it("is not-run for every check when the file or story is missing", () => {
    const notRun: PlatformStoryHealth = {
      accessibility: "not-run",
      interaction: "not-run",
      render: "not-run",
      visual: "not-run",
    };
    expect(healthForStory({health: undefined, id: "Button / Sizes", platform: "web"})).toEqual(
      notRun
    );
    expect(
      healthForStory({health: {stories: {}, version: 1}, id: "Button / Sizes", platform: "android"})
    ).toEqual(notRun);
  });
});

describe("storyHealthSlug", () => {
  it("matches the golden file slug", () => {
    expect(storyHealthSlug("IconPosition")).toBe("icon-position");
    expect(storyHealthSlug("Boolean Field without label")).toBe("boolean-field-without-label");
  });
});
