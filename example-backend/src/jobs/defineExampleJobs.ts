import {APIError} from "@terreno/api";
import {defineJob, type JobsApp} from "@terreno/jobs";

interface LogMessagePayload {
  message?: string;
}

export const logMessageJob = defineJob<LogMessagePayload>({
  handler: async (payload, ctx) => {
    ctx.log.info(typeof payload?.message === "string" ? payload.message : "hello from example job");
  },
  name: "example/log-message",
});

export const heartbeatJob = defineJob<Record<string, never>>({
  handler: async (_payload, ctx) => {
    ctx.log.info("example heartbeat tick");
  },
  name: "example/heartbeat",
  schedule: {
    cron: "*/5 * * * *",
    timezone: "UTC",
  },
});

export const dlqDemoJob = defineJob<{source?: string}>({
  handler: async (_payload, ctx) => {
    ctx.log.warn("intentional failure for dead-letter queue demonstration");
    throw new APIError({
      detail: "Use the enqueueDlqDemoJob admin script to demo dead-letter handling",
      status: 500,
      title: "Intentional DLQ demonstration failure",
    });
  },
  name: "example/dlq-demo",
  retry: {
    backoff: 100,
    maxAttempts: 2,
  },
});

/** Shared demo job catalog for the example API process and standalone worker entry. */
export const defineExampleJobs = (jobsApp: JobsApp): void => {
  jobsApp.define(logMessageJob).define(heartbeatJob).define(dlqDemoJob);
};
