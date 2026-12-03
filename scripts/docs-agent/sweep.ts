#!/usr/bin/env bun
/**
 * Weekly docs sweep: runs the deterministic docs checks on master, lets an agent fix the
 * drift they find and update pages for code merged since the last sweep, keeps only doc-page
 * edits, re-checks, and opens or updates one rolling PR from the `docs-sweep` branch.
 *
 *   bun scripts/docs-agent/sweep.ts --print-prompt  # show the agent input, change nothing
 *   bun scripts/docs-agent/sweep.ts --dry-run       # run the agent, keep edits, skip git push
 *
 * CI runs two jobs. `--stage edit` (job `docs-sweep`, no GitHub token in the job) runs the
 * checks, the agent, the path guard, and the re-checks, and writes a doc-pages-only patch to
 * `--out <dir>`. `--stage publish` (job `docs-sweep-publish`, fresh checkout and install, holds
 * the token) re-validates and applies that patch, then commits, pushes, and opens the PR. So
 * nothing the agent ran or wrote is present where the token is.
 */
import {execFileSync, spawnSync} from "node:child_process";
import {existsSync, readFileSync, writeFileSync} from "node:fs";
import {join, resolve} from "node:path";

import {runAgent} from "./agent";
import {githubRequest} from "./github";
import {
  buildSweepPrompt,
  codeCommits,
  type DocsCodeViolation,
  foreignCommits,
  hasSweepWork,
  newViolations,
  parseGitLog,
  parsePorcelainZ,
  partitionSweepChanges,
  redactSecrets,
  renderSweepPrBody,
  SWEEP_AUTHOR,
  SWEEP_BRANCH,
  type SweepInputs,
  unresolvedDrift,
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

const repository = (): {owner: string; repo: string} => ({
  owner: process.env.CIRCLE_PROJECT_USERNAME || "TerrenoLabs",
  repo: process.env.CIRCLE_PROJECT_REPONAME || "terreno",
});

interface SweepState {
  body: string;
  date: string;
  kept: string[];
}

/**
 * The edit stage: checks, agent, path guard, re-checks. Needs no GitHub token; CI runs it under
 * `env -u GITHUB_TOKEN` so neither the agent nor a command it runs can read one. Returns null
 * when there is nothing to open a PR for, and throws when drift is left with no PR to list it.
 */
const edit = async ({isPrintPrompt}: {isPrintPrompt: boolean}): Promise<SweepState | null> => {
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
    return null;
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
  const unresolved = unresolvedDrift({auditErrors: auditErrors(), violations: after});

  if (kept.length === 0) {
    if (unresolved.length > 0) {
      // The old GitHub Actions audit opened an issue here; a red scheduled pipeline replaces it.
      throw new Error(`No doc edits to propose, but drift remains:\n${unresolved.join("\n")}`);
    }
    console.info("docs-sweep: docs already match; no PR");
    return null;
  }
  const date = new Date().toISOString().slice(0, 10);
  return {
    body: renderSweepPrBody({
      agentSummary,
      changedPages: kept,
      date,
      inputs,
      runUrl: process.env.CIRCLE_BUILD_URL ?? "",
      unresolved,
    }),
    date,
    kept,
  };
};

/** The publish stage: commit, force-push the sweep branch, open or update its PR. Needs the token. */
/**
 * The publish stage, in its own CircleCI job with a fresh checkout and install, so nothing the
 * agent wrote (git hooks, node_modules, $BASH_ENV) is present where the token is. It trusts
 * only the patch file, and only after checking it changes doc pages and nothing else.
 */
const publish = async ({
  patchPath,
  state,
}: {
  patchPath: string;
  state: SweepState;
}): Promise<void> => {
  if (changedPaths().length > 0) {
    throw new Error("Publish needs a clean checkout of the commit the sweep edited.");
  }
  git(["apply", "--index", "--whitespace=nowarn", patchPath]);
  const applied = git(["diff", "--cached", "--name-only", "-z"]).split("\0").filter(Boolean).sort();
  const {kept, rejected} = partitionSweepChanges(applied);
  if (rejected.length > 0 || kept.join("\n") !== [...state.kept].sort().join("\n")) {
    throw new Error(
      `The sweep patch does not match its doc-page list (outside doc pages: ${rejected.join(", ") || "none"}); not publishing.`
    );
  }
  const token = process.env.GITHUB_TOKEN ?? "";
  if (token === "") {
    throw new Error(
      "GITHUB_TOKEN is required to push the sweep branch (attach terreno-github-api)."
    );
  }
  const {owner, repo} = repository();
  const open = await githubRequest<{html_url: string; number: number}[]>({
    path: `/repos/${owner}/${repo}/pulls?state=open&head=${owner}:${SWEEP_BRANCH}`,
    token,
  });
  const existing = open[0];
  if (existing) {
    const commits = await githubRequest<{commit: {author: {name: string}}; sha: string}[]>({
      path: `/repos/${owner}/${repo}/pulls/${existing.number}/commits?per_page=100`,
      token,
    });
    const foreign = foreignCommits(
      commits.map((commit) => ({authorName: commit.commit.author.name, sha: commit.sha}))
    );
    if (foreign.length > 0) {
      throw new Error(
        `${existing.html_url} has commits from people (${foreign
          .map((commit) => `${commit.sha.slice(0, 8)} by ${commit.authorName}`)
          .join(", ")}); a force-push would erase them. Merge or close that PR, then rerun.`
      );
    }
  }

  git(["checkout", "-B", SWEEP_BRANCH]);
  git([
    "-c",
    `user.name=${SWEEP_AUTHOR}`,
    "-c",
    `user.email=${SWEEP_AUTHOR}@users.noreply.github.com`,
    "commit",
    "--no-verify",
    "-m",
    `Weekly docs sweep ${state.date}`,
  ]);
  // The user name in the URL keeps CircleCI's global `insteadOf https://github.com` SSH rewrite
  // from applying, and the token goes in through git's environment config, not argv, so a
  // failed push cannot print it.
  execFileSync(
    "git",
    [
      "push",
      "--force",
      "--no-verify",
      `https://x-access-token@github.com/${owner}/${repo}.git`,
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

  const title = `Weekly docs sweep ${state.date}`;
  let url = existing?.html_url ?? "";
  if (existing) {
    await githubRequest({
      body: {body: state.body, title},
      method: "PATCH",
      path: `/repos/${owner}/${repo}/pulls/${existing.number}`,
      token,
    });
  } else {
    const created = await githubRequest<{html_url: string}>({
      body: {base: "master", body: state.body, head: SWEEP_BRANCH, title},
      method: "POST",
      path: `/repos/${owner}/${repo}/pulls`,
      token,
    });
    url = created.html_url;
  }
  console.info(`docs-sweep: ${state.kept.length} page(s) changed → ${url}`);
};

const argValue = (argv: string[], flag: string): string | undefined => {
  const index = argv.indexOf(flag);
  return index === -1 ? undefined : argv[index + 1];
};

const main = async (): Promise<void> => {
  const argv = process.argv.slice(2);
  const isDryRun = argv.includes("--dry-run");
  const isPrintPrompt = argv.includes("--print-prompt");
  const stage = argValue(argv, "--stage") ?? "";
  const outDir = argValue(argv, "--out") ?? "";
  if (!isDryRun && !isPrintPrompt && !(["edit", "publish"].includes(stage) && outDir !== "")) {
    throw new Error("Pass --print-prompt, --dry-run, or --stage edit|publish --out <dir>.");
  }
  const statePath = join(outDir, "sweep.json");
  const patchPath = join(outDir, "sweep.patch");

  if (stage === "publish") {
    if (!existsSync(statePath) || !existsSync(patchPath)) {
      console.info("docs-sweep: nothing to publish");
      return;
    }
    await publish({
      patchPath: resolve(patchPath),
      state: JSON.parse(readFileSync(statePath, "utf8")) as SweepState,
    });
    return;
  }

  const state = await edit({isPrintPrompt});
  if (!state) {
    return;
  }
  git(["add", "--", ...state.kept]);
  if (isDryRun) {
    console.info(git(["diff", "--cached", "--stat"]));
    console.info(state.body);
    return;
  }
  // Only the doc pages leave this job: the publish job applies this patch to a fresh checkout.
  writeFileSync(patchPath, git(["diff", "--cached", "--binary", "--", ...state.kept]));
  writeFileSync(statePath, JSON.stringify(state));
  console.info(`docs-sweep: ${state.kept.length} page(s) ready to publish`);
};

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(
    `docs-sweep: ${redactSecrets(message, [process.env.GITHUB_TOKEN, process.env.CURSOR_API_KEY])}`
  );
  process.exit(1);
});
