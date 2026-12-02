import type {RemovedName} from "./lib";

/** Markdown files whose fenced `@terreno/*` imports must name real exports. */
export const include: string[] = [
  ".rulesync/rules/**/*.md",
  ".rulesync/skills/**/*.md",
  "*/.ai/**/*.md",
  "README.md",
  "*/README.md",
  "CONTRIBUTING.md",
  "SECURITY.md",
  "docs/tutorials/**/*.md",
  "docs/how-to/**/*.md",
  "docs/reference/**/*.md",
  "docs/explanation/**/*.md",
  "docs/testing/**/*.md",
  "mcp-server/src/docs/prompts/*.md",
  "mcp-server/src/docs/templates/**/*.md",
];

/** APIs that no longer exist. Any whole-word mention outside an allow entry fails the check. */
export const REMOVED_NAMES: RemovedName[] = [
  {name: "setupServer", replacement: "TerrenoApp"},
  {name: "modelRouterOptions", replacement: "inline options or the `ModelRouterOptions` type"},
  {name: "findOneOrThrow", replacement: "`findExactlyOne` or `findOneOrNone`"},
  {name: "modelInterfaces", replacement: "src/types/models/<name>Types.ts"},
  {name: "@terreno/rtk", replacement: "@terreno/syncdb"},
];

/** Allow files, one per area, each a JSON array of `{path, names, reason}`. */
export const ALLOW_GLOB = "scripts/check-docs-code/allow/*.json";
