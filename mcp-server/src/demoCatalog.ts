import {existsSync, readFileSync} from "node:fs";
import {join} from "node:path";
import type {Tool} from "@modelcontextprotocol/server";

import {getDocsRoot} from "./docsRoot.js";

/**
 * Public demo catalog tools. The catalog is `demo/demo-catalog.json`, generated from the demo's
 * registered `DemoConfig` (`bun run demo:catalog`) and copied into the package's bundled docs by
 * `bun run sync-demo-catalog`, so the published server never reads the demo workspace.
 */

const CATALOG_FILE = "demo-catalog.json";
const NEAR_MATCH_LIMIT = 5;
const MAX_EDIT_DISTANCE = 3;

interface DemoCatalogStory {
  excludeReason?: string;
  id: string;
  name: string;
  showInDemo: boolean;
  stability: string;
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

interface DemoCatalog {
  components: DemoCatalogComponent[];
  schemaVersion: number;
  versionsUrl: string;
}

type ToolText = {content: Array<{type: "text"; text: string}>};

export const DEMO_CATALOG_TOOL_NAMES = ["terreno_list_demo_stories", "terreno_get_demo_story"];

export const demoCatalogTools: Tool[] = [
  {
    description:
      "List @terreno/ui components in the public demo catalog with their demo route, categories, and story count. Filter by `category` (Foundation, Component, Pattern, Form) and/or a free-text `query`. Follow up with terreno_get_demo_story for one component's usage snippet and story ids.",
    inputSchema: {
      properties: {
        category: {
          description: 'Optional category filter, case-insensitive, e.g. "Form" or "Pattern".',
          type: "string",
        },
        includeHidden: {
          description: "Include hidden diagnostics pages (default false).",
          type: "boolean",
        },
        query: {
          description:
            "Optional text matched against component names, descriptions, and story names.",
          type: "string",
        },
      },
      type: "object",
    },
    name: "terreno_list_demo_stories",
  },
  {
    description:
      "Return one demo component's copyable usageExample, demo route and URL, story ids (`<Component> / <story>`) with stability, and the production versions.json URL that lists every published demo major.",
    inputSchema: {
      properties: {
        name: {
          description: 'Component name as shown in the demo, e.g. "Button", "TextField".',
          type: "string",
        },
      },
      required: ["name"],
      type: "object",
    },
    name: "terreno_get_demo_story",
  },
];

const text = (value: string): ToolText => ({content: [{text: value, type: "text"}]});

const json = (value: unknown): ToolText => text(JSON.stringify(value, null, 2));

const normalize = (value: string): string =>
  value
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, "");

const loadDemoCatalog = (path = join(getDocsRoot(), CATALOG_FILE)): DemoCatalog | null => {
  if (!existsSync(path)) {
    return null;
  }
  return JSON.parse(readFileSync(path, "utf-8")) as DemoCatalog;
};

const editDistance = (a: string, b: string): number => {
  let previous = Array.from({length: b.length + 1}, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(
        (previous[j] ?? 0) + 1,
        (current[j - 1] ?? 0) + 1,
        (previous[j - 1] ?? 0) + cost
      );
    }
    previous = current;
  }
  return previous[b.length] ?? 0;
};

/** Catalog names close to `name`: substring matches first, then small edit distances. */
const nearDemoNames = (catalog: DemoCatalog, name: string): string[] => {
  const needle = normalize(name);
  if (!needle) {
    return [];
  }
  const scored = catalog.components
    .map((component) => {
      const candidate = normalize(component.name);
      const isSubstring = candidate.includes(needle) || needle.includes(candidate);
      return {
        distance: isSubstring ? 0 : editDistance(needle, candidate),
        name: component.name,
      };
    })
    .filter((entry) => entry.distance <= MAX_EDIT_DISTANCE)
    .sort((a, b) => a.distance - b.distance || a.name.localeCompare(b.name));
  return scored.slice(0, NEAR_MATCH_LIMIT).map((entry) => entry.name);
};

const matchesQuery = (component: DemoCatalogComponent, query: string): boolean => {
  const needle = query.trim().toLowerCase();
  if (!needle) {
    return true;
  }
  const haystack = [
    component.name,
    component.description,
    ...component.stories.map((story) => story.name),
  ]
    .join(" ")
    .toLowerCase();
  return haystack.includes(needle);
};

const demoUrl = (catalog: DemoCatalog, route: string): string => {
  return `${new URL(catalog.versionsUrl).origin}${route}`;
};

const listDemoStories = (catalog: DemoCatalog, args: Record<string, unknown>): ToolText => {
  const category = typeof args.category === "string" ? args.category.trim().toLowerCase() : "";
  const query = typeof args.query === "string" ? args.query : "";
  const includeHidden = args.includeHidden === true;
  const components = catalog.components
    .filter((component) => includeHidden || !component.hidden)
    .filter(
      (component) =>
        !category || component.categories.some((entry) => entry.toLowerCase() === category)
    )
    .filter((component) => matchesQuery(component, query))
    .map((component) => ({
      categories: component.categories,
      description: component.description,
      hidden: component.hidden,
      name: component.name,
      route: component.route,
      storyCount: component.stories.length,
    }));
  return json({components, count: components.length, versionsUrl: catalog.versionsUrl});
};

const getDemoStory = (catalog: DemoCatalog, args: Record<string, unknown>): ToolText => {
  const name = typeof args.name === "string" ? args.name : "";
  if (!name.trim()) {
    return text('Provide a component `name`, e.g. { "name": "Button" }.');
  }
  const component = catalog.components.find((entry) => normalize(entry.name) === normalize(name));
  if (!component) {
    const near = nearDemoNames(catalog, name);
    const hint = near.length
      ? `Did you mean: ${near.join(", ")}?`
      : "Call terreno_list_demo_stories to see every component.";
    return text(`Unknown demo component "${name}". ${hint}`);
  }
  return json({
    ...component,
    demoUrl: demoUrl(catalog, component.route),
    versionsUrl: catalog.versionsUrl,
  });
};

export const handleDemoCatalogToolCall = (
  name: string,
  args: Record<string, unknown>,
  catalog: DemoCatalog | null = loadDemoCatalog()
): ToolText => {
  if (!catalog) {
    return text(
      "The demo catalog is unavailable (demo-catalog.json not found). Run `bun run sync-demo-catalog` in mcp-server before build."
    );
  }
  if (name === "terreno_list_demo_stories") {
    return listDemoStories(catalog, args);
  }
  return getDemoStory(catalog, args);
};
