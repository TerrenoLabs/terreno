import {describe, it} from "bun:test";
import {assert} from "chai";

import {ButtonConfiguration} from "./story-config/Button.config";
import {exposeStoryManifest} from "./storyManifest";

// scripts/demo/runWebStoryChecks.ts reads this exact key from the browser.
const STORY_MANIFEST_GLOBAL = "__TERRENO_DEMO_STORY_MANIFEST__";

interface ManifestRow {
  androidExcludeReason?: string;
  component: string;
  excludeReason?: string;
  id: string;
  interactions: unknown[];
  stability: string;
  story: string;
}

const buildStoryManifest = (
  configs: Parameters<typeof exposeStoryManifest>[0]["configs"]
): ManifestRow[] => {
  const target: Record<string, unknown> = {};
  exposeStoryManifest({configs, target});
  return target[STORY_MANIFEST_GLOBAL] as ManifestRow[];
};

describe("story manifest", () => {
  it("lists every story with its id, stability, and steps", () => {
    const manifest = buildStoryManifest([
      {
        name: "Badge",
        stories: {
          Basic: {interactions: [{action: "expectText", value: "New"}]},
          Flaky: {excludeReason: "animates forever", stability: "exclude"},
        },
      },
    ]);
    assert.deepEqual(manifest, [
      {
        component: "Badge",
        id: "Badge / Basic",
        interactions: [{action: "expectText", value: "New"}],
        stability: "stable",
        story: "Basic",
      },
      {
        component: "Badge",
        excludeReason: "animates forever",
        id: "Badge / Flaky",
        interactions: [],
        stability: "exclude",
        story: "Flaky",
      },
    ]);
  });

  it("carries an Android-only exclusion reason without changing the story's stability", () => {
    const [entry] = buildStoryManifest([
      {
        name: "HtmlFrame",
        stories: {
          Invoice: {
            androidExcludeReason: "the iframe renders on web only",
            interactions: [{action: "expectVisible", targetTestID: "html-frame-web"}],
          },
        },
      },
    ]);
    assert.strictEqual(entry?.stability, "stable");
    assert.strictEqual(entry?.androidExcludeReason, "the iframe renders on web only");
  });

  it("treats a story with no stability as stable", () => {
    const [entry] = buildStoryManifest([{name: "Box", stories: {Basic: {}}}]);
    assert.strictEqual(entry?.stability, "stable");
  });

  it("keeps stories hidden from demo mode, since the dev route renders them", () => {
    const ids = buildStoryManifest([ButtonConfiguration]).map((entry) => entry.id);
    assert.include(ids, "Button / Multiline");
  });

  it("carries Button's registered interaction steps", () => {
    const manifest = buildStoryManifest([ButtonConfiguration]);
    const withSteps = manifest.filter((entry) => entry.interactions.length > 0);
    assert.isAtLeast(withSteps.length, 1);
    for (const entry of manifest) {
      assert.deepEqual(
        entry.interactions,
        ButtonConfiguration.stories[entry.story]?.interactions ?? []
      );
    }
  });

  it("exposes the manifest on the given global target", () => {
    const target: Record<string, unknown> = {};
    exposeStoryManifest({configs: [{name: "Box", stories: {Basic: {}}}], target});
    const exposed = target[STORY_MANIFEST_GLOBAL] as {id: string}[];
    assert.deepEqual(
      exposed.map((entry) => entry.id),
      ["Box / Basic"]
    );
  });
});
