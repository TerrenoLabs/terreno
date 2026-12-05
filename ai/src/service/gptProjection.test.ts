import {afterEach, beforeAll, describe, expect, it} from "bun:test";
import mongoose from "mongoose";

import {registerHarnessMessage} from "../harness/models/harnessMessage";
import {GptHistory} from "../models/gptHistory";
import {projectGptHistory} from "./gptProjection";

const MessageModel = registerHarnessMessage();

interface SeedMessage {
  parts: Array<Record<string, unknown>>;
  role: "assistant" | "system" | "tool" | "user";
  seq: number;
}

const text = (value: string): Array<Record<string, unknown>> => [{text: value, type: "text"}];

const BOUNDARY_PARTS = [
  {coversToSeq: 2, kind: "compaction", text: "SUMMARY-OF-EARLIER-TURNS", type: "boundary"},
];

const SYSTEM_PROMPT_PARTS = [
  {hash: "abc", sections: [], text: "You are the chat agent.", type: "system-prompt"},
];

/** Commits `messages` and runs the projector in one transaction, as a harness commit does. */
const commit = async ({
  conversationId,
  messages,
}: {
  conversationId: mongoose.Types.ObjectId;
  messages: SeedMessage[];
}): Promise<void> => {
  await mongoose.connection.transaction(async (session) => {
    const rows = await MessageModel.insertMany(
      messages.map((message) => ({...message, conversationId})),
      {session}
    );
    await projectGptHistory({conversationId, messages: rows, session});
  });
};

const projectedRows = async (
  historyId: mongoose.Types.ObjectId
): Promise<Array<{status?: string; text?: string; type: string}>> => {
  const history = await GptHistory.findById(historyId);
  return (history?.prompts ?? []).map((row) => ({
    status: row.status,
    text: row.text,
    type: row.type,
  }));
};

describe("projectGptHistory", () => {
  const userId = new mongoose.Types.ObjectId();

  beforeAll(async () => {
    await MessageModel.init();
  });

  afterEach(async () => {
    await Promise.all([GptHistory.collection.deleteMany({}), MessageModel.deleteMany({})]);
  });

  const seedHistory = async (): Promise<{
    conversationId: mongoose.Types.ObjectId;
    historyId: mongoose.Types.ObjectId;
  }> => {
    const conversationId = new mongoose.Types.ObjectId();
    const history = await GptHistory.create({conversationId, prompts: [], userId});
    return {conversationId, historyId: history._id};
  };

  it("projects a user message and an assistant reply as a user row and a complete assistant row", async () => {
    const {conversationId, historyId} = await seedHistory();

    await commit({
      conversationId,
      messages: [
        {parts: text("hi"), role: "user", seq: 1},
        {parts: text("hello there"), role: "assistant", seq: 2},
      ],
    });

    expect(await projectedRows(historyId)).toEqual([
      {status: undefined, text: "hi", type: "user"},
      {status: "complete", text: "hello there", type: "assistant"},
    ]);
  });

  it("keeps earlier rows when a later commit appends", async () => {
    const {conversationId, historyId} = await seedHistory();
    await commit({
      conversationId,
      messages: [
        {parts: text("first"), role: "user", seq: 1},
        {parts: text("first reply"), role: "assistant", seq: 2},
      ],
    });
    await GptHistory.collection.updateOne({_id: historyId}, {$set: {"prompts.1.rating": "up"}});

    await commit({
      conversationId,
      messages: [
        {parts: text("second"), role: "user", seq: 3},
        {parts: text("second reply"), role: "assistant", seq: 4},
      ],
    });

    const history = await GptHistory.findById(historyId);
    expect(history?.prompts.map((row) => row.text)).toEqual([
      "first",
      "first reply",
      "second",
      "second reply",
    ]);
    expect(history?.prompts[1].rating).toBe("up");
  });

  it("never projects a compaction boundary or a recorded system prompt", async () => {
    const {conversationId, historyId} = await seedHistory();
    await commit({
      conversationId,
      messages: [
        {parts: SYSTEM_PROMPT_PARTS, role: "system", seq: 1},
        {parts: text("hi"), role: "user", seq: 2},
        {parts: text("hello"), role: "assistant", seq: 3},
      ],
    });
    await commit({
      conversationId,
      messages: [{parts: BOUNDARY_PARTS, role: "system", seq: 4}],
    });
    await commit({
      conversationId,
      messages: [
        {parts: text("again"), role: "user", seq: 5},
        {parts: text("again reply"), role: "assistant", seq: 6},
      ],
    });

    expect(await projectedRows(historyId)).toEqual([
      {status: undefined, text: "hi", type: "user"},
      {status: "complete", text: "hello", type: "assistant"},
      {status: undefined, text: "again", type: "user"},
      {status: "complete", text: "again reply", type: "assistant"},
    ]);
  });

  it("does nothing for a conversation no history points at", async () => {
    const {historyId} = await seedHistory();

    await commit({
      conversationId: new mongoose.Types.ObjectId(),
      messages: [{parts: text("stray"), role: "user", seq: 1}],
    });

    expect(await projectedRows(historyId)).toEqual([]);
  });
  it("marks an ask tool call as an ask row, pending until its result commits", async () => {
    const {conversationId, historyId} = await seedHistory();
    const call = {
      input: {prompt: "Pick"},
      toolCallId: "c1",
      toolName: "ask_choice",
      type: "tool-call",
    };
    await commit({
      conversationId,
      messages: [
        {parts: text("choose"), role: "user", seq: 1},
        {
          parts: [call, {input: {}, toolCallId: "c2", toolName: "todoStats", type: "tool-call"}],
          role: "assistant",
          seq: 2,
        },
      ],
    });
    const asks = async (): Promise<unknown[]> =>
      ((await GptHistory.findById(historyId))?.prompts ?? [])
        .filter((row) => row.type === "tool-call")
        .map((row) => (row.ask ? {kind: row.ask.kind, status: row.ask.status} : null));
    expect(await asks()).toEqual([{kind: "choice", status: "pending"}, null]);

    await commit({
      conversationId,
      messages: [
        {
          parts: [
            {
              output: {action: "accept"},
              toolCallId: "c1",
              toolName: "ask_choice",
              type: "tool-result",
            },
          ],
          role: "tool",
          seq: 3,
        },
      ],
    });
    expect(await asks()).toEqual([{kind: "choice", status: "answered"}, null]);
  });

  it("marks an ask answered in the same commit, or cancelled by a cancel result", async () => {
    const {conversationId, historyId} = await seedHistory();
    await commit({
      conversationId,
      messages: [
        {parts: text("go"), role: "user", seq: 1},
        {
          parts: [{input: {}, toolCallId: "c1", toolName: "ask_confirm", type: "tool-call"}],
          role: "assistant",
          seq: 2,
        },
        {
          parts: [
            {
              output: {action: "cancel"},
              toolCallId: "c1",
              toolName: "ask_confirm",
              type: "tool-result",
            },
          ],
          role: "tool",
          seq: 3,
        },
      ],
    });
    const row = (await GptHistory.findById(historyId))?.prompts.find((r) => r.type === "tool-call");
    expect(row?.ask).toMatchObject({kind: "confirm", status: "cancelled"});
  });
});
