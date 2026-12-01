import {beforeEach, describe, it} from "bun:test";
import {createRequire} from "node:module";
import {TerrenoApp, type UserModel as UserModelType} from "@terreno/api";
import {setupDb, UserModel} from "@terreno/api/testing";
import {assert} from "chai";
import type {Application, Request} from "express";
import {DateTime} from "luxon";
import mongoose from "mongoose";
import supertest from "supertest";

import {JobDispatchError} from "../dispatchError";
import {JobsApp} from "../jobsApp";
import {getJobsService} from "../jobsService";
import {Job} from "../models/job";
import {JobSchedule} from "../models/jobSchedule";
import type {JobDocument} from "../modelTypes";
import {
  type GcpCloudTasksClient,
  GcpCloudTasksRunner,
  type GcpCloudTasksRunnerConfig,
  type GcpCreateTaskRequest,
} from "../runners/gcpCloudTasks";

const typedUserModel = UserModel as unknown as UserModelType;

interface RecordedCreateTaskCall {
  request: GcpCreateTaskRequest;
}

const createFakeClient = (): {
  calls: RecordedCreateTaskCall[];
  client: GcpCloudTasksClient;
} => {
  const calls: RecordedCreateTaskCall[] = [];

  const client: GcpCloudTasksClient = {
    createTask: async (request: GcpCreateTaskRequest) => {
      calls.push({request});
      return [{name: "projects/p/locations/l/queues/q/tasks/t1"}];
    },
    queuePath: (project: string, location: string, queue: string): string =>
      `projects/${project}/locations/${location}/queues/${queue}`,
  };

  return {calls, client};
};

const baseConfig = (overrides?: Partial<GcpCloudTasksRunnerConfig>): GcpCloudTasksRunnerConfig => {
  const {client} = createFakeClient();

  return {
    client,
    location: "us-central1",
    project: "my-project",
    publicUrl: "https://api.example.com",
    queue: "jobs",
    serviceAccountEmail: "tasks@my-project.iam.gserviceaccount.com",
    ...overrides,
  };
};

const validExecuteAuth = (req: Request): boolean =>
  req.headers.authorization === "Bearer execute-token";

const buildApp = (jobsApp: JobsApp): Application =>
  new TerrenoApp({
    logRequests: false,
    skipListen: true,
    userModel: typedUserModel,
  })
    .register(jobsApp)
    .build();

const decodeTaskBody = (call: RecordedCreateTaskCall): unknown =>
  JSON.parse(Buffer.from(call.request.task.httpRequest?.body ?? "", "base64").toString("utf8"));

const buildJob = (overrides?: Partial<JobDocument>): JobDocument =>
  ({
    _id: new mongoose.Types.ObjectId(),
    runAt: DateTime.utc().toJSDate(),
    ...overrides,
  }) as JobDocument;

describe("GcpCloudTasksRunner", () => {
  beforeEach(async (): Promise<void> => {
    await setupDb();
    await Job.deleteMany({});
    await JobSchedule.deleteMany({});
  });

  it("requires the execute route and ticks schedules from start()", (): void => {
    const runner = new GcpCloudTasksRunner(baseConfig());

    assert.equal(runner.requiresExecuteRoute, true);
    assert.isFunction(runner.start);
  });

  it("throws when required config is missing or blank", (): void => {
    const cases: Array<{field: keyof GcpCloudTasksRunnerConfig; value: string}> = [
      {field: "project", value: ""},
      {field: "location", value: "   "},
      {field: "queue", value: ""},
      {field: "publicUrl", value: ""},
      {field: "serviceAccountEmail", value: ""},
    ];

    for (const {field, value} of cases) {
      assert.throws(
        () =>
          new GcpCloudTasksRunner(
            baseConfig({
              [field]: value,
            })
          ),
        /GcpCloudTasksRunner/i
      );
    }
  });

  it("throws when publicUrl uses a non-http protocol", (): void => {
    assert.throws(
      () =>
        new GcpCloudTasksRunner(
          baseConfig({
            publicUrl: "ftp://api.example.com",
          })
        ),
      /http or https/i
    );
  });

  it("throws when basePath does not start with a slash", (): void => {
    assert.throws(
      () =>
        new GcpCloudTasksRunner(
          baseConfig({
            basePath: "jobs",
          })
        ),
      /basePath must start with "\/"/
    );
  });

  it("normalizes a root basePath of slash-only to /", async (): Promise<void> => {
    const fake = createFakeClient();
    const runner = new GcpCloudTasksRunner(
      baseConfig({
        basePath: "/",
        client: fake.client,
      })
    );
    const job = buildJob();

    await runner.enqueue(job);

    assert.equal(fake.calls[0].request.task.httpRequest?.url, "https://api.example.com//execute");
  });

  it("loads the optional peer when installed or reports how to install it", (): void => {
    const {client: _client, ...configWithoutClient} = baseConfig();
    let isPeerAvailable = true;
    try {
      createRequire(__filename)("@google-cloud/tasks");
    } catch {
      isPeerAvailable = false;
    }

    if (isPeerAvailable) {
      const runner = new GcpCloudTasksRunner(configWithoutClient);
      assert.equal(runner.requiresExecuteRoute, true);
      return;
    }

    assert.throws(
      () => new GcpCloudTasksRunner(configWithoutClient),
      /optional peer dependency @google-cloud\/tasks/
    );
  });

  it("throws when publicUrl is not an absolute http(s) URL", (): void => {
    assert.throws(
      () =>
        new GcpCloudTasksRunner(
          baseConfig({
            publicUrl: "/relative/path",
          })
        ),
      /publicUrl/i
    );

    assert.throws(
      () =>
        new GcpCloudTasksRunner(
          baseConfig({
            publicUrl: "not-a-url",
          })
        ),
      /publicUrl/i
    );
  });

  it("creates an immediate HTTP task with queue path, execute URL, JSON body, and OIDC audience defaulting to the execute URL", async (): Promise<void> => {
    const fake = createFakeClient();
    const runner = new GcpCloudTasksRunner(
      baseConfig({
        client: fake.client,
      })
    );
    const job = buildJob();

    await runner.enqueue(job);

    assert.equal(fake.calls.length, 1);
    const {request} = fake.calls[0];
    const executeUrl = "https://api.example.com/jobs/execute";

    assert.equal(request.parent, "projects/my-project/locations/us-central1/queues/jobs");
    assert.equal(request.task.httpRequest?.httpMethod, "POST");
    assert.equal(request.task.httpRequest?.url, executeUrl);
    assert.deepEqual(request.task.httpRequest?.headers, {
      "Content-Type": "application/json",
    });

    const decodedBody = JSON.parse(
      Buffer.from(request.task.httpRequest?.body ?? "", "base64").toString("utf8")
    );
    assert.deepEqual(decodedBody, {jobId: job._id.toString()});
    assert.deepEqual(request.task.httpRequest?.oidcToken, {
      audience: executeUrl,
      serviceAccountEmail: "tasks@my-project.iam.gserviceaccount.com",
    });
    assert.deepEqual(request.task.dispatchDeadline, {seconds: 1800});
    assert.isUndefined(request.task.scheduleTime);
  });

  it("honors a custom dispatchDeadlineSeconds within the HTTP task range", async (): Promise<void> => {
    const fake = createFakeClient();
    const runner = new GcpCloudTasksRunner(
      baseConfig({
        client: fake.client,
        dispatchDeadlineSeconds: 900,
      })
    );

    await runner.enqueue(buildJob());

    assert.deepEqual(fake.calls[0].request.task.dispatchDeadline, {seconds: 900});
  });

  it("throws when dispatchDeadlineSeconds is outside the HTTP range of 15 to 1800", (): void => {
    assert.throws(
      () =>
        new GcpCloudTasksRunner(
          baseConfig({
            dispatchDeadlineSeconds: 14,
          })
        ),
      /dispatchDeadlineSeconds/i
    );

    assert.throws(
      () =>
        new GcpCloudTasksRunner(
          baseConfig({
            dispatchDeadlineSeconds: 1801,
          })
        ),
      /dispatchDeadlineSeconds/i
    );
  });

  it("honors basePath and a custom OIDC audience", async (): Promise<void> => {
    const fake = createFakeClient();
    const runner = new GcpCloudTasksRunner(
      baseConfig({
        basePath: "/background",
        client: fake.client,
        oidcAudience: "https://api.example.com",
      })
    );
    const job = buildJob();

    await runner.enqueue(job);

    const executeUrl = "https://api.example.com/background/execute";
    const {request} = fake.calls[0];

    assert.equal(request.task.httpRequest?.url, executeUrl);
    assert.equal(request.task.httpRequest?.oidcToken?.audience, "https://api.example.com");
  });

  it("sets scheduleTime when runAt is in the future", async (): Promise<void> => {
    const fake = createFakeClient();
    const runner = new GcpCloudTasksRunner(
      baseConfig({
        client: fake.client,
      })
    );
    const runAt = DateTime.utc().plus({minutes: 15});
    const job = buildJob({runAt: runAt.toJSDate()});

    await runner.enqueue(job);

    const {request} = fake.calls[0];
    assert.isDefined(request.task.scheduleTime);
    assert.equal(request.task.scheduleTime?.seconds, Math.floor(runAt.toSeconds()));
    assert.equal(request.task.scheduleTime?.nanos, (runAt.toMillis() % 1000) * 1_000_000);
  });

  it("strips trailing slashes from publicUrl before building the execute URL", async (): Promise<void> => {
    const fake = createFakeClient();
    const runner = new GcpCloudTasksRunner(
      baseConfig({
        client: fake.client,
        publicUrl: "https://api.example.com/",
      })
    );
    const job = buildJob();

    await runner.enqueue(job);

    assert.equal(
      fake.calls[0].request.task.httpRequest?.url,
      "https://api.example.com/jobs/execute"
    );
  });

  it("trims a long run of trailing slashes from basePath quickly", async (): Promise<void> => {
    const fake = createFakeClient();
    const start = performance.now();
    const runner = new GcpCloudTasksRunner(
      baseConfig({
        basePath: `/background${"/".repeat(100_000)}`,
        client: fake.client,
      })
    );
    assert.isBelow(performance.now() - start, 100);

    await runner.enqueue(buildJob());

    assert.equal(
      fake.calls[0].request.task.httpRequest?.url,
      "https://api.example.com/background/execute"
    );
  });

  it("startWorker ticks due schedules into Cloud Tasks without claiming Mongo jobs", async (): Promise<void> => {
    const fake = createFakeClient();
    const jobsApp = new JobsApp({
      executeAuth: async () => true,
      pollIntervalMs: 25,
      runner: new GcpCloudTasksRunner(baseConfig({client: fake.client})),
    });
    jobsApp.define("cloud-tasks-cron", {
      handler: async () => {},
      schedule: {cron: "0 9 * * *", timezone: "UTC"},
    });
    new TerrenoApp({
      skipListen: true,
      userModel: typedUserModel,
    })
      .register(jobsApp)
      .build();

    await jobsApp.startWorker();
    const schedule = await JobSchedule.findExactlyOne({name: "cloud-tasks-cron"});
    await JobSchedule.updateOne(
      {_id: schedule._id},
      {$set: {nextRunAt: DateTime.utc().minus({minutes: 1}).toJSDate()}}
    );

    const deadline = DateTime.utc().plus({milliseconds: 5_000});
    while (DateTime.utc() < deadline) {
      if (fake.calls.length >= 1 && (await Job.countDocuments({name: "cloud-tasks-cron"})) >= 1) {
        break;
      }
      await Bun.sleep(25);
    }

    await jobsApp.stopWorker();

    assert.isAtLeast(fake.calls.length, 1);
    const childJobs = await Job.find({name: "cloud-tasks-cron"});
    assert.equal(childJobs.length, 1);
    assert.equal(childJobs[0]?.status, "pending");
  });
  it("propagates createTask failures with dispatch compensation and no orphan job row", async (): Promise<void> => {
    const client: GcpCloudTasksClient = {
      createTask: async () => {
        throw new Error("cloud tasks unavailable");
      },
      queuePath: (project: string, location: string, queue: string): string =>
        `projects/${project}/locations/${location}/queues/${queue}`,
    };
    const jobsApp = new JobsApp({
      executeAuth: validExecuteAuth,
      runner: new GcpCloudTasksRunner(baseConfig({client})),
    });
    jobsApp.define("fail-create-task", {handler: async () => {}});
    buildApp(jobsApp);

    try {
      await getJobsService().enqueue({name: "fail-create-task", payload: {}});
      assert.fail("expected enqueue to throw");
    } catch (error: unknown) {
      assert.instanceOf(error, JobDispatchError);
      assert.equal((error as JobDispatchError).compensationSucceeded, true);
      assert.match((error as Error).message, /cloud tasks unavailable/i);
    }

    assert.equal(await Job.countDocuments({}), 0);
  });
});

describe("GcpCloudTasksRunner execute route round trip", () => {
  beforeEach(async (): Promise<void> => {
    await setupDb();
    await Job.deleteMany({});
    await JobSchedule.deleteMany({});
  });

  it("mounts the execute route on the runner's basePath without mountExecuteRoute", async (): Promise<void> => {
    const fake = createFakeClient();
    const jobsApp = new JobsApp({
      executeAuth: validExecuteAuth,
      runner: new GcpCloudTasksRunner(baseConfig({client: fake.client})),
    });
    jobsApp.define("gcp-mounted", {handler: async () => {}});

    const app = buildApp(jobsApp);
    const jobId = new mongoose.Types.ObjectId().toString();

    // A missing route would also answer 404, so first prove the route runs executeAuth.
    const unauthorized = await supertest(app).post("/jobs/execute").send({jobId});
    assert.equal(unauthorized.status, 401);

    const response = await supertest(app)
      .post("/jobs/execute")
      .set("Authorization", "Bearer execute-token")
      .send({jobId});

    assert.equal(response.status, 404);
  });

  it("returns 401 when executeAuth fails and does not run the handler", async (): Promise<void> => {
    const fake = createFakeClient();
    let handlerCalls = 0;
    const jobsApp = new JobsApp({
      executeAuth: validExecuteAuth,
      runner: new GcpCloudTasksRunner(baseConfig({client: fake.client})),
    });
    jobsApp.define("gcp-auth", {
      handler: async () => {
        handlerCalls += 1;
      },
    });
    const app = buildApp(jobsApp);

    const job = await getJobsService().enqueue({name: "gcp-auth", payload: {}});
    const taskBody = decodeTaskBody(fake.calls[0]);

    const missing = await supertest(app)
      .post("/jobs/execute")
      .send(taskBody as object);
    const invalid = await supertest(app)
      .post("/jobs/execute")
      .set("Authorization", "Bearer wrong")
      .send(taskBody as object);

    assert.equal(missing.status, 401);
    assert.equal(invalid.status, 401);
    assert.equal(handlerCalls, 0);
    const row = await Job.findExactlyOne({_id: job._id});
    assert.equal(row.status, "pending");
  });

  it("returns 400 for a malformed execute body", async (): Promise<void> => {
    const fake = createFakeClient();
    const jobsApp = new JobsApp({
      executeAuth: validExecuteAuth,
      runner: new GcpCloudTasksRunner(baseConfig({client: fake.client})),
    });
    jobsApp.define("gcp-body", {handler: async () => {}});
    const app = buildApp(jobsApp);

    const missing = await supertest(app)
      .post("/jobs/execute")
      .set("Authorization", "Bearer execute-token")
      .send({});
    const numeric = await supertest(app)
      .post("/jobs/execute")
      .set("Authorization", "Bearer execute-token")
      .send({jobId: 123});

    assert.equal(missing.status, 400);
    assert.equal(numeric.status, 400);
  });

  it("executes the job referenced by the Cloud Tasks body it enqueued", async (): Promise<void> => {
    const fake = createFakeClient();
    let executedJobId: string | undefined;
    const jobsApp = new JobsApp({
      executeAuth: validExecuteAuth,
      runner: new GcpCloudTasksRunner(baseConfig({client: fake.client})),
    });
    jobsApp.define("gcp-round-trip", {
      handler: async (_payload, ctx) => {
        executedJobId = ctx.jobId;
      },
    });
    const app = buildApp(jobsApp);

    const job = await getJobsService().enqueue({name: "gcp-round-trip", payload: {x: 1}});
    assert.equal(fake.calls.length, 1);
    const call = fake.calls[0];
    const executePath = new URL(call.request.task.httpRequest?.url ?? "").pathname;
    assert.equal(executePath, "/jobs/execute");

    const response = await supertest(app)
      .post(executePath)
      .set("Authorization", "Bearer execute-token")
      .send(decodeTaskBody(call) as object);

    assert.equal(response.status, 200);
    assert.equal(response.body.data.id, job._id.toString());
    assert.equal(response.body.data.status, "completed");
    assert.equal(executedJobId, job._id.toString());
  });
});
