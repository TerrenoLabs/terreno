import {describe, expect, it} from "bun:test";

import {decideTestMode} from "./testModeLib";

const workspaceDirs = [
  "admin-backend",
  "admin-frontend",
  "ai",
  "api",
  "api-health",
  "blocks",
  "ui",
];

const decide = (changedFiles: string[] | undefined, pkg = "ai", branch = "feature") =>
  decideTestMode({branch, changedFiles, pkg, workspaceDirs});

describe("decideTestMode", () => {
  it("gates coverage on master whatever changed", () => {
    expect(decide([], "ai", "master").mode).toBe("coverage");
  });

  it("gates coverage when the diff could not be read", () => {
    expect(decide(undefined).mode).toBe("coverage");
  });

  it("gates coverage when nothing changed since master (tag or manual pipeline)", () => {
    expect(decideTestMode({changedFiles: [], pkg: "ai", workspaceDirs})).toEqual({
      mode: "coverage",
      reason: "nothing changed since master",
    });
  });

  it("gates coverage when the package's own files changed", () => {
    expect(decide(["blocks/src/index.ts", "ai/src/service/aiService.ts"])).toEqual({
      mode: "coverage",
      reason: "ai/src/service/aiService.ts changed",
    });
  });

  it("gates coverage for any file outside the workspace packages", () => {
    for (const file of [
      "bun.lock",
      "package.json",
      "scripts/check-coverage.ts",
      "scripts/ci/testsuite/lib.ts",
      "scripts/ci/check-new-file-coverage-lcov.sh",
      ".circleci/continue-config.yml",
      "tsconfig.json",
      "biome.jsonc",
    ]) {
      expect(decide(["blocks/src/index.ts", file]).mode).toBe("coverage");
    }
  });

  it("runs the testsuite when only upstream packages changed", () => {
    expect(decide(["blocks/src/index.ts", "api/package.json"])).toEqual({
      mode: "testsuite",
      reason: "only upstream packages changed",
    });
  });

  it("runs the testsuite when only the package's suite file, docs, or changelog changed", () => {
    expect(
      decide(
        ["ui/.circleci/test-suites.yml", "docs/how-to/x.md", "changelog/unreleased/y.md"],
        "ui"
      ).mode
    ).toBe("testsuite");
  });

  it("does not treat a package with a shared prefix as its own or as upstream by prefix", () => {
    expect(decide(["admin-backend/src/adminApp.ts"], "admin-frontend").mode).toBe("testsuite");
    expect(decide(["api-health/src/a.ts"], "api").mode).toBe("testsuite");
    expect(decide(["apix/src/a.ts"], "api").mode).toBe("coverage");
  });
});
