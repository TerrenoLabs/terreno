import {beforeEach, describe, expect, it} from "bun:test";
import {DateTime} from "luxon";
import mongoose from "mongoose";

import {registerHarnessConversation} from "../harness/models/harnessConversation";
import {reopenAfterAbandonedDeletes} from "./historyDeletes";

/** A closed conversation holding `tokens`, last written `updatedMinutesAgo` minutes ago. */
const closedConversation = async ({
  tokens,
  updatedMinutesAgo,
}: {
  tokens: string[];
  updatedMinutesAgo: number;
}): Promise<mongoose.Types.ObjectId> => {
  const _id = new mongoose.Types.ObjectId();
  await registerHarnessConversation().collection.insertOne({
    _id,
    closed: true,
    deleted: false,
    deletesInFlight: tokens,
    queued: [],
    updated: DateTime.now().minus({minutes: updatedMinutesAgo}).toJSDate(),
  });
  return _id;
};

const reopen = async (conversationId: mongoose.Types.ObjectId): Promise<unknown> => {
  await reopenAfterAbandonedDeletes({conversationId, historyId: new mongoose.Types.ObjectId()});
  return registerHarnessConversation()
    .collection.findOne({_id: conversationId})
    .then((stored) => ({closed: stored?.closed, deletesInFlight: stored?.deletesInFlight}));
};

const timedToken = (minutesAgo: number): string =>
  `${DateTime.now().minus({minutes: minutesAgo}).toMillis()}:${crypto.randomUUID()}`;

describe("reopenAfterAbandonedDeletes", () => {
  beforeEach(async () => {
    await registerHarnessConversation().collection.deleteMany({});
  });

  it("reopens a chat whose only delete token is older than any delete takes", async () => {
    const conversationId = await closedConversation({
      tokens: [timedToken(30)],
      updatedMinutesAgo: 30,
    });
    expect(await reopen(conversationId)).toEqual({closed: false, deletesInFlight: []});
  });

  it("keeps a chat closed while a recent delete holds its token", async () => {
    const fresh = timedToken(1);
    const conversationId = await closedConversation({
      tokens: [timedToken(30), fresh],
      updatedMinutesAgo: 1,
    });
    expect(await reopen(conversationId)).toEqual({closed: true, deletesInFlight: [fresh]});
  });

  it("keeps a token minted before tokens carried a time while the chat was closed recently", async () => {
    const untimed = crypto.randomUUID();
    const conversationId = await closedConversation({tokens: [untimed], updatedMinutesAgo: 1});
    expect(await reopen(conversationId)).toEqual({closed: true, deletesInFlight: [untimed]});
  });

  it("releases a token with no time once the chat's close is older than any delete takes", async () => {
    const conversationId = await closedConversation({
      tokens: [crypto.randomUUID()],
      updatedMinutesAgo: 30,
    });
    expect(await reopen(conversationId)).toEqual({closed: false, deletesInFlight: []});
  });
});
