import {afterEach, beforeEach, describe, expect, it} from "bun:test";
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";

import {findReports, writeStoryHealth} from "./writeStoryHealth";

let dir: string;

const writeJson = (path: string, value: unknown): void => {
  writeFileSync(path, JSON.stringify(value));
};

const passingWeb = (id: string): unknown => ({
  results: [
    {
      checks: {accessibility: "pass", interaction: "pass", render: "pass"},
      errors: [],
      id,
      warnings: [],
    },
  ],
  skipped: [],
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "story-health-"));
  mkdirSync(join(dir, "web"));
  mkdirSync(join(dir, "snap"));
});

afterEach(() => {
  rmSync(dir, {force: true, recursive: true});
});

const args = (): string[] => [
  `--web-dir=${join(dir, "web")}`,
  `--snapshots-dir=${join(dir, "snap")}`,
  `--out=${join(dir, "story-health.json")}`,
  `--junit=${join(dir, "junit/story-health.xml")}`,
  `--summary=${join(dir, "summary.md")}`,
];

describe("findReports", () => {
  it("finds report.json and every shard report, sorted", () => {
    writeJson(join(dir, "web", "report-2-of-2.json"), {});
    writeJson(join(dir, "web", "report-1-of-2.json"), {});
    writeJson(join(dir, "web", "other.json"), {});
    writeFileSync(join(dir, "web", "a.png"), "");
    expect(findReports(join(dir, "web")).map((path) => path.split("/").pop())).toEqual([
      "report-1-of-2.json",
      "report-2-of-2.json",
    ]);
    expect(findReports(join(dir, "missing"))).toEqual([]);
  });
});

describe("writeStoryHealth", () => {
  it("merges shard reports into the health file, JUnit, and summary and passes", () => {
    writeJson(join(dir, "web", "report-1-of-2.json"), passingWeb("A / one"));
    writeJson(join(dir, "web", "report-2-of-2.json"), passingWeb("B / two"));
    writeJson(join(dir, "snap", "report-1-of-2.json"), {
      results: [{id: "A / one", status: "match"}],
      skipped: [],
    });
    writeJson(join(dir, "snap", "report-2-of-2.json"), {
      results: [{id: "B / two", status: "match"}],
      skipped: [],
    });
    expect(writeStoryHealth(args())).toBe(0);
    const health = JSON.parse(readFileSync(join(dir, "story-health.json"), "utf8"));
    expect(health.stories["A / one"].web.visual).toBe("pass");
    expect(health.stories["B / two"].web.render).toBe("pass");
    expect(readFileSync(join(dir, "junit/story-health.xml"), "utf8")).toContain("<testsuites");
    expect(readFileSync(join(dir, "summary.md"), "utf8")).toContain("No failed stories.");
  });

  it("exits 1 and names the failed story when a check failed", () => {
    writeJson(join(dir, "web", "report.json"), passingWeb("A / one"));
    writeJson(join(dir, "snap", "report.json"), {
      results: [{id: "A / one", message: "3 pixels differ", status: "mismatch"}],
      skipped: [],
    });
    expect(writeStoryHealth(args())).toBe(1);
    expect(readFileSync(join(dir, "summary.md"), "utf8")).toContain("`A / one` (web): visual");
  });

  it("exits 1 when no web report exists", () => {
    expect(writeStoryHealth(args())).toBe(1);
  });

  it("rejects an unknown argument", () => {
    expect(() => writeStoryHealth(["--nope"])).toThrow(/Unknown argument/);
  });
});
