import {afterEach, beforeEach, describe, expect, it, spyOn} from "bun:test";
import {logger, TerrenoApp, type UserModel as UserModelType} from "@terreno/api";
import {setupDb, UserModel} from "@terreno/api/testing";
import {DateTime} from "luxon";

import {defineJob} from "../defineJob";
import {JobsApp} from "../jobsApp";
import {getJobsService, unregisterJobsService} from "../jobsService";
import {Job} from "../models/job";
import {InlineRunner} from "../runners/inlineRunner";

const typedUserModel = UserModel as unknown as UserModelType;

interface Payload {
  message: string;
}

const registerJobsApp = (jobsApp: JobsApp): void => {
  new TerrenoApp({skipListen: true, userModel: typedUserModel}).register(jobsApp).build();
};

describe("InlineRunner", () => {
  beforeEach(async (): Promise<void> => {
    await setupDb();
    await Job.deleteMany({});
    await Job.syncIndexes();
  });

  afterEach((): void => {
    unregisterJobsService();
  });

  it("has the id inline", (): void => {
    expect(new InlineRunner().id).toBe("inline");
  });

  it("runs the handler once before dispatch resolves and completes the row", async (): Promise<void> => {
    const received: Payload[] = [];
    const job = defineJob<Payload>({
      handler: async (payload): Promise<void> => {
        received.push(payload);
      },
      name: "inline/success",
    });
    const jobsApp = new JobsApp({runner: new InlineRunner()});
    jobsApp.define(job);
    registerJobsApp(jobsApp);

    const row = await job.dispatch({message: "hi"});

    expect(received).toEqual([{message: "hi"}]);
    const stored = await Job.findExactlyOne({_id: row._id});
    expect(stored.status).toBe("completed");
  });

  it("enqueue on the service also resolves after one attempt ran", async (): Promise<void> => {
    let runs = 0;
    const jobsApp = new JobsApp({runner: new InlineRunner()});
    jobsApp.define("inline/enqueue", {
      handler: async (): Promise<void> => {
        runs += 1;
      },
    });
    registerJobsApp(jobsApp);

    const row = await getJobsService().enqueue({name: "inline/enqueue", payload: {}});

    expect(runs).toBe(1);
    expect((await Job.findExactlyOne({_id: row._id})).status).toBe("completed");
  });

  it("resolves without throwing when a handler fails with retries left, and keeps the row", async (): Promise<void> => {
    const job = defineJob<Payload>({
      handler: async (): Promise<void> => {
        throw new Error("boom");
      },
      name: "inline/retry",
      retry: {maxAttempts: 3},
    });
    const jobsApp = new JobsApp({runner: new InlineRunner()});
    jobsApp.define(job);
    registerJobsApp(jobsApp);

    const row = await job.dispatch({message: "x"});

    const stored = await Job.findExactlyOne({_id: row._id});
    expect(stored.status).toBe("pending");
    expect(stored.attemptCount).toBe(1);
    expect(stored.lastError).toContain("boom");
    expect(DateTime.fromJSDate(stored.runAt) > DateTime.utc()).toBe(true);
  });

  it("marks the row dead when the only attempt fails", async (): Promise<void> => {
    const job = defineJob<Payload>({
      handler: async (): Promise<void> => {
        throw new Error("fatal");
      },
      name: "inline/dead",
      retry: {maxAttempts: 1},
    });
    const jobsApp = new JobsApp({runner: new InlineRunner()});
    jobsApp.define(job);
    registerJobsApp(jobsApp);

    const row = await job.dispatch({message: "x"});

    const stored = await Job.findExactlyOne({_id: row._id});
    expect(stored.status).toBe("dead");
    expect(stored.lastError).toContain("fatal");
  });

  it("does not run a delayed job and leaves the row pending", async (): Promise<void> => {
    let runs = 0;
    const job = defineJob<Payload>({
      handler: async (): Promise<void> => {
        runs += 1;
      },
      name: "inline/delayed",
    });
    const jobsApp = new JobsApp({runner: new InlineRunner()});
    jobsApp.define(job);
    registerJobsApp(jobsApp);

    const row = await job.dispatch({message: "later"}, {delay: "1m"});

    expect(runs).toBe(0);
    const stored = await Job.findExactlyOne({_id: row._id});
    expect(stored.status).toBe("pending");
    expect(stored.attemptCount).toBe(0);
  });

  it("startWorker resolves without starting a poll loop", async (): Promise<void> => {
    let runs = 0;
    const jobsApp = new JobsApp({pollIntervalMs: 10, runner: new InlineRunner()});
    jobsApp.define("inline/poll", {
      handler: async (): Promise<void> => {
        runs += 1;
      },
    });
    registerJobsApp(jobsApp);
    // A due row written behind the runner's back: a poll loop would claim and run it.
    await Job.create({
      name: "inline/poll",
      payload: {},
      runAt: new Date(Date.now() - 1000),
      status: "pending",
    });

    const outcome = await Promise.race([
      jobsApp.startWorker().then(() => "resolved"),
      new Promise<string>((resolve) => setTimeout(() => resolve("hung"), 2_000)),
    ]);
    // Let a would-be poll tick pass by awaiting a real DB round trip.
    await Job.countDocuments({});
    await jobsApp.stopWorker();

    expect(outcome).toBe("resolved");
    expect(runs).toBe(0);
    expect((await Job.findExactlyOne({name: "inline/poll"})).status).toBe("pending");
  });

  it("warns once, naming the job, when a schedule is defined", (): void => {
    const warn = spyOn(logger, "warn").mockImplementation((): void => {});
    try {
      const jobsApp = new JobsApp({runner: new InlineRunner()});
      jobsApp.define("inline/scheduled", {
        handler: async (): Promise<void> => {},
        schedule: {cron: "0 9 * * *"},
      });

      const matching = warn.mock.calls.filter((call) =>
        String(call[0]).includes("Schedules do not run under InlineRunner")
      );
      expect(matching.length).toBe(1);
      expect(String(matching[0][0])).toContain("inline/scheduled");
    } finally {
      warn.mockRestore();
    }
  });

  it("does not warn about schedules for a job without one", (): void => {
    const warn = spyOn(logger, "warn").mockImplementation((): void => {});
    try {
      const jobsApp = new JobsApp({runner: new InlineRunner()});
      jobsApp.define("inline/plain", {handler: async (): Promise<void> => {}});

      const matching = warn.mock.calls.filter((call) =>
        String(call[0]).includes("Schedules do not run under InlineRunner")
      );
      expect(matching.length).toBe(0);
    } finally {
      warn.mockRestore();
    }
  });
});
