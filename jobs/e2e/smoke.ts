/**
 * Real-process smoke for @terreno/jobs. Run `bun e2e/smoke.ts` after `bun run compile`.
 *
 * The smoke re-runs this file with `worker` as a child process: the compiled `@terreno/jobs`
 * `JobsApp` with its default `MongoJobRunner` poll loop, started with
 * `startWorker({queues: {emails: 1}})`, against `smokeMongoUri()`, plus a readiness route on a
 * free port. The parent is the dispatching process: it registers its own `JobsApp` with the same
 * `defineJob` jobs, sends one `emails` job and one `reports` job with `dispatch`, and checks that
 * the worker process ran the typed `emails` handler and left the `reports` job `pending`, because
 * that worker does not claim `reports`. Exits non-zero on the first failed check.
 */
import {
  freePort,
  type SpawnedProcess,
  smokeMongoUri,
  spawnUntilReady,
  stopSmokeMongo,
} from "@terreno/test";
import {DateTime} from "luxon";

const WORKER_ARG = "worker";
const EMAILS_JOB_NAME = "jobsSmoke/emails";
const REPORTS_JOB_NAME = "jobsSmoke/reports";
const EMAILS_QUEUE = "emails";
const REPORTS_QUEUE = "reports";
const RUNS_COLLECTION = "jobsSmokeRuns";
const COMPLETION_TIMEOUT_MS = 15000;
const POLL_INTERVAL_MS = 100;

interface SmokePayload {
  runId: number;
}

/** What the worker's handler writes, so the parent can see which process ran the job. */
interface SmokeRun {
  jobId: string;
  pid: number;
  runId: number;
}

/**
 * The two typed jobs, one per queue. Both processes build them from the same code; only the
 * worker's handlers do real work.
 */
const buildJobs = async ({
  onEmail,
  onReport,
}: {
  onEmail: (
    payload: SmokePayload,
    ctx: {jobId: string; log: {info: (m: string) => void}}
  ) => Promise<void>;
  onReport: (payload: SmokePayload) => Promise<void>;
}) => {
  const {defineJob} = await import("@terreno/jobs");
  const emailJob = defineJob<SmokePayload>({
    handler: onEmail,
    name: EMAILS_JOB_NAME,
    queue: EMAILS_QUEUE,
    retry: {maxAttempts: 1},
  });
  const reportJob = defineJob<SmokePayload>({
    handler: async (payload) => onReport(payload),
    name: REPORTS_JOB_NAME,
    queue: REPORTS_QUEUE,
    retry: {maxAttempts: 1},
  });
  return {emailJob, reportJob};
};

/**
 * Child: a standalone worker, the shape of a dedicated jobs entrypoint. The handler records the
 * job id and this process's pid. `/health` answers once the poll loop is running, and SIGTERM
 * stops the worker before exiting. The packages are imported here, not at the top, so the
 * parent's enqueue path loads them on its own.
 */
const work = async (): Promise<void> => {
  const {logger} = await import("@terreno/api");
  const {JobsApp} = await import("@terreno/jobs");
  const {default: mongoose} = await import("mongoose");

  await mongoose.connect(process.env.MONGO_URI as string);

  const jobsApp = new JobsApp({pollIntervalMs: POLL_INTERVAL_MS});
  const {emailJob, reportJob} = await buildJobs({
    onEmail: async (payload, ctx) => {
      const run: SmokeRun = {jobId: ctx.jobId, pid: process.pid, runId: payload.runId};
      await mongoose.connection.collection(RUNS_COLLECTION).insertOne(run);
      ctx.log.info(`[jobsSmoke] ran job ${ctx.jobId} in pid ${process.pid}`);
    },
    onReport: async () => undefined,
  });
  jobsApp.define(emailJob);
  jobsApp.define(reportJob);
  await jobsApp.startWorker({queues: {[EMAILS_QUEUE]: 1}});

  const server = Bun.serve({
    fetch: () => {
      const isWorkerActive = jobsApp.isWorkerActive();
      return Response.json({worker: isWorkerActive}, {status: isWorkerActive ? 200 : 503});
    },
    hostname: "127.0.0.1",
    port: Number(process.env.PORT),
  });
  process.once("SIGTERM", () => {
    void (async (): Promise<void> => {
      try {
        await jobsApp.stopWorker();
        await server.stop();
        await mongoose.disconnect();
      } finally {
        process.exit(0);
      }
    })();
  });
  logger.info(`[jobsSmoke] worker polling, ready on port ${process.env.PORT}`);
};

/** Waits for the job to leave `pending`/`running`, and returns its final status. */
const waitForTerminalStatus = async ({
  findStatus,
}: {
  findStatus: () => Promise<string | undefined>;
}): Promise<string | undefined> => {
  const deadline = DateTime.now().plus({milliseconds: COMPLETION_TIMEOUT_MS});
  let status = await findStatus();
  while (DateTime.now() < deadline && (status === "pending" || status === "running")) {
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    status = await findStatus();
  }
  return status;
};

/** Parent: boots the worker, dispatches two typed jobs from this process, and checks who ran it. */
const run = async (): Promise<void> => {
  const startedAt = DateTime.now();
  const runId = startedAt.toMillis();
  const {setupLogging} = await import("@terreno/api");
  const {JobsApp, Job, JobSchedule} = await import("@terreno/jobs");
  const {default: express} = await import("express");
  const {default: mongoose} = await import("mongoose");

  const port = await freePort();
  const mongoUri = await smokeMongoUri({databaseName: "jobsSmoke"});
  let worker: SpawnedProcess | undefined;

  try {
    worker = await spawnUntilReady({
      cmd: [process.execPath, __filename, WORKER_ARG],
      env: {MONGO_URI: mongoUri, PORT: String(port)},
      timeoutMs: 20000,
      url: `http://127.0.0.1:${port}/health`,
    });

    // Info level hides the admin routes' "no OpenAPI" debug lines from the bare Express app.
    setupLogging({disableFileLogging: true, level: "info"});
    // The enqueuing process shares the definition (for retry settings) but never starts a
    // worker, so its handler running would mean the job did not cross processes.
    await mongoose.connect(mongoUri);
    const jobsApp = new JobsApp();
    const {emailJob, reportJob} = await buildJobs({
      onEmail: async () => {
        throw new Error("the dispatching process must not run the job");
      },
      onReport: async () => {
        throw new Error("the dispatching process must not run the job");
      },
    });
    jobsApp.define(emailJob);
    jobsApp.define(reportJob);
    jobsApp.register(express());
    // register() builds indexes in the background; finish them before disconnecting.
    await Promise.all([Job.init(), JobSchedule.init()]);

    const job = await emailJob.dispatch({runId});
    const reportRow = await reportJob.dispatch({runId});
    const jobId = job._id.toString();
    if (job.status !== "pending" || job.queue !== EMAILS_QUEUE) {
      throw new Error(
        `dispatch: expected a pending ${EMAILS_QUEUE} job, got ${job.status}/${job.queue}`
      );
    }
    console.info(
      `✅ dispatch persists pending ${EMAILS_QUEUE} job ${jobId} from pid ${process.pid}`
    );

    const status = await waitForTerminalStatus({
      findStatus: async () => (await Job.findOneOrNone({_id: job._id}))?.status,
    });
    if (status !== "completed") {
      throw new Error(
        `worker: job ${jobId} is ${status ?? "missing"}, not completed, after ${COMPLETION_TIMEOUT_MS} ms`
      );
    }
    console.info(`✅ the worker process marks job ${jobId} completed`);

    const runs = await mongoose.connection
      .collection<SmokeRun>(RUNS_COLLECTION)
      .find({jobId})
      .toArray();
    if (runs.length !== 1) {
      throw new Error(`worker: expected the handler to run once, it ran ${runs.length} times`);
    }
    const [ran] = runs;
    if (ran.pid !== worker.pid || ran.runId !== runId) {
      throw new Error(
        `worker: handler ran in pid ${ran.pid} with runId ${ran.runId}, expected worker pid ${worker.pid} and runId ${runId}`
      );
    }
    console.info(`✅ the handler ran once, in worker pid ${worker.pid}, with the typed payload`);

    const reportStatus = (await Job.findOneOrNone({_id: reportRow._id}))?.status;
    if (reportStatus !== "pending") {
      throw new Error(
        `queues: ${REPORTS_QUEUE} job is ${reportStatus ?? "missing"}, expected pending: the worker does not claim ${REPORTS_QUEUE}`
      );
    }
    console.info(
      `✅ the ${REPORTS_QUEUE} job is still pending: the worker only claims ${EMAILS_QUEUE}`
    );
  } catch (error: unknown) {
    if (worker) {
      console.error(`--- worker output ---\n${worker.output()}`);
    }
    throw error;
  } finally {
    await worker?.stop();
    await mongoose.disconnect();
    await stopSmokeMongo();
  }

  console.info(`jobs smoke passed in ${DateTime.now().diff(startedAt).toMillis()} ms`);
};

const main = process.argv[2] === WORKER_ARG ? work : run;
main().then(
  () => {
    if (main === run) {
      process.exit(0);
    }
  },
  (error: unknown) => {
    console.error(`❌ ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
);
