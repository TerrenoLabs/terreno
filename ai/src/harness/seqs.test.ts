import {afterEach, describe, expect, it} from "bun:test";
import mongoose from "mongoose";

import type {HarnessModels} from "./commit";
import {registerHarnessConversation} from "./models/harnessConversation";
import {allocateSeqs} from "./seqs";
import {inTransaction} from "./transaction";

const ConversationModel = registerHarnessConversation();
const models = {conversation: ConversationModel} as unknown as HarnessModels;

describe("allocateSeqs", () => {
  afterEach(async () => {
    await ConversationModel.collection.deleteMany({});
  });

  it("hands out consecutive seqs after the conversation's current seq", async () => {
    const _id = new mongoose.Types.ObjectId();
    await ConversationModel.collection.insertOne({_id, seq: 5});

    const first = await inTransaction((session) =>
      allocateSeqs({conversationId: String(_id), count: 3, models, session})
    );
    const second = await inTransaction((session) =>
      allocateSeqs({conversationId: String(_id), count: 1, models, session})
    );

    expect(first).toBe(6);
    expect(second).toBe(9);
    const stored = await ConversationModel.collection.findOne({_id});
    expect(stored?.seq).toBe(9);
  });

  it("throws a notFound harness error when the conversation is gone", async () => {
    const missingId = String(new mongoose.Types.ObjectId());

    let caught: unknown;
    try {
      await inTransaction((session) =>
        allocateSeqs({conversationId: missingId, count: 1, models, session})
      );
    } catch (error: unknown) {
      caught = error;
    }

    expect(caught).toMatchObject({
      code: "harness-not-found",
      detail: `Conversation ${missingId} no longer exists`,
      status: 404,
    });
  });
});
