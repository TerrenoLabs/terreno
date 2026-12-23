import {describe, test} from "bun:test";
import {mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join, relative} from "node:path";
import {assert} from "chai";
import {listTemplateFiles} from "../../scripts/templateFiles.js";

const withTree = (build: (dir: string) => void, check: (dir: string) => void): void => {
  const dir = mkdtempSync(join(tmpdir(), "template-files-"));
  try {
    build(dir);
    check(dir);
  } finally {
    rmSync(dir, {force: true, recursive: true});
  }
};

describe("listTemplateFiles", () => {
  test("keeps source and tracked env files, drops local env files and runtime artifacts", () => {
    withTree(
      (dir) => {
        mkdirSync(join(dir, "backend/node_modules/x"), {recursive: true});
        for (const name of [
          "backend/.env",
          "backend/.env.example",
          "backend/.env.local",
          "backend/.env.production.local",
          "backend/index.ts",
          "backend/debug.log",
          "backend/node_modules/x/a.js",
          ".DS_Store",
        ]) {
          writeFileSync(join(dir, name), "x");
        }
      },
      (dir) => {
        const listed = listTemplateFiles(dir).map((file) => relative(dir, file));
        assert.deepEqual(listed, ["backend/.env", "backend/.env.example", "backend/index.ts"]);
      }
    );
  });

  test("rejects a symlink", () => {
    withTree(
      (dir) => {
        writeFileSync(join(dir, "real.txt"), "x");
        symlinkSync(join(dir, "real.txt"), join(dir, "link.txt"));
      },
      (dir) => {
        assert.throws(() => listTemplateFiles(dir), "symlinks");
      }
    );
  });
});
