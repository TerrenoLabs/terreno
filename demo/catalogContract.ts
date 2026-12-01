export interface DemoControlDefault {
  defaultValue?: unknown;
  type?: string;
}

export interface DemoInteractionStep {
  action: "press" | "type" | "expectText" | "expectRole" | "expectVisible";
  name?: string;
  role?: string;
  targetTestID?: string;
  value?: string;
}

const normalizeName = (name: string): string => name.trim().toLowerCase().replace(/\s+/g, " ");

export const controlDefault = (control: DemoControlDefault): unknown => {
  if (control.defaultValue !== undefined) {
    return control.defaultValue;
  }
  if (control.type === "boolean") {
    return false;
  }
  if (control.type === "number") {
    return 0;
  }
  return "";
};

const unresolvedRelated = (related: string[], names: string[]): string[] => {
  const known = new Set(names.map(normalizeName));
  return related.filter((name) => !known.has(normalizeName(name)));
};

export const storiesForDemo = <T extends {showInDemo?: boolean}>(
  stories: Record<string, T>
): Record<string, T> => {
  const visible: Record<string, T> = {};
  for (const [name, story] of Object.entries(stories)) {
    if (story.showInDemo === false) {
      continue;
    }
    visible[name] = story;
  }
  return visible;
};

export const catalogIssues = (
  configs: {
    name: string;
    related: string[];
    stories: Record<
      string,
      {
        androidExcludeReason?: string;
        excludeReason?: string;
        interactions?: DemoInteractionStep[];
        stability?: string;
      }
    >;
    usageExample?: string;
  }[]
): string[] => {
  const names = configs.map((config) => config.name);
  const issues: string[] = [];
  for (const config of configs) {
    if (!config.usageExample?.trim()) {
      issues.push(`${config.name} is missing usageExample`);
    }
    for (const missing of unresolvedRelated(config.related, names)) {
      issues.push(`${config.name} related "${missing}" does not match a component`);
    }
    for (const [storyName, story] of Object.entries(config.stories)) {
      if (story.androidExcludeReason !== undefined && !story.androidExcludeReason.trim()) {
        issues.push(`${config.name} / ${storyName} has an empty androidExcludeReason`);
      }
      if (story.stability === "exclude") {
        if (!story.excludeReason?.trim()) {
          issues.push(`${config.name} / ${storyName} is excluded without a reason`);
        }
        continue;
      }
      if ((story.interactions?.length ?? 0) === 0) {
        issues.push(`${config.name} / ${storyName} is stable but has no interaction steps`);
      }
    }
  }
  return issues;
};

export const relatedDemoHref = (name: string): string => {
  return `/demo/${encodeURIComponent(name)}`;
};

export interface DemoSearchable {
  category: string | string[];
  description: string;
  name: string;
  shortDescription?: string;
}

export const matchesDemoSearch = (
  config: DemoSearchable,
  query: string,
  category: string
): boolean => {
  const needle = query.trim().toLowerCase();
  const haystack = `${config.name} ${config.description} ${config.shortDescription ?? ""}`.toLowerCase();
  if (needle && !haystack.includes(needle)) {
    return false;
  }
  if (!category || category === "All") {
    return true;
  }
  const categories = Array.isArray(config.category) ? config.category : [config.category];
  return categories.includes(category);
};
