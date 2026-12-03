import {describe, expect, it} from "bun:test";

import {decideTestMode} from "./testModeLib";

describe("decideTestMode", () => {
  it("gates coverage on master whatever changed", () => {
    expect(decideTestMode({branch: "master", changedFiles: [], pkg: "ai"}).mode).toBe("coverage");
  });

  it("gates coverage when the diff could not be read", () => {
    expect(decideTestMode({branch: "feature", pkg: "ai"}).mode).toBe("coverage");
  });

  it("gates coverage when nothing changed since master (tag or manual pipeline)", () => {
    expect(decideTestMode({changedFiles: [], pkg: "ai"})).toEqual({
      mode: "coverage",
      reason: "nothing changed since master",
    });
  });

  it("gates coverage when the package's own files changed", () => {
    const result = decideTestMode({
      branch: "feature",
      changedFiles: ["blocks/src/index.ts", "ai/src/service/aiService.ts"],
      pkg: "ai",
    });
    expect(result).toEqual({mode: "coverage", reason: "ai/src/service/aiService.ts changed"});
  });

  it("gates coverage when a shared coverage file changed", () => {
    for (const file of [
      "bun.lock",
      "package.json",
      "scripts/check-coverage.ts",
      "scripts/ci/testShards/lib.ts",
    ]) {
      expect(decideTestMode({branch: "feature", changedFiles: [file], pkg: "ai"}).mode).toBe(
        "coverage"
      );
    }
  });

  it("runs the testsuite when only upstream packages changed", () => {
    const result = decideTestMode({
      branch: "feature",
      changedFiles: ["blocks/src/index.ts", "api/package.json"],
      pkg: "ai",
    });
    expect(result.mode).toBe("testsuite");
  });

  it("runs the testsuite when only the package's suite file changed", () => {
    const result = decideTestMode({
      branch: "feature",
      changedFiles: ["ui/.circleci/test-suites.yml", "blocks/src/index.ts"],
      pkg: "ui",
    });
    expect(result.mode).toBe("testsuite");
  });

  it("does not treat a package with a shared prefix as its own", () => {
    const result = decideTestMode({
      branch: "feature",
      changedFiles: ["admin-backend/src/adminApp.ts"],
      pkg: "admin-frontend",
    });
    expect(result.mode).toBe("testsuite");
    expect(
      decideTestMode({branch: "x", changedFiles: ["api-health/src/a.ts"], pkg: "api"}).mode
    ).toBe("testsuite");
  });
});
