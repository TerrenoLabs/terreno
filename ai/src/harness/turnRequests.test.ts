import {beforeEach, describe, expect, it} from "bun:test";
import mongoose from "mongoose";

import {AGENT_TOOL_TASK_NAME, AGENT_TURN_TASK_NAME} from "./agentTaskNames";
import {registerHarnessTask} from "./models/harnessTask";
import {apiKeyFor, turnKeyBinding, turnRequestId} from "./turnRequests";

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

  it("reads nothing from a turn whose request id names another conversation", async () => {
    const foreignId = new mongoose.Types.ObjectId();
    await TaskModel.collection.insertOne({
      _id: foreignId,
      ownership: {id: new mongoose.Types.ObjectId(conversationId), kind: "conversation"},
      requestId: turnRequestId("other", "req-1"),
    });

    expect(
      (
        await turnKeyBinding({
          conversation: {_id: new mongoose.Types.ObjectId(conversationId)},
          models: {task: TaskModel},
          taskId: String(foreignId),
        })
      ).requestId
    ).toBeUndefined();
  });

  it("finds a turn's own request id, and the request id of the turn that started a task", async () => {
    const compactionId = new mongoose.Types.ObjectId();
    await TaskModel.collection.insertOne({
      _id: compactionId,
      ownership: {id: turnId, kind: "task"},
    });

    expect(
      (
        await turnKeyBinding({
          conversation: {_id: new mongoose.Types.ObjectId(conversationId)},
          models: {task: TaskModel},
          taskId: String(turnId),
        })
      ).requestId
    ).toBe("req-1");
    expect(
      (
        await turnKeyBinding({
          conversation: {_id: new mongoose.Types.ObjectId(conversationId)},
          models: {task: TaskModel},
          taskId: String(compactionId),
        })
      ).requestId
    ).toBe("req-1");
  });

  it("finds none for a task the conversation owns, such as a background compaction", async () => {
    const backgroundId = new mongoose.Types.ObjectId();
    await TaskModel.collection.insertOne({
      _id: backgroundId,
      ownership: {id: new mongoose.Types.ObjectId(conversationId), kind: "conversation"},
    });

    expect(
      (
        await turnKeyBinding({
          conversation: {_id: new mongoose.Types.ObjectId(conversationId)},
          models: {task: TaskModel},
          taskId: String(backgroundId),
        })
      ).requestId
    ).toBeUndefined();
  });
});

describe("A subagent's key", () => {
  const chatId = String(new mongoose.Types.ObjectId());
  const subagentConversationId = new mongoose.Types.ObjectId();
  const chatTurnId = new mongoose.Types.ObjectId();
  const toolTaskId = new mongoose.Types.ObjectId();
  const subagentTurnId = new mongoose.Types.ObjectId();
  const KEY = "sk-chat-key-7710";

  beforeEach(async () => {
    await TaskModel.collection.deleteMany({});
    // A keyed chat turn, a tool call it started, and a subagent's turn on its own conversation.
    await TaskModel.collection.insertMany([
      {
        _id: chatTurnId,
        input: {conversationId: chatId, requiresApiKey: true},
        name: AGENT_TURN_TASK_NAME,
        ownership: {id: new mongoose.Types.ObjectId(chatId), kind: "conversation"},
        requestId: turnRequestId(chatId, "req-chat"),
      },
      {
        _id: toolTaskId,
        input: {conversationId: chatId},
        name: AGENT_TOOL_TASK_NAME,
        ownership: {id: chatTurnId, kind: "task"},
      },
      {
        _id: subagentTurnId,
        input: {conversationId: String(subagentConversationId)},
        name: AGENT_TURN_TASK_NAME,
        ownership: {id: toolTaskId, kind: "task"},
      },
    ]);
  });

  it("is the key bound to the chat turn that owns it, on the chat's conversation", async () => {
    const binding = await turnKeyBinding({
      conversation: {_id: subagentConversationId},
      models: {task: TaskModel},
      taskId: String(subagentTurnId),
    });
    expect(binding).toEqual({conversationId: chatId, requestId: "req-chat", requiresApiKey: true});

    // The chat's credential store binds the key to the chat's request only.
    const source = ({conversationId, requestId}: {conversationId: string; requestId?: string}) =>
      conversationId === chatId && requestId === "req-chat" ? KEY : undefined;
    expect(apiKeyFor({binding, sources: [source]})).toBe(KEY);
  });

  it("binds a background compaction of the subagent's conversation to the chat turn's key", async () => {
    const compactionId = new mongoose.Types.ObjectId();
    await TaskModel.collection.insertOne({
      _id: compactionId,
      input: {conversationId: String(subagentConversationId)},
      ownership: {id: subagentConversationId, kind: "conversation"},
    });

    // A compaction stored before it named its turn: the conversation's owner leads to the chat.
    const binding = await turnKeyBinding({
      conversation: {_id: subagentConversationId, ownership: {id: toolTaskId, kind: "task"}},
      models: {task: TaskModel},
      taskId: String(compactionId),
    });

    expect(binding).toEqual({conversationId: chatId, requestId: "req-chat", requiresApiKey: true});
  });

  it("binds a background compaction to the turn that started it", async () => {
    const compactionId = new mongoose.Types.ObjectId();
    await TaskModel.collection.insertOne({
      _id: compactionId,
      input: {conversationId: String(subagentConversationId), turnTaskId: String(subagentTurnId)},
      ownership: {id: subagentConversationId, kind: "conversation"},
    });

    const binding = await turnKeyBinding({
      conversation: {_id: subagentConversationId},
      models: {task: TaskModel},
      taskId: String(compactionId),
    });

    expect(binding).toEqual({conversationId: chatId, requestId: "req-chat", requiresApiKey: true});
  });

  it("is missing on a process that does not hold the chat's key, and never the server's", async () => {
    const binding = await turnKeyBinding({
      conversation: {_id: subagentConversationId},
      models: {task: TaskModel},
      taskId: String(subagentTurnId),
    });
    expect(binding.requiresApiKey).toBe(true);
    expect(apiKeyFor({binding, sources: [() => undefined]})).toBeUndefined();
  });
});
