import {describe, test} from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {join, relative, resolve} from "node:path";
import {assert} from "chai";
import rootPackageJson from "../../../package.json" with {type: "json"};
import packageJson from "../../package.json" with {type: "json"};
import {generateAllFiles} from "../generate.js";

const TEMPLATE_BACKEND = resolve(import.meta.dir, "../../template/backend");
// The same entries scripts/buildTemplate.ts leaves out of the bundle. The template's own tests
// and dev runs write winston logs (`*.log`, `log/`) next to package.json.
const SKIPPED = new Set(["node_modules", "dist", ".expo", ".terreno", "bun.lock", "log"]);
const isLogFile = (entry: string): boolean => entry.endsWith(".log");
const LITERALS = ["terreno-template-app", "Terreno Template App", "terreno_template_app"];

const listTemplateFiles = (dir: string, base = dir): string[] => {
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
      out.push(...listTemplateFiles(full, base));
      continue;
    }
    out.push(relative(base, full));
  }
  return out.sort();
};

const generate = (): {path: string; content: string}[] =>
  generateAllFiles({appDisplayName: "My App", appName: "my-app"});
const backendFiles = (): {path: string; content: string}[] =>
  generate().filter((f) => f.path.startsWith("backend/"));
const byPath = (path: string): string => {
  const file = generate().find((f) => f.path === path);
  assert.isDefined(file, `${path} missing from output`);
  return file?.content ?? "";
};

describe("scaffold backend template source", () => {
  test("template/backend exists as a tracked source tree", () => {
    const files = listTemplateFiles(TEMPLATE_BACKEND);
    assert.include(files, "package.json");
    assert.include(files, join("src", "server.ts"));
    assert.include(files, ".env");
    assert.include(files, ".env.example");
  });

  test("generated backend paths equal the template's files", () => {
    const expected = listTemplateFiles(TEMPLATE_BACKEND)
      .map((p) => `backend/${p}`)
      .sort();
    assert.deepEqual(
      backendFiles()
        .map((f) => f.path)
        .sort(),
      expected
    );
  });

  test("a file under template node_modules is not in the output", () => {
    const dir = join(TEMPLATE_BACKEND, "node_modules");
    const existed = existsSync(dir);
    mkdirSync(dir, {recursive: true});
    const marker = join(dir, "x.js");
    writeFileSync(marker, "x");
    try {
      assert.notInclude(listTemplateFiles(TEMPLATE_BACKEND), join("node_modules", "x.js"));
      assert.isFalse(backendFiles().some((f) => f.path.includes("node_modules")));
    } finally {
      rmSync(marker, {force: true});
      if (!existed) {
        rmSync(dir, {force: true, recursive: true});
      }
    }
  });

  test("template backend is a private root workspace named for the token", () => {
    const pkg = JSON.parse(readFileSync(join(TEMPLATE_BACKEND, "package.json"), "utf8"));
    assert.equal(pkg.name, "@terreno-template-app/backend");
    assert.isTrue(pkg.private);
    assert.include(rootPackageJson.workspaces, "create-terreno-app/template/backend");
    assert.include(rootPackageJson.workspaces, "create-terreno-app/template/frontend");
  });

  test("generate.ts holds no backend source as a template literal", () => {
    const src = readFileSync(resolve(import.meta.dir, "../generate.ts"), "utf8");
    assert.notInclude(src, "generateBackendServer");
    assert.notInclude(src, "generateBackendUserModel");
  });

  test("template backend sources import no barrel", () => {
    for (const rel of listTemplateFiles(TEMPLATE_BACKEND).filter((p) => p.endsWith(".ts"))) {
      const text = readFileSync(join(TEMPLATE_BACKEND, rel), "utf8");
      assert.notMatch(text, /from "(\.\.?\/)+(models|types|types\/models)"/, rel);
    }
  });
});

describe("generated backend", () => {
  test("has expected files and no barrels", () => {
    const paths = backendFiles().map((f) => f.path);
    for (const p of [
      "backend/src/server.ts",
      "backend/src/models/user.ts",
      "backend/.env",
      "backend/.env.example",
    ]) {
      assert.include(paths, p);
    }
    assert.notInclude(paths, "backend/src/models/index.ts");
    assert.notInclude(paths, "backend/src/types/index.ts");
    assert.notInclude(paths, "backend/src/types/models/index.ts");
  });

  test(".env carries the replaced tokens", () => {
    const env = byPath("backend/.env");
    assert.include(env, "MONGO_URI=mongodb://127.0.0.1:27017/my_app?replicaSet=rs0");
    assert.include(env, "BETTER_AUTH_SECRET=my-app-better-auth-secret-dev-only-32chars");
  });

  test("server.ts uses the display name", () => {
    assert.include(byPath("backend/src/server.ts"), "Starting My App server");
  });

  test("package.json scripts, name and resolved versions", () => {
    const pkg = JSON.parse(byPath("backend/package.json"));
    assert.equal(pkg.scripts.dev, "bun run --watch src/index.ts");
    assert.notInclude(pkg.scripts.dev, "PORT=");
    assert.equal(pkg.name, "@my-app/backend");
    assert.match(pkg.devDependencies["@types/express"], /^\^5/);
    assert.include(byPath("backend/.env"), "PORT=4000");
    const catalog = rootPackageJson.catalog as Record<string, string>;
    for (const deps of [pkg.dependencies, pkg.devDependencies]) {
      for (const [name, version] of Object.entries<string>(deps ?? {})) {
        assert.notMatch(version, /^(catalog|workspace):/, name);
        if (name.startsWith("@terreno/")) {
          assert.equal(version, `^${packageJson.version}`, name);
        } else if (catalog[name]) {
          assert.equal(version, catalog[name], name);
        }
      }
    }
    assert.notProperty(pkg, "private");
  });

  test("no generated file contains a template literal token", () => {
    const dir = mkdtempSync(join(tmpdir(), "tmpl-"));
    rmSync(dir, {force: true, recursive: true});
    for (const file of generate()) {
      for (const literal of LITERALS) {
        assert.notInclude(file.content, literal, `${file.path} contains ${literal}`);
      }
    }
  });
});
