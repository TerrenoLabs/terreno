// Bundles create-terreno-app/template/** into src/template.generated.json so the compiled
// generator ships the template without reading the repository at runtime. Runs first in `compile`.
import {readdirSync, readFileSync, statSync, writeFileSync} from "node:fs";
import {join, relative, resolve} from "node:path";
import rootPackageJson from "../../package.json" with {type: "json"};
import packageJson from "../package.json" with {type: "json"};

const TEMPLATE_DIR = resolve(import.meta.dir, "../template");
const OUTPUT = resolve(import.meta.dir, "../src/template.generated.json");
// An explicit list, not git state: a stray local install must never reach the output.
const SKIPPED = new Set(["node_modules", "dist", ".expo", ".terreno", "bun.lock", "log"]);
// Tests and dev runs inside the template write winston logs next to package.json.
const isLogFile = (entry: string): boolean => entry.endsWith(".log");
const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "peerDependencies"] as const;

type DependencyMap = Record<string, string>;

const listFiles = (dir: string): string[] => {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (SKIPPED.has(entry) || isLogFile(entry)) {
      continue;
    }
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      files.push(...listFiles(full));
      continue;
    }
    files.push(full);
  }
  return files.sort();
};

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

const files: Record<string, string> = {};
for (const full of listFiles(TEMPLATE_DIR)) {
  const rel = relative(TEMPLATE_DIR, full).split("\\").join("/");
  const text = readFileSync(full, "utf8");
  files[rel] = rel.endsWith("/package.json") ? resolveManifest({isAppRoot: rel === "root/package.json", text}) : text;
}
writeFileSync(OUTPUT, `${JSON.stringify({files}, null, 2)}\n`);
