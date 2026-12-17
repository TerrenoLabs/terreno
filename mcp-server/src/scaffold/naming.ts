import type {ResourceInfo} from "./types.js";

/**
 * Default synced collection name for a model: kebab-case plural of the model name
 * (`Product` → `products`, `TodoItem` → `todo-items`), matching a `modelRouter` path.
 */
export const toCollectionName = (modelName: string): string => {
  const kebab = modelName
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/[\s_]+/g, "-")
    .toLowerCase();
  if (kebab.endsWith("s")) {
    return kebab;
  }
  if (/[^aeiou]y$/.test(kebab)) {
    return `${kebab.slice(0, -1)}ies`;
  }
  return `${kebab}s`;
};

export const toCamelName = (name: string): string =>
  `${name.charAt(0).toLowerCase()}${name.slice(1)}`;

export const toResourceInfo = (name: string): ResourceInfo => {
  const collection = toCollectionName(name);
  return {collection, name, routePath: `/${collection}`};
};

/** camelCase form of the collection name, used for route and test file names (`todo-items` → `todoItems`). */
export const toCamelPlural = (collection: string): string =>
  collection
    .split("-")
    .map((word, index) => (index === 0 ? word : `${word.charAt(0).toUpperCase()}${word.slice(1)}`))
    .join("");
