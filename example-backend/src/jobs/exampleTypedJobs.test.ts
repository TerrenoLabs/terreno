import {beforeEach, describe, it} from "bun:test";
import {Job} from "@terreno/jobs";
import {assert} from "chai";
import express from "express";

import {adminScripts} from "../adminScripts";
import {createExampleJobsApp} from "./createExampleJobsApp";
import {dlqDemoJob, heartbeatJob, logMessageJob} from "./defineExampleJobs";

describe("example jobs ported to defineJob", () => {
  beforeEach(async (): Promise<void> => {
    await Job.deleteMany({});
  });

  it("exports typed jobs that carry the example job names", (): void => {
    assert.equal(logMessageJob.name, "example/log-message");
    assert.equal(heartbeatJob.name, "example/heartbeat");
    assert.equal(dlqDemoJob.name, "example/dlq-demo");
    assert.isFunction(logMessageJob.dispatch);
    assert.isFunction(heartbeatJob.dispatch);
    assert.isFunction(dlqDemoJob.dispatch);
  });

  it("registers the typed jobs on the shared JobsApp with their settings", (): void => {
    const jobsApp = createExampleJobsApp();
    assert.isDefined(jobsApp.getDefinition("example/log-message"));
    assert.isDefined(jobsApp.getDefinition("example/heartbeat")?.schedule);
    assert.equal(jobsApp.getDefinition("example/dlq-demo")?.retry?.maxAttempts, 2);
  });

  it("dispatches a typed log message and the handler logs the payload", async (): Promise<void> => {
    const jobsApp = createExampleJobsApp();
    jobsApp.register(express());
    await logMessageJob.dispatch({message: "typed-hi"});
    const row = await Job.findExactlyOne({name: "example/log-message"});
    assert.deepEqual(row.payload, {message: "typed-hi"});
    assert.equal(row.status, "pending");

    const logs: string[] = [];
    const ctx = {
      jobId: "job-typed",
      log: {info: (message: string) => logs.push(message), warn: () => undefined},
      signal: new AbortController().signal,
    };
    await jobsApp
      .getDefinition("example/log-message")
      ?.handler({message: "typed-hi"}, ctx as never);
    assert.deepEqual(logs, ["typed-hi"]);
  });

  it("enqueueDlqDemoJob wet run writes one dlq-demo row through dlqDemoJob", async (): Promise<void> => {
    createExampleJobsApp().register(express());
    const script = adminScripts.find(({name}) => name === "enqueueDlqDemoJob");
    assert.exists(script);

    const result = await script.runner(true);
    assert.isTrue(result.success);
    assert.match(result.results[0], /Enqueued example\/dlq-demo/);
    const row = await Job.findExactlyOne({name: dlqDemoJob.name});
    assert.deepEqual(row.payload, {source: "enqueueDlqDemoJob"});
  });

  it("enqueueDlqDemoJob dry run dispatches nothing", async (): Promise<void> => {
    createExampleJobsApp();
    const script = adminScripts.find(({name}) => name === "enqueueDlqDemoJob");
    assert.exists(script);

    const result = await script.runner(false);
    assert.match(result.results[0], /Dry run/i);
    assert.equal(await Job.countDocuments(), 0);
  });
});
