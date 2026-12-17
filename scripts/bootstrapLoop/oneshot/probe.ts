/**
 * Deterministic HTTP probe run against a started example backend: `bun probe.ts <P1-P5> <url>`.
 * Exit 0 when the feature answers; the failing request is printed otherwise.
 */
const [promptId, baseUrl] = process.argv.slice(2);

import {
  checkComments,
  checkDueBefore,
  checkDuplicate,
  checkProjects,
  type Request,
  type Who,
} from "./probeBehavior";

const cookies: Record<Who, string> = {other: "", owner: ""};

const rawRequest = async (path: string, init: RequestInit = {}, cookie = ""): Promise<Response> =>
  fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {"Content-Type": "application/json", cookie, Origin: baseUrl, ...init.headers},
  });

const request: Request = (path, init, who = "owner") => rawRequest(path, init, cookies[who]);

const signIn = async (email: string): Promise<{cookie: string; id: string}> => {
  const body = JSON.stringify({email, name: "Probe", password: "probepass123"});
  await rawRequest("/api/auth/sign-up/email", {body, method: "POST"});
  const res = await rawRequest("/api/auth/sign-in/email", {body, method: "POST"});
  const cookie = (res.headers.getSetCookie?.() ?? []).map((item) => item.split(";")[0]).join("; ");
  const payload = (await res.json().catch(() => ({}))) as {user?: {id?: string}};
  return {cookie, id: payload.user?.id ?? ""};
};

const fail = (message: string): never => {
  console.error(message);
  process.exit(1);
};

const owner = await signIn("probe@example.com");
cookies.owner = owner.cookie;
const other = await signIn("probe-other@example.com");
cookies.other = other.cookie;

const created = await request("/todos", {body: JSON.stringify({title: "probe"}), method: "POST"});
if (!created.ok) {
  fail(`create todo: ${created.status} ${await created.text()}`);
}
const todo = (await created.json()) as {data?: {_id: string}; _id?: string};
const id = todo.data?._id ?? todo._id ?? "";

const problems: Record<string, () => Promise<string | undefined>> = {
  P1: () => checkComments(request, id),
  P2: () => checkDuplicate(request, id, "probe"),
  P3: () => checkProjects(request, other.id),
  P4: () => checkDueBefore(request),
};
const problem = await problems[promptId ?? ""]?.();
if (problem) {
  fail(problem);
}
