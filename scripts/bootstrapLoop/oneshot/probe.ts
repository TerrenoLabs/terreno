/**
 * Deterministic HTTP probe run against a started example backend: `bun probe.ts <P1-P5> <url>`.
 * Exit 0 when the feature answers; the failing request is printed otherwise.
 */
const [promptId, baseUrl] = process.argv.slice(2);

const request = async (path: string, init: RequestInit = {}, cookie = ""): Promise<Response> =>
  fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {"Content-Type": "application/json", cookie, Origin: baseUrl, ...init.headers},
  });

const signIn = async (): Promise<string> => {
  const body = JSON.stringify({
    email: "probe@example.com",
    name: "Probe",
    password: "probepass123",
  });
  await request("/api/auth/sign-up/email", {body, method: "POST"});
  const res = await request("/api/auth/sign-in/email", {body, method: "POST"});
  return (res.headers.getSetCookie?.() ?? []).map((item) => item.split(";")[0]).join("; ");
};

const expectOk = async (label: string, res: Response): Promise<void> => {
  if (!res.ok) {
    console.error(`${label}: ${res.status} ${await res.text()}`);
    process.exit(1);
  }
};

const cookie = await signIn();
const created = await request(
  "/todos",
  {body: JSON.stringify({title: "probe"}), method: "POST"},
  cookie
);
await expectOk("create todo", created);
const todo = (await created.json()) as {data?: {_id: string}; _id?: string};
const id = todo.data?._id ?? todo._id;

if (promptId === "P2") {
  await expectOk("duplicate", await request(`/todos/${id}/duplicate`, {method: "POST"}, cookie));
} else if (promptId === "P1") {
  // The prompt names no path: accept a nested route or a `todo-comments` collection.
  const nested = await request(`/todos/${id}/comments`, {}, cookie);
  await expectOk(
    "comments",
    nested.status === 404 ? await request(`/todo-comments?todoId=${id}`, {}, cookie) : nested
  );
} else if (promptId === "P3") {
  await expectOk("projects", await request("/projects", {}, cookie));
} else if (promptId === "P4") {
  await expectOk("dueBefore", await request("/todos?dueBefore=2100-01-01", {}, cookie));
}
