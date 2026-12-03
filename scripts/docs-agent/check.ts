#!/usr/bin/env bun
/**
 * PR docs check: compares a pull request's code changes with the docs pages that cover them
 * and posts (or updates) one sticky comment. Advisory: it exits 0 on every outcome it can
 * report, so it never blocks a merge.
 *
 *   bun scripts/docs-agent/check.ts --pr 1773 --print-prompt   # show the model input, call nothing
 *   bun scripts/docs-agent/check.ts --pr 1773 --dry-run        # run the model, print the comment
 *
 * CI runs three stages that share state in `--out <dir>`, so the model's process never holds
 * the GitHub token: `--stage prepare` (token: fetch the PR, build the prompt), `--stage review`
 * under `env -u GITHUB_TOKEN` (model only), and `--stage post` (token: comment). The job runs
 * this file from origin/master, so a PR cannot change the checker that comments on it.
 */
import {execFileSync} from "node:child_process";
import {mkdtempSync, readFileSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";

import {runAgent} from "./agent";
import {findStickyComment, githubRequest, upsertStickyComment} from "./github";
import {
  buildCheckPrompt,
  type CandidateDoc,
  CHECK_COMMENT_MARKER,
  type ChangedFile,
  checkSkipReason,
  type DocPage,
  type DocsCheckResult,
  exportedNamesInPatch,
  extractShaMarker,
  isCodePath,
  isDocPage,
  type PullRequestSummary,
  parseCheckResult,
  redactSecrets,
  renderCheckComment,
  selectCandidateDocs,
} from "./lib";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const AGENT_TIMEOUT_MS = 10 * 60_000;

type Stage = "all" | "prepare" | "review" | "post";
const STAGES: Stage[] = ["all", "prepare", "review", "post"];

interface Options {
  isDryRun: boolean;
  isPrintPrompt: boolean;
  outDir: string;
  pullRequestNumber: number;
  stage: Stage;
}

const argValue = (argv: string[], flag: string): string | undefined => {
  const index = argv.indexOf(flag);
  return index === -1 ? undefined : argv[index + 1];
};

const repository = (): {owner: string; repo: string} => ({
  owner: process.env.CIRCLE_PROJECT_USERNAME || "TerrenoLabs",
  repo: process.env.CIRCLE_PROJECT_REPONAME || "terreno",
});

const parseOptions = (argv: string[]): Options => {
  const stage = (argValue(argv, "--stage") ?? "all") as Stage;
  if (!STAGES.includes(stage)) {
    throw new Error(`--stage must be one of ${STAGES.join(", ")}`);
  }
  const outDir = argValue(argv, "--out") ?? "";
  if (stage !== "all" && outDir === "") {
    throw new Error("--stage needs --out <dir> to pass state between stages.");
  }
  const fromUrl = /\/pull\/(\d+)/.exec(process.env.CIRCLE_PULL_REQUEST ?? "")?.[1];
  const raw = argValue(argv, "--pr") ?? process.env.PR_NUMBER ?? fromUrl ?? "";
  const pullRequestNumber = Number.parseInt(raw, 10);
  if ((stage === "all" || stage === "prepare") && !(pullRequestNumber > 0)) {
    throw new Error("Pass --pr <number>, or set PR_NUMBER or CIRCLE_PULL_REQUEST.");
  }
  return {
    isDryRun: argv.includes("--dry-run"),
    isPrintPrompt: argv.includes("--print-prompt"),
    outDir,
    pullRequestNumber,
    stage,
  };
};

const resolveToken = (): string => {
  if (process.env.GITHUB_TOKEN) {
    return process.env.GITHUB_TOKEN;
  }
  // Local runs: reuse the gh login. CI always sets GITHUB_TOKEN through a context.
  return execFileSync("gh", ["auth", "token"], {encoding: "utf8"}).trim();
};

const loadDocPages = (): DocPage[] =>
  execFileSync("git", ["ls-files", "-z", "--", "*.md"], {cwd: REPO_ROOT, encoding: "utf8"})
    .split("\0")
    .filter((path) => path !== "" && isDocPage(path))
    .map((path) => ({content: readFileSync(join(REPO_ROOT, path), "utf8"), path}));

const listFiles = async ({
  owner,
  pullRequestNumber,
  repo,
  token,
}: {
  owner: string;
  pullRequestNumber: number;
  repo: string;
  token: string;
}): Promise<ChangedFile[]> => {
  const files: ChangedFile[] = [];
  for (let page = 1; page < 40; page += 1) {
    const batch = await githubRequest<ChangedFile[]>({
      path: `/repos/${owner}/${repo}/pulls/${pullRequestNumber}/files?per_page=100&page=${page}`,
      token,
    });
    files.push(...batch);
    if (batch.length < 100) {
      break;
    }
  }
  return files;
};

interface PreparedCheck {
  candidates: CandidateDoc[];
  existingCommentId: number | null;
  headSha: string;
  prompt: string;
  pullRequestNumber: number;
  skip: string | null;
}

/** Fetches the PR and builds the model input. Needs the GitHub token; calls no model. */
const prepare = async (options: Options): Promise<PreparedCheck> => {
  const {owner, repo} = repository();
  const token = resolveToken();
  const pr = await githubRequest<{
    body: string | null;
    head: {ref: string; sha: string};
    number: number;
    state: string;
    title: string;
  }>({path: `/repos/${owner}/${repo}/pulls/${options.pullRequestNumber}`, token});
  const pullRequest: PullRequestSummary = {
    body: pr.body ?? "",
    headRef: pr.head.ref,
    number: pr.number,
    title: pr.title,
  };
  const empty = {candidates: [], existingCommentId: null, headSha: pr.head.sha, prompt: ""};
  const files = await listFiles({owner, pullRequestNumber: pr.number, repo, token});
  const skip =
    pr.state === "open" || options.isPrintPrompt
      ? checkSkipReason({files, pullRequest})
      : "the PR is closed";
  if (skip) {
    return {...empty, pullRequestNumber: pr.number, skip};
  }

  const existing = options.isPrintPrompt
    ? null
    : await findStickyComment({
        marker: CHECK_COMMENT_MARKER,
        owner,
        pullRequestNumber: pr.number,
        repo,
        token,
      });
  if (!options.isDryRun && extractShaMarker(existing?.body) === pr.head.sha) {
    // A rerun of the same head: the comment already answers it, so spend no model call.
    return {
      ...empty,
      pullRequestNumber: pr.number,
      skip: `already commented on ${pr.head.sha.slice(0, 8)}`,
    };
  }

  const codeFiles = files.filter((file) => isCodePath(file.filename));
  const docFiles = files.filter((file) => isDocPage(file.filename));
  const names = [...new Set(codeFiles.flatMap((file) => exportedNamesInPatch(file.patch ?? "")))];
  const candidates = selectCandidateDocs({
    codePaths: codeFiles.map((file) => file.filename),
    docs: loadDocPages(),
    names,
  });
  if (options.isPrintPrompt) {
    console.info(
      `docs-check: ${codeFiles.length} code files, ${names.length} changed exports, ${candidates.length} candidate pages`
    );
  }
  return {
    candidates: candidates.map(({path, reasons}) => ({content: "", path, reasons})),
    existingCommentId: existing?.id ?? null,
    headSha: pr.head.sha,
    prompt: buildCheckPrompt({candidates, codeFiles, docFiles, pullRequest}),
    pullRequestNumber: pr.number,
    skip: null,
  };
};

/**
 * Runs the model on a prepared prompt. CI runs this stage under `env -u GITHUB_TOKEN`, and
 * the model works in an empty temp dir with text-only instructions.
 */
const review = async (prepared: PreparedCheck): Promise<DocsCheckResult> => {
  const sandbox = mkdtempSync(join(tmpdir(), "docs-check-"));
  return parseCheckResult(
    await runAgent({
      canEdit: false,
      cwd: sandbox,
      prompt: prepared.prompt,
      timeoutMs: AGENT_TIMEOUT_MS,
    })
  );
};

/** Renders the comment and creates or edits it. Needs the GitHub token. */
const post = async ({
  isDryRun,
  prepared,
  result,
}: {
  isDryRun: boolean;
  prepared: PreparedCheck;
  result: DocsCheckResult;
}): Promise<void> => {
  const comment = redactSecrets(
    renderCheckComment({candidates: prepared.candidates, headSha: prepared.headSha, result}),
    [process.env.CURSOR_API_KEY, process.env.GITHUB_TOKEN]
  );
  if (isDryRun) {
    console.info(comment);
    return;
  }
  const {owner, repo} = repository();
  await upsertStickyComment({
    body: comment,
    existing:
      prepared.existingCommentId === null ? null : {body: "", id: prepared.existingCommentId},
    marker: CHECK_COMMENT_MARKER,
    owner,
    pullRequestNumber: prepared.pullRequestNumber,
    repo,
    token: resolveToken(),
  });
  console.info(
    `docs-check: commented on #${prepared.pullRequestNumber} (${result.findings.length} finding(s))`
  );
};

const statePath = (options: Options, name: string): string => join(options.outDir, name);

const main = async (): Promise<void> => {
  const options = parseOptions(process.argv.slice(2));

  if (options.stage === "prepare" || options.stage === "all") {
    const prepared = await prepare(options);
    if (options.isPrintPrompt) {
      console.info(prepared.skip ? `docs-check: skipped (${prepared.skip})` : prepared.prompt);
      return;
    }
    if (options.stage === "prepare") {
      writeFileSync(statePath(options, "prepared.json"), JSON.stringify(prepared));
    }
    if (prepared.skip) {
      console.info(`docs-check: skipped (${prepared.skip})`);
      return;
    }
    if (options.stage === "all") {
      await post({isDryRun: options.isDryRun, prepared, result: await review(prepared)});
      return;
    }
    console.info(`docs-check: prepared ${prepared.prompt.length} prompt characters`);
    return;
  }

  const prepared = JSON.parse(
    readFileSync(statePath(options, "prepared.json"), "utf8")
  ) as PreparedCheck;
  if (prepared.skip) {
    return;
  }
  if (options.stage === "review") {
    writeFileSync(statePath(options, "result.json"), JSON.stringify(await review(prepared)));
    return;
  }
  const result = JSON.parse(
    readFileSync(statePath(options, "result.json"), "utf8")
  ) as DocsCheckResult;
  await post({isDryRun: options.isDryRun, prepared, result});
};

main().catch((error: unknown) => {
  // Advisory job: report and exit 0 so a model or network failure never blocks a merge.
  const message = error instanceof Error ? error.message : String(error);
  console.error(
    `docs-check: no verdict (${redactSecrets(message, [process.env.GITHUB_TOKEN, process.env.CURSOR_API_KEY])})`
  );
  // Exit now: a killed agent must not keep the step alive.
  process.exit(0);
});
