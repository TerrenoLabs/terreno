import type {DemoInteractionStep} from "./catalogContract";

/** The global the dev routes set on web; `scripts/demo/runWebStoryChecks.ts` reads the same key. */
const STORY_MANIFEST_GLOBAL = "__TERRENO_DEMO_STORY_MANIFEST__";

interface StoryManifestEntry {
  androidExcludeReason?: string;
  component: string;
  excludeReason?: string;
  id: string;
  interactions: DemoInteractionStep[];
  stability: "stable" | "exclude";
  story: string;
}

interface ManifestSourceConfig {
  name: string;
  stories: Record<
    string,
    {
      androidExcludeReason?: string;
      excludeReason?: string;
      interactions?: DemoInteractionStep[];
      stability?: "stable" | "exclude";
    }
  >;
}

/** One serializable row per registered story. A story with no stability is stable. */
const buildStoryManifest = (configs: ManifestSourceConfig[]): StoryManifestEntry[] => {
  const manifest: StoryManifestEntry[] = [];
  for (const config of configs) {
    for (const [storyName, story] of Object.entries(config.stories)) {
      const entry: StoryManifestEntry = {
        component: config.name,
        id: `${config.name} / ${storyName}`,
        interactions: story.interactions ?? [],
        stability: story.stability ?? "stable",
        story: storyName,
      };
      if (story.excludeReason !== undefined) {
        entry.excludeReason = story.excludeReason;
      }
      if (story.androidExcludeReason !== undefined) {
        entry.androidExcludeReason = story.androidExcludeReason;
      }
      manifest.push(entry);
    }
  }
  return manifest;
};

export const exposeStoryManifest = ({
  configs,
  target = globalThis as unknown as Record<string, unknown>,
}: {
  configs: ManifestSourceConfig[];
  target?: Record<string, unknown>;
}): void => {
  target[STORY_MANIFEST_GLOBAL] = buildStoryManifest(configs);
};
