import {beforeEach, describe, it} from "bun:test";
import {setupDb} from "@terreno/api/testing";
import {assert} from "chai";
import {DateTime} from "luxon";
import mongoose from "mongoose";

import {Job} from "../models/job";

describe("jobs test preload replica set", (): void => {
  beforeEach(async (): Promise<void> => {
    await setupDb();
    await Job.deleteMany({});
  });

  it("rolls back a Job row written inside a failed transaction", async (): Promise<void> => {
    let caught: unknown;
    try {
      await mongoose.connection.transaction(async (session) => {
        await Job.create(
          [
            {
              attemptCount: 0,
              maxAttempts: 5,
              name: "replica-set-check",
              payload: {},
              runAt: DateTime.utc().toJSDate(),
              status: "pending",
            },
          ],
          {session}
        );
        throw new Error("x");
      });
    } catch (error) {
      caught = error;
    }

    assert.instanceOf(caught, Error);
    assert.equal((caught as Error).message, "x");
    assert.equal(await Job.countDocuments(), 0);
  });

  it("commits a Job row written inside a successful transaction", async (): Promise<void> => {
    await mongoose.connection.transaction(async (session) => {
      await Job.create(
        [
          {
            attemptCount: 0,
            maxAttempts: 5,
            name: "replica-set-commit",
            payload: {},
            runAt: DateTime.utc().toJSDate(),
            status: "pending",
          },
        ],
        {session}
      );
    });

    assert.equal(await Job.countDocuments({name: "replica-set-commit"}), 1);
  });
});
