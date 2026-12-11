import {beforeEach, describe, expect, it} from "bun:test";
import {APIError, TerrenoApp, type UserModel as UserModelType} from "@terreno/api";
import {setupDb, UserModel} from "@terreno/api/testing";
import {DateTime} from "luxon";
import type mongoose from "mongoose";

import {defineJob} from "../defineJob";
import {JobsApp} from "../jobsApp";
import {Job} from "../models/job";

const typedUserModel = UserModel as unknown as UserModelType;
const Users = UserModel as unknown as mongoose.Model<UserDoc>;

interface UserDoc {
  _id: unknown;
  email?: string;
  name?: string;
}

const waitUntil = async (predicate: () => Promise<boolean>, timeoutMs = 5_000): Promise<void> => {
  const deadline = DateTime.utc().plus({milliseconds: timeoutMs});
  while (DateTime.utc() < deadline) {
    if (await predicate()) {
      return;
    }
    await Bun.sleep(25);
  }
  throw new Error("waitUntil timed out");
};

const registerJobsApp = (jobsApp: JobsApp): void => {
  new TerrenoApp({skipListen: true, userModel: typedUserModel}).register(jobsApp).build();
};

const createUser = async (
  name: string,
  email: string
): Promise<mongoose.HydratedDocument<UserDoc>> => Users.create({email, name});

const catchError = async (run: () => Promise<unknown>): Promise<unknown> => {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to throw");
};

describe("job model refs", () => {
  beforeEach(async (): Promise<void> => {
    await setupDb();
    await Job.deleteMany({});
  });

  it("stores a single document as a ref and keeps plain values", async (): Promise<void> => {
    const user = await createUser("Ada", "ada@example.com");
    const job = defineJob<{note: string; user: unknown}>({
      handler: async (): Promise<void> => {},
      name: "t/ref-single",
    });
    const jobsApp = new JobsApp();
    jobsApp.define(job);
    registerJobsApp(jobsApp);

    const row = await job.dispatch({note: "x", user});
    const stored = await Job.findExactlyOne({_id: row._id});
    const payload = stored.payload as Record<string, unknown>;

    expect(payload.user).toEqual({
      $jobModelRef: {id: String(user._id), model: "User"},
    });
    expect(payload.note).toBe("x");
    expect(JSON.stringify(payload)).not.toContain("ada@example.com");
    expect(Object.keys(payload).sort()).toEqual(["note", "user"]);
  });

  it("hydrates a fresh document of the model class at run time", async (): Promise<void> => {
    const user = await createUser("Before", "fresh@example.com");
    const seen: UserDoc[] = [];
    let isInstance = false;
    const job = defineJob<{user: unknown}>({
      handler: async (payload): Promise<void> => {
        seen.push(payload.user as UserDoc);
        isInstance = payload.user instanceof Users;
      },
      name: "t/ref-fresh",
    });
    const jobsApp = new JobsApp({pollIntervalMs: 25});
    jobsApp.define(job);
    registerJobsApp(jobsApp);

    const row = await job.dispatch({user});
    await Users.updateOne({_id: user._id}, {$set: {name: "After"}});

    await jobsApp.startWorker();
    await waitUntil(async () => (await Job.findExactlyOne({_id: row._id})).status === "completed");
    await jobsApp.stopWorker();

    expect(seen).toHaveLength(1);
    expect(seen[0]?.name).toBe("After");
    expect(isInstance).toBe(true);
  });

  it("stores and hydrates an array of documents in order", async (): Promise<void> => {
    const u1 = await createUser("One", "one@example.com");
    const u2 = await createUser("Two", "two@example.com");
    const names: (string | undefined)[] = [];
    const job = defineJob<{users: unknown[]}>({
      handler: async (payload): Promise<void> => {
        for (const u of payload.users as UserDoc[]) {
          names.push(u.name);
        }
      },
      name: "t/ref-array",
    });
    const jobsApp = new JobsApp({pollIntervalMs: 25});
    jobsApp.define(job);
    registerJobsApp(jobsApp);

    const row = await job.dispatch({users: [u1, u2]});
    const stored = await Job.findExactlyOne({_id: row._id});
    expect((stored.payload as Record<string, unknown>).users).toEqual([
      {$jobModelRef: {id: String(u1._id), model: "User"}},
      {$jobModelRef: {id: String(u2._id), model: "User"}},
    ]);

    await jobsApp.startWorker();
    await waitUntil(async () => (await Job.findExactlyOne({_id: row._id})).status === "completed");
    await jobsApp.stopWorker();

    expect(names).toEqual(["One", "Two"]);
  });

  it("passes non-document values through unchanged", async (): Promise<void> => {
    const received: unknown[] = [];
    const payloadIn = {count: 3, flag: true, list: [1, "a"], nested: {a: {b: 1}}, text: "x"};
    const job = defineJob<typeof payloadIn>({
      handler: async (payload): Promise<void> => {
        received.push(payload);
      },
      name: "t/ref-plain",
    });
    const jobsApp = new JobsApp({pollIntervalMs: 25});
    jobsApp.define(job);
    registerJobsApp(jobsApp);

    const row = await job.dispatch(payloadIn);
    expect((await Job.findExactlyOne({_id: row._id})).payload).toEqual(payloadIn);

    await jobsApp.startWorker();
    await waitUntil(async () => (await Job.findExactlyOne({_id: row._id})).status === "completed");
    await jobsApp.stopWorker();
    expect(received).toEqual([payloadIn]);
  });

  it("records JobModelNotFound and dead-letters when the document is gone", async (): Promise<void> => {
    const user = await createUser("Gone", "gone@example.com");
    let handlerRuns = 0;
    const job = defineJob<{user: unknown}>({
      handler: async (): Promise<void> => {
        handlerRuns += 1;
      },
      name: "t/ref-deleted",
      retry: {backoff: "1ms", maxAttempts: 2, maxBackoff: "1ms"},
    });
    const jobsApp = new JobsApp({pollIntervalMs: 25});
    jobsApp.define(job);
    registerJobsApp(jobsApp);

    const row = await job.dispatch({user});
    await Users.deleteOne({_id: user._id});

    await jobsApp.startWorker();
    await waitUntil(async () => {
      const current = await Job.findExactlyOne({_id: row._id});
      if (current.status === "pending" && current.attemptCount > 0) {
        await Job.updateOne({_id: row._id}, {$set: {runAt: DateTime.utc().toJSDate()}});
      }
      return current.status === "dead" || current.status === "completed";
    });
    await jobsApp.stopWorker();

    const dead = await Job.findExactlyOne({_id: row._id});
    expect(dead.status).toBe("dead");
    expect(dead.attemptCount).toBe(2);
    expect(dead.attempts[0]?.errorClass).toBe("JobModelNotFound");
    expect(dead.attempts[0]?.error).toBe(`User ${String(user._id)} not found`);
    expect(handlerRuns).toBe(0);
  }, 15_000);

  it("rejects a nested document with a 400 and writes no row", async (): Promise<void> => {
    const user = await createUser("Nested", "nested@example.com");
    const job = defineJob<{meta: Record<string, unknown>}>({
      handler: async (): Promise<void> => {},
      name: "t/ref-nested",
    });
    const jobsApp = new JobsApp();
    jobsApp.define(job);
    registerJobsApp(jobsApp);

    const error = await catchError(() => job.dispatch({meta: {user}}));
    expect(error).toBeInstanceOf(APIError);
    expect((error as APIError).status).toBe(400);
    expect((error as APIError).title).toBe("Mongoose documents must be top-level payload fields");
    expect(await Job.countDocuments()).toBe(0);
  });

  it("rejects a document nested inside a top-level plain array item", async (): Promise<void> => {
    const user = await createUser("Deep", "deep@example.com");
    const job = defineJob<{items: Record<string, unknown>[]}>({
      handler: async (): Promise<void> => {},
      name: "t/ref-nested-array",
    });
    const jobsApp = new JobsApp();
    jobsApp.define(job);
    registerJobsApp(jobsApp);

    const error = await catchError(() => job.dispatch({items: [{user}]}));
    expect((error as APIError).status).toBe(400);
    expect(await Job.countDocuments()).toBe(0);
  });
});
