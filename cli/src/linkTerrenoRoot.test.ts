import {afterEach, beforeEach, expect, test} from "bun:test";
import {mkdir, mkdtemp, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {generateAllFiles} from "create-terreno-app";
import {prepareLinkTerreno} from "./linkTerreno";

let root: string;

beforeEach(async (): Promise<void> => {
  root = await mkdtemp(join(tmpdir(), "terreno-link-root-"));
});

afterEach(async (): Promise<void> => {
  await rm(root, {force: true, recursive: true});
});

const addPackage = async (directory: string, manifest: Record<string, unknown>): Promise<void> => {
  const dir = join(root, directory);
  await mkdir(join(dir, "dist"), {recursive: true});
  await writeFile(join(dir, "package.json"), JSON.stringify(manifest));
};

test("links @terreno/cli and its closure into the generated root package", async (): Promise<void> => {
  await addPackage("cli", {
    dependencies: {"@terreno/mcp": "*", "create-terreno-app": "*"},
    name: "@terreno/cli",
  });
  await addPackage("mcp-server", {name: "@terreno/mcp"});
  await addPackage("create-terreno-app", {name: "create-terreno-app"});
  const files = generateAllFiles({appDisplayName: "My App", appName: "my-app"});
  const needed = new Set<string>();
  for (const file of files.filter((entry) => /(^|\/)package\.json$/.test(entry.path))) {
    const manifest = JSON.parse(file.content) as Record<string, Record<string, string> | undefined>;
    for (const field of ["dependencies", "devDependencies"]) {
      for (const name of Object.keys(manifest[field] ?? {})) {
        if (name.startsWith("@terreno/") && name !== "@terreno/cli" && name !== "@terreno/mcp") {
          needed.add(name);
        }
      }
    }
  }
  for (const name of needed) {
    await addPackage(name.slice("@terreno/".length), {name});
  }
  const plan = await prepareLinkTerreno({checkout: root, files});
  const names = plan.packagesToPack.map((entry) => entry.name);
  expect(names).toContain("@terreno/cli");
  expect(names).toContain("@terreno/mcp");
  expect(names).toContain("create-terreno-app");
  expect(plan.manifests.map((entry) => entry.path)).toContain("package.json");
});
