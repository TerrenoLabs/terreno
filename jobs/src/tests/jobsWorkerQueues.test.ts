import {beforeEach, describe, it} from "bun:test";
import {isAPIError, TerrenoApp, type UserModel as UserModelType} from "@terreno/api";
import {setupDb, UserModel} from "@terreno/api/testing";
import {assert} from "chai";
import {DateTime} from "luxon";

import {JobsApp} from "../jobsApp";
import {getJobsService} from "../jobsService";
import {Job} from "../models/job";
import {JobSchedule} from "../models/jobSchedule";

const typedUserModel = UserModel as unknown as UserModelType;

const waitUntil = async (
  predicate: () => Promise<boolean>,
  options?: {intervalMs?: number; timeoutMs?: number}
): Promise<void> => {
  const intervalMs = options?.intervalMs ?? 10;
  const timeoutMs = options?.timeoutMs ?? 5_000;
  const deadline = DateTime.utc().plus({milliseconds: timeoutMs});

  while (DateTime.utc() < deadline) {
    if (await predicate()) {
      return;
    }
    await Bun.sleep(intervalMs);
  }

  throw new Error("waitUntil timed out");
};

const registerJobsApp = (jobsApp: JobsApp): void => {
  new TerrenoApp({skipListen: true, userModel: typedUserModel}).register(jobsApp).build();
};

const createLatch = (): {release: () => void; wait: Promise<void>} => {
  let release: () => void = () => {};
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {release, wait};
};

const countStatus = async (name: string, status: string): Promise<number> =>
  Job.countDocuments({name, status} as Record<string, unknown>);

const captureRejection = async (operation: () => Promise<void>): Promise<unknown> => {
  try {
    await operation();
    return undefined;
  } catch (error: unknown) {
    return error;
  }
};

describe("jobs per-queue worker loops", () => {
  beforeEach(async (): Promise<void> => {
    await setupDb();
    await Job.deleteMany({});
    await JobSchedule.deleteMany({});
  });

  it("runs at most N jobs in flight for a queue and finishes all of them", async (): Promise<void> => {
    const latch = createLatch();
    let concurrent = 0;
    let maxConcurrent = 0;

    const jobsApp = new JobsApp({pollIntervalMs: 20});
    jobsApp.define("send-email", {
      handler: async () => {
        concurrent += 1;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        await latch.wait;
        concurrent -= 1;
      },
    });
    registerJobsApp(jobsApp);

    for (let i = 0; i < 4; i++) {
      await getJobsService().enqueue({name: "send-email", payload: {i}, queue: "emails"});
    }

    await jobsApp.startWorker({queues: {emails: 2}});
    await waitUntil(async () => (await countStatus("send-email", "running")) === 2);
    await Bun.sleep(150);
    assert.equal(await countStatus("send-email", "running"), 2);
    assert.equal(maxConcurrent, 2);

    latch.release();
    await waitUntil(async () => (await countStatus("send-email", "completed")) === 4);
    await jobsApp.stopWorker();
    assert.equal(maxConcurrent, 2);
  });

  it("leaves a job in an unlisted queue pending", async (): Promise<void> => {
    const jobsApp = new JobsApp({pollIntervalMs: 20});
    jobsApp.define("report", {handler: async () => {}});
    jobsApp.define("email", {handler: async () => {}});
    registerJobsApp(jobsApp);

    const report = await getJobsService().enqueue({name: "report", payload: {}, queue: "reports"});
    const email = await getJobsService().enqueue({name: "email", payload: {}, queue: "emails"});

    await jobsApp.startWorker({queues: {emails: 1}});
    await waitUntil(
      async () => (await Job.findExactlyOne({_id: email._id})).status === "completed"
    );
    await Bun.sleep(200);
    await jobsApp.stopWorker();

    assert.equal((await Job.findExactlyOne({_id: report._id})).status, "pending");
  });

  it("claims by priority, highest first, within a queue", async (): Promise<void> => {
    const order: number[] = [];
    const jobsApp = new JobsApp({pollIntervalMs: 20});
    jobsApp.define("prio", {
      handler: async (payload: unknown) => {
        order.push((payload as {p: number}).p);
      },
    });
    registerJobsApp(jobsApp);

    const past = DateTime.utc().minus({minutes: 1}).toJSDate();
    for (const p of [0, 10, 5]) {
      await getJobsService().enqueue({
        name: "prio",
        payload: {p},
        priority: p,
        queue: "default",
        runAt: past,
      });
    }

    await jobsApp.startWorker({queues: {default: 1}});
    await waitUntil(async () => order.length === 3);
    await jobsApp.stopWorker();

    assert.deepEqual(order, [10, 5, 0]);
  });

  it("claims equal priorities in runAt order", async (): Promise<void> => {
    const order: number[] = [];
    const jobsApp = new JobsApp({pollIntervalMs: 20});
    jobsApp.define("same-prio", {
      handler: async (payload: unknown) => {
        order.push((payload as {n: number}).n);
      },
    });
    registerJobsApp(jobsApp);

    const base = DateTime.utc().minus({minutes: 10});
    // Enqueued out of runAt order on purpose.
    for (const [n, minutes] of [
      [3, 3],
      [1, 1],
      [2, 2],
    ] as const) {
      await getJobsService().enqueue({
        name: "same-prio",
        payload: {n},
        priority: 5,
        queue: "default",
        runAt: base.plus({minutes}).toJSDate(),
      });
    }

    await jobsApp.startWorker({queues: {default: 1}});
    await waitUntil(async () => order.length === 3);
    await jobsApp.stopWorker();

    assert.deepEqual(order, [1, 2, 3]);
  });

  it("runs a legacy default row with no priority after a priority -5 row", async (): Promise<void> => {
    const order: string[] = [];
    const jobsApp = new JobsApp({pollIntervalMs: 20});
    jobsApp.define("legacy", {
      handler: async (payload: unknown) => {
        order.push((payload as {tag: string}).tag);
      },
    });
    registerJobsApp(jobsApp);

    const earlier = DateTime.utc().minus({minutes: 10}).toJSDate();
    const later = DateTime.utc().minus({minutes: 1}).toJSDate();
    // Written the way rows were before queue and priority existed.
    await Job.collection.insertOne({
      attemptCount: 0,
      created: earlier,
      deleted: false,
      maxAttempts: 5,
      name: "legacy",
      payload: {tag: "legacy"},
      payloadRedacted: false,
      runAt: earlier,
      status: "pending",
      updated: earlier,
    });
    await getJobsService().enqueue({
      name: "legacy",
      payload: {tag: "low"},
      priority: -5,
      queue: "default",
      runAt: later,
    });

    await jobsApp.startWorker({queues: {default: 1}});
    await waitUntil(async () => order.length === 2);
    await jobsApp.stopWorker();

    assert.deepEqual(order, ["low", "legacy"]);
  });

  it("does not reclaim an expired lease from a queue it is not listening on", async (): Promise<void> => {
    const jobsApp = new JobsApp({lockTtlMs: 100, pollIntervalMs: 20});
    jobsApp.define("stale-report", {handler: async () => {}});
    jobsApp.define("email", {handler: async () => {}});
    registerJobsApp(jobsApp);

    const stale = await Job.create({
      attemptCount: 0,
      lockedAt: DateTime.utc().minus({seconds: 5}).toJSDate(),
      lockedBy: "crashed-worker:1:stale-token",
      maxAttempts: 5,
      name: "stale-report",
      payload: {},
      payloadRedacted: false,
      queue: "reports",
      runAt: DateTime.utc().minus({seconds: 5}).toJSDate(),
      status: "running",
    });
    const email = await getJobsService().enqueue({name: "email", payload: {}, queue: "emails"});

    await jobsApp.startWorker({queues: {emails: 1}});
    await waitUntil(
      async () => (await Job.findExactlyOne({_id: email._id})).status === "completed"
    );
    await Bun.sleep(300);
    await jobsApp.stopWorker();

    const after = await Job.findExactlyOne({_id: stale._id});
    assert.equal(after.status, "running");
    assert.equal(after.lockedBy, "crashed-worker:1:stale-token");
  });

  it("ticks schedules once per poll for many queue loops and uses the definition's queue", async (): Promise<void> => {
    const jobsApp = new JobsApp({pollIntervalMs: 50});
    jobsApp.define("cron-b", {
      handler: async () => {},
      priority: 7,
      queue: "b",
      schedule: {cron: "*/1 * * * *", timezone: "UTC"},
    });
    registerJobsApp(jobsApp);

    let ticks = 0;
    const originalTick = jobsApp.tickSchedules.bind(jobsApp);
    jobsApp.tickSchedules = async (now?: Date): Promise<void> => {
      ticks += 1;
      await originalTick(now);
    };

    const startedAt = DateTime.utc().toMillis();
    await jobsApp.startWorker({queues: {a: 1, b: 1, c: 1}});
    const schedule = await JobSchedule.findExactlyOne({name: "cron-b"});
    await JobSchedule.updateOne(
      {_id: schedule._id},
      {$set: {nextRunAt: DateTime.utc().minus({seconds: 5}).toJSDate()}}
    );

    await waitUntil(async () => (await Job.countDocuments({name: "cron-b"})) >= 1);
    await jobsApp.stopWorker();

    const jobs = await Job.find({name: "cron-b"});
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0]?.queue, "b");
    assert.equal(jobs[0]?.priority, 7);
    // One tick per poll interval per process, not one per queue loop.
    const elapsedMs = DateTime.utc().toMillis() - startedAt;
    assert.isAtMost(ticks, Math.floor(elapsedMs / 50) + 2);
  });

  it("aborts every in-flight job on stopWorker and waits for all handlers to return", async (): Promise<void> => {
    const returned: number[] = [];
    let aborted = 0;
    let started = 0;

    const jobsApp = new JobsApp({pollIntervalMs: 20});
    jobsApp.define("long", {
      handler: async (_payload: unknown, ctx: {signal: AbortSignal}) => {
        started += 1;
        await new Promise<void>((resolve) => {
          ctx.signal.addEventListener("abort", () => resolve(), {once: true});
        });
        aborted += 1;
        await Bun.sleep(100);
        returned.push(1);
      },
    });
    registerJobsApp(jobsApp);

    for (let i = 0; i < 3; i++) {
      await getJobsService().enqueue({name: "long", payload: {i}, queue: "emails"});
    }

    await jobsApp.startWorker({queues: {emails: 3}});
    await waitUntil(async () => started === 3);
    await jobsApp.stopWorker();

    assert.equal(aborted, 3);
    assert.equal(returned.length, 3);
  });

  it("with no arguments claims every queue and sorts priority first across queues", async (): Promise<void> => {
    const order: string[] = [];
    const jobsApp = new JobsApp({pollIntervalMs: 20});
    jobsApp.define("any", {
      handler: async (payload: unknown) => {
        order.push((payload as {tag: string}).tag);
      },
    });
    registerJobsApp(jobsApp);

    await getJobsService().enqueue({
      name: "any",
      payload: {tag: "default-old"},
      priority: 0,
      queue: "default",
      runAt: DateTime.utc().minus({minutes: 10}).toJSDate(),
    });
    await getJobsService().enqueue({
      name: "any",
      payload: {tag: "emails-high"},
      priority: 10,
      queue: "emails",
      runAt: DateTime.utc().minus({minutes: 1}).toJSDate(),
    });

    await jobsApp.startWorker();
    await waitUntil(async () => order.length === 2);
    await jobsApp.stopWorker();

    assert.deepEqual(order, ["emails-high", "default-old"]);
  });

  it("rejects invalid worker queues with 400", async (): Promise<void> => {
    const jobsApp = new JobsApp({pollIntervalMs: 20});
    registerJobsApp(jobsApp);

    const invalidQueues: Record<string, number>[] = [{emails: 0}, {}, {emails: 101}];
    for (const queues of invalidQueues) {
      const error = await captureRejection(() => jobsApp.startWorker({queues}));
      assert.isTrue(isAPIError(error), `expected APIError for ${JSON.stringify(queues)}`);
      if (isAPIError(error)) {
        assert.equal(error.status, 400);
        assert.equal(error.title, "Invalid worker queues");
      }
      assert.equal(jobsApp.isWorkerActive(), false);
    }
  });
});
