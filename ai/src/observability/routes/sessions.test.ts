import {afterEach, beforeAll, beforeEach, describe, expect, it} from "bun:test";
import {TerrenoApp} from "@terreno/api";
import {expectAPIError} from "@terreno/test";
import type express from "express";
import {DateTime} from "luxon";
import request from "supertest";

import {authAsUser, ensureTestUsers, terrenoUserModel} from "../../tests/helpers";
import {createLocalObservabilityPlugin} from "../local/localPlugin";
import {registerObsScore} from "../local/models/obsScore";
import {registerObsSpan} from "../local/models/obsSpan";
import {registerObsTrace} from "../local/models/obsTrace";
import type {LocalTraceStore} from "../local/traceStore";
import {ObservabilityApp, resetObservabilityApp} from "../observabilityApp";
import type {TraceRecord} from "../types";

interface SessionRow {
  durationMs: number;
  errorCount: number;
  firstTraceAt: string;
  id: string;
  lastTraceAt: string;
  scoreCount: number;
  traceCount: number;
  usage: {costUsd: number | null; inputTokens: number; outputTokens: number; totalTokens: number};
  userIds: string[];
}

const BASE = "/ai/observability/sessions";
// `ObsTrace.userId` is an ObjectId, so the store drops any other value.
const u1 = "64b000000000000000000001";
const u2 = "64b000000000000000000002";

describe("GET /ai/observability/sessions", () => {
  let app: express.Application;
  let store: LocalTraceStore;
  let nextId = 0;
  const now = DateTime.utc();

  beforeAll(async () => {
    await ensureTestUsers();
  });

  afterEach(() => {
    resetObservabilityApp();
  });

  beforeEach(async () => {
    nextId = 0;
    await registerObsTrace().deleteMany({});
    await registerObsSpan().deleteMany({});
    await registerObsScore().deleteMany({});
    const plugin = createLocalObservabilityPlugin();
    store = (plugin.traceSink as unknown as {store: LocalTraceStore}).store;
    app = new TerrenoApp({skipListen: true, userModel: terrenoUserModel})
      .register(new ObservabilityApp({plugins: [plugin]}))
      .build();
  });

  const addTrace = async (
    overrides: Omit<Partial<TraceRecord>, "startedAt"> & {startedAt: DateTime}
  ): Promise<string> => {
    nextId += 1;
    const {startedAt, ...rest} = overrides;
    const exported = await store.exportTrace({
      id: `trace-${nextId}`,
      name: "chat",
      prompts: [],
      sensitive: false,
      spans: [],
      status: "ok",
      ...rest,
      startedAt: startedAt.toISO() ?? "",
    });
    return exported.id;
  };

  const list = async (
    query = ""
  ): Promise<{body: {data: SessionRow[]; [key: string]: unknown}; status: number}> => {
    const agent = await authAsUser(app, "admin");
    return agent.get(`${BASE}${query}`);
  };

  const rowsById = (body: {data: SessionRow[]}): Record<string, SessionRow> =>
    Object.fromEntries(body.data.map((row) => [row.id, row]));

  it("aggregates sessions, newest first, and excludes traces without a session", async () => {
    const t0 = now.minus({hours: 3});
    await addTrace({
      endedAt: t0.plus({seconds: 5}).toISO() ?? "",
      sessionId: "s1",
      startedAt: t0,
      userId: u1,
    });
    const errorTrace = await addTrace({
      endedAt: t0.plus({seconds: 20}).toISO() ?? "",
      sessionId: "s1",
      startedAt: t0.plus({seconds: 10}),
      status: "error",
      userId: u1,
    });
    const lastS1 = await addTrace({
      endedAt: t0.plus({seconds: 60}).toISO() ?? "",
      sessionId: "s1",
      startedAt: t0.plus({seconds: 30}),
      userId: u2,
    });
    await addTrace({sessionId: "s2", startedAt: now.minus({hours: 1})});
    await addTrace({startedAt: now.minus({hours: 2})});
    await store.exportScore({
      dataType: "numeric",
      name: "quality",
      source: "human",
      traceId: errorTrace,
      value: 1,
    });
    await store.exportScore({
      dataType: "numeric",
      name: "quality",
      source: "human",
      traceId: lastS1,
      value: 2,
    });

    const res = await list();
    expect(res.status).toBe(200);
    expect(res.body.data.map((row: SessionRow) => row.id)).toEqual(["s2", "s1"]);
    expect(res.body.page).toBe(1);
    expect(res.body.limit).toBe(20);
    expect(res.body.total).toBe(2);
    expect(res.body.more).toBe(false);

    const s1 = rowsById(res.body).s1;
    expect(s1.traceCount).toBe(3);
    expect(s1.errorCount).toBe(1);
    expect(s1.scoreCount).toBe(2);
    expect([...s1.userIds].sort()).toEqual([u1, u2]);
    expect(s1.durationMs).toBe(60_000);
    expect(DateTime.fromISO(s1.firstTraceAt).toMillis()).toBe(t0.toMillis());
    expect(DateTime.fromISO(s1.lastTraceAt).toMillis()).toBeGreaterThanOrEqual(
      t0.plus({seconds: 30}).toMillis()
    );
  });

  it("returns exactly the documented row keys and no input or output text", async () => {
    await addTrace({
      input: "secret prompt text",
      output: "secret reply text",
      sessionId: "s1",
      startedAt: now.minus({hours: 1}),
      userId: u1,
    });
    const res = await list();
    expect(res.status).toBe(200);
    expect(Object.keys(res.body.data[0]).sort()).toEqual(
      [
        "durationMs",
        "errorCount",
        "firstTraceAt",
        "id",
        "lastTraceAt",
        "scoreCount",
        "traceCount",
        "usage",
        "userIds",
      ].sort()
    );
    expect(Object.keys(res.body.data[0].usage).sort()).toEqual(
      ["costUsd", "inputTokens", "outputTokens", "totalTokens"].sort()
    );
    const text = JSON.stringify(res.body);
    expect(text).not.toContain("secret prompt text");
    expect(text).not.toContain("secret reply text");
    expect(text).not.toContain('"input"');
    expect(text).not.toContain('"output"');
  });

  it("uses startedAt for the duration of a trace that is still running", async () => {
    const t0 = now.minus({hours: 2});
    await addTrace({
      endedAt: t0.plus({seconds: 5}).toISO() ?? "",
      sessionId: "run",
      startedAt: t0,
    });
    await addTrace({sessionId: "run", startedAt: t0.plus({seconds: 30})});
    const res = await list();
    expect(res.status).toBe(200);
    expect(rowsById(res.body).run.durationMs).toBe(30_000);
  });

  it("ends a session at the end of its last-started trace, not the latest end overall", async () => {
    const t0 = now.minus({hours: 2});
    await addTrace({
      endedAt: t0.plus({minutes: 10}).toISO() ?? "",
      sessionId: "ovl",
      startedAt: t0,
    });
    await addTrace({
      endedAt: t0.plus({minutes: 3}).toISO() ?? "",
      sessionId: "ovl",
      startedAt: t0.plus({minutes: 2}),
    });
    const res = await list();
    expect(rowsById(res.body).ovl.durationMs).toBe(3 * 60_000);
  });

  it("sums tokens and cost, and reports null cost when any trace is unpriced", async () => {
    const t = now.minus({hours: 2});
    await addTrace({
      sessionId: "priced",
      startedAt: t,
      usage: {costUsd: 0.25, inputTokens: 10, outputTokens: 5},
    });
    await addTrace({
      sessionId: "priced",
      startedAt: t.plus({seconds: 1}),
      usage: {costUsd: 0.5, inputTokens: 20, outputTokens: 7},
    });
    await addTrace({
      sessionId: "mixed",
      startedAt: t,
      usage: {costUsd: 1, inputTokens: 1, outputTokens: 1},
    });
    await addTrace({
      sessionId: "mixed",
      startedAt: t.plus({seconds: 1}),
      usage: {inputTokens: 100, outputTokens: 50},
    });
    await addTrace({
      sessionId: "cheap",
      startedAt: t,
      usage: {costUsd: 0.01, inputTokens: 1, outputTokens: 1},
    });

    const res = await list();
    expect(res.status).toBe(200);
    const rows = rowsById(res.body);
    expect(rows.priced.usage).toEqual({
      costUsd: 0.75,
      inputTokens: 30,
      outputTokens: 12,
      totalTokens: 42,
    });
    expect(rows.mixed.usage).toEqual({
      costUsd: null,
      inputTokens: 101,
      outputTokens: 51,
      totalTokens: 152,
    });

    const sorted = await list("?sort=-costUsd");
    expect(sorted.status).toBe(200);
    expect(sorted.body.data.map((row: SessionRow) => row.id)).toEqual(["priced", "cheap", "mixed"]);
  });

  it("applies the window to which sessions appear, not to their totals", async () => {
    await addTrace({sessionId: "s3", startedAt: now.minus({days: 10})});
    await addTrace({sessionId: "s3", startedAt: now.minus({days: 1})});
    await addTrace({sessionId: "old", startedAt: now.minus({days: 10})});

    const res = await list();
    expect(res.status).toBe(200);
    const rows = rowsById(res.body);
    expect(Object.keys(rows)).toEqual(["s3"]);
    expect(rows.s3.traceCount).toBe(2);

    const wide = await list(`?from=${encodeURIComponent(now.minus({days: 11}).toISO() ?? "")}`);
    expect(wide.status).toBe(200);
    expect(wide.body.data.map((row: SessionRow) => row.id).sort()).toEqual(["old", "s3"]);
  });

  it("filters by userId but keeps whole-session totals", async () => {
    const t = now.minus({hours: 2});
    await addTrace({sessionId: "s1", startedAt: t, userId: u1});
    await addTrace({sessionId: "s1", startedAt: t.plus({seconds: 1}), userId: u1});
    await addTrace({sessionId: "s1", startedAt: t.plus({seconds: 2}), userId: u2});
    await addTrace({sessionId: "s2", startedAt: t, userId: u1});

    const res = await list(`?userId=${u2}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].id).toBe("s1");
    expect(res.body.data[0].traceCount).toBe(3);
    expect([...res.body.data[0].userIds].sort()).toEqual([u1, u2]);
  });

  it("leaves traces without a user out of userIds", async () => {
    const t = now.minus({hours: 2});
    await addTrace({sessionId: "mixed", startedAt: t, userId: u1});
    await addTrace({sessionId: "mixed", startedAt: t.plus({seconds: 1})});
    await addTrace({sessionId: "anon", startedAt: t});

    const rows = rowsById((await list()).body);
    expect(rows.mixed.userIds).toEqual([u1]);
    expect(rows.anon.userIds).toEqual([]);
  });

  it("treats a date-only to as the end of that day", async () => {
    const day = now.minus({days: 2}).startOf("day");
    await addTrace({sessionId: "late", startedAt: day.plus({hours: 15})});
    await addTrace({sessionId: "next", startedAt: day.plus({days: 1, hours: 1})});

    const res = await list(`?to=${day.toISODate()}`);
    expect(res.status).toBe(200);
    expect(res.body.data.map((row) => row.id)).toEqual(["late"]);
  });

  it("accepts a 90-day range given as dates", async () => {
    const toDay = now.minus({days: 1}).startOf("day");
    const fromDay = toDay.minus({days: 90});
    const res = await list(`?from=${fromDay.toISODate()}&to=${toDay.toISODate()}`);
    expect(res.status).toBe(200);
  });

  it("accepts a from later on the same day as a date-only to", async () => {
    const day = now.minus({days: 1}).startOf("day");
    const from = encodeURIComponent(day.plus({hours: 9}).toISO() ?? "");
    const res = await list(`?from=${from}&to=${day.toISODate()}`);
    expect(res.status).toBe(200);
  });

  it("matches q as an escaped id prefix", async () => {
    const t = now.minus({hours: 2});
    await addTrace({sessionId: "s1-abc", startedAt: t});
    await addTrace({sessionId: "s1-def", startedAt: t});
    await addTrace({sessionId: "other", startedAt: t});

    const prefix = await list("?q=s1");
    expect(prefix.status).toBe(200);
    expect(prefix.body.data.map((row: SessionRow) => row.id).sort()).toEqual(["s1-abc", "s1-def"]);

    const regex = await list(`?q=${encodeURIComponent(".*")}`);
    expect(regex.status).toBe(200);
    expect(regex.body.data).toEqual([]);
    expect(regex.body.total).toBe(0);
  });

  it("pages results and reports more", async () => {
    const t = now.minus({hours: 5});
    await addTrace({sessionId: "a", startedAt: t});
    await addTrace({sessionId: "b", startedAt: t.plus({hours: 1})});
    await addTrace({sessionId: "c", startedAt: t.plus({hours: 2})});

    const first = await list("?limit=2&page=1");
    expect(first.body.data.map((row: SessionRow) => row.id)).toEqual(["c", "b"]);
    expect(first.body.more).toBe(true);
    expect(first.body.total).toBe(3);
    expect(first.body.limit).toBe(2);

    const second = await list("?limit=2&page=2");
    expect(second.body.data.map((row: SessionRow) => row.id)).toEqual(["a"]);
    expect(second.body.more).toBe(false);
    expect(second.body.page).toBe(2);
  });

  it("sorts by trace count", async () => {
    const t = now.minus({hours: 2});
    await addTrace({sessionId: "one", startedAt: t.plus({hours: 1})});
    await addTrace({sessionId: "two", startedAt: t});
    await addTrace({sessionId: "two", startedAt: t.plus({seconds: 1})});
    const res = await list("?sort=-traceCount");
    expect(res.body.data.map((row: SessionRow) => row.id)).toEqual(["two", "one"]);
  });

  it("rejects invalid query params with 400", async () => {
    const admin = await authAsUser(app, "admin");
    const from = encodeURIComponent(now.toISO() ?? "");
    const to = encodeURIComponent(now.minus({days: 1}).toISO() ?? "");
    expectAPIError(await admin.get(`${BASE}?limit=0`), {status: 400});
    expectAPIError(await admin.get(`${BASE}?limit=101`), {status: 400});
    expectAPIError(await admin.get(`${BASE}?from=${from}&to=${to}`), {status: 400});
    expectAPIError(
      await admin.get(
        `${BASE}?from=${encodeURIComponent(now.minus({days: 100}).toISO() ?? "")}&to=${from}`
      ),
      {status: 400}
    );
    expectAPIError(await admin.get(`${BASE}?sort=bogus`), {status: 400});
  });

  it("returns 401 without a token and 403 without aiTrace list access", async () => {
    const anon = await request(app).get(BASE);
    expect(anon.status).toBe(401);
    const user = await authAsUser(app, "notAdmin");
    expectAPIError(await user.get(BASE), {status: 403});
  });

  it("declares every query param in the OpenAPI spec", async () => {
    const admin = await authAsUser(app, "admin");
    const res = await admin.get("/openapi.json");
    expect(res.status).toBe(200);
    const op = res.body.paths?.[BASE]?.get;
    expect(op).toBeDefined();
    const names = (op.parameters ?? []).map((p: {name: string}) => p.name);
    for (const name of ["from", "to", "userId", "q", "sort", "page", "limit"]) {
      expect(names).toContain(name);
    }
  });
});

interface SessionTraceRowBody {
  endedAt: string | null;
  errorSummary: string | null;
  feedbackComment: string | null;
  hasFeedbackComment: boolean;
  id: string;
  latencyMs: number | null;
  name: string;
  prompts: unknown[];
  scoreCount: number;
  sensitive: boolean;
  startedAt: string;
  status: string;
  usage: unknown;
  userId: string | null;
}

describe("GET /ai/observability/sessions/:id", () => {
  let app: express.Application;
  let store: LocalTraceStore;
  let nextId = 0;
  const now = DateTime.utc();

  beforeAll(async () => {
    await ensureTestUsers();
  });

  afterEach(() => {
    resetObservabilityApp();
  });

  beforeEach(async () => {
    nextId = 0;
    await registerObsTrace().deleteMany({});
    await registerObsSpan().deleteMany({});
    await registerObsScore().deleteMany({});
    const plugin = createLocalObservabilityPlugin();
    store = (plugin.traceSink as unknown as {store: LocalTraceStore}).store;
    app = new TerrenoApp({skipListen: true, userModel: terrenoUserModel})
      .register(new ObservabilityApp({plugins: [plugin]}))
      .build();
  });

  const addTrace = async (
    overrides: Omit<Partial<TraceRecord>, "startedAt"> & {startedAt: DateTime}
  ): Promise<string> => {
    nextId += 1;
    const {startedAt, ...rest} = overrides;
    const exported = await store.exportTrace({
      id: `trace-${nextId}`,
      name: "chat",
      prompts: [],
      sensitive: false,
      spans: [],
      status: "ok",
      ...rest,
      startedAt: startedAt.toISO() ?? "",
    });
    return exported.id;
  };

  const detail = async (
    id: string
  ): Promise<{
    body: {
      data: {session: SessionRow; traces: SessionTraceRowBody[]; truncated: boolean};
      [key: string]: unknown;
    };
    status: number;
  }> => {
    const agent = await authAsUser(app, "admin");
    return agent.get(`${BASE}/${encodeURIComponent(id)}`);
  };

  it("returns traces oldest first with totals equal to the list row", async () => {
    const t0 = now.minus({hours: 3});
    const third = await addTrace({
      endedAt: t0.plus({seconds: 60}).toISO() ?? "",
      sessionId: "s1",
      startedAt: t0.plus({seconds: 30}),
      usage: {costUsd: 0.5, inputTokens: 3, outputTokens: 4},
      userId: u2,
    });
    const first = await addTrace({
      endedAt: t0.plus({seconds: 5}).toISO() ?? "",
      sessionId: "s1",
      startedAt: t0,
      usage: {costUsd: 0.25, inputTokens: 1, outputTokens: 2},
      userId: u1,
    });
    const second = await addTrace({
      endedAt: t0.plus({seconds: 20}).toISO() ?? "",
      sessionId: "s1",
      startedAt: t0.plus({seconds: 10}),
      status: "error",
      userId: u1,
    });

    const res = await detail("s1");
    expect(res.status).toBe(200);
    expect(res.body.data.traces.map((row) => row.id)).toEqual([first, second, third]);
    expect(res.body.data.truncated).toBe(false);

    const agent = await authAsUser(app, "admin");
    const listed = await agent.get(BASE);
    const listRow = (listed.body.data as SessionRow[]).find((row) => row.id === "s1");
    expect(res.body.data.session).toEqual(listRow as SessionRow);
    expect(res.body.data.session.traceCount).toBe(3);
    expect(res.body.data.session.errorCount).toBe(1);
  });

  it("matches the list row for a session that spans the default window", async () => {
    await addTrace({sessionId: "s3", startedAt: now.minus({days: 10}), userId: u1});
    await addTrace({sessionId: "s3", startedAt: now.minus({days: 1}), userId: u2});

    const res = await detail("s3");
    expect(res.status).toBe(200);
    expect(res.body.data.traces).toHaveLength(2);
    expect(res.body.data.session.traceCount).toBe(2);
    expect(DateTime.fromISO(res.body.data.session.firstTraceAt).toMillis()).toBe(
      now.minus({days: 10}).toMillis()
    );
  });

  it("resolves a URL-encoded session id containing slashes and spaces", async () => {
    await addTrace({sessionId: "conv/1 a b", startedAt: now.minus({hours: 1})});
    const res = await detail("conv/1 a b");
    expect(res.status).toBe(200);
    expect(res.body.data.session.id).toBe("conv/1 a b");
    expect(res.body.data.traces).toHaveLength(1);
  });

  it("exposes a user-feedback comment on a non-sensitive trace", async () => {
    const withComment = await addTrace({sessionId: "fb", startedAt: now.minus({hours: 2})});
    const without = await addTrace({sessionId: "fb", startedAt: now.minus({hours: 1})});
    await store.exportScore({
      comment: "too long",
      dataType: "boolean",
      name: "thumbs",
      source: "user-feedback",
      traceId: withComment,
      value: false,
    });

    const res = await detail("fb");
    expect(res.status).toBe(200);
    const rows = Object.fromEntries(res.body.data.traces.map((row) => [row.id, row]));
    expect(rows[withComment].feedbackComment).toBe("too long");
    expect(rows[withComment].hasFeedbackComment).toBe(true);
    expect(rows[withComment].scoreCount).toBe(1);
    expect(rows[without].feedbackComment).toBeNull();
    expect(rows[without].hasFeedbackComment).toBe(false);
    expect(rows[without].scoreCount).toBe(0);
  });

  it("hides the feedback comment text on a sensitive trace but reports it exists", async () => {
    const traceId = await addTrace({
      sensitive: true,
      sessionId: "sens",
      startedAt: now.minus({hours: 1}),
    });
    await store.exportScore({
      comment: "my private note",
      dataType: "boolean",
      name: "thumbs",
      source: "user-feedback",
      traceId,
      value: false,
    });

    const res = await detail("sens");
    expect(res.status).toBe(200);
    expect(res.body.data.traces[0].sensitive).toBe(true);
    expect(res.body.data.traces[0].feedbackComment).toBeNull();
    expect(res.body.data.traces[0].hasFeedbackComment).toBe(true);
    expect(JSON.stringify(res.body)).not.toContain("my private note");
  });

  it("returns exactly the documented trace row keys and no input or output", async () => {
    await addTrace({
      input: "secret prompt text",
      output: "secret reply text",
      sessionId: "keys",
      startedAt: now.minus({hours: 1}),
      userId: u1,
    });
    const res = await detail("keys");
    expect(res.status).toBe(200);
    expect(Object.keys(res.body.data.traces[0]).sort()).toEqual(
      [
        "endedAt",
        "errorSummary",
        "feedbackComment",
        "hasFeedbackComment",
        "id",
        "latencyMs",
        "name",
        "prompts",
        "scoreCount",
        "sensitive",
        "startedAt",
        "status",
        "usage",
        "userId",
      ].sort()
    );
    const text = JSON.stringify(res.body);
    expect(text).not.toContain("secret prompt text");
    expect(text).not.toContain("secret reply text");
    expect(text).not.toContain('"input"');
    expect(text).not.toContain('"output"');
  });

  it("returns 404 for an unknown session id", async () => {
    const admin = await authAsUser(app, "admin");
    const res = await admin.get(`${BASE}/nope`);
    expectAPIError(res, {status: 404});
    expect(JSON.stringify(res.body)).not.toContain("nope");
  });

  it("caps at 500 traces, oldest first, and sets truncated", async () => {
    const t0 = now.minus({hours: 5});
    for (let start = 0; start < 501; start += 50) {
      await Promise.all(
        Array.from({length: Math.min(50, 501 - start)}, (_, offset) =>
          addTrace({sessionId: "big", startedAt: t0.plus({seconds: start + offset})})
        )
      );
    }
    const res = await detail("big");
    expect(res.status).toBe(200);
    expect(res.body.data.traces).toHaveLength(500);
    expect(res.body.data.truncated).toBe(true);
    expect(res.body.data.session.traceCount).toBe(501);
    const times = res.body.data.traces.map((row) => DateTime.fromISO(row.startedAt).toMillis());
    expect(times[0]).toBe(t0.toMillis());
    expect(times[499]).toBe(t0.plus({seconds: 499}).toMillis());
  });

  it("returns 401 without a token and 403 without aiTrace read access", async () => {
    await addTrace({sessionId: "s1", startedAt: now.minus({hours: 1})});
    const anon = await request(app).get(`${BASE}/s1`);
    expect(anon.status).toBe(401);
    const user = await authAsUser(app, "notAdmin");
    expectAPIError(await user.get(`${BASE}/s1`), {status: 403});
  });
});
