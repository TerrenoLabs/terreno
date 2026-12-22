import {beforeEach, describe, it} from "bun:test";
import {setupDb} from "@terreno/api/testing";
import {assert} from "chai";
import {DateTime} from "luxon";

import {Job} from "../models/job";

const JOB_FIELDS = [
  "attemptCount",
  "attempts",
  "backoffMs",
  "backoffScheduleMs",
  "idempotencyKey",
  "lastError",
  "lockedAt",
  "lockedBy",
  "maxAttempts",
  "maxBackoffMs",
  "name",
  "payload",
  "payloadRedacted",
  "priority",
  "queue",
  "retriedById",
  "retriedFromId",
  "runAt",
  "scheduleId",
  "status",
  "uniqueActive",
  "uniqueKey",
  "uniqueUntil",
] as const;

describe("Job model", () => {
  beforeEach(async (): Promise<void> => {
    await setupDb();
    await Job.deleteMany({});
  });

  it("persists a pending row with documented schema fields", async (): Promise<void> => {
    const job = await Job.create({
      attemptCount: 0,
      maxAttempts: 5,
      name: "demo",
      payload: {userId: "abc"},
      payloadRedacted: true,
      runAt: DateTime.utc().toJSDate(),
      status: "pending",
    });

    assert.equal(job.status, "pending");
    assert.equal(await Job.countDocuments(), 1);

    for (const field of JOB_FIELDS) {
      assert.isString(
        Job.schema.path(field).options.description,
        `missing description on ${field}`
      );
    }

    const attemptAtPath = Job.schema.path("attempts") as {
      schema?: {path: (name: string) => {options: {description?: string}}};
    };
    assert.isString(attemptAtPath.schema?.path("at").options.description);
    assert.isString(attemptAtPath.schema?.path("error").options.description);
    assert.isString(attemptAtPath.schema?.path("errorClass").options.description);
  });

  it("round-trips every new field under strict: throw", async (): Promise<void> => {
    const until = DateTime.utc().plus({minutes: 5}).toJSDate();
    const created = await Job.create({
      attemptCount: 0,
      backoffScheduleMs: [1000, 2000],
      maxAttempts: 3,
      name: "demo",
      payload: {},
      priority: 7,
      queue: "emails",
      runAt: DateTime.utc().toJSDate(),
      status: "pending",
      uniqueActive: true,
      uniqueKey: "k1",
      uniqueUntil: until,
    });
    const found = await Job.findById(created._id).lean();
    assert.equal(found?.queue, "emails");
    assert.equal(found?.priority, 7);
    assert.deepEqual(found?.backoffScheduleMs, [1000, 2000]);
    assert.equal(found?.uniqueKey, "k1");
    assert.equal(found?.uniqueActive, true);
    assert.equal(found?.uniqueUntil?.getTime(), until.getTime());
  });

  it("defaults queue to default and priority to 0", async (): Promise<void> => {
    const job = await Job.create({
      attemptCount: 0,
      maxAttempts: 3,
      name: "demo",
      payload: {},
      runAt: DateTime.utc().toJSDate(),
      status: "pending",
    });
    assert.equal(job.queue, "default");
    assert.equal(job.priority, 0);
  });

  it("declares both claim indexes", async (): Promise<void> => {
    await Job.syncIndexes();
    const indexes = await Job.listIndexes();
    const hasKey = (wanted: Array<[string, number]>): boolean =>
      indexes.some((index: {key: Record<string, number>}) => {
        const entries = Object.entries(index.key);
        return (
          entries.length === wanted.length &&
          entries.every(([field, dir], position) => {
            return wanted[position][0] === field && wanted[position][1] === dir;
          })
        );
      });
    assert.isTrue(
      hasKey([
        ["status", 1],
        ["queue", 1],
        ["priority", -1],
        ["runAt", 1],
      ]),
      "per-queue claim index"
    );
    assert.isTrue(
      hasKey([
        ["status", 1],
        ["priority", -1],
        ["runAt", 1],
      ]),
      "all-queue claim index"
    );
  });
});
