const API = "https://api.github.com";

/** One GitHub REST call with the job's token. Throws with the response text on a non-2xx. */
export const githubRequest = async <T>({
  body,
  method = "GET",
  path,
  token,
}: {
  body?: unknown;
  method?: string;
  path: string;
  token: string;
}): Promise<T> => {
  const response = await fetch(`${API}${path}`, {
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "user-agent": "terreno-docs-agent",
      "x-github-api-version": "2022-11-28",
    },
    method,
  });
  if (!response.ok) {
    throw new Error(`GitHub ${method} ${path} → ${response.status}: ${await response.text()}`);
  }
  return (response.status === 204 ? undefined : await response.json()) as T;
};

interface IssueComment {
  body: string;
  id: number;
}

interface StickyTarget {
  marker: string;
  owner: string;
  pullRequestNumber: number;
  repo: string;
  token: string;
}

/** The PR comment carrying `marker`, or null. */
export const findStickyComment = async ({
  marker,
  owner,
  pullRequestNumber,
  repo,
  token,
}: StickyTarget): Promise<IssueComment | null> => {
  for (let page = 1; page < 50; page += 1) {
    const comments = await githubRequest<IssueComment[]>({
      path: `/repos/${owner}/${repo}/issues/${pullRequestNumber}/comments?per_page=100&page=${page}`,
      token,
    });
    const existing = comments.find((comment) => comment.body.includes(marker));
    if (existing) {
      return existing;
    }
    if (comments.length < 100) {
      break;
    }
  }
  return null;
};

/** Creates the PR's comment carrying `marker`, or edits it when it already exists. */
export const upsertStickyComment = async ({
  body,
  existing,
  ...target
}: StickyTarget & {body: string; existing: IssueComment | null}): Promise<void> => {
  const {owner, pullRequestNumber, repo, token} = target;
  if (existing) {
    await githubRequest({
      body: {body},
      method: "PATCH",
      path: `/repos/${owner}/${repo}/issues/comments/${existing.id}`,
      token,
    });
    return;
  }
  await githubRequest({
    body: {body},
    method: "POST",
    path: `/repos/${owner}/${repo}/issues/${pullRequestNumber}/comments`,
    token,
  });
};
