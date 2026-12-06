import {describe, expect, test} from "bun:test";

import {
  agentEnvironment,
  agentResultText,
  buildCheckPrompt,
  buildPatchSection,
  buildSweepPrompt,
  CHECK_COMMENT_MARKER,
  checkSkipReason,
  codeCommits,
  excerptDoc,
  exportedNamesInPatch,
  extractJsonObject,
  extractShaMarker,
  foreignCommits,
  githubRepository,
  hasSweepWork,
  isCodePath,
  isDocPage,
  newViolations,
  parseCheckResult,
  parseGitLog,
  parsePorcelainZ,
  partitionSweepChanges,
  redactSecrets,
  renderCheckComment,
  renderShaMarker,
  renderSweepPrBody,
  SWEEP_AUTHOR,
  SWEEP_BRANCH,
  selectCandidateDocs,
  unresolvedDrift,
} from "./lib";

const pullRequest = {body: "Adds a thing.", headRef: "add-thing", number: 42, title: "Add thing"};

describe("isDocPage", () => {
  test("accepts the Diátaxis folders, READMEs, CONTRIBUTING and SECURITY", () => {
    for (const path of [
      "docs/how-to/create-a-model.md",
      "docs/reference/api.md",
      "docs/tutorials/build-a-todo-app.md",
      "docs/explanation/x/y.md",
      "docs/testing/e2e.md",
      "docs/user-guide/todos.md",
      "docs/README.md",
      "README.md",
      "api/README.md",
      "CONTRIBUTING.md",
      "SECURITY.md",
    ]) {
      expect(isDocPage(path)).toBe(true);
    }
  });

  test("rejects history, generated rules, code, and nested READMEs", () => {
    for (const path of [
      "docs/plans/2026-11-13-docs-match-the-code.md",
      "docs/specs/x-design.md",
      "docs/regression/docs.md",
      "docs/audits/a.md",
      ".rulesync/rules/00-root.md",
      "CLAUDE.md",
      "CHANGELOG.md",
      "api/src/api.ts",
      "api/src/nested/README.md",
      "docs/how-to/image.png",
    ]) {
      expect(isDocPage(path)).toBe(false);
    }
  });
});

describe("isCodePath", () => {
  test("accepts package and example-app source", () => {
    expect(isCodePath("api/src/api.ts")).toBe(true);
    expect(isCodePath("ui/src/Button.tsx")).toBe(true);
    expect(isCodePath("example-frontend/app/login.tsx")).toBe(true);
    expect(isCodePath("example-frontend/components/Todo.tsx")).toBe(true);
  });

  test("rejects tests, mocks, fixtures, generated SDKs, dist, and non-source", () => {
    for (const path of [
      "api/src/api.test.ts",
      "ui/src/Button.spec.tsx",
      "api/src/__tests__/x.ts",
      "api/src/tests/bunSetup.ts",
      "api/src/__mocks__/sentry.ts",
      "scripts/check-docs-code/__fixtures__/a.ts",
      "example-frontend/store/apiSdk.ts",
      "example-frontend/store/syncDbSdk.ts",
      "api/dist/index.d.ts",
      "api/package.json",
      "docs/how-to/x.md",
      "scripts/docs-agent/lib.ts",
      ".github/scripts/x.ts",
    ]) {
      expect(isCodePath(path)).toBe(false);
    }
  });
});

describe("exportedNamesInPatch", () => {
  test("finds added and removed declarations of every kind", () => {
    const patch = [
      "@@ -1,3 +1,9 @@",
      "+export const addThing = () => 1;",
      "-export function oldThing() {}",
      "+export async function fetchThing() {}",
      "+export class ThingApp {}",
      "+export interface ThingOptions {}",
      "+export type ThingId = string;",
      "+export enum Mode {}",
      "+export default function DefaultThing() {}",
      "+export declare const declared: number;",
      " export const unchanged = 1;",
      "+const notExported = 2;",
    ].join("\n");
    expect(exportedNamesInPatch(patch)).toEqual([
      "DefaultThing",
      "Mode",
      "ThingApp",
      "ThingId",
      "ThingOptions",
      "addThing",
      "declared",
      "fetchThing",
      "oldThing",
    ]);
  });

  test("reads export lists, aliases, and type-only members", () => {
    const patch =
      "+export {alpha, beta as gamma, type Delta} from './x';\n-export type {Epsilon} from './y';";
    expect(exportedNamesInPatch(patch)).toEqual(["Delta", "Epsilon", "alpha", "gamma"]);
  });

  test("ignores file headers and context lines", () => {
    expect(exportedNamesInPatch("--- a/x.ts\n+++ b/x.ts\n export const keep = 1;")).toEqual([]);
  });
});

describe("selectCandidateDocs", () => {
  const docs = [
    {content: "# API\nmodelRouter", path: "docs/reference/api.md"},
    {content: "# api readme", path: "api/README.md"},
    {content: "Uses addThing and ThingApp.", path: "docs/how-to/things.md"},
    {content: "Uses addThing only.", path: "docs/how-to/one-thing.md"},
    {content: "Nothing relevant. Mode is short.", path: "docs/how-to/other.md"},
  ];

  test("puts package pages first, then pages by number of changed names", () => {
    const picked = selectCandidateDocs({
      codePaths: ["api/src/api.ts"],
      docs,
      names: ["addThing", "ThingApp", "Mode"],
    });
    expect(picked.map((doc) => doc.path)).toEqual([
      "api/README.md",
      "docs/reference/api.md",
      "docs/how-to/things.md",
      "docs/how-to/one-thing.md",
    ]);
    expect(picked[1]?.reasons).toEqual(["page for package `api`"]);
    expect(picked[2]?.reasons).toEqual(["mentions `addThing`, `ThingApp`"]);
  });

  test("skips names too short to be a signal and matches whole words only", () => {
    const picked = selectCandidateDocs({
      codePaths: ["ui/src/x.ts"],
      docs: [...docs, {content: "addThingLater", path: "docs/how-to/partial.md"}],
      names: ["Mode", "addThing"],
    });
    expect(picked.map((doc) => doc.path)).not.toContain("docs/how-to/other.md");
    expect(picked.map((doc) => doc.path)).not.toContain("docs/how-to/partial.md");
  });

  test("cuts a long package page so later pages still fit", () => {
    const long = {
      content: `# Big\n${"x".repeat(200)}\n## Uses addThing\nhere`,
      path: "docs/reference/api.md",
    };
    const picked = selectCandidateDocs({
      codePaths: ["api/src/api.ts"],
      docs: [long, docs[2] as {content: string; path: string}],
      maxPageCharacters: 120,
      names: ["addThing"],
    });
    expect(picked.map((doc) => doc.path)).toEqual([
      "docs/reference/api.md",
      "docs/how-to/things.md",
    ]);
    expect(picked[0]?.content.length).toBeLessThanOrEqual(120 + "\n[... truncated]".length);
  });

  test("respects the page cap and truncates at the character budget", () => {
    const picked = selectCandidateDocs({
      codePaths: ["api/src/api.ts"],
      docs,
      maxCharacters: 25,
      maxDocs: 3,
      names: ["addThing"],
    });
    expect(picked.length).toBeLessThanOrEqual(3);
    expect(picked[0]?.content).toBe("# api readme");
    expect(picked[1]?.content).toContain("[... truncated]");
    expect(picked).toHaveLength(2);
  });
});

describe("excerptDoc", () => {
  const page = [
    "# Ref\nIntro text.",
    "## Alpha\nUses alphaThing.",
    "## Beta\nNothing here.",
    "### Gamma\nUses gammaThing.",
  ].join("\n");

  test("returns a page that fits unchanged", () => {
    expect(excerptDoc({content: page, maxCharacters: 1000, names: []})).toBe(page);
  });

  test("keeps the intro and matching sections, and outlines the rest", () => {
    const excerpt = excerptDoc({content: page, maxCharacters: 90, names: ["gammaThing"]});
    expect(excerpt).toContain("Intro text.");
    expect(excerpt).toContain("### Gamma\nUses gammaThing.");
    expect(excerpt).not.toContain("Uses alphaThing");
    expect(excerpt).toContain("[Sections not shown: Alpha; Beta]");
  });

  test("truncates matching sections that still do not fit, keeping the outline", () => {
    const excerpt = excerptDoc({content: page, maxCharacters: 50, names: ["alphaThing"]});
    expect(excerpt).toContain("[... truncated]");
    expect(excerpt.endsWith("[Sections not shown: Beta; Gamma]")).toBe(true);
  });

  test("omits the outline when every section matched", () => {
    const excerpt = excerptDoc({
      content: page,
      maxCharacters: page.length - 1,
      names: ["alphaThing", "gammaThing", "Nothing"],
    });
    expect(excerpt).not.toContain("Sections not shown");
  });
});

describe("checkSkipReason", () => {
  test("skips the sweep's own PR", () => {
    expect(
      checkSkipReason({
        files: [{filename: "api/src/api.ts", status: "modified"}],
        pullRequest: {...pullRequest, headRef: SWEEP_BRANCH},
      })
    ).toBe("this is the weekly docs sweep PR");
  });

  test("skips PRs that change no package source", () => {
    expect(
      checkSkipReason({
        files: [
          {filename: "docs/how-to/x.md", status: "modified"},
          {filename: "api/src/api.test.ts", status: "modified"},
        ],
        pullRequest,
      })
    ).toBe("no package source changed");
  });

  test("runs when package source changed", () => {
    expect(
      checkSkipReason({files: [{filename: "api/src/api.ts", status: "modified"}], pullRequest})
    ).toBeNull();
  });
});

describe("buildPatchSection", () => {
  test("includes patches that fit and lists the rest", () => {
    const section = buildPatchSection(
      [
        {filename: "a.ts", patch: "+a", status: "added"},
        {filename: "b.ts", patch: "+".repeat(500), status: "modified"},
        {filename: "c.png", status: "added"},
      ],
      200
    );
    expect(section).toContain("### a.ts (added)");
    expect(section).toContain("(no patch: binary or too large)");
    expect(section).toContain("Patches omitted for size: b.ts");
  });
});

describe("buildCheckPrompt", () => {
  test("carries the schema, the PR, the patches, the PR's doc edits, and candidates", () => {
    const prompt = buildCheckPrompt({
      candidates: [
        {content: "Doc body", path: "docs/reference/api.md", reasons: ["page for package `api`"]},
      ],
      codeFiles: [{filename: "api/src/api.ts", patch: "+export const x = 1;", status: "modified"}],
      docFiles: [{filename: "docs/how-to/x.md", patch: "+new text", status: "modified"}],
      pullRequest,
    });
    expect(prompt).toContain('"findings"');
    expect(prompt).toContain("## Pull request #42: Add thing");
    expect(prompt).toContain("+export const x = 1;");
    expect(prompt).toContain("### docs/how-to/x.md (modified)");
    expect(prompt).toContain("### docs/reference/api.md\nPicked because: page for package `api`");
  });

  test("says so when there are no doc edits or candidates", () => {
    const prompt = buildCheckPrompt({candidates: [], codeFiles: [], docFiles: [], pullRequest});
    expect(prompt).toContain("## Docs this PR changes\n\nNone.");
    expect(prompt).toContain("No existing page names the changed package");
  });
});

describe("agent output parsing", () => {
  test("agentResultText unwraps the CLI envelope and passes raw text through", () => {
    expect(agentResultText('{"type":"result","result":"hello"}')).toBe("hello");
    expect(agentResultText("  plain text  ")).toBe("plain text");
    expect(agentResultText('{"other":1}')).toBe('{"other":1}');
  });

  test("extractJsonObject handles fences, prose, and missing objects", () => {
    expect(extractJsonObject('Here:\n```json\n{"a":1}\n```')).toBe('{"a":1}');
    expect(extractJsonObject('prefix {"a":{"b":2}} suffix')).toBe('{"a":{"b":2}}');
    expect(() => extractJsonObject("no json")).toThrow("did not contain a JSON object");
  });

  test("parseCheckResult validates the schema", () => {
    expect(parseCheckResult('{"summary":"Docs keep up.","findings":[]}')).toEqual({
      findings: [],
      summary: "Docs keep up.",
    });
    expect(() => parseCheckResult('{"summary":"","findings":[]}')).toThrow();
    expect(() => parseCheckResult('{"findings":[{"doc":"x"}],"summary":"s"}')).toThrow();
  });
});

describe("redactSecrets and agentEnvironment", () => {
  test("redacts every occurrence of long secrets and ignores short or missing ones", () => {
    expect(
      redactSecrets("tok ghp_abcdefgh and ghp_abcdefgh, abc", ["ghp_abcdefgh", "abc", undefined])
    ).toBe("tok [redacted] and [redacted], abc");
  });

  test("passes only allowlisted variables to the agent", () => {
    expect(
      agentEnvironment({
        CIRCLE_TOKEN: "c",
        CURSOR_API_KEY: "k",
        GITHUB_TOKEN: "g",
        HOME: "/home/x",
        PATH: "/bin",
        REPO_ADMIN_TOKEN: "r",
        TERM: undefined,
      })
    ).toEqual({CURSOR_API_KEY: "k", HOME: "/home/x", PATH: "/bin"});
  });
});

describe("sticky comment", () => {
  test("sha marker round-trips and tolerates missing or broken markers", () => {
    expect(extractShaMarker(`x ${renderShaMarker("abc123")} y`)).toBe("abc123");
    expect(extractShaMarker(null)).toBeNull();
    expect(extractShaMarker("no marker")).toBeNull();
    expect(extractShaMarker("<!-- docs-check-head-sha:abc")).toBeNull();
  });

  test("renders a pass", () => {
    const body = renderCheckComment({
      candidates: [],
      headSha: "0123456789abcdef",
      result: {findings: [], summary: "No docs change needed."},
    });
    expect(body.startsWith(CHECK_COMMENT_MARKER)).toBe(true);
    expect(extractShaMarker(body)).toBe("0123456789abcdef");
    expect(body).toContain("✅ No docs change needed.");
    expect(body).toContain("Compared `01234567` with no existing page");
    expect(body).toContain("never blocks a merge");
  });

  test("renders findings as a table and escapes pipes and newlines", () => {
    const body = renderCheckComment({
      candidates: [{content: "", path: "docs/reference/api.md", reasons: []}],
      headSha: "abc",
      result: {
        findings: [
          {doc: "docs/reference/api.md", reason: "Removes a|b\noption", suggestion: "Drop it."},
        ],
        summary: "One page is stale.",
      },
    });
    expect(body).toContain("📝 One page is stale.");
    expect(body).toContain("| `docs/reference/api.md` | Removes a\\|b option | Drop it. |");
    expect(body).toContain("with `docs/reference/api.md`.");
  });

  test("escapes backslashes before pipes so a cell cannot break the table", () => {
    const body = renderCheckComment({
      candidates: [],
      headSha: "abc",
      result: {findings: [{doc: "d.md", reason: "a\\|b", suggestion: "s"}], summary: "x"},
    });
    expect(body).toContain("| `d.md` | a\\\\\\|b | s |");
  });
});

describe("sweep helpers", () => {
  test("parseGitLog reads records and codeCommits keeps only source changes", () => {
    const log =
      "\u001eaaa\u001fAdd thing\n\napi/src/api.ts\napi/src/api.test.ts\n" +
      "\u001ebbb\u001fDocs only\n\ndocs/how-to/x.md\n" +
      "\u001eccc\u001fNo files\n";
    const commits = parseGitLog(log);
    expect(commits).toEqual([
      {files: ["api/src/api.ts", "api/src/api.test.ts"], sha: "aaa", subject: "Add thing"},
      {files: ["docs/how-to/x.md"], sha: "bbb", subject: "Docs only"},
      {files: [], sha: "ccc", subject: "No files"},
    ]);
    expect(codeCommits(commits)).toEqual([
      {files: ["api/src/api.ts"], sha: "aaa", subject: "Add thing"},
    ]);
  });

  test("hasSweepWork is false only with nothing to do", () => {
    expect(hasSweepWork({auditErrors: [], commits: [], violations: []})).toBe(false);
    expect(hasSweepWork({auditErrors: ["x"], commits: [], violations: []})).toBe(true);
    expect(
      hasSweepWork({auditErrors: [], commits: [], violations: [{file: "a", line: 1, message: "m"}]})
    ).toBe(true);
    expect(
      hasSweepWork({
        auditErrors: [],
        commits: [{files: ["a"], sha: "s", subject: "x"}],
        violations: [],
      })
    ).toBe(true);
  });

  test("buildSweepPrompt lists inputs, caps files per commit, and notes unlisted commits", () => {
    const files = Array.from({length: 20}, (_, index) => `api/src/f${index}.ts`);
    const commits = Array.from({length: 61}, (_, index) => ({
      files,
      sha: `sha${index}`.padEnd(12, "0"),
      subject: `Commit ${index}`,
    }));
    const prompt = buildSweepPrompt({
      auditErrors: ["Internal leakage in docs/x.md: a.run.app"],
      commits,
      violations: [{file: "docs/how-to/x.md", line: 3, message: "setupServer was removed"}],
    });
    expect(prompt).toContain("- docs/how-to/x.md:3: setupServer was removed");
    expect(prompt).toContain("- Internal leakage in docs/x.md: a.run.app");
    expect(prompt).toContain("- sha0000000 Commit 0");
    expect(prompt).toContain("(+5 more)");
    expect(prompt).toContain("1 older commits not listed.");
    expect(prompt).toContain("Do not run git");
  });

  test("buildSweepPrompt says None for empty inputs", () => {
    const prompt = buildSweepPrompt({auditErrors: [], commits: [], violations: []});
    expect(prompt.match(/None\./g)).toHaveLength(3);
  });

  test("partitionSweepChanges keeps doc pages and rejects everything else", () => {
    expect(
      partitionSweepChanges(["api/src/api.ts", "docs/how-to/x.md", "README.md", "CLAUDE.md"])
    ).toEqual({kept: ["README.md", "docs/how-to/x.md"], rejected: ["CLAUDE.md", "api/src/api.ts"]});
  });

  test("parsePorcelainZ reads modified, untracked, and renamed paths", () => {
    const output = " M docs/a.md\0?? docs/new.md\0R  docs/renamed.md\0docs/old.md\0";
    expect(parsePorcelainZ(output)).toEqual(["docs/a.md", "docs/new.md", "docs/renamed.md"]);
  });

  test("newViolations counts duplicates and ignores line moves", () => {
    const before = [
      {file: "a.md", line: 1, message: "m"},
      {file: "a.md", line: 9, message: "m"},
    ];
    const after = [
      {file: "a.md", line: 2, message: "m"},
      {file: "a.md", line: 3, message: "m"},
      {file: "a.md", line: 4, message: "m"},
      {file: "b.md", line: 1, message: "m"},
    ];
    expect(newViolations(before, after)).toEqual([
      {file: "a.md", line: 4, message: "m"},
      {file: "b.md", line: 1, message: "m"},
    ]);
  });

  test("renderSweepPrBody has the approval headings and a marked table", () => {
    const body = renderSweepPrBody({
      agentSummary: "- docs/how-to/x.md: drop setupServer",
      changedPages: ["docs/how-to/x.md"],
      date: "2026-12-07",
      inputs: {
        auditErrors: [],
        commits: [{files: ["api/src/a.ts"], sha: "s", subject: "x"}],
        violations: [{file: "docs/how-to/x.md", line: 1, message: "m"}],
      },
      runUrl: "https://circleci.com/run/1",
      unresolved: [],
    });
    expect(body).toContain("## Why");
    expect(body).toContain("## What changed");
    expect(body).toContain("## Verification");
    expect(body).toContain(
      "(1 code commit), 1 `check:docs-code` violation, and 0 docs-audit errors"
    );
    expect(body).toContain("([run](https://circleci.com/run/1))");
    expect(body).toContain("- `docs/how-to/x.md`");
    expect(body).toContain("| ✅ | `bun run check:docs-code` and the docs audit → clean |");
    expect(body).toContain("| ⚠️ |");
    expect(body).not.toContain("<details>");
  });

  test("renderSweepPrBody lists drift the sweep could not fix", () => {
    const body = renderSweepPrBody({
      agentSummary: "",
      changedPages: [],
      date: "2026-12-07",
      inputs: {auditErrors: ["a", "b"], commits: [], violations: []},
      runUrl: "",
      unresolved: ["check:docs-code .rulesync/rules/x.md:2: m", "docs-audit leak"],
    });
    expect(body).toContain("2 finding(s) left, none added by this PR");
    expect(body).toContain("- check:docs-code .rulesync/rules/x.md:2: m");
    expect(body).toContain("- docs-audit leak");
    expect(body).toContain(
      "(0 code commits), 0 `check:docs-code` violations, and 2 docs-audit errors"
    );
    expect(body).not.toContain("[run]");
  });

  test("unresolvedDrift lists violations then audit errors", () => {
    expect(
      unresolvedDrift({
        auditErrors: ["Internal leakage in README.md: a.run.app"],
        violations: [{file: "a.md", line: 3, message: "m"}],
      })
    ).toEqual(["check:docs-code a.md:3: m", "docs-audit Internal leakage in README.md: a.run.app"]);
    expect(unresolvedDrift({auditErrors: [], violations: []})).toEqual([]);
  });

  test("foreignCommits returns commits a person pushed to the sweep branch", () => {
    expect(
      foreignCommits([
        {authorName: SWEEP_AUTHOR, sha: "a"},
        {authorName: "Reviewer", sha: "b"},
      ])
    ).toEqual([{authorName: "Reviewer", sha: "b"}]);
    expect(foreignCommits([{authorName: SWEEP_AUTHOR, sha: "a"}])).toEqual([]);
  });
});

describe("githubRepository", () => {
  test("reads the owner and repo from the PR URL, not CircleCI's project names", () => {
    expect(
      githubRepository({
        CIRCLE_PROJECT_REPONAME: "Terreno",
        CIRCLE_PROJECT_USERNAME: "Terreno",
        CIRCLE_PULL_REQUEST: "https://github.com/TerrenoLabs/terreno/pull/1780",
      })
    ).toEqual({owner: "TerrenoLabs", repo: "terreno"});
  });

  test("falls back to GITHUB_REPOSITORY, then to this repository", () => {
    expect(githubRepository({GITHUB_REPOSITORY: "acme/widgets"})).toEqual({
      owner: "acme",
      repo: "widgets",
    });
    expect(
      githubRepository({CIRCLE_PROJECT_REPONAME: "Terreno", CIRCLE_PROJECT_USERNAME: "Terreno"})
    ).toEqual({owner: "TerrenoLabs", repo: "terreno"});
  });
});
