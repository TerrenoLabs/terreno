import {afterEach, beforeAll, describe, expect, it} from "bun:test";
import mongoose from "mongoose";

import {registerHarnessConversation} from "../harness/models/harnessConversation";
import {registerHarnessMessage} from "../harness/models/harnessMessage";
import {GptHistory} from "../models/gptHistory";
import {projectGptHistory} from "./gptProjection";

const MessageModel = registerHarnessMessage();

interface SeedMessage {
  parts: Array<Record<string, unknown>>;
  role: "assistant" | "system" | "tool" | "user";
  seq: number;
  turnTaskId?: mongoose.Types.ObjectId;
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
    await Promise.all([
      GptHistory.collection.deleteMany({}),
      MessageModel.deleteMany({}),
      registerHarnessConversation().collection.deleteMany({}),
    ]);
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

  it("holds a reply's text by the conversation's uiBlocks flag, not by how the text looks", async () => {
    const seedChat = async (uiBlocks: boolean) => {
      const seeded = await seedHistory();
      await registerHarnessConversation().collection.insertOne({
        _id: seeded.conversationId,
        seq: 0,
        uiBlocks,
      });
      return seeded;
    };
    const plain = await seedChat(false);
    const blocks = await seedChat(true);
    const FORMAT = "The format is:\nblocks:\n  - type: text\n";
    const PROSE = "Hello <script>steal(6)</script>";

    await commit({
      conversationId: plain.conversationId,
      messages: [{parts: text(FORMAT), role: "assistant", seq: 1}],
    });
    await commit({
      conversationId: blocks.conversationId,
      messages: [{parts: text(PROSE), role: "assistant", seq: 1}],
    });

    expect(await projectedRows(plain.historyId)).toEqual([
      {status: "complete", text: FORMAT, type: "assistant"},
    ]);
    expect(await projectedRows(blocks.historyId)).toEqual([
      {status: "complete", text: "", type: "assistant"},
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

  it("stores a user message's files as content parts beside its text", async () => {
    const {conversationId, historyId} = await seedHistory();

    await commit({
      conversationId,
      messages: [
        {
          parts: [
            {text: "see these", type: "text"},
            {gcsKey: "uploads/a.png", mediaType: "image/png", type: "file", url: "https://x/a.png"},
            {
              filename: "notes.pdf",
              mediaType: "application/pdf",
              type: "file",
              url: "https://x/n.pdf",
            },
            {type: "file"},
          ],
          role: "user",
          seq: 1,
        },
      ],
    });

    const history = await GptHistory.findById(historyId).lean();
    expect(history?.prompts[0].content).toEqual([
      {text: "see these", type: "text"},
      {gcsKey: "uploads/a.png", mimeType: "image/png", type: "image", url: "https://x/a.png"},
      {filename: "notes.pdf", mimeType: "application/pdf", type: "file", url: "https://x/n.pdf"},
      {mimeType: "application/octet-stream", type: "file", url: ""},
    ]);
  });

  it("puts a tool's image on a reply row that the turn's answer then fills, and keeps the image out of the result", async () => {
    const {conversationId, historyId} = await seedHistory();
    const turnTaskId = new mongoose.Types.ObjectId();
    const image = {mimeType: "image/png", url: "data:image/png;base64,aGVsbG8="};

    await commit({
      conversationId,
      messages: [
        {parts: text("draw a fox"), role: "user", seq: 1},
        {
          parts: [
            {
              input: {prompt: "fox"},
              toolCallId: "c1",
              toolName: "generate_image",
              type: "tool-call",
            },
          ],
          role: "assistant",
          seq: 2,
          turnTaskId,
        },
        {
          parts: [
            {
              output: {images: [{id: "img_1"}], storedImage: image},
              toolCallId: "c1",
              toolName: "generate_image",
              type: "tool-result",
            },
          ],
          role: "tool",
          seq: 3,
          turnTaskId,
        },
      ],
    });
    const afterTool = await GptHistory.findById(historyId).lean();
    expect(afterTool?.prompts.find((row) => row.type === "tool-result")?.result).toEqual({
      images: [{id: "img_1"}],
    });
    expect(afterTool?.prompts.at(-1)).toMatchObject({
      content: [{...image, type: "image"}],
      status: "complete",
      streamId: String(turnTaskId),
      text: "",
      type: "assistant",
    });

    await commit({
      conversationId,
      messages: [{parts: text("Here is your fox"), role: "assistant", seq: 4, turnTaskId}],
    });

    const history = await GptHistory.findById(historyId).lean();
    const replies = history?.prompts.filter((row) => row.type === "assistant") ?? [];
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({
      content: [{...image, type: "image"}],
      text: "Here is your fox",
    });
  });

  it("settles a migrated approval ask by the host call it paused on, cancelled when the user sent a message", async () => {
    const {conversationId, historyId} = await seedHistory();
    await GptHistory.collection.updateOne(
      {_id: historyId},
      {
        $set: {
          pendingAsk: {
            origin: "approval",
            responseMessages: [
              {content: [{toolCallId: "host_1", type: "tool-call"}], role: "assistant"},
            ],
            toolCallId: "approval_1",
          },
          prompts: [
            {
              ask: {kind: "confirm", status: "pending"},
              text: "Delete it?",
              toolCallId: "approval_1",
              toolName: "deleteTodo",
              type: "tool-call",
            },
          ],
        },
      }
    );

    await commit({
      conversationId,
      messages: [
        {
          parts: [
            {
              output: {approved: false, reason: "user_sent_message"},
              toolCallId: "host_1",
              toolName: "deleteTodo",
              type: "tool-result",
            },
          ],
          role: "tool",
          seq: 1,
        },
      ],
    });

    const history = await GptHistory.findById(historyId).lean();
    expect(history?.pendingAsk).toBeUndefined();
    expect(history?.prompts[0].ask).toEqual({kind: "confirm", status: "cancelled"});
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

  it("leaves an ask pending when only an earlier call that reused its id has a result", async () => {
    const {conversationId, historyId} = await seedHistory();
    const call = {input: {}, toolCallId: "c1", toolName: "ask_confirm", type: "tool-call"};
    await commit({
      conversationId,
      messages: [
        {parts: [call], role: "assistant", seq: 1},
        {
          parts: [
            {
              output: {action: "accept"},
              toolCallId: "c1",
              toolName: "ask_confirm",
              type: "tool-result",
            },
          ],
          role: "tool",
          seq: 2,
        },
        {parts: [call], role: "assistant", seq: 3},
      ],
    });
    const asks = (await GptHistory.findById(historyId))?.prompts
      .filter((row) => row.type === "tool-call")
      .map((row) => row.ask?.status);
    expect(asks).toEqual(["answered", "pending"]);
  });

  it("settles only the latest pending ask row when an earlier row reused its id", async () => {
    const conversationId = new mongoose.Types.ObjectId();
    const askRow = {
      args: {},
      ask: {kind: "confirm" as const, status: "pending" as const},
      text: "Tool call: ask_confirm",
      toolCallId: "c1",
      toolName: "ask_confirm",
      type: "tool-call" as const,
    };
    const history = await GptHistory.create({
      conversationId,
      prompts: [askRow, {text: "again", type: "user"}, askRow],
      userId,
    });
    await commit({
      conversationId,
      messages: [
        {
          parts: [
            {
              output: {action: "accept"},
              toolCallId: "c1",
              toolName: "ask_confirm",
              type: "tool-result",
            },
          ],
          role: "tool",
          seq: 1,
        },
      ],
    });
    const asks = (await GptHistory.findById(history._id))?.prompts
      .filter((row) => row.type === "tool-call")
      .map((row) => row.ask?.status);
    expect(asks).toEqual(["pending", "answered"]);
  });

  it("settles only the latest pending row of a migrated approval whose id an earlier row reused", async () => {
    const {conversationId, historyId} = await seedHistory();
    const approvalRow = {
      ask: {kind: "confirm", status: "pending"},
      text: "Delete it?",
      toolCallId: "approval_1",
      toolName: "deleteTodo",
      type: "tool-call",
    };
    await GptHistory.collection.updateOne(
      {_id: historyId},
      {
        $set: {
          pendingAsk: {
            origin: "approval",
            responseMessages: [
              {content: [{toolCallId: "host_1", type: "tool-call"}], role: "assistant"},
            ],
            toolCallId: "approval_1",
          },
          prompts: [approvalRow, {text: "again", type: "user"}, approvalRow],
        },
      }
    );

    await commit({
      conversationId,
      messages: [
        {
          parts: [
            {
              output: {approved: true},
              toolCallId: "host_1",
              toolName: "deleteTodo",
              type: "tool-result",
            },
          ],
          role: "tool",
          seq: 1,
        },
      ],
    });

    const history = await GptHistory.findById(historyId).lean();
    expect(
      history?.prompts.filter((row) => row.type === "tool-call").map((row) => row.ask?.status)
    ).toEqual(["pending", "answered"]);
  });
});
