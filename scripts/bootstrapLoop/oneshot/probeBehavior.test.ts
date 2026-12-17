import {describe, expect, test} from "bun:test";

import {
  checkComments,
  checkDueBefore,
  checkDuplicate,
  checkProjects,
  type Request,
} from "./probeBehavior";

const ok = (data: unknown, status = 200): Response =>
  new Response(JSON.stringify({data}), {status});
const no = (status = 403): Response => new Response("{}", {status});

describe("P1 comments", () => {
  const server = (opts: {keepsDeleted?: boolean; listsIt?: boolean}): Request => {
    let comments: {_id: string; text: string}[] = [];
    return async (path, init) => {
      if (init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as {text?: string};
        if (!body.text) {
          return no(400);
        }
        comments.push({_id: "c1", text: body.text});
        return ok({_id: "c1"}, 201);
      }
      if (init?.method === "DELETE") {
        comments = opts.keepsDeleted ? comments : [];
        return ok({});
      }
      return ok(opts.listsIt === false ? [] : comments);
    };
  };
  test("passes when a comment can be added, listed and deleted", async () => {
    expect(await checkComments(server({}), "t1")).toBeUndefined();
  });
  test("fails when the comment is not listed", async () => {
    expect(await checkComments(server({listsIt: false}), "t1")).toContain("not in the list");
  });
  test("fails when delete does not remove it", async () => {
    expect(await checkComments(server({keepsDeleted: true}), "t1")).toContain("still listed");
  });
  test("fails when no route accepts a comment", async () => {
    expect(await checkComments(async () => no(404), "t1")).toContain("no comments route");
  });
});

describe("P2 duplicate", () => {
  test("passes for a new document with the same title and both listed", async () => {
    const request: Request = async (path) =>
      path.endsWith("duplicate")
        ? ok({_id: "t2", title: "probe"})
        : ok([{title: "probe"}, {title: "probe"}]);
    expect(await checkDuplicate(request, "t1", "probe")).toBeUndefined();
  });
  test("fails when the copy has another title or the original id", async () => {
    const wrongTitle: Request = async () => ok({_id: "t2", title: "other"});
    expect(await checkDuplicate(wrongTitle, "t1", "probe")).toContain("title");
    const sameId: Request = async () => ok({_id: "t1", title: "probe"});
    expect(await checkDuplicate(sameId, "t1", "probe")).toContain("new document");
  });
  test("fails when only one todo is listed", async () => {
    const request: Request = async (path) =>
      path.endsWith("duplicate") ? ok({_id: "t2", title: "probe"}) : ok([{title: "probe"}]);
    expect(await checkDuplicate(request, "t1", "probe")).toContain("found 1");
  });
});

describe("P3 projects", () => {
  const server = (opts: {outsiderReads?: boolean; memberWrites?: boolean}): Request => {
    let isMember = false;
    return async (path, init, who) => {
      const method = init?.method ?? "GET";
      if (method === "POST") {
        return ok({_id: "p1"}, 201);
      }
      if (who === "owner") {
        if (method === "PATCH" && String(init?.body).includes("members")) {
          isMember = true;
        }
        return ok({_id: "p1"});
      }
      if (method === "PATCH") {
        return opts.memberWrites && isMember ? ok({}) : no();
      }
      return isMember || opts.outsiderReads ? ok({_id: "p1"}) : no();
    };
  };
  test("passes when owner-only writes and member reads hold", async () => {
    expect(await checkProjects(server({}), "u2")).toBeUndefined();
  });
  test("fails when a non-member can read", async () => {
    expect(await checkProjects(server({outsiderReads: true}), "u2")).toContain("non-member");
  });
  test("fails when a member can change the project", async () => {
    expect(await checkProjects(server({memberWrites: true}), "u2")).toContain(
      "member could change"
    );
  });
});

describe("P4 dueBefore", () => {
  const server = (filters: boolean, rejectLate = false): Request => {
    const rows: {title: string; dueDate: string}[] = [];
    return async (path, init) => {
      if (init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as {dueDate?: string; title: string};
        if (!body.dueDate) {
          return no(400);
        }
        if (rejectLate && body.title === "probe-late") {
          return no(422);
        }
        rows.push({dueDate: body.dueDate, title: body.title});
        return ok({}, 201);
      }
      return ok(
        filters && path.includes("dueBefore") ? rows.filter((row) => row.dueDate < "2050") : rows
      );
    };
  };
  test("passes when only the earlier todo comes back", async () => {
    expect(await checkDueBefore(server(true))).toBeUndefined();
  });
  test("fails when the later todo was never created", async () => {
    expect(await checkDueBefore(server(true, true))).toContain("later todo was not created");
  });
  test("fails when the filter ignores the date", async () => {
    expect(await checkDueBefore(server(false))).toContain("after the cutoff");
  });
});
