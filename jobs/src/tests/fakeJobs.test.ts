import {afterEach, beforeEach, describe, expect, it} from "bun:test";
import {TerrenoApp, type UserModel as UserModelType} from "@terreno/api";
import {setupDb, UserModel} from "@terreno/api/testing";
import {DateTime} from "luxon";
import mongoose from "mongoose";

import {defineJob} from "../defineJob";
import {JobsApp} from "../jobsApp";
import {getJobsService, unregisterJobsService} from "../jobsService";
import {Job} from "../models/job";
import {JobSchedule} from "../models/jobSchedule";
import {tickDueSchedules} from "../scheduler";
import {fakeJobs} from "../testing";

const typedUserModel = UserModel as unknown as UserModelType;

interface WelcomePayload {
  user: {_id: mongoose.Types.ObjectId};
}

interface CountPayload {
  n: number;
}

const noop = async (): Promise<void> => {};

const registerJobsApp = (jobsApp: JobsApp): void => {
  new TerrenoApp({skipListen: true, userModel: typedUserModel}).register(jobsApp).build();
};

const messageOf = (run: () => void): string => {
  try {
    run();
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(Error);
    return (error as Error).message;
  }
  throw new Error("expected the call to throw");
};

describe("fakeJobs", () => {
  let fake: ReturnType<typeof fakeJobs> | undefined;

  beforeEach(async (): Promise<void> => {
    await setupDb();
    await Job.deleteMany({});
    await JobSchedule.deleteMany({});
    await Job.syncIndexes();
    unregisterJobsService();
  });

  afterEach((): void => {
    fake?.restore();
    fake = undefined;
    unregisterJobsService();
  });

  it("records a typed dispatch instead of writing a row", async (): Promise<void> => {
    registerJobsApp(new JobsApp({pollIntervalMs: 25}));
    const sendWelcome = defineJob<WelcomePayload>({handler: noop, name: "t/send-welcome"});
    fake = fakeJobs();
    const user = {_id: new mongoose.Types.ObjectId()};

    const doc = await sendWelcome.dispatch({user}, {delay: "1m"});

    expect(doc).toBeDefined();
    expect(await Job.countDocuments()).toBe(0);
    fake.assertDispatched(sendWelcome, (p) => p.user._id.equals(user._id));
    const entries = fake.dispatched(sendWelcome);
    expect(entries).toHaveLength(1);
    expect(entries[0].name).toBe("t/send-welcome");
    expect(entries[0].payload).toEqual({user});
    expect((entries[0].payload as WelcomePayload).user).toBe(user);
    expect(entries[0].options).toBeDefined();
    expect(fake.dispatched()).toHaveLength(1);
  });

  it("records a string enqueue", async (): Promise<void> => {
    registerJobsApp(new JobsApp({pollIntervalMs: 25}));
    fake = fakeJobs();

    const doc = await getJobsService().enqueue({name: "t/legacy", payload: {a: 1}});

    expect(doc).toBeDefined();
    expect(await Job.countDocuments()).toBe(0);
    fake.assertDispatched("t/legacy", (p) => (p as {a: number}).a === 1);
    expect(fake.dispatched("t/legacy")).toHaveLength(1);
  });

  it("assertNotDispatched passes for an unseen job and throws after a dispatch", async (): Promise<void> => {
    const jobB = defineJob<CountPayload>({handler: noop, name: "t/b"});
    fake = fakeJobs();
    expect(() => fake?.assertNotDispatched(jobB)).not.toThrow();
    expect(() => fake?.assertNotDispatched("t/b")).not.toThrow();

    await jobB.dispatch({n: 1});

    expect(messageOf(() => fake?.assertNotDispatched(jobB))).toBe(
      "Expected t/b not to be dispatched, but it was dispatched 1 time"
    );
  });

  it("assertDispatchedTimes checks the count", async (): Promise<void> => {
    const job = defineJob<CountPayload>({handler: noop, name: "t/times"});
    fake = fakeJobs();
    await job.dispatch({n: 1});
    await job.dispatch({n: 2});

    expect(() => fake?.assertDispatchedTimes(job, 2)).not.toThrow();
    expect(() => fake?.assertDispatchedTimes("t/times", 2)).not.toThrow();
    const message = messageOf(() => fake?.assertDispatchedTimes(job, 1));
    expect(message).toContain("t/times");
    expect(message).toContain("2");
  });

  it("assertDispatched throws when no predicate matches, naming the job", async (): Promise<void> => {
    const job = defineJob<CountPayload>({handler: noop, name: "t/miss"});
    fake = fakeJobs();
    await job.dispatch({n: 1});

    const message = messageOf(() => fake?.assertDispatched(job, (p) => p.n === 99));
    expect(message).toContain("t/miss");
    expect(() => fake?.assertDispatched(job, (p) => p.n === 1)).not.toThrow();
  });

  it("assertDispatched throws for a job never dispatched", (): void => {
    fake = fakeJobs();
    expect(messageOf(() => fake?.assertDispatched("t/never"))).toContain("t/never");
  });

  it("restore puts real dispatch back for typed and string paths", async (): Promise<void> => {
    const jobsApp = new JobsApp({pollIntervalMs: 25});
    const job = defineJob<CountPayload>({handler: noop, name: "t/restore"});
    jobsApp.define(job);
    registerJobsApp(jobsApp);
    fake = fakeJobs();
    await job.dispatch({n: 1});
    expect(await Job.countDocuments()).toBe(0);

    fake.restore();
    fake = undefined;
    await job.dispatch({n: 2});
    await getJobsService().enqueue({name: "t/restore", payload: {n: 3}});

    expect(await Job.countDocuments()).toBe(2);
  });

  it("throws when a second fake is created while one is active", (): void => {
    fake = fakeJobs();
    expect(messageOf(() => void fakeJobs())).toBe("fakeJobs is already active");
  });

  it("allows a new fake after restore", (): void => {
    fakeJobs().restore();
    fake = fakeJobs();
    expect(fake.dispatched()).toEqual([]);
  });

  it("records a dispatch with no JobsApp registered", async (): Promise<void> => {
    const job = defineJob<CountPayload>({handler: noop, name: "t/no-app"});
    fake = fakeJobs();

    await job.dispatch({n: 1});

    fake.assertDispatchedTimes(job, 1);
    expect(await Job.countDocuments()).toBe(0);
  });

  it("records a job that was never passed to jobsApp.define", async (): Promise<void> => {
    registerJobsApp(new JobsApp({pollIntervalMs: 25}));
    const job = defineJob<CountPayload>({handler: noop, name: "t/unregistered"});
    fake = fakeJobs();

    await job.dispatch({n: 1});

    fake.assertDispatchedTimes(job, 1);
  });

  it("records a cron tick and writes no row", async (): Promise<void> => {
    const jobsApp = new JobsApp({pollIntervalMs: 25});
    jobsApp.define("t/cron", {handler: noop, schedule: {cron: "0 9 * * *", timezone: "UTC"}});
    registerJobsApp(jobsApp);
    await jobsApp.startWorker();
    await jobsApp.stopWorker();
    const schedule = await JobSchedule.findExactlyOne({name: "t/cron"});
    await JobSchedule.updateOne(
      {_id: schedule._id},
      {$set: {nextRunAt: DateTime.utc().minus({minutes: 1}).toJSDate()}}
    );
    fake = fakeJobs();

    await tickDueSchedules({jobsService: getJobsService(), now: DateTime.utc().toJSDate()});

    fake.assertDispatchedTimes("t/cron", 1);
    expect(await Job.countDocuments()).toBe(0);
  });
});
