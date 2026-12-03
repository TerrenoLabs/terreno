#!/usr/bin/env bun
/**
 * Weekly docs sweep: runs the deterministic docs checks on master, lets an agent fix the
 * drift they find and update pages for code merged since the last sweep, keeps only doc-page
 * edits, re-checks, and opens or updates one rolling PR from the `docs-sweep` branch.
 *
 *   bun scripts/docs-agent/sweep.ts                 # CI (CircleCI docs-sweep job)
 *   bun scripts/docs-agent/sweep.ts --print-prompt  # show the agent input, change nothing
 *   bun scripts/docs-agent/sweep.ts --dry-run       # run the agent, keep edits, skip git push
 *
 * The agent runs with an allowlisted environment (no GITHUB_TOKEN). This script, not the
 * agent, commits and pushes.
 */
import {execFileSync, spawnSync} from "node:child_process";
import {resolve} from "node:path";

import {runAgent} from "./agent";
import {githubRequest} from "./github";
import {
  buildSweepPrompt,
  codeCommits,
  type DocsCodeViolation,
  hasSweepWork,
  newViolations,
  parseGitLog,
  parsePorcelainZ,
  partitionSweepChanges,
  redactSecrets,
  renderSweepPrBody,
  SWEEP_BRANCH,
  type SweepInputs,
} from "./lib";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const AGENT_TIMEOUT_MS = 40 * 60_000;
/** A day of overlap with the previous weekly run, so a late schedule misses nothing. */
const LOOKBACK = "8 days ago";

const git = (args: string[]): string =>
  execFileSync("git", args, {cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024});

/** Runs a command and returns its stdout and exit code, never throwing on a non-zero exit. */
const run = (command: string, args: string[]): {code: number; stdout: string; stderr: string} => {
  const result = spawnSync(command, args, {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return {code: result.status ?? 1, stderr: result.stderr ?? "", stdout: result.stdout ?? ""};
};

const docsCodeViolations = (): DocsCodeViolation[] => {
  const {stdout} = run("bun", ["run", "scripts/check-docs-code/check.ts", "--json"]);
  const start = stdout.indexOf("[");
  return start === -1 ? [] : (JSON.parse(stdout.slice(start)) as DocsCodeViolation[]);
};

const auditErrors = (): string[] => {
  const {stdout, stderr} = run("bun", ["run", "website/scripts/docs-audit.ts"]);
  return `${stdout}\n${stderr}`
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("[error]"))
    .map((line) => line.replace(/^\[error\]\s*/, ""));
};

const changedPaths = (): string[] => parsePorcelainZ(git(["status", "--porcelain=v1", "-z"]));

/** Puts every path the sweep may not change back to HEAD: restores, or deletes if new. */
const revertPaths = (paths: string[]): void => {
  if (paths.length === 0) {
    return;
  }
  // Unstage first: after a soft reset a file the agent added is in the index but not HEAD.
  git(["reset", "-q", "--", ...paths]);
  const inHead = new Set(
    git(["ls-tree", "-r", "-z", "--name-only", "HEAD", "--", ...paths])
      .split("\0")
      .filter(Boolean)
  );
  const restore = paths.filter((path) => inHead.has(path));
  const remove = paths.filter((path) => !inHead.has(path));
  if (restore.length > 0) {
    git(["checkout", "HEAD", "--", ...restore]);
  }
  if (remove.length > 0) {
    git(["clean", "-fdq", "--", ...remove]);
  }
};

const openOrUpdatePullRequest = async ({
  body,
  title,
}: {
  body: string;
  title: string;
}): Promise<string> => {
  const token = process.env.GITHUB_TOKEN ?? "";
  const owner = process.env.CIRCLE_PROJECT_USERNAME || "TerrenoLabs";
  const repo = process.env.CIRCLE_PROJECT_REPONAME || "terreno";
  const open = await githubRequest<{html_url: string; number: number}[]>({
    path: `/repos/${owner}/${repo}/pulls?state=open&head=${owner}:${SWEEP_BRANCH}`,
    token,
  });
  const existing = open[0];
  if (existing) {
    await githubRequest({
      body: {body, title},
      method: "PATCH",
      path: `/repos/${owner}/${repo}/pulls/${existing.number}`,
      token,
    });
    return existing.html_url;
  }
  const created = await githubRequest<{html_url: string}>({
    body: {base: "master", body, head: SWEEP_BRANCH, title},
    method: "POST",
    path: `/repos/${owner}/${repo}/pulls`,
    token,
  });
  return created.html_url;
};

const main = async (): Promise<void> => {
  const argv = process.argv.slice(2);
  const isDryRun = argv.includes("--dry-run");
  const isPrintPrompt = argv.includes("--print-prompt");

  if (!isPrintPrompt && changedPaths().length > 0) {
    throw new Error(
      "Working tree is not clean; the sweep must start from a clean master checkout."
    );
  }

  const before = docsCodeViolations();
  const inputs: SweepInputs = {
    auditErrors: auditErrors(),
    commits: codeCommits(
      parseGitLog(
        git(["log", `--since=${LOOKBACK}`, "--no-merges", "--name-only", "--format=%x1e%H%x1f%s"])
      )
    ),
    violations: before,
  };
  const prompt = buildSweepPrompt(inputs);

  if (isPrintPrompt) {
    console.info(prompt);
    console.info(
      `\n---\ndocs-sweep: ${inputs.commits.length} code commits, ${inputs.violations.length} violations, ${inputs.auditErrors.length} audit errors`
    );
    return;
  }

  const startHead = git(["rev-parse", "HEAD"]).trim();
  let agentSummary = "";
  if (hasSweepWork(inputs)) {
    agentSummary = await runAgent({
      canEdit: true,
      cwd: REPO_ROOT,
      prompt,
      timeoutMs: AGENT_TIMEOUT_MS,
    });
  } else {
    console.info("docs-sweep: no violations, audit errors, or code commits; agent not run");
  }

  if (git(["rev-parse", "HEAD"]).trim() !== startHead) {
    // The agent was told not to commit; if it did, bring its edits back into the tree so the
    // path guard below still sees every one of them.
    console.warn("docs-sweep: the agent moved HEAD; resetting softly to the starting commit");
    git(["reset", "--soft", startHead]);
  }
  const {kept, rejected} = partitionSweepChanges(changedPaths());
  if (rejected.length > 0) {
    console.warn(`docs-sweep: discarding edits outside doc pages: ${rejected.join(", ")}`);
    revertPaths(rejected);
  }
  if (kept.length === 0) {
    console.info("docs-sweep: docs already match; no PR");
    return;
  }

  const after = docsCodeViolations();
  const introduced = newViolations(before, after);
  if (introduced.length > 0) {
    throw new Error(
      `The sweep's edits add check:docs-code violations, so no PR was opened:\n${introduced
        .map((v) => `${v.file}:${v.line}: ${v.message}`)
        .join("\n")}`
    );
  }
  const packageLists = run("bun", ["run", "scripts/package-list/generate.ts", "--check"]);
  if (packageLists.code !== 0) {
    throw new Error(
      `Package lists are stale after the sweep:\n${packageLists.stdout}${packageLists.stderr}`
    );
  }

  const date = new Date().toISOString().slice(0, 10);
  const body = renderSweepPrBody({
    agentSummary,
    changedPages: kept,
    date,
    inputs,
    remainingViolations: after,
    runUrl: process.env.CIRCLE_BUILD_URL ?? "",
  });

  if (isDryRun) {
    console.info(git(["diff", "HEAD", "--stat"]));
    console.info(body);
    return;
  }

  const token = process.env.GITHUB_TOKEN ?? "";
  if (token === "") {
    throw new Error(
      "GITHUB_TOKEN is required to push the sweep branch (attach terreno-github-api)."
    );
  }
  const owner = process.env.CIRCLE_PROJECT_USERNAME || "TerrenoLabs";
  const repo = process.env.CIRCLE_PROJECT_REPONAME || "terreno";
  git(["checkout", "-B", SWEEP_BRANCH]);
  git(["add", "--", ...kept]);
  git([
    "-c",
    "user.name=terreno-circleci",
    "-c",
    "user.email=terreno-circleci@users.noreply.github.com",
    "commit",
    "--no-verify",
    "-m",
    `Weekly docs sweep ${date}`,
  ]);
  // The token goes in through git's environment config, not argv, so a failed push cannot
  // print it in the error message.
  execFileSync(
    "git",
    [
      "push",
      "--force",
      `https://github.com/${owner}/${repo}.git`,
      `HEAD:refs/heads/${SWEEP_BRANCH}`,
    ],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
        GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
        GIT_TERMINAL_PROMPT: "0",
      },
      stdio: "inherit",
    }
  );
  const url = await openOrUpdatePullRequest({body, title: `Weekly docs sweep ${date}`});
  console.info(`docs-sweep: ${kept.length} page(s) changed → ${url}`);
};

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(
    `docs-sweep: ${redactSecrets(message, [process.env.GITHUB_TOKEN, process.env.CURSOR_API_KEY])}`
  );
  process.exit(1);
});
