// Bundles create-terreno-app/template/** into src/template.generated.json so the compiled
// generator ships the template without reading the repository at runtime. Runs first in `compile`.
import {readFileSync, writeFileSync} from "node:fs";
import {relative, resolve} from "node:path";
import rootPackageJson from "../../package.json" with {type: "json"};
import packageJson from "../package.json" with {type: "json"};
import {listTemplateFiles} from "./templateFiles.js";

const TEMPLATE_DIR = resolve(import.meta.dir, "../template");
const OUTPUT = resolve(import.meta.dir, "../src/template.generated.json");
const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "peerDependencies"] as const;

type DependencyMap = Record<string, string>;

const resolveVersion = ({name, version}: {name: string; version: string}): string => {
  if (version === "workspace:*") {
    return `^${packageJson.version}`;
  }
  if (version === "catalog:") {
    const catalog = rootPackageJson.catalog as Record<string, string>;
    const resolved = catalog[name];
    if (!resolved) {
      throw new Error(`${name} is not in the root catalog`);
    }
    return resolved;
  }
  if (version.startsWith("workspace:") || version.startsWith("catalog:")) {
    throw new Error(`Unsupported version "${version}" for ${name}`);
  }
  return version;
};

/** Publishable manifest: versions resolved and no `private` flag. */
const resolveManifest = ({isAppRoot, text}: {isAppRoot: boolean; text: string}): string => {
  const manifest = JSON.parse(text) as Record<string, unknown>;
  for (const field of DEPENDENCY_FIELDS) {
    const deps = manifest[field] as DependencyMap | undefined;
    if (!deps) {
      continue;
    }
    for (const [name, version] of Object.entries(deps)) {
      deps[name] = resolveVersion({name, version});
    }
  }
  // The app root stays private: it is a project, not a package the template could publish.
  if (!isAppRoot) {
    delete manifest.private;
  }
  return JSON.stringify(manifest, null, 2);
};

/** Writes every template file, keyed by its path under `templateDir`, to `output` as JSON. */
export const buildTemplate = ({output, templateDir}: {output: string; templateDir: string}): void => {
  const files: Record<string, string> = {};
  for (const full of listTemplateFiles(templateDir)) {
    const rel = relative(templateDir, full).split("\\").join("/");
    const text = readFileSync(full, "utf8");
    files[rel] = rel.endsWith("/package.json")
      ? resolveManifest({isAppRoot: rel === "root/package.json", text})
      : text;
  }
  writeFileSync(output, `${JSON.stringify({files}, null, 2)}\n`);
};

if (import.meta.main) {
  buildTemplate({output: OUTPUT, templateDir: TEMPLATE_DIR});
}
