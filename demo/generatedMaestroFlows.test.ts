/**
 * Keeps `.maestro/flows/demo/generated/` in step with the registered story catalog. The catalog
 * only loads under the Bun test runner (the preload mocks native modules), so this test is also
 * the generator: `bun run demo:maestro:generate [--only=<Component>]` runs it with
 * MAESTRO_FLOWS_WRITE=1. Without that flag it fails when a committed flow no longer matches its
 * story's `interactions`. It covers every component that already has generated flows.
 */
import {describe, it} from "bun:test";
import {existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {dirname, join} from "node:path";
import {assert} from "chai";

import {buildGeneratedFlows, GENERATED_MANIFEST} from "../scripts/demo/maestroFlows";
import type {WebStoryManifestEntry} from "../scripts/demo/webStoryChecks";
import {DemoConfig} from "./demoConfig";
import {exposeStoryManifest} from "./storyManifest";

// Same key `demo/storyManifest.ts` publishes on web.
const STORY_MANIFEST_GLOBAL = "__TERRENO_DEMO_STORY_MANIFEST__";
const GENERATED_DIR = join(import.meta.dir, "../.maestro/flows/demo/generated");

const registeredManifest = (): WebStoryManifestEntry[] => {
  const target: Record<string, unknown> = {};
  exposeStoryManifest({configs: DemoConfig, target});
  return target[STORY_MANIFEST_GLOBAL] as WebStoryManifestEntry[];
};

const generatedComponents = (): string[] => {
  if (!existsSync(GENERATED_DIR)) {
    return [];
  }
  return readdirSync(GENERATED_DIR, {withFileTypes: true})
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
};

const committedFiles = (components: string[]): Record<string, string> => {
  const files: Record<string, string> = {};
  for (const component of components) {
    const dir = join(GENERATED_DIR, component);
    if (!existsSync(dir)) {
      continue;
    }
    for (const name of readdirSync(dir)) {
      files[`${component}/${name}`] = readFileSync(join(dir, name), "utf8");
    }
  }
  const manifestPath = join(GENERATED_DIR, GENERATED_MANIFEST);
  if (existsSync(manifestPath)) {
    files[GENERATED_MANIFEST] = readFileSync(manifestPath, "utf8");
  }
  return files;
};

const resolveComponents = ({
  manifest,
  only,
}: {
  manifest: WebStoryManifestEntry[];
  only: string | undefined;
}): string[] => {
  const components = new Set(generatedComponents());
  if (only) {
    const match = manifest.find(
      (entry) => entry.component.toLowerCase() === only.trim().toLowerCase()
    );
    if (!match) {
      throw new Error(`No registered component named "${only}".`);
    }
    components.add(match.component);
  }
  return [...components].sort();
};

describe("generated Maestro flows", () => {
  it("match the registered stories' interactions", () => {
    const manifest = registeredManifest();
    const components = resolveComponents({manifest, only: process.env.MAESTRO_FLOWS_ONLY});
    if (components.length === 0) {
      return;
    }
    const selected = manifest.filter((entry) => components.includes(entry.component));
    const {files} = buildGeneratedFlows({manifest: selected});
    const committed = committedFiles(components);

    if (process.env.MAESTRO_FLOWS_WRITE === "1") {
      for (const path of Object.keys(committed)) {
        if (!(path in files)) {
          rmSync(join(GENERATED_DIR, path));
        }
      }
      for (const [path, content] of Object.entries(files)) {
        mkdirSync(dirname(join(GENERATED_DIR, path)), {recursive: true});
        writeFileSync(join(GENERATED_DIR, path), content);
      }
      console.info(`Wrote ${Object.keys(files).length} files for ${components.join(", ")}.`);
      return;
    }

    const stale = [
      ...Object.keys(files).filter((path) => committed[path] !== files[path]),
      ...Object.keys(committed).filter((path) => !(path in files)),
    ];
    assert.deepEqual(
      stale,
      [],
      "Generated Maestro flows are stale. Run `bun run demo:maestro:generate`."
    );
  });
});
