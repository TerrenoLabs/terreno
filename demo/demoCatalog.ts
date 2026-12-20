/**
 * Public demo catalog: the machine-readable index of every registered demo component that
 * `@terreno/mcp` ships as `terreno_list_demo_stories` / `terreno_get_demo_story`.
 *
 * `DemoConfig` only loads under the bun test preload (it pulls in React Native), so the generator
 * and the drift check both live in `demoCatalog.test.ts`: `bun run demo:catalog` runs that test
 * with `DEMO_CATALOG_WRITE=1` to rewrite `demo-catalog.json`, and the plain test run fails when
 * the committed JSON no longer matches `DemoConfig`. See demo/README.md.
 */
import {relatedDemoHref} from "./catalogContract";
import {collectRegisteredStoryRenders} from "./collectRegisteredStoryRenders";
import type {DemoConfiguration} from "./demoConfig";

const DEMO_CATALOG_SCHEMA_VERSION = 1;

interface DemoCatalogStory {
  excludeReason?: string;
  id: string;
  name: string;
  showInDemo: boolean;
  stability: "stable" | "exclude";
}

interface DemoCatalogComponent {
  categories: string[];
  description: string;
  hidden: boolean;
  name: string;
  route: string;
  stories: DemoCatalogStory[];
  usageExample: string;
}

export interface DemoCatalog {
  components: DemoCatalogComponent[];
  schemaVersion: number;
  versionsUrl: string;
}

const DEMO_STORY_NAME = "demo";

const storyEntry = (config: DemoConfiguration, id: string): DemoCatalogStory => {
  const name = id.slice(`${config.name} / `.length);
  if (name === DEMO_STORY_NAME && !config.stories[name]) {
    return {id, name, showInDemo: true, stability: "stable"};
  }
  const story = config.stories[name];
  const entry: DemoCatalogStory = {
    id,
    name,
    showInDemo: story?.showInDemo !== false,
    stability: story?.stability ?? "stable",
  };
  if (story?.excludeReason) {
    entry.excludeReason = story.excludeReason;
  }
  return entry;
};

/** Builds the catalog from registered demo configs; hidden configs stay in with `hidden: true`. */
export const buildDemoCatalog = ({
  configs,
  versionsUrl,
}: {
  configs: DemoConfiguration[];
  versionsUrl: string;
}): DemoCatalog => {
  const components = [...configs]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((config): DemoCatalogComponent => {
      const ids = collectRegisteredStoryRenders([config]).map((entry) => entry.id);
      return {
        categories: Array.isArray(config.category) ? [...config.category] : [config.category],
        description: config.shortDescription ?? config.description,
        hidden: config.hidden === true,
        name: config.name,
        route: relatedDemoHref(config.name),
        stories: ids.map((id) => storyEntry(config, id)),
        usageExample: config.usageExample ?? "",
      };
    });
  return {components, schemaVersion: DEMO_CATALOG_SCHEMA_VERSION, versionsUrl};
};

/** Names that differ between the committed catalog and a fresh build, for a readable drift error. */
export const demoCatalogDrift = ({
  committed,
  fresh,
}: {
  committed: DemoCatalog;
  fresh: DemoCatalog;
}): string[] => {
  const issues: string[] = [];
  if (committed.versionsUrl !== fresh.versionsUrl) {
    issues.push(`versionsUrl is ${committed.versionsUrl}, expected ${fresh.versionsUrl}`);
  }
  if (committed.schemaVersion !== fresh.schemaVersion) {
    issues.push(`schemaVersion is ${committed.schemaVersion}, expected ${fresh.schemaVersion}`);
  }
  const committedByName = new Map(committed.components.map((entry) => [entry.name, entry]));
  const freshNames = new Set(fresh.components.map((entry) => entry.name));
  for (const entry of fresh.components) {
    const existing = committedByName.get(entry.name);
    if (!existing) {
      issues.push(`${entry.name} is missing from demo-catalog.json`);
      continue;
    }
    if (JSON.stringify(existing) !== JSON.stringify(entry)) {
      issues.push(`${entry.name} is stale in demo-catalog.json`);
    }
  }
  for (const entry of committed.components) {
    if (!freshNames.has(entry.name)) {
      issues.push(`${entry.name} is in demo-catalog.json but no longer registered`);
    }
  }
  if (issues.length === 0 && JSON.stringify(committed) !== JSON.stringify(fresh)) {
    issues.push("component order differs from DemoConfig");
  }
  return issues;
};
