import {describe, expect, test} from "bun:test";
import {generateAllFiles} from "../generate.js";

const files = (minimal?: boolean) =>
  generateAllFiles({appDisplayName: "My App", appName: "my-app", minimal});

const read = (path: string, minimal?: boolean): string => {
  const file = files(minimal).find((entry) => entry.path === path);
  if (!file) {
    throw new Error(`missing generated file ${path}`);
  }
  return file.content;
};

const rootManifest = (minimal?: boolean) => JSON.parse(read("package.json", minimal));

describe("generated root package.json", () => {
  test("is a private package named after the app with the dev, seed and sdk scripts", () => {
    const manifest = rootManifest();
    expect(manifest.private).toBe(true);
    expect(manifest.name).toBe("my-app");
    expect(manifest.scripts.dev).toBe("terreno dev");
    expect(manifest.scripts.seed).toBe("bun run --cwd backend seed");
    expect(manifest.scripts.sdk).toBe("bun run --cwd frontend sdk");
  });

  test("depends on @terreno/cli at a caret version", () => {
    expect(rootManifest().devDependencies["@terreno/cli"]).toMatch(/^\^\d+\.\d+\.\d+$/);
  });

  test("overrides bson and mongodb like the backend", () => {
    const backend = JSON.parse(read("backend/package.json"));
    const root = rootManifest();
    expect(root.overrides.mongodb).toBeDefined();
    expect(root.overrides.mongodb).toBe(backend.overrides.mongodb);
    expect(root.overrides.bson).toBe(backend.overrides.bson);
  });

  test("does not make the app one workspace", () => {
    expect(rootManifest().workspaces).toBeUndefined();
  });

  test("the minimal variant keeps the same scripts", () => {
    expect(rootManifest(true).scripts.sdk).toBe("bun run --cwd frontend sdk");
    expect(rootManifest(true).scripts.dev).toBe("terreno dev");
  });
});

describe("generated docs", () => {
  test("README local development is bun run dev, with the manual recipe under Use your own MongoDB", () => {
    const readme = read("README.md");
    expect(readme).toContain("bun run dev");
    expect(readme).not.toContain("# Terminal 2");
    expect(readme).toContain(".terreno/dev/mongo");
    expect(readme).toContain("Use your own MongoDB");
    expect(readme).toContain("test@example.com");
    expect(readme).toContain("admin@example.com");
  });

  test("CLAUDE.md Adding Features lists the sync steps", () => {
    const claude = read("CLAUDE.md");
    const section = claude.slice(claude.indexOf("Adding Features"));
    expect(section).toContain("syncPlugin");
    expect(section).toContain("sync");
    expect(section).toContain("bun run sdk");
    expect(section).toContain("useQuery");
  });
});
