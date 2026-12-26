import {afterEach, beforeEach, describe, expect, it, spyOn} from "bun:test";
import {logger, TerrenoApp, type UserModel as UserModelType} from "@terreno/api";
import {setupDb, UserModel} from "@terreno/api/testing";
import mongoose, {type ClientSession} from "mongoose";

import {type DispatchOptions, defineJob} from "../defineJob";
import {JobsApp} from "../jobsApp";
import {getJobsService, unregisterJobsService} from "../jobsService";
import {Job} from "../models/job";
import type {JobDocument} from "../modelTypes";
import {InlineRunner} from "../runners/inlineRunner";
import {MongoJobRunner} from "../runners/mongoRunner";
import type {JobRunner} from "../types";

const typedUserModel = UserModel as unknown as UserModelType;

interface Payload {
  userId: string;
}

class StubPushRunner implements JobRunner {
  readonly id = "stub-push";
  readonly enqueued: JobDocument[] = [];
  failWith: Error | undefined;

  async enqueue(job: JobDocument): Promise<void> {
    if (this.failWith) {
      throw this.failWith;
    }
    this.enqueued.push(job);
  }
}

// DispatchOptions gains `session` with T8; the cast keeps this file typechecking before it.
const withSession = (session: ClientSession): DispatchOptions =>
  ({session}) as unknown as DispatchOptions;

const noop = async (): Promise<void> => {};

const registerJobsApp = (jobsApp: JobsApp): void => {
  new TerrenoApp({skipListen: true, userModel: typedUserModel}).register(jobsApp).build();
};

const waitUntil = async (check: () => Promise<boolean>, timeoutMs = 5_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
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

describe("dispatch inside a transaction", () => {
  beforeEach(async (): Promise<void> => {
    await setupDb();
    await Job.deleteMany({});
    await Job.syncIndexes();
  });

  afterEach((): void => {
    mongoose.set("transactionAsyncLocalStorage", false);
    unregisterJobsService();
  });

  const makePushApp = (
    unique = false
  ): {job: ReturnType<typeof defineJob<Payload>>; runner: StubPushRunner} => {
    const runner = new StubPushRunner();
    const job = defineJob<Payload>({
      handler: noop,
      name: "tx/push",
      ...(unique ? {unique: {for: "10m", key: (p: Payload): string => p.userId}} : {}),
    });
    const jobsApp = new JobsApp({runner});
    jobsApp.define(job);
    registerJobsApp(jobsApp);
    return {job, runner};
  };

  it("rolls back the row and never calls the push runner", async (): Promise<void> => {
    const {job, runner} = makePushApp();

    const error = await catchError(() =>
      mongoose.connection.transaction(async (session) => {
        await job.dispatch({userId: "u1"}, withSession(session));
        throw new Error("boom");
      })
    );

    expect((error as Error).message).toBe("boom");
    expect(await Job.countDocuments()).toBe(0);
    expect(runner.enqueued).toHaveLength(0);
  });

  it("rolls back an enqueue made with a session", async (): Promise<void> => {
    const {runner} = makePushApp();

    await catchError(() =>
      mongoose.connection.transaction(async (session) => {
        await getJobsService().enqueue({name: "tx/push", payload: {userId: "u1"}, session});
        throw new Error("boom");
      })
    );

    expect(await Job.countDocuments()).toBe(0);
    expect(runner.enqueued).toHaveLength(0);
  });

  it("calls the push runner once, only after commit", async (): Promise<void> => {
    const {job, runner} = makePushApp();
    let countBeforeCommit = -1;
    let rowId = "";

    await mongoose.connection.transaction(async (session) => {
      const row = await job.dispatch({userId: "u1"}, withSession(session));
      rowId = row._id.toString();
      countBeforeCommit = runner.enqueued.length;
    });

    expect(countBeforeCommit).toBe(0);
    expect(runner.enqueued).toHaveLength(1);
    expect(runner.enqueued[0]._id.toString()).toBe(rowId);
    expect(await Job.countDocuments()).toBe(1);
  });

  it("does not let the Mongo poller claim the row before commit", async (): Promise<void> => {
    let runs = 0;
    const job = defineJob<Payload>({
      handler: async (): Promise<void> => {
        runs += 1;
      },
      name: "tx/mongo",
    });
    const jobsApp = new JobsApp({pollIntervalMs: 20, runner: new MongoJobRunner()});
    jobsApp.define(job);
    registerJobsApp(jobsApp);
    await jobsApp.startWorker();

    let release: () => void = () => {};
    const latch = new Promise<void>((resolve) => {
      release = resolve;
    });
    let rowId = "";
    const transaction = mongoose.connection.transaction(async (session) => {
      const row = await job.dispatch({userId: "u1"}, withSession(session));
      rowId = row._id.toString();
      await latch;
    });

    await waitUntil(async () => rowId !== "");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(runs).toBe(0);
    expect(await Job.countDocuments()).toBe(0);

    release();
    await transaction;
    await waitUntil(
      async () => (await Job.findOneOrNone({name: "tx/mongo"}))?.status === "completed"
    );
    await jobsApp.stopWorker();

    expect(runs).toBe(1);
    expect(rowId).not.toBe("");
  });

  describe("InlineRunner", () => {
    const makeInlineApp = (): {job: ReturnType<typeof defineJob<Payload>>; runs: () => number} => {
      let runs = 0;
      const job = defineJob<Payload>({
        handler: async (): Promise<void> => {
          runs += 1;
        },
        name: "tx/inline",
      });
      const jobsApp = new JobsApp({runner: new InlineRunner()});
      jobsApp.define(job);
      registerJobsApp(jobsApp);
      return {job, runs: () => runs};
    };

    it("runs the handler after commit, not during the transaction", async (): Promise<void> => {
      const {job, runs} = makeInlineApp();
      let runsInside = -1;
      let rowId = "";

      await mongoose.connection.transaction(async (session) => {
        const row = await job.dispatch({userId: "u1"}, withSession(session));
        rowId = row._id.toString();
        runsInside = runs();
      });

      expect(runsInside).toBe(0);
      expect(runs()).toBe(1);
      expect((await Job.findExactlyOne({_id: rowId})).status).toBe("completed");
    });

    it("never runs the handler on rollback", async (): Promise<void> => {
      const {job, runs} = makeInlineApp();

      await catchError(() =>
        mongoose.connection.transaction(async (session) => {
          await job.dispatch({userId: "u1"}, withSession(session));
          throw new Error("boom");
        })
      );

      expect(runs()).toBe(0);
      expect(await Job.countDocuments()).toBe(0);
    });
  });

  it("defers a dispatch to commit under the implicit ALS transaction", async (): Promise<void> => {
    mongoose.set("transactionAsyncLocalStorage", true);
    const {job, runner} = makePushApp();
    let countInside = -1;

    await mongoose.connection.transaction(async () => {
      await job.dispatch({userId: "u1"});
      countInside = runner.enqueued.length;
    });

    expect(countInside).toBe(0);
    expect(runner.enqueued).toHaveLength(1);
  });

  it("drops the implicit ALS dispatch when the transaction rolls back", async (): Promise<void> => {
    mongoose.set("transactionAsyncLocalStorage", true);
    const {job, runner} = makePushApp();

    await catchError(() =>
      mongoose.connection.transaction(async () => {
        await job.dispatch({userId: "u1"});
        throw new Error("boom");
      })
    );

    expect(await Job.countDocuments()).toBe(0);
    expect(runner.enqueued).toHaveLength(0);
  });

  it("keeps the row pending and logs its id when dispatch fails after commit", async (): Promise<void> => {
    const {job, runner} = makePushApp();
    runner.failWith = new Error("queue down");
    const errorLog = spyOn(logger, "error").mockImplementation((): void => {});
    let rowId = "";

    try {
      await mongoose.connection.transaction(async (session) => {
        const row = await job.dispatch({userId: "u1"}, withSession(session));
        rowId = row._id.toString();
      });

      const stored = await Job.findExactlyOne({_id: rowId});
      expect(stored.status).toBe("pending");
      const logged = errorLog.mock.calls.map((call) => JSON.stringify(call)).join("\n");
      expect(logged).toContain(rowId);
    } finally {
      errorLog.mockRestore();
    }
  });

  it("returns the first row for a duplicate dispatch in the same transaction", async (): Promise<void> => {
    const {job} = makePushApp(true);
    let firstId = "";
    let secondId = "";
    let visibleBeforeCommit = -1;

    await mongoose.connection.transaction(async (session) => {
      const first = await job.dispatch({userId: "u1"}, withSession(session));
      const second = await job.dispatch({userId: "u1"}, withSession(session));
      firstId = first._id.toString();
      secondId = second._id.toString();
      // Read outside the session: the rows are written in the transaction, so none are visible yet.
      visibleBeforeCommit = await Job.collection.countDocuments({});
    });

    expect(visibleBeforeCommit).toBe(0);
    expect(secondId).toBe(firstId);
    expect(await Job.countDocuments()).toBe(1);
  });

  it("enqueues only the committed attempt after a transient transaction error", async (): Promise<void> => {
    const {job, runner} = makePushApp();
    let attempts = 0;
    const ids: string[] = [];

    await mongoose.connection.transaction(async (session) => {
      attempts += 1;
      const row = await job.dispatch({userId: `u${attempts}`}, withSession(session));
      ids.push(row._id.toString());
      if (attempts === 1) {
        const transient = new mongoose.mongo.MongoServerError({message: "transient"});
        transient.addErrorLabel("TransientTransactionError");
        throw transient;
      }
    });

    expect(attempts).toBe(2);
    expect(runner.enqueued).toHaveLength(1);
    expect(runner.enqueued[0]._id.toString()).toBe(ids[1]);
    const rows = await Job.find({});
    expect(rows).toHaveLength(1);
    expect(rows[0]._id.toString()).toBe(ids[1]);
  });

  it("outside a transaction still compensates when the runner throws", async (): Promise<void> => {
    const {job, runner} = makePushApp();
    runner.failWith = new Error("queue down");

    await catchError(() => job.dispatch({userId: "u1"}));

    expect(await Job.countDocuments()).toBe(0);
  });

  it("outside a transaction still hands the row to the runner right away", async (): Promise<void> => {
    const {job, runner} = makePushApp();

    await job.dispatch({userId: "u1"});

    expect(runner.enqueued).toHaveLength(1);
  });
});
