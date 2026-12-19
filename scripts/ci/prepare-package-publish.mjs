import {copyFileSync, existsSync, readFileSync, writeFileSync} from "node:fs";
import {resolve} from "node:path";

const [packageDirectory, version, dependencyMode = "release"] = process.argv.slice(2);
if (!packageDirectory || !version) {
  throw new Error(
    "Usage: prepare-package-publish.mjs <package-directory> <version> [release|manual]"
  );
}

const rootPackage = JSON.parse(readFileSync(resolve("package.json"), "utf8"));
const packagePath = resolve(packageDirectory, "package.json");
const packageJson = JSON.parse(readFileSync(packagePath, "utf8"));
packageJson.version = version;

// Public workspaces are the only packages a release can resolve `workspace:*` to.
const rootWorkspaces = Array.isArray(rootPackage.workspaces)
  ? rootPackage.workspaces
  : (rootPackage.workspaces?.packages ?? []);
const publicWorkspaceNames = new Set();
for (const workspace of rootWorkspaces) {
  const manifestPath = resolve(workspace, "package.json");
  if (!existsSync(manifestPath)) {
    continue;
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (manifest.private !== true && manifest.publishConfig?.access === "public") {
    publicWorkspaceNames.add(manifest.name);
  }
}

let latestApiVersion;
// The gateway requires API hooks from its own build, including on prerelease tags.
if (dependencyMode === "manual" && packageJson.name !== "@terreno/mcp-gateway") {
  const response = await fetch("https://registry.npmjs.org/@terreno%2fapi/latest");
  if (!response.ok) {
    throw new Error(`Could not resolve latest @terreno/api: ${response.status}`);
  }
  latestApiVersion = (await response.json()).version;
}

for (const dependencyType of ["dependencies", "devDependencies", "peerDependencies"]) {
  const dependencies = packageJson[dependencyType];
  if (!dependencies) {
    continue;
  }
  for (const [name, value] of Object.entries(dependencies)) {
    if (value === "catalog:") {
      const catalogVersion = rootPackage.catalog?.[name];
      if (!catalogVersion) {
        throw new Error(`Catalog entry not found for ${name}`);
      }
      dependencies[name] = catalogVersion;
      continue;
    }
    if (typeof value !== "string" || !value.startsWith("workspace:")) {
      continue;
    }
    if (dependencyType === "devDependencies") {
      continue;
    }
    if (value !== "workspace:*") {
      throw new Error(`Unsupported workspace range ${value} for ${name}; use workspace:*`);
    }
    if (latestApiVersion && name === "@terreno/api") {
      dependencies[name] = `^${latestApiVersion}`;
    } else if (publicWorkspaceNames.has(name)) {
      dependencies[name] = version;
    } else {
      throw new Error(
        `Unresolved workspace dependency ${name} in ${dependencyType}: not a public workspace package`
      );
    }
  }
}

writeFileSync(packagePath, `${JSON.stringify(packageJson, null, 2)}\n`);

// The changelog lives at the repository root; ship the tagged copy in every tarball
// so consumers read the release notes for the exact version they installed.
copyFileSync(resolve("CHANGELOG.md"), resolve(packageDirectory, "CHANGELOG.md"));

// Claude Code versions an npm plugin by its manifest `version` (the generated manifest
// has none), so stamp the release into the published copy for update detection.
const pluginManifestPath = resolve(packageDirectory, ".claude-plugin/plugin.json");
if (existsSync(pluginManifestPath)) {
  const pluginManifest = JSON.parse(readFileSync(pluginManifestPath, "utf8"));
  pluginManifest.version = version;
  writeFileSync(pluginManifestPath, `${JSON.stringify(pluginManifest, null, 2)}\n`);
}
