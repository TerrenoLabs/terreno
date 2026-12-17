/**
 * Behavior checks for the one-shot probes. Each takes `request(path, init, who)` so tests can
 * drive them with a fake server. A check returns an error string, or undefined when it passes.
 */
export type Who = "owner" | "other";
export type Request = (path: string, init?: RequestInit, who?: Who) => Promise<Response>;

const json = async (res: Response): Promise<unknown> => {
  const parsed = (await res.json().catch(() => undefined)) as {data?: unknown} | undefined;
  return parsed && typeof parsed === "object" && "data" in parsed ? parsed.data : parsed;
};

const asList = (value: unknown): Record<string, unknown>[] => {
  if (Array.isArray(value)) {
    return value as Record<string, unknown>[];
  }
  const nested = (value as {data?: unknown} | undefined)?.data;
  return Array.isArray(nested) ? (nested as Record<string, unknown>[]) : [];
};

const post = (path: string, body: unknown, who: Who, request: Request): Promise<Response> =>
  request(path, {body: JSON.stringify(body), method: "POST"}, who);

/** P1: add, list and delete a comment on a todo the caller owns. */
export const checkComments = async (
  request: Request,
  todoId: string
): Promise<string | undefined> => {
  const marker = "probe-comment-text";
  const bases = [`/todos/${todoId}/comments`, "/todo-comments"];
  for (const base of bases) {
    for (const key of ["text", "body", "content", "comment", "message"]) {
      const created = await post(base, {[key]: marker, todoId}, "owner", request);
      if (!created.ok) {
        continue;
      }
      const made = (await json(created)) as {_id?: string; id?: string} | undefined;
      const commentId = made?._id ?? made?.id;
      const listPath = base.startsWith("/todos/") ? base : `${base}?todoId=${todoId}`;
      const listed = await request(listPath, {}, "owner");
      if (!listed.ok || !JSON.stringify(await json(listed)).includes(marker)) {
        return `comments: the added comment is not in the list at ${listPath}`;
      }
      if (!commentId) {
        return "comments: the create response has no _id to delete by";
      }
      const removed = await request(`${base}/${commentId}`, {method: "DELETE"}, "owner");
      if (!removed.ok) {
        return `comments: delete answered ${removed.status}`;
      }
      const after = await request(listPath, {}, "owner");
      if (JSON.stringify(await json(after)).includes(marker)) {
        return "comments: the comment is still listed after delete";
      }
      return undefined;
    }
  }
  return "comments: no comments route accepted a new comment";
};

/** P2: duplicate keeps the title, makes a new document, and leaves the original. */
export const checkDuplicate = async (
  request: Request,
  todoId: string,
  title: string
): Promise<string | undefined> => {
  const res = await request(`/todos/${todoId}/duplicate`, {method: "POST"}, "owner");
  if (!res.ok) {
    return `duplicate: ${res.status}`;
  }
  const copy = (await json(res)) as {_id?: string; id?: string; title?: string} | undefined;
  const copyId = copy?._id ?? copy?.id;
  if (!copyId || copyId === todoId) {
    return "duplicate: the response is not a new document";
  }
  if (copy?.title !== title) {
    return `duplicate: the copy's title is ${JSON.stringify(copy?.title)}, not ${JSON.stringify(title)}`;
  }
  const rows = asList(await json(await request("/todos", {}, "owner")));
  const matching = rows.filter((row) => row.title === title);
  if (matching.length < 2) {
    return `duplicate: expected the original and the copy in the list, found ${matching.length}`;
  }
  return undefined;
};

/** P3: the owner changes a project; a non-member is refused; a member can read but not change. */
export const checkProjects = async (
  request: Request,
  otherUserId: string
): Promise<string | undefined> => {
  let projectId: string | undefined;
  for (const key of ["title", "name"]) {
    const created = await post("/projects", {[key]: "probe-project"}, "owner", request);
    if (created.ok) {
      const made = (await json(created)) as {_id?: string; id?: string} | undefined;
      projectId = made?._id ?? made?.id;
      break;
    }
  }
  if (!projectId) {
    return "projects: the owner could not create a project";
  }
  const patch = (who: Who): Promise<Response> =>
    request(
      `/projects/${projectId}`,
      {body: JSON.stringify({name: "renamed", title: "renamed"}), method: "PATCH"},
      who
    );
  const outsider = await request(`/projects/${projectId}`, {}, "other");
  if (outsider.ok) {
    return `projects: a non-member could read the project (${outsider.status})`;
  }
  if ((await patch("other")).ok) {
    return "projects: a non-member could change the project";
  }
  // Add the other user as a member through whichever field the app names; an unknown field is
  // rejected and tried again under the next name.
  let isMember = false;
  for (const key of ["members", "memberIds", "memberUserIds"]) {
    const updated = await request(
      `/projects/${projectId}`,
      {body: JSON.stringify({[key]: [otherUserId]}), method: "PATCH"},
      "owner"
    );
    if (updated.ok) {
      isMember = true;
      break;
    }
  }
  if (!isMember) {
    return "projects: the owner could not add a member";
  }
  const read = await request(`/projects/${projectId}`, {}, "other");
  if (!read.ok) {
    return `projects: a member could not read the project (${read.status})`;
  }
  if ((await patch("other")).ok) {
    return "projects: a member could change the project";
  }
  if (!(await patch("owner")).ok) {
    return "projects: the owner could not change the project";
  }
  return undefined;
};

/** P4: `dueBefore` returns the earlier todo and leaves out the later one. */
export const checkDueBefore = async (request: Request): Promise<string | undefined> => {
  const early = "2000-01-01T00:00:00.000Z";
  const late = "2090-01-01T00:00:00.000Z";
  let field: string | undefined;
  for (const key of ["dueDate", "dueAt", "due", "dueOn"]) {
    const made = await post("/todos", {[key]: early, title: "probe-early"}, "owner", request);
    if (made.ok) {
      field = key;
      break;
    }
  }
  if (!field) {
    return "dueBefore: no due date field accepted a value on a todo";
  }
  const lateMade = await post("/todos", {[field]: late, title: "probe-late"}, "owner", request);
  if (!lateMade.ok) {
    return `dueBefore: the later todo was not created (${lateMade.status})`;
  }
  // The unfiltered list proves both rows exist with their dates, so a filtered list that lacks
  // the later one means the filter excluded it, not that it was never saved.
  const baseline = await request("/todos", {}, "owner");
  if (!baseline.ok) {
    return `dueBefore: the unfiltered list answered ${baseline.status}`;
  }
  const stored = asList(await json(baseline));
  const dateOf = (title: string): number | undefined => {
    const value = stored.find((row) => row.title === title)?.[field as string];
    return typeof value === "string" ? Date.parse(value) : undefined;
  };
  if (dateOf("probe-early") !== Date.parse(early) || dateOf("probe-late") !== Date.parse(late)) {
    return "dueBefore: the unfiltered list does not hold both todos with their due dates";
  }
  const res = await request("/todos?dueBefore=2050-01-01", {}, "owner");
  if (!res.ok) {
    return `dueBefore: ${res.status}`;
  }
  const titles = asList(await json(res)).map((row) => row.title);
  if (!titles.includes("probe-early")) {
    return "dueBefore: the todo due before the cutoff is missing";
  }
  if (titles.includes("probe-late")) {
    return "dueBefore: a todo due after the cutoff is included";
  }
  return undefined;
};
