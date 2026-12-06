import {afterEach, beforeEach, describe, expect, it} from "bun:test";
import {TerrenoApp, type UserModel as UserModelType} from "@terreno/api";
import {setupDb, UserModel} from "@terreno/api/testing";
import {DateTime} from "luxon";

import {defineJob} from "../defineJob";
import {JobsApp} from "../jobsApp";
import {getJobsService, unregisterJobsService} from "../jobsService";
import {Job} from "../models/job";

const typedUserModel = UserModel as unknown as UserModelType;

const waitUntil = async (predicate: () => Promise<boolean>, timeoutMs = 2_500): Promise<void> => {
  const deadline = DateTime.utc().plus({milliseconds: timeoutMs});
  while (DateTime.utc() < deadline) {
    if (await predicate()) {
      return;
    }
    await Bun.sleep(25);
  }
  throw new Error("waitUntil timed out");
};

const waitForStatus = async (id: unknown, status: string): Promise<void> =>
  waitUntil(async () => (await Job.findExactlyOne({_id: id})).status === status);

describe("jobs timeout", () => {
  let jobsApp: JobsApp;

  const boot = (): void => {
    new TerrenoApp({skipListen: true, userModel: typedUserModel}).register(jobsApp).build();
  };

  beforeEach(async (): Promise<void> => {
    await setupDb();
    await Job.deleteMany({});
    unregisterJobsService();
    jobsApp = new JobsApp({pollIntervalMs: 25});
  });

  afterEach(async (): Promise<void> => {
    await jobsApp.stopWorker();
    unregisterJobsService();
  });

  it("aborts ctx.signal after the timeout and records a JobTimeout failure", async (): Promise<void> => {
    let abortedAt: number | undefined;
    let reason: unknown;
    const startedAt = {ms: 0};
    const job = defineJob<{n: number}>({
      handler: async (_payload, ctx): Promise<void> => {
        startedAt.ms = Date.now();
        await new Promise<void>((resolve) => {
          ctx.signal.addEventListener("abort", () => {
            abortedAt = Date.now();
            reason = ctx.signal.reason;
            resolve();
          });
        });
        throw ctx.signal.reason;
      },
      name: "timeout/slow",
      retry: {maxAttempts: 1},
      timeout: "100ms",
    });
    jobsApp.define(job);
    boot();

    const row = await job.dispatch({n: 1});
    await jobsApp.startWorker();
    await waitForStatus(row._id, "dead");

    expect(abortedAt).toBeDefined();
    const elapsed = (abortedAt as number) - startedAt.ms;
    expect(elapsed).toBeGreaterThanOrEqual(90);
    expect(elapsed).toBeLessThanOrEqual(600);
    expect(reason).toBeInstanceOf(Error);
    expect((reason as Error).name).toBe("JobTimeout");
    expect((reason as Error).message).toBe("Job exceeded timeout of 100 ms");

    const dead = await Job.findExactlyOne({_id: row._id});
    expect(dead.status).toBe("dead");
    expect(dead.attempts).toHaveLength(1);
    expect(dead.attempts[0].errorClass).toBe("JobTimeout");
  });

  it("records JobTimeout even when the handler ignores the signal and keeps running", async (): Promise<void> => {
    const job = defineJob<{n: number}>({
      handler: async (): Promise<void> => {
        await Bun.sleep(1_500);
      },
      name: "timeout/ignores-signal",
      retry: {maxAttempts: 1},
      timeout: "100ms",
    });
    jobsApp.define(job);
    boot();

    const row = await job.dispatch({n: 1});
    await jobsApp.startWorker();
    await waitForStatus(row._id, "dead");

    const dead = await Job.findExactlyOne({_id: row._id});
    expect(dead.attempts[0].errorClass).toBe("JobTimeout");
  });

  it("records JobTimeout when abortable I/O rejects with AbortError on the timeout", async (): Promise<void> => {
    const job = defineJob<{n: number}>({
      handler: async (_payload, ctx): Promise<void> => {
        // Rejects synchronously on abort, the way fetch does with an AbortSignal.
        await new Promise<void>((_resolve, reject) => {
          ctx.signal.addEventListener("abort", () => {
            reject(new DOMException("The operation was aborted.", "AbortError"));
          });
        });
      },
      name: "timeout/abort-error",
      retry: {maxAttempts: 1},
      timeout: "100ms",
    });
    jobsApp.define(job);
    boot();

    const row = await job.dispatch({n: 1});
    await jobsApp.startWorker();
    await waitForStatus(row._id, "dead");

    const dead = await Job.findExactlyOne({_id: row._id});
    expect(dead.attemptCount).toBe(1);
    expect(dead.attempts[0].errorClass).toBe("JobTimeout");
  });

  it("retries a timed-out job when attempts remain", async (): Promise<void> => {
    const job = defineJob<{n: number}>({
      handler: async (_payload, ctx): Promise<void> => {
        await new Promise<void>((resolve) => {
          ctx.signal.addEventListener("abort", () => resolve());
        });
        throw ctx.signal.reason;
      },
      name: "timeout/retry",
      retry: {backoff: "60s", maxAttempts: 3},
      timeout: "100ms",
    });
    jobsApp.define(job);
    boot();

    const row = await job.dispatch({n: 1});
    await jobsApp.startWorker();
    await waitUntil(async () => {
      const current = await Job.findExactlyOne({_id: row._id});
      return current.status === "pending" && current.attemptCount === 1;
    });

    const retried = await Job.findExactlyOne({_id: row._id});
    expect(retried.attempts[0].errorClass).toBe("JobTimeout");
    expect(DateTime.fromJSDate(retried.runAt).toMillis()).toBeGreaterThan(
      DateTime.utc().toMillis()
    );
  });

  it("completes a fast handler without aborting the signal", async (): Promise<void> => {
    let aborted = false;
    const job = defineJob<{n: number}>({
      handler: async (_payload, ctx): Promise<void> => {
        ctx.signal.addEventListener("abort", () => {
          aborted = true;
        });
        await Bun.sleep(10);
      },
      name: "timeout/fast",
      timeout: "1s",
    });
    jobsApp.define(job);
    boot();

    const row = await job.dispatch({n: 1});
    await jobsApp.startWorker();
    await waitForStatus(row._id, "completed");
    await Bun.sleep(100);

    expect(aborted).toBe(false);
    const done = await Job.findExactlyOne({_id: row._id});
    expect(done.attempts).toHaveLength(0);
  });

  it("completes a 300 ms handler that has no timeout", async (): Promise<void> => {
    const job = defineJob<{n: number}>({
      handler: async (): Promise<void> => {
        await Bun.sleep(300);
      },
      name: "timeout/none",
    });
    jobsApp.define(job);
    boot();

    const row = await job.dispatch({n: 1});
    await jobsApp.startWorker();
    await waitForStatus(row._id, "completed");

    expect((await getJobsService().enqueue({name: "timeout/none", payload: {n: 2}})).status).toBe(
      "pending"
    );
  });
});
