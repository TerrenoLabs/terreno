import {describe, expect, it} from "bun:test";
import {mkdirSync, mkdtempSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {
  checkInternalLeakage,
  checkPublishedPackageDocs,
  findInternalLeakageHits,
  isNonStubReadme,
  parseCircleReleasePackageLists,
  parseCircleReleasePackages,
  referencePageForPackage,
} from "./docs-audit";

describe("docs-audit helpers", () => {
  it("parses every CircleCI release package list", () => {
    const yaml = `
      - run:
          command: |
            packages=(
              api test blocks
              mcp-server cli
            )
      - run:
          command: |
            packages=(
              api test blocks mcp-server
            )
            for package in api test blocks mcp-server cli; do
              echo "$package"
            done
`;
    expect(parseCircleReleasePackageLists(yaml)).toEqual([
      ["api", "blocks", "cli", "mcp-server", "test"],
      ["api", "blocks", "mcp-server", "test"],
      ["api", "blocks", "cli", "mcp-server", "test"],
    ]);
    expect(parseCircleReleasePackages(yaml)).toEqual([
      "api",
      "blocks",
      "cli",
      "mcp-server",
      "test",
    ]);
  });

  it("maps mcp-server and other packages to their reference pages", () => {
    expect(referencePageForPackage("mcp-server")).toBe("docs/reference/mcp-server.md");
    expect(referencePageForPackage("feature-flags")).toBe("docs/reference/feature-flags.md");
  });

  it("rejects stub READMEs without ## Install", () => {
    expect(isNonStubReadme("short\n")).toBe(false);
    const body = `${"line\n".repeat(31)}## Install\n`;
    expect(isNonStubReadme(body)).toBe(true);
  });

  it("detects internal leakage strings", () => {
    expect(findInternalLeakageHits("see .cursor/rules/api")).toEqual([".cursor/rules"]);
    expect(findInternalLeakageHits("project flourish-terreno")).toEqual(["flourish-terreno"]);
    expect(findInternalLeakageHits("https://github.com/TerrenoLabs/terreno")).toEqual([]);
    expect(findInternalLeakageHits("Slack webhook")).toEqual([]);
  });

  it("names the package when README.md is missing", () => {
    const issues = checkPublishedPackageDocs({
      packageDirs: ["feature-flags"],
      repoRoot: "/tmp/does-not-exist-docs-audit",
    });
    expect(issues.some((issue) => issue.message.includes("feature-flags"))).toBe(true);
    expect(issues.some((issue) => issue.message.includes("missing README.md"))).toBe(true);
  });

  it("skips allowlisted leakage hits only on the allowlisted page", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "docs-audit-"));
    mkdirSync(join(repoRoot, "docs/explanation"), {recursive: true});
    const allowedPage = join(repoRoot, "docs/explanation/agent-guidelines.md");
    const otherPage = join(repoRoot, "docs/explanation/other.md");
    writeFileSync(
      allowedPage,
      "rulesync writes .cursor/rules and .claude/rules; bucket flourish-terreno-x\n"
    );
    writeFileSync(otherPage, "see .cursor/rules\n");

    const issues = checkInternalLeakage({filePaths: [allowedPage, otherPage], repoRoot});

    expect(issues.map((issue) => issue.message)).toEqual([
      "Internal leakage in docs/explanation/agent-guidelines.md: flourish-terreno",
      "Internal leakage in docs/explanation/other.md: .cursor/rules",
    ]);
  });
});
