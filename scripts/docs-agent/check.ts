#!/usr/bin/env bun
/**
 * PR docs check: compares a pull request's code changes with the docs pages that cover them
 * and posts (or updates) one sticky comment. Advisory: it exits 0 on every outcome it can
 * report, so it never blocks a merge.
 *
 *   bun scripts/docs-agent/check.ts                       # CI: PR from PR_NUMBER / CIRCLE_PULL_REQUEST
 *   bun scripts/docs-agent/check.ts --pr 1773 --print-prompt   # show the model input, call nothing
 *   bun scripts/docs-agent/check.ts --pr 1773 --dry-run        # run the model, print the comment
 *
 * CI runs this from origin/master (the job resets before it starts), so a PR cannot change the
 * checker that comments on it. The model gets text only; it has no tools and no GitHub token.
 */
import {execFileSync} from "node:child_process";
import {mkdtempSync, readFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";

import {runAgent} from "./agent";
import {findStickyComment, githubRequest, upsertStickyComment} from "./github";
import {
  buildCheckPrompt,
  CHECK_COMMENT_MARKER,
  type ChangedFile,
  checkSkipReason,
  type DocPage,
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

interface Options {
  isDryRun: boolean;
  isPrintPrompt: boolean;
  pullRequestNumber: number;
}

const parseOptions = (argv: string[]): Options => {
  const prIndex = argv.indexOf("--pr");
  const fromArg = prIndex === -1 ? undefined : argv[prIndex + 1];
  const fromUrl = /\/pull\/(\d+)/.exec(process.env.CIRCLE_PULL_REQUEST ?? "")?.[1];
  const raw = fromArg ?? process.env.PR_NUMBER ?? fromUrl ?? "";
  const pullRequestNumber = Number.parseInt(raw, 10);
  if (!Number.isInteger(pullRequestNumber) || pullRequestNumber <= 0) {
    throw new Error("Pass --pr <number>, or set PR_NUMBER or CIRCLE_PULL_REQUEST.");
  }
  return {
    isDryRun: argv.includes("--dry-run"),
    isPrintPrompt: argv.includes("--print-prompt"),
    pullRequestNumber,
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

const main = async (): Promise<void> => {
  const options = parseOptions(process.argv.slice(2));
  const owner = process.env.CIRCLE_PROJECT_USERNAME || "TerrenoLabs";
  const repo = process.env.CIRCLE_PROJECT_REPONAME || "terreno";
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
  const files = await listFiles({owner, pullRequestNumber: pr.number, repo, token});

  const skipReason =
    pr.state === "open" || options.isPrintPrompt
      ? checkSkipReason({files, pullRequest})
      : "the PR is closed";
  if (skipReason) {
    console.info(`docs-check: skipped (${skipReason})`);
    return;
  }

  const codeFiles = files.filter((file) => isCodePath(file.filename));
  const docFiles = files.filter((file) => isDocPage(file.filename));
  const names = [...new Set(codeFiles.flatMap((file) => exportedNamesInPatch(file.patch ?? "")))];
  const candidates = selectCandidateDocs({
    codePaths: codeFiles.map((file) => file.filename),
    docs: loadDocPages(),
    names,
  });
  const prompt = buildCheckPrompt({candidates, codeFiles, docFiles, pullRequest});

  if (options.isPrintPrompt) {
    console.info(prompt);
    console.info(
      `\n---\ndocs-check: ${codeFiles.length} code files, ${names.length} changed exports, ${candidates.length} candidate pages, ${prompt.length} prompt characters`
    );
    return;
  }

  const target = {marker: CHECK_COMMENT_MARKER, owner, pullRequestNumber: pr.number, repo, token};
  const existing = options.isDryRun ? null : await findStickyComment(target);
  if (extractShaMarker(existing?.body) === pr.head.sha) {
    // A rerun of the same head: the comment already answers it, so spend no model call.
    console.info(`docs-check: already commented on ${pr.head.sha.slice(0, 8)}`);
    return;
  }

  // The model sees no repository: it runs in an empty temp dir with text-only instructions.
  const sandbox = mkdtempSync(join(tmpdir(), "docs-check-"));
  const result = parseCheckResult(
    await runAgent({canEdit: false, cwd: sandbox, prompt, timeoutMs: AGENT_TIMEOUT_MS})
  );
  const comment = redactSecrets(renderCheckComment({candidates, headSha: pr.head.sha, result}), [
    process.env.CURSOR_API_KEY,
    process.env.GITHUB_TOKEN,
  ]);

  if (options.isDryRun) {
    console.info(comment);
    return;
  }
  await upsertStickyComment({...target, body: comment, existing});
  console.info(`docs-check: commented on #${pr.number} (${result.findings.length} finding(s))`);
};

main().catch((error: unknown) => {
  // Advisory job: report and exit 0 so a model or network failure never blocks a merge.
  console.error(
    `docs-check: no verdict (${error instanceof Error ? error.message : String(error)})`
  );
});
