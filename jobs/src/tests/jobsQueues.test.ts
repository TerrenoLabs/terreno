import {beforeEach, describe, expect, it} from "bun:test";
import {APIError, TerrenoApp, type UserModel as UserModelType} from "@terreno/api";
import {setupDb, UserModel} from "@terreno/api/testing";
import {DateTime} from "luxon";

import {defineJob} from "../defineJob";
import {JobsApp} from "../jobsApp";
import {getJobsService} from "../jobsService";
import {Job} from "../models/job";

const typedUserModel = UserModel as unknown as UserModelType;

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

const catchError = async (run: () => unknown): Promise<unknown> => {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to throw");
};

const expectAPIErrorWith = (error: unknown, status: number, title: string): void => {
  expect(error).toBeInstanceOf(APIError);
  expect((error as APIError).status).toBe(status);
  expect((error as APIError).title).toBe(title);
};

const noop = async (): Promise<void> => {};

describe("job contract: queue, priority, backoff schedule", () => {
  beforeEach(async (): Promise<void> => {
    await setupDb();
    await Job.deleteMany({});
  });

  it("defaults to queue default and priority 0", async (): Promise<void> => {
    const jobsApp = new JobsApp();
    jobsApp.define("q/plain", {handler: noop});
    registerJobsApp(jobsApp);

    const row = await getJobsService().enqueue({name: "q/plain", payload: {}});
    const stored = await Job.findById(row._id).lean();
    expect(stored?.queue).toBe("default");
    expect(stored?.priority).toBe(0);
    expect(stored?.backoffScheduleMs ?? []).toEqual([]);
    expect(stored?.uniqueActive ?? false).toBe(false);
  });

  it("takes queue and priority from the definition", async (): Promise<void> => {
    const job = defineJob<{a: number}>({
      handler: noop,
      name: "q/def",
      priority: 5,
      queue: "emails",
    });
    const jobsApp = new JobsApp();
    jobsApp.define(job);
    registerJobsApp(jobsApp);

    const row = await job.dispatch({a: 1});
    const stored = await Job.findById(row._id).lean();
    expect(stored?.queue).toBe("emails");
    expect(stored?.priority).toBe(5);
  });

  it("lets dispatch options override the definition", async (): Promise<void> => {
    const job = defineJob<{a: number}>({
      handler: noop,
      name: "q/over",
      priority: 5,
      queue: "emails",
    });
    const jobsApp = new JobsApp();
    jobsApp.define(job);
    registerJobsApp(jobsApp);

    const row = await job.dispatch({a: 1}, {priority: 10, queue: "critical"});
    const stored = await Job.findById(row._id).lean();
    expect(stored?.queue).toBe("critical");
    expect(stored?.priority).toBe(10);
  });

  it("lets enqueue params set queue and priority", async (): Promise<void> => {
    const jobsApp = new JobsApp();
    jobsApp.define("q/enq", {handler: noop});
    registerJobsApp(jobsApp);

    const row = await getJobsService().enqueue({
      name: "q/enq",
      payload: {},
      priority: -100,
      queue: "bulk",
    });
    const stored = await Job.findById(row._id).lean();
    expect(stored?.queue).toBe("bulk");
    expect(stored?.priority).toBe(-100);
  });

  it("accepts boundary queue names and priorities", async (): Promise<void> => {
    const jobsApp = new JobsApp();
    jobsApp.define("q/edge", {handler: noop});
    registerJobsApp(jobsApp);

    const longName = `a${"b".repeat(63)}`;
    const high = await getJobsService().enqueue({
      name: "q/edge",
      payload: {},
      priority: 100,
      queue: longName,
    });
    expect((await Job.findById(high._id).lean())?.queue).toBe(longName);
    const dash = await getJobsService().enqueue({name: "q/edge", payload: {}, queue: "0_a-b"});
    expect((await Job.findById(dash._id).lean())?.queue).toBe("0_a-b");
  });

  it("rejects invalid queue names with 400 and writes no row", async (): Promise<void> => {
    const jobsApp = new JobsApp();
    jobsApp.define("q/bad", {handler: noop});
    registerJobsApp(jobsApp);

    for (const queue of ["Bad Name", "", "-lead", "UPPER", `a${"b".repeat(64)}`]) {
      const error = await catchError(() =>
        getJobsService().enqueue({name: "q/bad", payload: {}, queue})
      );
      expectAPIErrorWith(error, 400, "Invalid queue name");
    }
    expect(await Job.countDocuments()).toBe(0);
  });

  it("rejects an invalid queue on dispatch", async (): Promise<void> => {
    const job = defineJob<{a: number}>({handler: noop, name: "q/baddispatch"});
    const jobsApp = new JobsApp();
    jobsApp.define(job);
    registerJobsApp(jobsApp);

    const error = await catchError(() => job.dispatch({a: 1}, {queue: "Bad Name"}));
    expectAPIErrorWith(error, 400, "Invalid queue name");
    expect(await Job.countDocuments()).toBe(0);
  });

  it("rejects out-of-range or non-integer priority with 400", async (): Promise<void> => {
    const jobsApp = new JobsApp();
    jobsApp.define("q/prio", {handler: noop});
    registerJobsApp(jobsApp);

    for (const priority of [101, -101, 1.5, Number.NaN]) {
      const error = await catchError(() =>
        getJobsService().enqueue({name: "q/prio", payload: {}, priority})
      );
      expectAPIErrorWith(error, 400, "Invalid priority");
    }
    expect(await Job.countDocuments()).toBe(0);
  });

  it("stores a backoff schedule converted from durations", async (): Promise<void> => {
    const job = defineJob<{a: number}>({
      handler: noop,
      name: "q/sched",
      retry: {backoff: ["10s", "1m", "5m"]},
    });
    const jobsApp = new JobsApp();
    jobsApp.define(job);
    registerJobsApp(jobsApp);

    const row = await job.dispatch({a: 1});
    const stored = await Job.findById(row._id).lean();
    expect(stored?.backoffScheduleMs).toEqual([10_000, 60_000, 300_000]);
  });

  it("rejects an empty or non-positive backoff schedule at define time", (): void => {
    const jobsApp = new JobsApp();
    const empty = defineJob<{a: number}>({handler: noop, name: "q/empty", retry: {backoff: []}});
    expectAPIErrorWith(
      (() => {
        try {
          jobsApp.define(empty);
        } catch (error) {
          return error;
        }
        return undefined;
      })(),
      400,
      "Invalid backoff schedule"
    );

    for (const backoff of [[0], [1000, -5]]) {
      let thrown: unknown;
      try {
        const bad = defineJob<{a: number}>({handler: noop, name: "q/nonpos", retry: {backoff}});
        jobsApp.define(bad);
      } catch (error) {
        thrown = error;
      }
      expectAPIErrorWith(thrown, 400, "Invalid backoff schedule");
    }
  });

  it("converts timeout to timeoutMs on the registered definition", (): void => {
    const jobsApp = new JobsApp();
    jobsApp.define(defineJob<{a: number}>({handler: noop, name: "q/timeout", timeout: "30s"}));
    expect(jobsApp.getDefinition("q/timeout")?.timeoutMs).toBe(30_000);
  });

  it("rejects timeout 0 with Invalid timeout", (): void => {
    let thrown: unknown;
    try {
      new JobsApp().define(defineJob<{a: number}>({handler: noop, name: "q/t0", timeout: 0}));
    } catch (error) {
      thrown = error;
    }
    expectAPIErrorWith(thrown, 400, "Invalid timeout");
  });

  it("claims and completes a legacy row that has none of the new fields", async (): Promise<void> => {
    let ran = 0;
    const jobsApp = new JobsApp({pollIntervalMs: 25});
    jobsApp.define("q/legacy", {
      handler: async (): Promise<void> => {
        ran += 1;
      },
    });
    registerJobsApp(jobsApp);

    const inserted = await Job.collection.insertOne({
      attemptCount: 0,
      attempts: [],
      backoffMs: 1000,
      created: new Date(),
      maxAttempts: 3,
      maxBackoffMs: 60_000,
      name: "q/legacy",
      payload: {},
      payloadRedacted: false,
      runAt: new Date(Date.now() - 1000),
      status: "pending",
      updated: new Date(),
    });

    await jobsApp.startWorker();
    try {
      await waitUntil(
        async () => (await Job.findById(inserted.insertedId).lean())?.status === "completed"
      );
      expect(ran).toBe(1);
      const hydrated = await Job.findById(inserted.insertedId);
      expect(hydrated?.queue).toBe("default");
      expect(hydrated?.priority).toBe(0);
    } finally {
      await jobsApp.stopWorker();
    }
  });
});
