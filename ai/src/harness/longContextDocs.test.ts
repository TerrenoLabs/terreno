import {describe, expect, it} from "bun:test";
import {existsSync, readFileSync} from "node:fs";
import {resolve} from "node:path";

const repoRoot = resolve(__dirname, "../../..");

const readDoc = (relativePath: string): string => {
  const absolutePath = resolve(repoRoot, relativePath);
  expect(existsSync(absolutePath)).toBe(true);
  return readFileSync(absolutePath, "utf8");
};

const REFERENCE = "docs/reference/ai-harness.md";
const EXPLANATION = "docs/explanation/durable-agent-harness.md";
const HOW_TO = "docs/how-to/build-a-durable-workflow.md";
// The 58.4.0 release assembly moved the unreleased fragment into CHANGELOG.md.
const CHANGELOG = "CHANGELOG.md";
const TASKS = "docs/tasks/durable-agent-harness.md";

const NEW_EXPORTS = [
  "compact",
  "context",
  "historySearch",
  "search_history",
  "toolControl",
  "reset",
  "fork",
  "defineDoc",
  "docState",
  "docHistory",
  "rewindDoc",
];

const NEW_EVENT_TYPES = [
  "context.compacted",
  "context.reset",
  "conversation.forked",
  "doc.updated",
];

describe("long-context harness docs", () => {
  it("reference documents every new export", () => {
    const reference = readDoc(REFERENCE);
    const missing = NEW_EXPORTS.filter((name) => !reference.includes(`\`${name}`));
    expect(missing).toEqual([]);
  });

  it("reference documents the four new event types", () => {
    const reference = readDoc(REFERENCE);
    const missing = NEW_EVENT_TYPES.filter((type) => !reference.includes(type));
    expect(missing).toEqual([]);
  });

  it("explanation has a Long context section covering boundaries and placement", () => {
    const explanation = readDoc(EXPLANATION);
    expect(explanation).toMatch(/^#{2,3} Long context\s*$/m);
    expect(explanation.toLowerCase()).toContain("boundary");
    expect(explanation.toLowerCase()).toContain("placement");
  });

  it("how-to teaches keeping an agent inside its context window", () => {
    const howTo = readDoc(HOW_TO);
    expect(howTo).toMatch(/^#{2,3} Keep a long-running agent inside its context window\s*$/m);
  });

  it("how-to says compactionModel must be a provider already approved for the agent's data", () => {
    const howTo = readDoc(HOW_TO);
    expect(howTo).toContain("compactionModel");
    expect(howTo).toMatch(/already approved/i);
  });

  it("changelog lists the feature as an Added entry", () => {
    const changelog = readDoc(CHANGELOG);
    const entry = changelog
      .split("\n")
      .find((line) => line.includes("`@terreno/ai/harness` keeps long conversations"));
    expect(entry).toContain("defineDoc");
    expect(entry).toContain("compact");
    const before = changelog.slice(0, changelog.indexOf(entry ?? ""));
    expect(before.slice(before.lastIndexOf("\n### ")).startsWith("\n### Added")).toBe(true);
  });

  it("parent task list marks tasks 3.1 to 3.4 done", () => {
    const tasks = readDoc(TASKS);
    for (const id of ["3.1", "3.2", "3.3", "3.4"]) {
      expect(tasks).toMatch(new RegExp(`- \\[x\\] \\*\\*Task ${id.replace(".", "\\.")}\\*\\*`));
    }
  });
});
