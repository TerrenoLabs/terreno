import {describe, test} from "bun:test";
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import {assert} from "chai";
import rootPackageJson from "../../../package.json" with {type: "json"};
import packageJson from "../../package.json" with {type: "json"};
import {buildTemplate} from "../../scripts/buildTemplate.js";

const withTemplate = (
  files: Record<string, unknown>,
  check: (build: () => Record<string, string>) => void
): void => {
  const dir = mkdtempSync(join(tmpdir(), "build-template-"));
  try {
    const templateDir = join(dir, "template");
    for (const [path, content] of Object.entries(files)) {
      const full = join(templateDir, path);
      mkdirSync(dirname(full), {recursive: true});
      writeFileSync(full, typeof content === "string" ? content : JSON.stringify(content));
    }
    const output = join(dir, "out.json");
    check(() => {
      buildTemplate({output, templateDir});
      return (JSON.parse(readFileSync(output, "utf8")) as {files: Record<string, string>}).files;
    });
  } finally {
    rmSync(dir, {force: true, recursive: true});
  }
};

describe("buildTemplate", () => {
  test("bundles text files as-is and resolves workspace and catalog versions", () => {
    const catalog = rootPackageJson.catalog as Record<string, string>;
    withTemplate(
      {
        "backend/package.json": {
          dependencies: {"@terreno/api": "workspace:*", luxon: "catalog:", zod: "^3.0.0"},
          devDependencies: {"@terreno/test": "workspace:*"},
          private: true,
        },
        "backend/src/index.ts": "export {};\n",
        "root/package.json": {name: "app", private: true},
      },
      (build) => {
        const files = build();
        assert.equal(files["backend/src/index.ts"], "export {};\n");
        const backend = JSON.parse(files["backend/package.json"] ?? "{}");
        assert.deepEqual(backend.dependencies, {
          "@terreno/api": `^${packageJson.version}`,
          luxon: catalog.luxon,
          zod: "^3.0.0",
        });
        assert.equal(backend.devDependencies["@terreno/test"], `^${packageJson.version}`);
        assert.notProperty(backend, "private");
        assert.isTrue(JSON.parse(files["root/package.json"] ?? "{}").private);
      }
    );
  });

  test("rejects a catalog entry the root catalog lacks", () => {
    withTemplate(
      {"backend/package.json": {dependencies: {"not-a-real-pkg": "catalog:"}}},
      (build) => {
        assert.throws(build, "not-a-real-pkg is not in the root catalog");
      }
    );
  });

  test("rejects named workspace and catalog protocols", () => {
    withTemplate(
      {"backend/package.json": {dependencies: {"@terreno/api": "workspace:^"}}},
      (build) => {
        assert.throws(build, 'Unsupported version "workspace:^" for @terreno/api');
      }
    );
  });
});
