import {beforeEach, describe, expect, it} from "bun:test";
import {APIError, TerrenoApp, type UserModel as UserModelType} from "@terreno/api";
import {setupDb, UserModel} from "@terreno/api/testing";
import {DateTime} from "luxon";

import {defineJob} from "../defineJob";
import {JobsApp} from "../jobsApp";
import {Job} from "../models/job";

const typedUserModel = UserModel as unknown as UserModelType;
const SHA256_HEX = /^[0-9a-f]{64}$/;

interface UserPayload {
  userId: string;
}

const noop = async (): Promise<void> => {};

const registerJobsApp = (jobsApp: JobsApp): void => {
  new TerrenoApp({skipListen: true, userModel: typedUserModel}).register(jobsApp).build();
};

const makeUniqueJob = (name: string, key: (p: UserPayload) => string = (p) => p.userId) => {
  const job = defineJob<UserPayload>({
    handler: noop,
    name,
    unique: {for: "10m", key},
  });
  const jobsApp = new JobsApp();
  jobsApp.define(job);
  registerJobsApp(jobsApp);
  return job;
};

const catchError = async (run: () => unknown): Promise<unknown> => {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to throw");
};

describe("windowed uniqueness", () => {
  beforeEach(async (): Promise<void> => {
    await setupDb();
    await Job.deleteMany({});
  });

  it("blocks a second dispatch with the same key and returns the existing row", async (): Promise<void> => {
    const job = makeUniqueJob("u/dup");
    const first = await job.dispatch({userId: "u1"});
    const second = await job.dispatch({userId: "u1"});

    expect(String(second._id)).toBe(String(first._id));
    expect(await Job.countDocuments({name: "u/dup"})).toBe(1);
  });

  it("makes a row per distinct key", async (): Promise<void> => {
    const job = makeUniqueJob("u/diff");
    const first = await job.dispatch({userId: "u1"});
    const second = await job.dispatch({userId: "u2"});

    expect(String(second._id)).not.toBe(String(first._id));
    expect(await Job.countDocuments({name: "u/diff"})).toBe(2);
  });

  it("does not block the same key on a different job name", async (): Promise<void> => {
    const a = defineJob<UserPayload>({
      handler: noop,
      name: "u/name-a",
      unique: {for: "10m", key: (p) => p.userId},
    });
    const b = defineJob<UserPayload>({
      handler: noop,
      name: "u/name-b",
      unique: {for: "10m", key: (p) => p.userId},
    });
    const jobsApp = new JobsApp();
    jobsApp.define(a);
    jobsApp.define(b);
    registerJobsApp(jobsApp);
    await a.dispatch({userId: "u1"});
    await b.dispatch({userId: "u1"});

    expect(await Job.countDocuments({name: {$in: ["u/name-a", "u/name-b"]}})).toBe(2);
  });

  it("blocks while the first row is scheduled", async (): Promise<void> => {
    const job = makeUniqueJob("u/scheduled");
    const first = await job.dispatch({userId: "u1"}, {delay: "1h"});
    const second = await job.dispatch({userId: "u1"});

    expect(String(second._id)).toBe(String(first._id));
    expect(await Job.countDocuments({name: "u/scheduled"})).toBe(1);
  });

  it("makes a new row once the first job finished and unsets the old claim", async (): Promise<void> => {
    const job = makeUniqueJob("u/finished");
    const first = await job.dispatch({userId: "u1"});
    await Job.updateOne({_id: first._id}, {$set: {status: "completed"}});

    const second = await job.dispatch({userId: "u1"});

    expect(String(second._id)).not.toBe(String(first._id));
    expect(await Job.countDocuments({name: "u/finished"})).toBe(2);
    const old = await Job.findById(first._id).lean();
    expect(old?.uniqueActive ?? false).toBe(false);
  });

  it("makes a new row once the window passed even while pending", async (): Promise<void> => {
    const job = makeUniqueJob("u/window");
    const first = await job.dispatch({userId: "u1"});
    await Job.updateOne(
      {_id: first._id},
      {$set: {uniqueUntil: DateTime.utc().minus({minutes: 1}).toJSDate()}}
    );

    const second = await job.dispatch({userId: "u1"});

    expect(String(second._id)).not.toBe(String(first._id));
    expect(await Job.countDocuments({name: "u/window"})).toBe(2);
  });

  it("sets uniqueUntil about the window ahead and uniqueActive true", async (): Promise<void> => {
    const job = makeUniqueJob("u/fields");
    const before = DateTime.utc();
    const row = await job.dispatch({userId: "u1"});
    const stored = await Job.findById(row._id).lean();

    expect(stored?.uniqueActive).toBe(true);
    const untilMs = DateTime.fromJSDate(stored?.uniqueUntil as Date)
      .diff(before)
      .toMillis();
    expect(untilMs).toBeGreaterThan(9 * 60_000);
    expect(untilMs).toBeLessThanOrEqual(10 * 60_000 + 5_000);
  });

  it("leaves exactly one row after 10 concurrent dispatches", async (): Promise<void> => {
    const job = makeUniqueJob("u/race");
    const rows = await Promise.all(Array.from({length: 10}, () => job.dispatch({userId: "u1"})));

    expect(new Set(rows.map((r) => String(r._id))).size).toBe(1);
    expect(await Job.countDocuments({name: "u/race"})).toBe(1);
  });

  it("keeps idempotencyKey permanent for a completed row", async (): Promise<void> => {
    const job = defineJob<UserPayload>({handler: noop, name: "u/idem"});
    const jobsApp = new JobsApp();
    jobsApp.define(job);
    registerJobsApp(jobsApp);

    const first = await job.dispatch({userId: "u1"}, {idempotencyKey: "k"});
    await Job.updateOne({_id: first._id}, {$set: {status: "completed"}});
    const second = await job.dispatch({userId: "u1"}, {idempotencyKey: "k"});

    expect(String(second._id)).toBe(String(first._id));
    expect(await Job.countDocuments({name: "u/idem"})).toBe(1);
  });

  it("rejects an empty unique key with 400 Invalid unique key", async (): Promise<void> => {
    const job = makeUniqueJob("u/bad", () => "");
    const error = await catchError(() => job.dispatch({userId: "u1"}));

    expect(error).toBeInstanceOf(APIError);
    expect((error as APIError).status).toBe(400);
    expect((error as APIError).title).toBe("Invalid unique key");
    expect(await Job.countDocuments({name: "u/bad"})).toBe(0);
  });

  it("stores only the SHA-256 hex of the key", async (): Promise<void> => {
    const job = makeUniqueJob("u/hash", () => "a@example.com");
    const row = await job.dispatch({userId: "u1"});
    const stored = await Job.findById(row._id).lean();

    expect(stored?.uniqueKey).toMatch(SHA256_HEX);
    expect(stored?.uniqueKey).not.toBe("a@example.com");
    expect(JSON.stringify(stored)).not.toContain("a@example.com");
  });

  it("passes the key function the payload as dispatched", async (): Promise<void> => {
    const seen: unknown[] = [];
    const job = defineJob<UserPayload>({
      handler: noop,
      name: "u/rawpayload",
      unique: {
        for: "10m",
        key: (p) => {
          seen.push(p);
          return p.userId;
        },
      },
    });
    const jobsApp = new JobsApp();
    jobsApp.define(job);
    registerJobsApp(jobsApp);

    await job.dispatch({userId: "u9"});

    expect(seen).toEqual([{userId: "u9"}]);
  });

  it("creates a partial unique index on name and uniqueKey for active rows", async (): Promise<void> => {
    await Job.syncIndexes();
    const indexes = await Job.collection.indexes();
    const match = indexes.find(
      (i) => i.key && Object.keys(i.key).join() === "name,uniqueKey" && i.unique === true
    );

    expect(match).toBeDefined();
    expect(match?.partialFilterExpression).toEqual({uniqueActive: true});
  });
});
