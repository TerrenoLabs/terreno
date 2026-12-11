import {beforeAll, beforeEach, describe, expect, it} from "bun:test";
import mongoose from "mongoose";

import {createLocalObservabilityPlugin} from "../observability/local/localPlugin";
import {registerObsTrace} from "../observability/local/models/obsTrace";
import {registerHarnessConversation} from "./models/harnessConversation";
import {registerHarnessMessage} from "./models/harnessMessage";
import {registerHarnessTask} from "./models/harnessTask";
import {
  forgetTaskSensitivity,
  inheritTaskSensitivity,
  isSensitiveTaskConversation,
} from "./sensitivity";

describe("isSensitiveTaskConversation", () => {
  const ConversationModel = registerHarnessConversation();
  const MessageModel = registerHarnessMessage();
  const TaskModel = registerHarnessTask();
  let models: Parameters<typeof isSensitiveTaskConversation>[0]["models"];

  beforeAll(() => {
    createLocalObservabilityPlugin();
    models = {
      conversation: ConversationModel,
      message: MessageModel,
      task: TaskModel,
      trace: registerObsTrace(),
    } as unknown as typeof models;
  });

  beforeEach(async () => {
    await Promise.all([
      ConversationModel.collection.deleteMany({}),
      MessageModel.collection.deleteMany({}),
      TaskModel.collection.deleteMany({}),
      models.trace.collection.deleteMany({}),
    ]);
  });

  /** A task under a fresh trace, sensitive or not. */
  const taskUnder = async (isSensitive: boolean): Promise<mongoose.Types.ObjectId> => {
    const traceId = new mongoose.Types.ObjectId();
    await models.trace.collection.insertOne({
      _id: traceId,
      ...(isSensitive ? {sensitive: true} : {}),
      startedAt: new Date(),
    });
    const taskId = new mongoose.Types.ObjectId();
    await TaskModel.collection.insertOne({_id: taskId, traceId});
    return taskId;
  };

  /** Writes the next message of the conversation as `turnTaskId`. */
  const writeAs = async (
    conversationId: mongoose.Types.ObjectId,
    turnTaskId: mongoose.Types.ObjectId
  ): Promise<void> => {
    const next = await ConversationModel.collection.findOneAndUpdate(
      {_id: conversationId},
      {$inc: {seq: 1}},
      {returnDocument: "after"}
    );
    await MessageModel.collection.insertOne({
      conversationId,
      deleted: false,
      parts: [{text: "hi", type: "text"}],
      role: "user",
      seq: next?.seq as number,
      turnTaskId,
    });
  };

  it("turns sensitive once a sensitive turn writes after a check that read it as not", async () => {
    const conversationId = new mongoose.Types.ObjectId();
    await ConversationModel.collection.insertOne({_id: conversationId, seq: 0});
    const background = await taskUnder(false);
    await writeAs(conversationId, background);
    const check = (): Promise<boolean> =>
      isSensitiveTaskConversation({
        conversationId: String(conversationId),
        models,
        taskId: String(background),
      });

    expect(await check()).toBe(false);
    // Nothing written since: still not.
    expect(await check()).toBe(false);
    await writeAs(conversationId, await taskUnder(true));

    expect(await check()).toBe(true);
    // A sensitive conversation stays sensitive.
    expect(await check()).toBe(true);
    forgetTaskSensitivity(String(background));
  });

  it("starts a child on its parent's conversation from the parent's answer and still sees a later sensitive turn", async () => {
    const conversationId = new mongoose.Types.ObjectId();
    await ConversationModel.collection.insertOne({_id: conversationId, seq: 0});
    const parent = await taskUnder(false);
    await writeAs(conversationId, parent);
    expect(
      await isSensitiveTaskConversation({
        conversationId: String(conversationId),
        models,
        taskId: String(parent),
      })
    ).toBe(false);
    const child = new mongoose.Types.ObjectId();
    inheritTaskSensitivity({
      child,
      input: {conversationId: String(conversationId)},
      parent: {_id: parent},
    });
    await writeAs(conversationId, await taskUnder(true));

    expect(
      await isSensitiveTaskConversation({
        conversationId: String(conversationId),
        models,
        taskId: String(child),
      })
    ).toBe(true);
    forgetTaskSensitivity(String(parent));
    forgetTaskSensitivity(String(child));
  });
});
