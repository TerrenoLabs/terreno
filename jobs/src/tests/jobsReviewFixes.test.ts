import {afterEach, beforeEach, describe, expect, it, spyOn} from "bun:test";
import {logger, TerrenoApp, type UserModel as UserModelType} from "@terreno/api";
import {setupDb, UserModel} from "@terreno/api/testing";
import mongoose from "mongoose";

import {defineJob} from "../defineJob";
import {JobsApp} from "../jobsApp";
import {unregisterJobsService} from "../jobsService";
import {Job} from "../models/job";
import type {JobDocument} from "../modelTypes";
import {InlineRunner} from "../runners/inlineRunner";
import type {JobRunner} from "../types";

const typedUserModel = UserModel as unknown as UserModelType;
const Users = UserModel as unknown as mongoose.Model<{_id: unknown; name?: string}>;

class StubPushRunner implements JobRunner {
  readonly id = "stub-push";
  readonly enqueued: JobDocument[] = [];

  async enqueue(job: JobDocument): Promise<void> {
    this.enqueued.push(job);
  }
}

const noop = async (): Promise<void> => {};

const boot = (jobsApp: JobsApp): void => {
  new TerrenoApp({skipListen: true, userModel: typedUserModel}).register(jobsApp).build();
};

const waitUntil = async (
  check: () => Promise<boolean> | boolean,
  timeoutMs = 5_000
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) {
      return;
    }
    await Bun.sleep(25);
  }
  throw new Error("waitUntil timed out");
};

const catchError = async (run: () => Promise<unknown>): Promise<unknown> => {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to throw");
};

describe("review fixes", () => {
  let jobsApp: JobsApp;

  beforeEach(async (): Promise<void> => {
    await setupDb();
    await Job.deleteMany({});
    await Job.syncIndexes();
    unregisterJobsService();
  });

  afterEach(async (): Promise<void> => {
    await jobsApp?.stopWorker();
    mongoose.set("transactionAsyncLocalStorage", false);
    unregisterJobsService();
  });

  describe("after-commit queue", () => {
    it("drops jobs from an attempt whose commit failed transiently and was retried", async (): Promise<void> => {
      const runner = new StubPushRunner();
      const job = defineJob<{n: number}>({handler: noop, name: "rf/push"});
      jobsApp = new JobsApp({runner});
      jobsApp.define(job);
      boot(jobsApp);

      let attempts = 0;
      const ids: string[] = [];
      await mongoose.connection.transaction(async (session) => {
        attempts += 1;
        const row = await job.dispatch({n: attempts}, {session});
        ids.push(row._id.toString());
        if (attempts === 1) {
          // Fail the first commit once, the way the server reports a retryable conflict.
          const realCommit = session.commitTransaction.bind(session);
          session.commitTransaction = async (): Promise<void> => {
            session.commitTransaction = realCommit;
            // The raw driver abort: the driver's own retry restarts without calling the wrapped one.
            await Object.getPrototypeOf(session).abortTransaction.call(session);
            const transient = new mongoose.mongo.MongoServerError({message: "transient commit"});
            transient.addErrorLabel("TransientTransactionError");
            throw transient;
          };
        }
      });

      expect(attempts).toBe(2);
      expect(runner.enqueued).toHaveLength(1);
      expect(runner.enqueued[0]._id.toString()).toBe(ids[1]);
    });

    it("does not carry jobs from a failed transaction into the next one on the session", async (): Promise<void> => {
      const runner = new StubPushRunner();
      const job = defineJob<{n: number}>({handler: noop, name: "rf/reuse"});
      jobsApp = new JobsApp({runner});
      jobsApp.define(job);
      boot(jobsApp);

      const session = await mongoose.connection.startSession();
      try {
        session.startTransaction();
        await job.dispatch({n: 1}, {session});
        // The transaction is dropped without an abort call, as a failed commit leaves it.
        session.startTransaction = session.startTransaction.bind(session);
        await session.abortTransaction();
        session.startTransaction();
        const second = await job.dispatch({n: 2}, {session});
        await session.commitTransaction();
        expect(runner.enqueued.map((row) => row._id.toString())).toEqual([second._id.toString()]);
      } finally {
        await session.endSession();
      }
    });

    it("hands the job to the runner at once when the explicit session has no transaction", async (): Promise<void> => {
      const runner = new StubPushRunner();
      const job = defineJob<{n: number}>({handler: noop, name: "rf/inactive"});
      jobsApp = new JobsApp({runner});
      jobsApp.define(job);
      boot(jobsApp);

      const session = await mongoose.connection.startSession();
      try {
        await job.dispatch({n: 1}, {session});
        expect(runner.enqueued).toHaveLength(1);
      } finally {
        await session.endSession();
      }
    });

    it("lets a duplicate unique dispatch in a transaction retry without losing other writes", async (): Promise<void> => {
      const job = defineJob<{k: string}>({
        handler: noop,
        name: "rf/unique",
        unique: {for: "10m", key: (p) => p.k},
      });
      jobsApp = new JobsApp({runner: new StubPushRunner()});
      jobsApp.define(job);
      boot(jobsApp);

      const sessionA = await mongoose.connection.startSession();
      const sessionB = await mongoose.connection.startSession();
      try {
        // A holds an uncommitted unique row, so B's insert conflicts with it.
        sessionA.startTransaction();
        await job.dispatch({k: "same"}, {session: sessionA});
        let attempts = 0;
        const bRun = mongoose.connection.transaction(async (session) => {
          attempts += 1;
          await Users.create([{name: `unrelated-${attempts}`}], {session});
          await job.dispatch({k: "same"}, {session});
        });
        await Bun.sleep(100);
        await sessionA.commitTransaction();
        await bRun;

        expect(await Job.countDocuments({name: "rf/unique"})).toBe(1);
        expect(await Users.countDocuments({name: /^unrelated-/})).toBe(1);
        expect(attempts).toBeGreaterThanOrEqual(1);
      } finally {
        await sessionA.endSession();
        await sessionB.endSession();
      }
    });
  });

  describe("inline runner", () => {
    it("returns the settled row from dispatch", async (): Promise<void> => {
      const ok = defineJob<{n: number}>({handler: noop, name: "rf/inline-ok"});
      const dead = defineJob<{n: number}>({
        handler: async (): Promise<void> => {
          throw new Error("nope");
        },
        name: "rf/inline-dead",
        retry: {maxAttempts: 1},
      });
      const retrying = defineJob<{n: number}>({
        handler: async (): Promise<void> => {
          throw new Error("later");
        },
        name: "rf/inline-retry",
        retry: {backoff: "60s", maxAttempts: 3},
      });
      jobsApp = new JobsApp({runner: new InlineRunner()});
      jobsApp.define(ok);
      jobsApp.define(dead);
      jobsApp.define(retrying);
      boot(jobsApp);

      expect((await ok.dispatch({n: 1})).status).toBe("completed");
      expect((await dead.dispatch({n: 1})).status).toBe("dead");
      const pending = await retrying.dispatch({n: 1});
      expect(pending.status).toBe("pending");
      expect(pending.attemptCount).toBe(1);
    });

    it("throws from enqueue when the runner was never attached", async (): Promise<void> => {
      const runner = new InlineRunner();
      const row = {_id: new mongoose.Types.ObjectId(), runAt: new Date()} as unknown as JobDocument;
      const error = await catchError(() => runner.enqueue(row));
      expect((error as Error).message).toBe("InlineRunner is not attached to a JobsApp");
    });

    it("logs and swallows an executor error", async (): Promise<void> => {
      const runner = new InlineRunner();
      jobsApp = new JobsApp({runner});
      boot(jobsApp);
      const errorSpy = spyOn(logger, "error").mockImplementation(() => logger);
      const claimSpy = spyOn(Job, "findOneOrNone").mockRejectedValue(new Error("db down"));
      try {
        const row = {
          _id: new mongoose.Types.ObjectId(),
          runAt: new Date(),
        } as unknown as JobDocument;
        await runner.enqueue(row);
        expect(errorSpy).toHaveBeenCalled();
      } finally {
        claimSpy.mockRestore();
        errorSpy.mockRestore();
      }
    });
  });

  describe("model refs", () => {
    const refJob = defineJob<Record<string, unknown>>({handler: noop, name: "rf/refs"});

    const boot2 = (): void => {
      jobsApp = new JobsApp({pollIntervalMs: 25});
      jobsApp.define(refJob);
      boot(jobsApp);
    };

    it("rejects a document inside a Map, a root document, and a root array of documents", async (): Promise<void> => {
      boot2();
      const user = await Users.create({name: "Ada"});
      for (const payload of [
        {nested: new Map([["u", user]])},
        {nested: new Set([user])},
        user as unknown as Record<string, unknown>,
        [user] as unknown as Record<string, unknown>,
      ]) {
        const error = await catchError(() => refJob.dispatch(payload));
        expect((error as {status?: number}).status).toBe(400);
      }
      expect(await Job.countDocuments()).toBe(0);
    });

    it("stores only the ref for a document, never its fields", async (): Promise<void> => {
      boot2();
      const user = await Users.create({name: "Ada"});
      const row = await refJob.dispatch({user});
      const raw = await Job.collection.findOne({_id: row._id});
      expect(JSON.stringify(raw?.payload)).not.toContain("Ada");
      expect(raw?.modelRefKeys).toEqual(["user"]);
    });

    it("hands a ref-shaped literal to the handler untouched", async (): Promise<void> => {
      const seen: unknown[] = [];
      const literalJob = defineJob<Record<string, unknown>>({
        handler: async (payload): Promise<void> => {
          seen.push(payload);
        },
        name: "rf/literal",
      });
      jobsApp = new JobsApp({pollIntervalMs: 25});
      jobsApp.define(literalJob);
      boot(jobsApp);

      const literal = {$jobModelRef: {id: "507f1f77bcf86cd799439011", model: "User"}};
      const row = await literalJob.dispatch({data: literal});
      await jobsApp.startWorker();
      await waitUntil(
        async () => (await Job.findExactlyOne({_id: row._id})).status === "completed"
      );
      expect(seen[0]).toEqual({data: literal});
    });

    it("leaves a legacy non-record payload unchanged", async (): Promise<void> => {
      const seen: unknown[] = [];
      jobsApp = new JobsApp({pollIntervalMs: 25});
      jobsApp.define("rf/legacy", {
        handler: async (payload): Promise<void> => {
          seen.push(payload);
        },
      });
      boot(jobsApp);
      const when = new Date("2026-01-01T00:00:00Z");
      const row = await Job.create({
        attemptCount: 0,
        backoffMs: 1,
        maxAttempts: 1,
        maxBackoffMs: 1,
        name: "rf/legacy",
        payload: when,
        payloadRedacted: false,
        priority: 0,
        queue: "default",
        runAt: new Date(),
        status: "pending",
      });
      await jobsApp.startWorker();
      await waitUntil(
        async () => (await Job.findExactlyOne({_id: row._id})).status === "completed"
      );
      expect(seen[0]).toEqual(when);
    });
  });

  describe("timeout", () => {
    it("keeps a slot busy until a handler that ignored its timeout finishes", async (): Promise<void> => {
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let secondStarted = false;
      const slow = defineJob<{n: number}>({
        handler: async (): Promise<void> => {
          await gate;
        },
        name: "rf/slow",
        queue: "solo",
        retry: {maxAttempts: 1},
        timeout: "100ms",
      });
      const next = defineJob<{n: number}>({
        handler: async (): Promise<void> => {
          secondStarted = true;
        },
        name: "rf/next",
        priority: -1,
        queue: "solo",
      });
      jobsApp = new JobsApp({pollIntervalMs: 25});
      jobsApp.define(slow);
      jobsApp.define(next);
      boot(jobsApp);

      const slowRow = await slow.dispatch({n: 1});
      await next.dispatch({n: 1});
      await jobsApp.startWorker({queues: {solo: 1}});
      await waitUntil(async () => (await Job.findExactlyOne({_id: slowRow._id})).status === "dead");
      await Bun.sleep(300);
      expect(secondStarted).toBe(false);

      release();
      await waitUntil(() => secondStarted);
    });
  });
});
