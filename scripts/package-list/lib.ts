import {readFileSync} from "node:fs";
import {join} from "node:path";

/** Workspaces left out of the package bullets: the docs site is not a framework package. */
const BULLET_EXCLUDED_DIRS = new Set(["website"]);

// Published manifests end their npm description with a shared tagline; the bullets drop it.
// The scaffold's template workspaces are app source generated into new projects, not packages.
const SCAFFOLD_TEMPLATE_PREFIX = "create-terreno-app/template/";

const SHARED_TAGLINE_PATTERN = /\s+—\s+part of Terreno\b.*$/;

const PACKAGE_BULLETS_REGION = "package-bullets";
const LOCKSTEP_NAMES_REGION = "lockstep-names";

/** Files holding each generated region, relative to the repo root. */
export const REGION_FILES: {id: string; path: string}[] = [
  {id: PACKAGE_BULLETS_REGION, path: "README.md"},
  {id: PACKAGE_BULLETS_REGION, path: ".rulesync/rules/00-root.md"},
  {id: LOCKSTEP_NAMES_REGION, path: "CHANGELOG.md"},
  {id: LOCKSTEP_NAMES_REGION, path: "docs/explanation/versioning-policy.md"},
];

export interface WorkspacePackage {
  description: string;
  dir: string;
  isPublished: boolean;
  name: string;
}

interface Manifest {
  description?: string;
  name?: string;
  private?: boolean;
  workspaces?: string[];
}

const readManifest = (path: string): Manifest => {
  return JSON.parse(readFileSync(path, "utf8")) as Manifest;
};

/** Reads every root workspace's package.json, except scaffold templates, sorted by directory. */
export const readWorkspacePackages = ({repoRoot}: {repoRoot: string}): WorkspacePackage[] => {
  const workspaces = (readManifest(join(repoRoot, "package.json")).workspaces ?? []).filter(
    (dir) => !dir.startsWith(SCAFFOLD_TEMPLATE_PREFIX)
  );
  const packages = workspaces.map((dir): WorkspacePackage => {
    const manifest = readManifest(join(repoRoot, dir, "package.json"));
    if (!manifest.description) {
      throw new Error(`${dir}/package.json has no description`);
    }
    if (!manifest.name) {
      throw new Error(`${dir}/package.json has no name`);
    }
    return {
      description: manifest.description,
      dir,
      isPublished: manifest.private !== true,
      name: manifest.name,
    };
  });
  return packages.sort((a, b) => a.dir.localeCompare(b.dir));
};

/** One Markdown bullet per workspace package, except the docs site. */
export const renderPackageBullets = ({packages}: {packages: WorkspacePackage[]}): string => {
  return packages
    .filter((pkg) => !BULLET_EXCLUDED_DIRS.has(pkg.dir))
    .map((pkg) => {
      const description = pkg.description.replace(SHARED_TAGLINE_PATTERN, "");
      return `- **${pkg.dir}/** — ${description} (\`${pkg.name}\`)`;
    })
    .join("\n");
};

/** Published package names, sorted, each in backticks, comma-separated. */
export const renderLockstepNames = ({packages}: {packages: WorkspacePackage[]}): string => {
  return packages
    .filter((pkg) => pkg.isPublished)
    .map((pkg) => pkg.name)
    .sort()
    .map((name) => `\`${name}\``)
    .join(", ");
};

/** Replaces the lines between a region's start and end markers with `body`. */
export const replaceRegion = ({
  body,
  content,
  id,
}: {
  body: string;
  content: string;
  id: string;
}): string => {
  const startMarker = `<!-- terreno:${id}:start -->`;
  const endMarker = `<!-- terreno:${id}:end -->`;
  const startIndex = content.indexOf(startMarker);
  const endIndex = content.indexOf(endMarker);
  if (startIndex === -1 || endIndex === -1 || endIndex < startIndex) {
    throw new Error(`region ${id} not found`);
  }
  const bodyStart = startIndex + startMarker.length;
  return `${content.slice(0, bodyStart)}\n${body}\n${content.slice(endIndex)}`;
};

/** Renders the body each region id should hold. */
export const renderRegionBodies = ({
  packages,
}: {
  packages: WorkspacePackage[];
}): Record<string, string> => {
  return {
    [LOCKSTEP_NAMES_REGION]: renderLockstepNames({packages}),
    [PACKAGE_BULLETS_REGION]: renderPackageBullets({packages}),
  };
};
