import {beforeEach, describe, expect, it} from "bun:test";
import {APIError, TerrenoApp, type UserModel as UserModelType} from "@terreno/api";
import {setupDb, UserModel} from "@terreno/api/testing";
import {DateTime} from "luxon";

import {defineJob} from "../defineJob";
import {JobsApp} from "../jobsApp";
import {getJobsService, unregisterJobsService} from "../jobsService";
import {Job} from "../models/job";

const typedUserModel = UserModel as unknown as UserModelType;

interface EchoPayload {
  message: string;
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

const catchError = async (run: () => Promise<unknown>): Promise<unknown> => {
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

const noopHandler = async (): Promise<void> => {};

describe("defineJob", () => {
  beforeEach(async (): Promise<void> => {
    await setupDb();
    await Job.deleteMany({});
    await Job.syncIndexes();
  });

  it("exports defineJob and parseDuration from the package root", async (): Promise<void> => {
    const root = await import("../index.js");
    expect(typeof (root as Record<string, unknown>).defineJob).toBe("function");
    expect(typeof (root as Record<string, unknown>).parseDuration).toBe("function");
  });

  it("runs the handler with the typed payload and completes the row", async (): Promise<void> => {
    const received: EchoPayload[] = [];
    const job = defineJob<EchoPayload>({
      handler: async (payload): Promise<void> => {
        received.push(payload);
      },
      name: "t/echo",
    });
    expect(job.name).toBe("t/echo");

    const jobsApp = new JobsApp({pollIntervalMs: 25});
    expect(jobsApp.define(job)).toBe(jobsApp);
    registerJobsApp(jobsApp);

    const row = await job.dispatch({message: "hi"});
    expect(row.status).toBe("pending");
    expect(row.name).toBe("t/echo");

    await jobsApp.startWorker();
    await waitUntil(async () => (await Job.findExactlyOne({_id: row._id})).status === "completed");
    await jobsApp.stopWorker();

    expect(received).toEqual([{message: "hi"}]);
  });

  it("delay sets runAt to now plus the duration and the worker does not claim it", async (): Promise<void> => {
    let runs = 0;
    const job = defineJob<EchoPayload>({
      handler: async (): Promise<void> => {
        runs += 1;
      },
      name: "t/delay",
    });
    const jobsApp = new JobsApp({pollIntervalMs: 25});
    jobsApp.define(job);
    registerJobsApp(jobsApp);

    const before = DateTime.utc().toMillis();
    const row = await job.dispatch({message: "later"}, {delay: "5m"});
    const runAt = DateTime.fromJSDate(row.runAt).toMillis();
    expect(Math.abs(runAt - (before + 300_000))).toBeLessThan(1_000);

    await jobsApp.startWorker();
    await Bun.sleep(300);
    await jobsApp.stopWorker();

    expect(runs).toBe(0);
    expect((await Job.findExactlyOne({_id: row._id})).status).toBe("pending");
  });

  it("runAt is stored as given", async (): Promise<void> => {
    const job = defineJob<EchoPayload>({handler: noopHandler, name: "t/runat"});
    const jobsApp = new JobsApp();
    jobsApp.define(job);
    registerJobsApp(jobsApp);

    const runAt = DateTime.utc().plus({hours: 2}).startOf("second").toJSDate();
    const row = await job.dispatch({message: "x"}, {runAt});
    expect(row.runAt.getTime()).toBe(runAt.getTime());
  });

  it("rejects delay and runAt together without writing a row", async (): Promise<void> => {
    const job = defineJob<EchoPayload>({handler: noopHandler, name: "t/both"});
    const jobsApp = new JobsApp();
    jobsApp.define(job);
    registerJobsApp(jobsApp);

    const error = await catchError(() =>
      job.dispatch({message: "x"}, {delay: "5m", runAt: new Date()})
    );
    expectAPIErrorWith(error, 400, "Use delay or runAt, not both");
    expect(await Job.countDocuments()).toBe(0);
  });

  it("maps retry options onto the row", async (): Promise<void> => {
    const job = defineJob<EchoPayload>({
      handler: noopHandler,
      name: "t/retry",
      retry: {backoff: "10s", maxAttempts: 3, maxBackoff: "1h"},
    });
    const jobsApp = new JobsApp();
    jobsApp.define(job);
    registerJobsApp(jobsApp);

    const row = await job.dispatch({message: "x"});
    expect(row.maxAttempts).toBe(3);
    expect(row.backoffMs).toBe(10_000);
    expect(row.maxBackoffMs).toBe(3_600_000);
  });

  it("dedupes dispatches with the same idempotencyKey", async (): Promise<void> => {
    const job = defineJob<EchoPayload>({handler: noopHandler, name: "t/idem"});
    const jobsApp = new JobsApp();
    jobsApp.define(job);
    registerJobsApp(jobsApp);

    const first = await job.dispatch({message: "x"}, {idempotencyKey: "k"});
    const second = await job.dispatch({message: "x"}, {idempotencyKey: "k"});
    expect(String(second._id)).toBe(String(first._id));
    expect(await Job.countDocuments()).toBe(1);
  });

  it("rejects dispatch of a job that was never registered", async (): Promise<void> => {
    const registered = defineJob<EchoPayload>({handler: noopHandler, name: "t/registered"});
    const orphan = defineJob<EchoPayload>({handler: noopHandler, name: "t/orphan"});
    const jobsApp = new JobsApp();
    jobsApp.define(registered);
    registerJobsApp(jobsApp);

    const error = await catchError(() => orphan.dispatch({message: "x"}));
    expectAPIErrorWith(error, 400, "Unknown job name");
    expect(await Job.countDocuments()).toBe(0);
  });

  it("rejects dispatch when no JobsApp is registered", async (): Promise<void> => {
    unregisterJobsService();
    const job = defineJob<EchoPayload>({handler: noopHandler, name: "t/nojobsapp"});

    const error = await catchError(() => job.dispatch({message: "x"}));
    expectAPIErrorWith(error, 500, "JobsApp is not registered");
  });

  it("fails type checking when the payload does not match P", async (): Promise<void> => {
    const job = defineJob<EchoPayload>({handler: noopHandler, name: "t/types"});
    // Never invoked: this only has to fail `tsc` if the payload type is not enforced.
    const neverCalled = async (): Promise<void> => {
      // @ts-expect-error wrong payload shape
      await job.dispatch({wrong: 1});
    };
    expect(typeof neverCalled).toBe("function");
  });

  it("keeps the string define + enqueue API working", async (): Promise<void> => {
    let runs = 0;
    const jobsApp = new JobsApp({pollIntervalMs: 25});
    jobsApp.define("t/legacy", {
      handler: async (): Promise<void> => {
        runs += 1;
      },
    });
    registerJobsApp(jobsApp);

    const row = await getJobsService().enqueue({name: "t/legacy", payload: {}});
    await jobsApp.startWorker();
    await waitUntil(async () => (await Job.findExactlyOne({_id: row._id})).status === "completed");
    await jobsApp.stopWorker();
    expect(runs).toBe(1);
  });
});

describe("scheduled job payload types", () => {
  it("rejects a schedule on a job whose payload has required fields", (): void => {
    defineJob<{ok?: boolean}>({
      handler: async (): Promise<void> => {},
      name: "t/scheduled-ok",
      schedule: {cron: "* * * * *"},
    });
    defineJob<{id: string}>({
      handler: async (): Promise<void> => {},
      name: "t/scheduled-bad",
      // @ts-expect-error a cron tick enqueues {}, which lacks the required id
      schedule: {cron: "* * * * *"},
    });
  });
});
