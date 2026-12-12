import {describe, test} from "bun:test";
import {existsSync, readdirSync, readFileSync, statSync} from "node:fs";
import {join, relative, resolve} from "node:path";
import {assert} from "chai";
import rootPackageJson from "../../../package.json" with {type: "json"};
import {generateAllFiles} from "../generate.js";

const TEMPLATE = resolve(import.meta.dir, "../../template");
// The same entries scripts/buildTemplate.ts leaves out of the bundle, winston logs included.
const SKIPPED = new Set(["node_modules", "dist", ".expo", ".terreno", "bun.lock", "log"]);
const isLogFile = (entry: string): boolean => entry.endsWith(".log");
const LITERALS = ["terreno-template-app", "Terreno Template App", "terreno_template_app"];

const listFiles = (dir: string, base = dir): string[] => {
  if (!existsSync(dir)) {
    return [];
  }
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (SKIPPED.has(entry) || isLogFile(entry)) {
      continue;
    }
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...listFiles(full, base));
      continue;
    }
    out.push(relative(base, full));
  }
  return out.sort();
};

const generate = (
  extra: {mcpServerUrl?: string; description?: string} = {}
): {path: string; content: string}[] =>
  generateAllFiles({appDisplayName: "My App", appName: "my-app", ...extra});
const byPath = (path: string, extra = {}): string => {
  const file = generate(extra).find((f) => f.path === path);
  assert.isDefined(file, `${path} missing from output`);
  return file?.content ?? "";
};

// The scaffold's file list: the pre-template list with the `frontend/utils/index.ts` barrel
// renamed to a concrete module, plus the backend's synced Todo slice and its tests.
const PINNED_PATHS = [
  ".cursor/mcp.json",
  ".cursorrules",
  ".dockerignore",
  ".github/workflows/backend-ci.yml",
  ".github/workflows/frontend-ci.yml",
  ".gitignore",
  ".mcp.json",
  "CLAUDE.md",
  "Dockerfile",
  "README.md",
  "backend/.env",
  "backend/.env.example",
  "backend/biome.jsonc",
  "backend/bunfig.toml",
  "backend/package.json",
  "backend/src/access.ts",
  "backend/src/api/todos.test.ts",
  "backend/src/api/todos.ts",
  "backend/src/api/users.ts",
  "backend/src/index.ts",
  "backend/src/instrument.ts",
  "backend/src/models/appConfiguration.ts",
  "backend/src/models/modelPlugins.ts",
  "backend/src/models/organizationSettings.ts",
  "backend/src/models/todo.ts",
  "backend/src/models/user.ts",
  "backend/src/rbacRoles.ts",
  "backend/src/scripts/seed.test.ts",
  "backend/src/scripts/seed.ts",
  "backend/src/server.test.ts",
  "backend/src/server.ts",
  "backend/src/tests/setup.ts",
  "backend/src/types/expressUser.ts",
  "backend/src/types/models/organizationSettingsTypes.ts",
  "backend/src/types/models/todoTypes.ts",
  "backend/src/types/models/userTypes.ts",
  "backend/src/types/terrenoRegister.ts",
  "backend/src/utils/betterAuthConfig.ts",
  "backend/src/utils/database.test.ts",
  "backend/src/utils/database.ts",
  "backend/tsconfig.json",
  "frontend/.env",
  "frontend/.env.example",
  "frontend/app.json",
  "frontend/app/(tabs)/_layout.tsx",
  "frontend/app/(tabs)/admin/_layout.tsx",
  "frontend/app/(tabs)/admin/configuration.tsx",
  "frontend/app/(tabs)/admin/index.tsx",
  "frontend/app/(tabs)/index.tsx",
  "frontend/tests/todosScreen.test.tsx",
  "frontend/bunfig.toml",
  "frontend/e2e/helpers/login.ts",
  "frontend/e2e/todos.spec.ts",
  "frontend/hooks/useSyncDbReady.ts",
  "frontend/playwright.config.ts",
  "frontend/store/syncDbSdk.ts",
  "frontend/tests/testPreload.ts",
  "frontend/app/(tabs)/profile.tsx",
  "frontend/app/+not-found.tsx",
  "frontend/app/_layout.tsx",
  "frontend/app/login.tsx",
  "frontend/app/settings/security.tsx",
  "frontend/app/signup.tsx",
  "frontend/biome.jsonc",
  "frontend/constants/theme.ts",
  "frontend/eas.json",
  "frontend/lib/betterAuth.ts",
  "frontend/lib/errorTracking.ts",
  "frontend/metro.config.js",
  "frontend/package.json",
  "frontend/store/apiClient.ts",
  "frontend/store/apiSdk.ts",
  "frontend/store/syncdb.ts",
  "frontend/tsconfig.json",
  "package.json",
  "pier.toml",
];

describe("scaffold frontend and root template source", () => {
  test("template/frontend is a tracked source tree", () => {
    const files = listFiles(join(TEMPLATE, "frontend"));
    for (const p of ["package.json", "app/_layout.tsx", "store/syncdb.ts", "app.json"]) {
      assert.include(files, p);
    }
  });

  test("template/root holds the repository-level files", () => {
    const files = listFiles(join(TEMPLATE, "root"));
    for (const p of [
      "README.md",
      "CLAUDE.md",
      ".cursorrules",
      ".gitignore",
      "Dockerfile",
      ".dockerignore",
      ".mcp.json",
      ".github/workflows/backend-ci.yml",
      ".github/workflows/frontend-ci.yml",
    ]) {
      assert.include(files, p);
    }
  });

  test("every generated path comes from template/{root,backend,frontend}", () => {
    const expected = [
      ...listFiles(join(TEMPLATE, "root")),
      ...listFiles(join(TEMPLATE, "backend")).map((p) => `backend/${p}`),
      ...listFiles(join(TEMPLATE, "frontend"))
        // Minimal-only sources are template-only: no variant ships them as they are.
        .filter((p) => !p.startsWith("minimal/"))
        .map((p) => `frontend/${p}`),
    ].sort();
    const actual = generate()
      .map((f) => f.path)
      .sort();
    // `.cursor/mcp.json` duplicates `.mcp.json`, so it is the one derived path.
    assert.deepEqual(
      actual.filter((p) => p !== ".cursor/mcp.json"),
      expected.filter((p) => p !== ".cursor/mcp.json")
    );
  });

  test("the generated file list is pinned, with the utils barrel renamed", () => {
    const paths = generate()
      .map((f) => f.path)
      .sort();
    assert.notInclude(paths, "frontend/utils/index.ts");
    const frontendUtils = paths.filter((p) => p.startsWith("frontend/utils/"));
    assert.lengthOf(frontendUtils, 1, "one concrete utils module replaces the barrel");
    const withoutUtils = paths.filter((p) => !p.startsWith("frontend/utils/"));
    assert.deepEqual(withoutUtils, [...PINNED_PATHS].sort());
    assert.notMatch(frontendUtils[0], /\/index\.tsx?$/);
  });

  test("generate.ts is under 300 lines and holds no file body", () => {
    const src = readFileSync(resolve(import.meta.dir, "../generate.ts"), "utf8");
    assert.isBelow(src.split("\n").length, 300);
    for (const name of ["generateFrontend", "generateRootReadme", "generateDockerfile"]) {
      assert.notInclude(src, name);
    }
  });

  test("template frontend sources import no barrel", () => {
    const dir = join(TEMPLATE, "frontend");
    for (const rel of listFiles(dir).filter((p) => /\.tsx?$/.test(p))) {
      const text = readFileSync(join(dir, rel), "utf8");
      assert.notMatch(text, /from "(\.\.?\/)+utils"/, rel);
      assert.notMatch(text, /from "\.\/utils"/, rel);
    }
  });
});

describe("generated frontend", () => {
  test("has the expected files", () => {
    const paths = generate().map((f) => f.path);
    for (const p of [
      "frontend/app/_layout.tsx",
      "frontend/store/syncdb.ts",
      "README.md",
      "CLAUDE.md",
      ".mcp.json",
      ".github/workflows/backend-ci.yml",
    ]) {
      assert.include(paths, p);
    }
  });

  test("syncdb name is the app name", () => {
    assert.include(byPath("frontend/store/syncdb.ts"), 'SYNC_DB_NAME = "my-app"');
  });

  test("app.json carries the display name and slug", () => {
    const app = JSON.parse(byPath("frontend/app.json")) as {expo: {name: string; slug: string}};
    assert.equal(app.expo.name, "My App");
    assert.equal(app.expo.slug, "my-app");
  });

  test("package.json has no catalog/workspace values and matches the root catalog", () => {
    const pkg = JSON.parse(byPath("frontend/package.json"));
    const catalog = rootPackageJson.catalog as Record<string, string>;
    const deps = {...pkg.dependencies, ...pkg.devDependencies} as Record<string, string>;
    for (const [name, version] of Object.entries(deps)) {
      assert.notMatch(version, /^(catalog|workspace):/, name);
    }
    for (const name of [
      "better-auth",
      "@better-auth/passkey",
      "expo",
      "react",
      "react-native",
      "react-dom",
    ]) {
      if (catalog[name] !== undefined) {
        assert.equal(deps[name], catalog[name], name);
      }
    }
    assert.equal(deps["better-auth"], catalog["better-auth"]);
    // @better-auth/expo is pinned to the same release as better-auth.
    assert.equal(
      deps["@better-auth/expo"].replace(/^[\^~]/, ""),
      catalog["better-auth"].replace(/^[\^~]/, "")
    );
  });

  test("mcpServerUrl is applied to both MCP config files", () => {
    for (const path of [".mcp.json", ".cursor/mcp.json"]) {
      const json = JSON.parse(byPath(path, {mcpServerUrl: "https://mcp.example.test"})) as {
        mcpServers: {terreno: {url: string}};
      };
      assert.equal(json.mcpServers.terreno.url, "https://mcp.example.test/mcp", path);
    }
  });

  test("the default MCP URL is kept when none is given", () => {
    const json = JSON.parse(byPath(".mcp.json")) as {mcpServers: {terreno: {url: string}}};
    assert.equal(json.mcpServers.terreno.url, "https://mcp.terreno.app/mcp");
  });

  test("the MCP URL token leaves no default URL behind when overridden", () => {
    for (const file of generate({mcpServerUrl: "https://mcp.example.test"})) {
      if (file.path === "README.md" || file.path === "CLAUDE.md") {
        assert.notInclude(file.content, "https://mcp.terreno.app", file.path);
      }
    }
  });

  test("no generated file contains a template literal token", () => {
    for (const file of generate()) {
      for (const literal of LITERALS) {
        assert.notInclude(file.content, literal, `${file.path} contains ${literal}`);
      }
    }
  });
});
