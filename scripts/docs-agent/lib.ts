/**
 * Pure helpers for the two docs agents that run in CircleCI:
 *
 * - `sweep.ts` (weekly, on master): fixes docs drift and opens one rolling `docs-sweep` PR.
 * - `check.ts` (every PR): compares the PR's code changes with the docs pages that cover them
 *   and posts one sticky comment. It never fails the build.
 *
 * Everything here is deterministic and tested; the scripts only add git, the agent CLI, and
 * the GitHub API around it. See docs/how-to/circleci.md (Docs agents).
 */
import {z} from "zod";

/** Branch the weekly sweep force-pushes; the PR check skips PRs from it. */
export const SWEEP_BRANCH = "docs-sweep";

export const CHECK_COMMENT_MARKER = "<!-- docs-check -->";
const CHECK_SHA_MARKER_PREFIX = "<!-- docs-check-head-sha:";
const CHECK_SHA_MARKER_SUFFIX = " -->";

/** Total characters of candidate doc text sent to the PR check model. */
const MAX_DOC_CHARACTERS = 80_000;
/** Total characters of code patches sent to the PR check model. */
const MAX_PATCH_CHARACTERS = 60_000;
/** Most candidate pages the PR check reads. */
const MAX_CANDIDATE_DOCS = 12;
/** Most characters of one page; a longer page is cut to the sections that name changed exports. */
const MAX_PAGE_CHARACTERS = 16_000;
/** Names shorter than this match too many unrelated pages to be a signal. */
const MIN_NAME_LENGTH = 5;

/** Environment variables the agent process may see. Tokens for GitHub never reach it. */
const AGENT_ENV_ALLOWLIST = [
  "CURSOR_API_KEY",
  "CURSOR_MODEL",
  "HOME",
  "LANG",
  "LC_ALL",
  "PATH",
  "TERM",
  "TMPDIR",
  "USER",
];

/**
 * Doc pages the weekly sweep may edit. History (plans, specs, scans, audits, regression
 * suites) and generated agent rules are out of scope.
 */
const SWEEP_EDITABLE_PATTERNS: RegExp[] = [
  /^docs\/(tutorials|how-to|reference|explanation|testing|user-guide)\/.+\.md$/,
  /^docs\/README\.md$/,
  /^README\.md$/,
  /^[^/]+\/README\.md$/,
  /^CONTRIBUTING\.md$/,
  /^SECURITY\.md$/,
];

/** Doc pages the PR check may cite. Same set the sweep edits. */
export const isDocPage = (path: string): boolean =>
  SWEEP_EDITABLE_PATTERNS.some((pattern) => pattern.test(path));

const TEST_PATH_PATTERN =
  /(\.test\.|\.spec\.|\/__tests__\/|\/tests?\/|\/__mocks__\/|\/__fixtures__\/)/;
const GENERATED_PATH_PATTERN = /(\/dist\/|\/store\/apiSdk\.ts$|\/store\/syncDbSdk\.ts$)/;

/**
 * Source a user of a package can see: a package's `src/` TypeScript, not tests or generated
 * files. Example apps count; they are documentation too.
 */
export const isCodePath = (path: string): boolean => {
  if (!/^[a-z][a-z0-9-]*\/(src|app|components|store)\/.+\.tsx?$/.test(path)) {
    return false;
  }
  return !TEST_PATH_PATTERN.test(path) && !GENERATED_PATH_PATTERN.test(path);
};

const packageOf = (path: string): string => path.split("/")[0] ?? "";

const DECLARATION_PATTERN =
  /^[+-]\s*export\s+(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:const|let|function\*?|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/;
const EXPORT_LIST_PATTERN = /^[+-]\s*export\s+(?:type\s+)?\{([^}]*)\}/;

/**
 * Exported names a unified diff adds or removes. These are the names docs pages would mention.
 */
export const exportedNamesInPatch = (patch: string): string[] => {
  const names = new Set<string>();
  for (const line of patch.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) {
      continue;
    }
    const declaration = DECLARATION_PATTERN.exec(line);
    if (declaration?.[1]) {
      names.add(declaration[1]);
      continue;
    }
    const list = EXPORT_LIST_PATTERN.exec(line);
    if (!list?.[1]) {
      continue;
    }
    for (const part of list[1].split(",")) {
      const name = part
        .trim()
        .replace(/^type\s+/, "")
        .split(/\s+as\s+/)
        .pop()
        ?.trim();
      if (name && /^[A-Za-z_$][\w$]*$/.test(name)) {
        names.add(name);
      }
    }
  }
  return [...names].sort();
};

export interface DocPage {
  path: string;
  content: string;
}

export interface CandidateDoc extends DocPage {
  /** Why this page was picked, shown to the model and in the comment. */
  reasons: string[];
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const mentionsName = (text: string, name: string): boolean =>
  new RegExp(`\\b${escapeRegExp(name)}\\b`).test(text);

/**
 * A long page cut to fit `maxCharacters`: its intro, every `##`/`###` section that names one
 * of `names`, and an outline of the sections left out, so the model still sees what the page
 * covers. A page that fits is returned whole.
 */
export const excerptDoc = ({
  content,
  maxCharacters = MAX_PAGE_CHARACTERS,
  names,
}: {
  content: string;
  maxCharacters?: number;
  names: string[];
}): string => {
  if (content.length <= maxCharacters) {
    return content;
  }
  const sections = content.split(/\n(?=#{2,3} )/);
  const [intro = "", ...rest] = sections;
  const kept = rest.filter((section) => names.some((name) => mentionsName(section, name)));
  const omitted = rest
    .filter((section) => !kept.includes(section))
    .map((section) => section.split("\n")[0] ?? "");
  const outline =
    omitted.length > 0
      ? `\n\n[Sections not shown: ${omitted.map((h) => h.replace(/^#+\s*/, "")).join("; ")}]`
      : "";
  const excerpt = [intro, ...kept].join("\n");
  const room = Math.max(0, maxCharacters - outline.length);
  return `${excerpt.length > room ? `${excerpt.slice(0, room)}\n[... truncated]` : excerpt}${outline}`;
};

/**
 * Picks the pages most likely to describe the changed code: each changed package's reference
 * page and README first, then pages naming an export the diff adds or removes, ranked by how
 * many such names they mention. Bounded by `maxDocs` pages, `maxPageCharacters` per page (see
 * `excerptDoc`), and `maxCharacters` in total.
 */
export const selectCandidateDocs = ({
  codePaths,
  docs,
  maxCharacters = MAX_DOC_CHARACTERS,
  maxDocs = MAX_CANDIDATE_DOCS,
  maxPageCharacters = MAX_PAGE_CHARACTERS,
  names,
}: {
  codePaths: string[];
  docs: DocPage[];
  maxCharacters?: number;
  maxDocs?: number;
  maxPageCharacters?: number;
  names: string[];
}): CandidateDoc[] => {
  const packages = [...new Set(codePaths.map(packageOf))].sort();
  const packageByPage = new Map(
    packages.flatMap((name) => [
      [`docs/reference/${name}.md`, name],
      [`${name}/README.md`, name],
    ])
  );
  const usableNames = names.filter((name) => name.length >= MIN_NAME_LENGTH);
  const scored = docs
    .map((doc) => {
      const reasons: string[] = [];
      const packageName = packageByPage.get(doc.path);
      if (packageName) {
        reasons.push(`page for package \`${packageName}\``);
      }
      const mentioned = usableNames.filter((name) => mentionsName(doc.content, name));
      if (mentioned.length > 0) {
        reasons.push(`mentions ${mentioned.map((name) => `\`${name}\``).join(", ")}`);
      }
      return {doc, isPackagePage: packageName !== undefined, mentioned: mentioned.length, reasons};
    })
    .filter((entry) => entry.reasons.length > 0)
    .sort(
      (a, b) =>
        Number(b.isPackagePage) - Number(a.isPackagePage) ||
        b.mentioned - a.mentioned ||
        a.doc.path.localeCompare(b.doc.path)
    );

  const selected: CandidateDoc[] = [];
  let budget = maxCharacters;
  for (const entry of scored) {
    if (selected.length >= maxDocs || budget <= 0) {
      break;
    }
    const content = excerptDoc({
      content: entry.doc.content,
      maxCharacters: Math.min(maxPageCharacters, budget),
      names: usableNames,
    });
    budget -= content.length;
    selected.push({content, path: entry.doc.path, reasons: entry.reasons});
  }
  return selected;
};

export interface ChangedFile {
  filename: string;
  patch?: string;
  status: string;
}

export interface PullRequestSummary {
  body: string;
  headRef: string;
  number: number;
  title: string;
}

/** Why the PR check has nothing to do, or null when it should run. */
export const checkSkipReason = ({
  files,
  pullRequest,
}: {
  files: ChangedFile[];
  pullRequest: PullRequestSummary;
}): string | null => {
  if (pullRequest.headRef === SWEEP_BRANCH) {
    return "this is the weekly docs sweep PR";
  }
  if (!files.some((file) => isCodePath(file.filename))) {
    return "no package source changed";
  }
  return null;
};

/** Concatenates code patches up to `maxCharacters`, noting what was cut. */
export const buildPatchSection = (
  files: ChangedFile[],
  maxCharacters = MAX_PATCH_CHARACTERS
): string => {
  const parts: string[] = [];
  const omitted: string[] = [];
  let budget = maxCharacters;
  for (const file of files) {
    const section = `### ${file.filename} (${file.status})\n\`\`\`diff\n${file.patch ?? "(no patch: binary or too large)"}\n\`\`\``;
    if (section.length > budget) {
      omitted.push(file.filename);
      continue;
    }
    budget -= section.length;
    parts.push(section);
  }
  if (omitted.length > 0) {
    parts.push(`Patches omitted for size: ${omitted.join(", ")}`);
  }
  return parts.join("\n\n");
};

const DocsCheckSchema = z.object({
  findings: z
    .array(
      z.object({
        doc: z.string().min(1).describe("Repo-relative path of the page that needs an edit"),
        reason: z.string().min(1).describe("What in the diff makes the page wrong or incomplete"),
        suggestion: z.string().min(1).describe("The edit to make, in one or two sentences"),
      })
    )
    .max(10),
  summary: z.string().min(1).describe("One or two sentences on whether the docs keep up"),
});

export type DocsCheckResult = z.infer<typeof DocsCheckSchema>;

const CHECK_INSTRUCTIONS = `
You check whether a pull request's code changes leave Terreno's docs wrong or incomplete.

Use only the context below. Do not call tools, read files, or run commands.

Report a finding only when a page in "Candidate docs" (or a page the PR should add) would
mislead a reader after this PR merges: it names an API the diff removes or renames, shows a
signature or option the diff changes, or omits a user-visible feature, option, or behavior the
diff adds. Internal refactors, tests, and changes a reader cannot observe need no docs.
If the PR already edits the page correctly (see "Docs this PR changes"), do not report it.
Name the page path exactly; for a missing page, give the path it should have under docs/.
Return an empty findings array when the docs keep up.

Respond with one JSON object and nothing else (no prose, no code fences), matching this schema:
`.trim();

export const buildCheckPrompt = ({
  candidates,
  codeFiles,
  docFiles,
  pullRequest,
}: {
  candidates: CandidateDoc[];
  codeFiles: ChangedFile[];
  docFiles: ChangedFile[];
  pullRequest: PullRequestSummary;
}): string =>
  [
    CHECK_INSTRUCTIONS,
    JSON.stringify(z.toJSONSchema(DocsCheckSchema), null, 2),
    "",
    `## Pull request #${pullRequest.number}: ${pullRequest.title}`,
    "",
    pullRequest.body.slice(0, 4000),
    "",
    "## Code changes",
    "",
    buildPatchSection(codeFiles),
    "",
    "## Docs this PR changes",
    "",
    docFiles.length > 0 ? buildPatchSection(docFiles, MAX_PATCH_CHARACTERS / 2) : "None.",
    "",
    "## Candidate docs (current master)",
    "",
    candidates.length > 0
      ? candidates
          .map(
            (doc) => `### ${doc.path}\nPicked because: ${doc.reasons.join("; ")}\n\n${doc.content}`
          )
          .join("\n\n")
      : "No existing page names the changed package or its changed exports.",
  ].join("\n");

/**
 * The JSON object inside an agent's final text, tolerating code fences and stray prose.
 */
export const extractJsonObject = (text: string): string => {
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidate = fence?.[1] ?? text;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end < start) {
    throw new Error("Agent output did not contain a JSON object");
  }
  return candidate.slice(start, end + 1);
};

/**
 * The final text from the Cursor Agent CLI's `--output-format json` envelope, or the raw
 * output when it is not one.
 */
export const agentResultText = (stdout: string): string => {
  const trimmed = stdout.trim();
  try {
    const parsed = JSON.parse(trimmed) as {result?: unknown};
    if (typeof parsed.result === "string") {
      return parsed.result;
    }
  } catch {
    // Not a single JSON envelope; the caller extracts what it needs from the raw text.
  }
  return trimmed;
};

export const parseCheckResult = (agentText: string): DocsCheckResult =>
  DocsCheckSchema.parse(JSON.parse(extractJsonObject(agentText)));

/** Replaces each secret value with `[redacted]`. Values under 8 characters are ignored. */
export const redactSecrets = (text: string, secrets: (string | undefined)[]): string =>
  secrets
    .filter((secret): secret is string => typeof secret === "string" && secret.length >= 8)
    .reduce((result, secret) => result.split(secret).join("[redacted]"), text);

/**
 * The GitHub `owner/repo` this job runs for. CircleCI's `CIRCLE_PROJECT_USERNAME` and
 * `CIRCLE_PROJECT_REPONAME` name the CircleCI organization and project, which need not match
 * GitHub, so the PR URL (or `GITHUB_REPOSITORY`) decides, with this repository as the default.
 */
export const githubRepository = (
  env: Record<string, string | undefined>
): {owner: string; repo: string} => {
  const fromPullRequest = /github\.com\/([^/]+)\/([^/]+)\/pull\//.exec(
    env.CIRCLE_PULL_REQUEST ?? ""
  );
  if (fromPullRequest) {
    return {owner: fromPullRequest[1], repo: fromPullRequest[2]};
  }
  const fromActions = /^([^/\s]+)\/([^/\s]+)$/.exec(env.GITHUB_REPOSITORY ?? "");
  if (fromActions) {
    return {owner: fromActions[1], repo: fromActions[2]};
  }
  return {owner: "TerrenoLabs", repo: "terreno"};
};

/** The agent's environment: only the allowlisted variables, so GitHub tokens never reach it. */
export const agentEnvironment = (env: Record<string, string | undefined>): Record<string, string> =>
  Object.fromEntries(
    AGENT_ENV_ALLOWLIST.flatMap((key) =>
      env[key] === undefined ? [] : [[key, env[key] as string]]
    )
  );

export const renderShaMarker = (sha: string): string =>
  `${CHECK_SHA_MARKER_PREFIX}${sha}${CHECK_SHA_MARKER_SUFFIX}`;

export const extractShaMarker = (body: string | null | undefined): string | null => {
  if (!body) {
    return null;
  }
  const start = body.indexOf(CHECK_SHA_MARKER_PREFIX);
  if (start === -1) {
    return null;
  }
  const end = body.indexOf(CHECK_SHA_MARKER_SUFFIX, start + CHECK_SHA_MARKER_PREFIX.length);
  return end === -1 ? null : body.slice(start + CHECK_SHA_MARKER_PREFIX.length, end).trim();
};

/** A Markdown table cell: backslashes first, then pipes, so `a\|b` cannot reopen a column. */
const cell = (value: string): string =>
  value.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\n+/g, " ");

export const renderCheckComment = ({
  candidates,
  headSha,
  result,
}: {
  candidates: CandidateDoc[];
  headSha: string;
  result: DocsCheckResult;
}): string => {
  const lines = [CHECK_COMMENT_MARKER, renderShaMarker(headSha), "### Docs check", ""];
  if (result.findings.length === 0) {
    lines.push(`✅ ${result.summary}`);
  } else {
    lines.push(`📝 ${result.summary}`, "", "| Page | Why | Suggested edit |", "|---|---|---|");
    for (const finding of result.findings) {
      lines.push(
        `| \`${cell(finding.doc)}\` | ${cell(finding.reason)} | ${cell(finding.suggestion)} |`
      );
    }
  }
  lines.push(
    "",
    `<sub>Compared \`${headSha.slice(0, 8)}\` with ${
      candidates.length === 0
        ? "no existing page (none names the changed packages or exports)"
        : candidates.map((doc) => `\`${doc.path}\``).join(", ")
    }. Advisory only: this check never blocks a merge.</sub>`
  );
  return lines.join("\n");
};

// ---------------------------------------------------------------------------
// Weekly sweep
// ---------------------------------------------------------------------------

export interface DocsCodeViolation {
  file: string;
  line: number;
  message: string;
}

export interface RecentCommit {
  sha: string;
  subject: string;
  files: string[];
}

/**
 * Commits whose changes a reader could see: each keeps only its package source files, and
 * commits with none are dropped.
 */
export const codeCommits = (commits: RecentCommit[]): RecentCommit[] =>
  commits
    .map((commit) => ({...commit, files: commit.files.filter(isCodePath)}))
    .filter((commit) => commit.files.length > 0);

/**
 * Parses `git log --name-only --format=%x1e%H%x1f%s` output: one record per commit, the
 * header line first, then its files.
 */
export const parseGitLog = (output: string): RecentCommit[] =>
  output
    .split("\u001e")
    .map((record) => record.trim())
    .filter((record) => record !== "")
    .map((record) => {
      const [header = "", ...files] = record.split("\n");
      const [sha = "", subject = ""] = header.split("\u001f");
      return {files: files.map((file) => file.trim()).filter(Boolean), sha, subject};
    });

export interface SweepInputs {
  auditErrors: string[];
  commits: RecentCommit[];
  violations: DocsCodeViolation[];
}

export const hasSweepWork = (inputs: SweepInputs): boolean =>
  inputs.violations.length > 0 || inputs.auditErrors.length > 0 || inputs.commits.length > 0;

const MAX_COMMITS_IN_PROMPT = 60;
const MAX_FILES_PER_COMMIT = 15;

export const buildSweepPrompt = ({auditErrors, commits, violations}: SweepInputs): string => {
  const shownCommits = commits.slice(0, MAX_COMMITS_IN_PROMPT);
  return [
    "You keep Terreno's human docs true to the code. Work in this repository checkout.",
    "",
    "Rules:",
    "- Edit only these files: docs/{tutorials,how-to,reference,explanation,testing,user-guide}/**/*.md, docs/README.md, README.md, <package>/README.md, CONTRIBUTING.md, SECURITY.md. Edits anywhere else are discarded.",
    "- Read the code before you change a page. Never describe an API you have not found in the source.",
    "- Fix what is wrong or missing; do not rewrite pages for style. Keep each page's voice: plain English, active voice, short sentences.",
    "- A check finding that is intentional (a history page, an allowlisted hostname) stays as it is.",
    "- Do not run git, do not commit, and do not touch package code, tests, or generated files.",
    "- When done, run `bun run check:docs-code` and fix any violation your edits caused.",
    "- Finish with a short plain-text list of the pages you changed and why, one line each.",
    "",
    "## check:docs-code violations",
    "",
    violations.length > 0
      ? violations.map((v) => `- ${v.file}:${v.line}: ${v.message}`).join("\n")
      : "None.",
    "",
    "## docs-audit errors",
    "",
    auditErrors.length > 0 ? auditErrors.map((line) => `- ${line}`).join("\n") : "None.",
    "",
    "## Code merged since the last sweep",
    "",
    "For each commit, check whether the pages covering these files still describe the code. Update them where a reader would be misled or would miss a user-visible change.",
    "",
    shownCommits.length > 0
      ? shownCommits
          .map((commit) => {
            const files = commit.files.slice(0, MAX_FILES_PER_COMMIT);
            const more =
              commit.files.length > files.length
                ? ` (+${commit.files.length - files.length} more)`
                : "";
            return `- ${commit.sha.slice(0, 10)} ${commit.subject}\n  ${files.join(", ")}${more}`;
          })
          .join("\n")
      : "None.",
    commits.length > shownCommits.length
      ? `\n${commits.length - shownCommits.length} older commits not listed.`
      : "",
  ].join("\n");
};

/**
 * Splits `git status --porcelain` paths into the doc pages the sweep keeps and everything
 * else, which it reverts.
 */
export const partitionSweepChanges = (paths: string[]): {kept: string[]; rejected: string[]} => ({
  kept: paths.filter(isDocPage).sort(),
  rejected: paths.filter((path) => !isDocPage(path)).sort(),
});

/** Paths from `git status --porcelain=v1 -z` output, using the new path of a rename. */
export const parsePorcelainZ = (output: string): string[] => {
  const entries = output.split("\0").filter((entry) => entry !== "");
  const paths: string[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index] as string;
    const status = entry.slice(0, 2);
    paths.push(entry.slice(3));
    if (status.includes("R") || status.includes("C")) {
      // -z puts the original path of a rename or copy in the next entry.
      index += 1;
    }
  }
  return paths;
};

/** Violations after the agent ran that were not there before, keyed by file and message. */
export const newViolations = (
  before: DocsCodeViolation[],
  after: DocsCodeViolation[]
): DocsCodeViolation[] => {
  const key = (violation: DocsCodeViolation): string =>
    `${violation.file}\u0000${violation.message}`;
  const seen = new Map<string, number>();
  for (const violation of before) {
    seen.set(key(violation), (seen.get(key(violation)) ?? 0) + 1);
  }
  return after.filter((violation) => {
    const count = seen.get(key(violation)) ?? 0;
    if (count > 0) {
      seen.set(key(violation), count - 1);
      return false;
    }
    return true;
  });
};

/**
 * Drift the sweep left behind, one line each: `check:docs-code` violations and docs-audit
 * errors still present after the agent ran. The job lists these in its PR, or fails with them
 * when it has no PR to open, so drift never goes unreported.
 */
export const unresolvedDrift = ({
  auditErrors,
  violations,
}: {
  auditErrors: string[];
  violations: DocsCodeViolation[];
}): string[] => [
  ...violations.map((v) => `check:docs-code ${v.file}:${v.line}: ${v.message}`),
  ...auditErrors.map((error) => `docs-audit ${error}`),
];

/** Commit author name the sweep commits under; any other author on the branch is a person. */
export const SWEEP_AUTHOR = "terreno-circleci";

/**
 * Commits on the open sweep PR that the sweep did not make. A force-push would erase them,
 * so the sweep stops when this is non-empty.
 */
export const foreignCommits = (
  commits: {authorName: string; sha: string}[]
): {authorName: string; sha: string}[] =>
  commits.filter((commit) => commit.authorName !== SWEEP_AUTHOR);

export const renderSweepPrBody = ({
  agentSummary,
  changedPages,
  date,
  inputs,
  runUrl,
  unresolved,
}: {
  agentSummary: string;
  changedPages: string[];
  date: string;
  inputs: SweepInputs;
  runUrl: string;
  unresolved: string[];
}): string => {
  const rows = [
    `| ✅ | \`bun run check:docs-code\` and the docs audit → ${unresolved.length === 0 ? "clean" : `${unresolved.length} finding(s) left, none added by this PR (listed below)`} |`,
    "| ✅ | `bun run check:package-lists` → package lists match the manifests |",
    "| ✅ | Only doc pages changed; other edits were discarded before commit |",
    "| ⚠️ | Not tested: the prose itself. Reviewer: read each changed page against the code it names. |",
  ];
  return [
    "## Why",
    "",
    `Weekly docs sweep for ${date}: keeps the docs true to the code merged since the last sweep (${inputs.commits.length} code commit${inputs.commits.length === 1 ? "" : "s"}), ${inputs.violations.length} \`check:docs-code\` violation${inputs.violations.length === 1 ? "" : "s"}, and ${inputs.auditErrors.length} docs-audit error${inputs.auditErrors.length === 1 ? "" : "s"}. Started by the CircleCI \`docs-sweep\` job${runUrl ? ` ([run](${runUrl}))` : ""}; see docs/how-to/circleci.md (Docs agents).`,
    "",
    "## What changed",
    "",
    ...changedPages.map((page) => `- \`${page}\``),
    "",
    agentSummary.trim().slice(0, 3000),
    "",
    "## Verification",
    "",
    "| | Check |",
    "|---|---|",
    ...rows,
    ...(unresolved.length > 0
      ? [
          "",
          "<details><summary>Drift the sweep did not fix (outside the pages it may edit, or intentional)</summary>",
          "",
          ...unresolved.map((line) => `- ${line}`),
          "",
          "</details>",
        ]
      : []),
  ].join("\n");
};
