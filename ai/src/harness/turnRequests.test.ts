import {beforeEach, describe, expect, it} from "bun:test";
import mongoose from "mongoose";

import {registerHarnessTask} from "./models/harnessTask";
import {submittedRequestIdOf, turnRequestId, turnSubmittedRequestIdOf} from "./turnRequests";

const TaskModel = registerHarnessTask();

describe("turn request ids", () => {
  const conversationId = String(new mongoose.Types.ObjectId());
  const turnId = new mongoose.Types.ObjectId();

  beforeEach(async () => {
    await TaskModel.collection.deleteMany({});
    await TaskModel.collection.insertOne({
      _id: turnId,
      ownership: {id: new mongoose.Types.ObjectId(conversationId), kind: "conversation"},
      requestId: turnRequestId(conversationId, "req-1"),
    });
  });

  it("reads the id a turn was submitted with, and nothing for another conversation's turn", () => {
    expect(
      submittedRequestIdOf({
        conversationId,
        taskRequestId: turnRequestId(conversationId, "req-1"),
      })
    ).toBe("req-1");
    expect(
      submittedRequestIdOf({conversationId, taskRequestId: turnRequestId("other", "req-1")})
    ).toBeUndefined();
  });

  it("finds a turn's own request id, and the request id of the turn that started a task", async () => {
    const compactionId = new mongoose.Types.ObjectId();
    await TaskModel.collection.insertOne({
      _id: compactionId,
      ownership: {id: turnId, kind: "task"},
    });

    expect(
      await turnSubmittedRequestIdOf({
        conversationId,
        models: {task: TaskModel},
        taskId: String(turnId),
      })
    ).toBe("req-1");
    expect(
      await turnSubmittedRequestIdOf({
        conversationId,
        models: {task: TaskModel},
        taskId: String(compactionId),
      })
    ).toBe("req-1");
  });

  it("finds none for a task the conversation owns, such as a background compaction", async () => {
    const backgroundId = new mongoose.Types.ObjectId();
    await TaskModel.collection.insertOne({
      _id: backgroundId,
      ownership: {id: new mongoose.Types.ObjectId(conversationId), kind: "conversation"},
    });

    expect(
      await turnSubmittedRequestIdOf({
        conversationId,
        models: {task: TaskModel},
        taskId: String(backgroundId),
      })
    ).toBeUndefined();
  });
});
