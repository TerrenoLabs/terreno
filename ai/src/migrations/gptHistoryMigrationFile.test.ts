import {beforeAll, beforeEach, describe, expect, it, setDefaultTimeout} from "bun:test";
import mongoose from "mongoose";
import {
  down,
  id,
  up,
} from "../../../example-backend/migrations/20261210120000-gpt-history-to-harness";
import {registerHarnessConversation} from "../harness/models/harnessConversation";
import {registerHarnessMessage} from "../harness/models/harnessMessage";
import {GptHistory} from "../models/gptHistory";
import {ensureTestUsers} from "../tests/helpers";

setDefaultTimeout(30_000);

const ctx = (dryRun = false): Parameters<typeof up>[0] => ({
  dryRun,
  logger: {debug: () => {}, error: () => {}, info: () => {}, warn: () => {}},
  mongoose,
});

describe("example-backend migration 20261210120000-gpt-history-to-harness", () => {
  const ConversationModel = registerHarnessConversation();
  const MessageModel = registerHarnessMessage();
  let ownerId: string;

  beforeAll(async () => {
    const [, user] = await ensureTestUsers();
    ownerId = String((user as unknown as {_id: mongoose.Types.ObjectId})._id);
  });

  beforeEach(async () => {
    await Promise.all([
      GptHistory.collection.deleteMany({}),
      ConversationModel.deleteMany({}),
      MessageModel.deleteMany({}),
    ]);
  });

  const seed = async (): Promise<string> => {
    const history = await GptHistory.create({
      prompts: [
        {text: "hi", type: "user"},
        {status: "complete", text: "hello", type: "assistant"},
      ],
      userId: ownerId,
    } as never);
    return history._id.toString();
  };

  it("has the id the file name says", () => {
    expect(id).toBe("20261210120000-gpt-history-to-harness");
  });

  it("up migrates every history", async () => {
    const historyId = await seed();

    await up(ctx());

    expect((await GptHistory.findById(historyId))?.get("conversationId")).toBeInstanceOf(
      mongoose.Types.ObjectId
    );
    expect(await ConversationModel.countDocuments({})).toBe(1);
  });

  it("up with dryRun writes nothing", async () => {
    await seed();

    await up(ctx(true));

    expect(await ConversationModel.countDocuments({})).toBe(0);
  });

  it("down restores an untouched migrated history", async () => {
    const historyId = await seed();
    await up(ctx());

    await down(ctx());

    expect(await ConversationModel.countDocuments({migratedFrom: historyId})).toBe(0);
    expect(await MessageModel.countDocuments({})).toBe(0);
    const history = await GptHistory.findById(historyId);
    expect(history?.get("conversationId")).toBeUndefined();
    expect(history?.prompts).toHaveLength(2);
  });

  it("down leaves a history that has a turn after migration", async () => {
    const historyId = await seed();
    await up(ctx());
    const conversationId = (await GptHistory.findById(historyId))?.get("conversationId");
    await MessageModel.create({
      conversationId,
      parts: [{text: "later turn", type: "text"}],
      role: "user",
      seq: 3,
    });

    await down(ctx());

    expect(String((await GptHistory.findById(historyId))?.get("conversationId"))).toBe(
      String(conversationId)
    );
    expect(await ConversationModel.countDocuments({migratedFrom: historyId})).toBe(1);
    expect(await MessageModel.countDocuments({conversationId})).toBe(3);
  });
});
