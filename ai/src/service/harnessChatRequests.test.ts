import {beforeEach, describe, expect, it} from "bun:test";
import {Duration} from "luxon";
import mongoose from "mongoose";

import {registerHarnessConversation} from "../harness/models/harnessConversation";
import {registerHarnessMessage} from "../harness/models/harnessMessage";
import {registerHarnessTask} from "../harness/models/harnessTask";
import {turnRequestId} from "../harness/turnRequests";
import {GptHistory} from "../models/gptHistory";
import {GptRequestClaim} from "../models/gptRequestClaim";
import {claimChatRequest} from "./harnessChatRequests";

const open = (): boolean => false;

describe("claimChatRequest", () => {
  const userId = new mongoose.Types.ObjectId();

  beforeEach(async () => {
    await Promise.all([
      GptRequestClaim.deleteMany({}),
      GptHistory.collection.deleteMany({}),
      registerHarnessConversation().collection.deleteMany({}),
      registerHarnessMessage().collection.deleteMany({}),
      registerHarnessTask().collection.deleteMany({}),
    ]);
  });

  it("claims nothing for a request without a history id", async () => {
    const claim = await claimChatRequest({
      historyId: undefined,
      isClosed: open,
      requestId: "r1",
      userId,
    });

    expect(claim.kind).toBe("first");
    if (claim.kind === "first") {
      await claim.release();
    }
    expect(await GptRequestClaim.countDocuments({})).toBe(0);
  });

  it("gives the first copy the claim and a released claim to the next copy", async () => {
    const historyId = new mongoose.Types.ObjectId().toHexString();
    const first = await claimChatRequest({historyId, isClosed: open, requestId: "r1", userId});
    expect(first.kind).toBe("first");

    let checks = 0;
    const waiting = claimChatRequest({
      historyId,
      isClosed: () => {
        checks += 1;
        return false;
      },
      requestId: "r1",
      userId,
    });
    while (checks < 2) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    if (first.kind === "first") {
      await first.release();
    }

    expect((await waiting).kind).toBe("first");
    expect(await GptRequestClaim.countDocuments({})).toBe(1);
  });

  it("gives one claim to two spellings of the same history id", async () => {
    const historyId = new mongoose.Types.ObjectId().toHexString().replace(/[0-9]/, "a");
    const first = await claimChatRequest({
      historyId: historyId.toUpperCase(),
      isClosed: open,
      requestId: "r1",
      userId,
    });
    let checks = 0;

    const second = await claimChatRequest({
      historyId,
      isClosed: () => {
        checks += 1;
        return checks > 2;
      },
      requestId: "r1",
      userId,
    });

    expect(first.kind).toBe("first");
    expect(second.kind).toBe("closed");
    expect(await GptRequestClaim.countDocuments({})).toBe(1);
  });

  it("stops waiting when the client leaves", async () => {
    const historyId = new mongoose.Types.ObjectId().toHexString();
    await claimChatRequest({historyId, isClosed: open, requestId: "r1", userId});
    let checks = 0;

    const claim = await claimChatRequest({
      historyId,
      isClosed: () => {
        checks += 1;
        return checks > 2;
      },
      requestId: "r1",
      userId,
    });

    expect(claim.kind).toBe("closed");
  });

  it("takes over a claim that went stale before any turn started", async () => {
    const historyId = new mongoose.Types.ObjectId().toHexString();
    await claimChatRequest({historyId, isClosed: open, requestId: "r1", userId});

    const claim = await claimChatRequest({
      historyId,
      isClosed: open,
      requestId: "r1",
      staleAfter: Duration.fromMillis(0),
      userId,
    });

    expect(claim.kind).toBe("first");
  });

  it("joins the turn the request started, and the turn a queued copy of it started", async () => {
    const conversationId = new mongoose.Types.ObjectId();
    const history = await GptHistory.create({conversationId, prompts: [], userId});
    const historyId = String(history._id);
    await registerHarnessConversation().collection.insertOne({
      _id: conversationId,
      historyId: history._id,
      userId,
    });
    const taskId = new mongoose.Types.ObjectId();
    await registerHarnessTask().collection.insertOne({
      _id: taskId,
      deleted: false,
      requestId: turnRequestId(String(conversationId), "started"),
    });
    const queuedTurn = new mongoose.Types.ObjectId();
    await registerHarnessMessage().collection.insertOne({
      conversationId,
      requestId: "queued",
      turnTaskId: queuedTurn,
    });

    const started = await claimChatRequest({
      historyId,
      isClosed: open,
      requestId: "started",
      userId,
    });
    const queued = await claimChatRequest({historyId, isClosed: open, requestId: "queued", userId});

    expect(started).toMatchObject({kind: "join", turnTaskId: String(taskId)});
    expect(queued).toMatchObject({kind: "join", turnTaskId: String(queuedTurn)});
    expect(await GptRequestClaim.countDocuments({})).toBe(0);
  });

  it("refuses a retry on a history linked to another user's conversation", async () => {
    const conversationId = new mongoose.Types.ObjectId();
    const history = await GptHistory.create({conversationId, prompts: [], userId});
    await registerHarnessConversation().collection.insertOne({
      _id: conversationId,
      historyId: history._id,
      userId: new mongoose.Types.ObjectId(),
    });
    await registerHarnessTask().collection.insertOne({
      _id: new mongoose.Types.ObjectId(),
      deleted: false,
      requestId: turnRequestId(String(conversationId), "started"),
    });

    await expect(
      claimChatRequest({
        historyId: String(history._id),
        isClosed: open,
        requestId: "started",
        userId,
      })
    ).rejects.toMatchObject({status: 404});
  });

  it("waits while the request it repeats is queued, then joins the turn it starts", async () => {
    const conversationId = new mongoose.Types.ObjectId();
    const history = await GptHistory.create({conversationId, prompts: [], userId});
    await registerHarnessConversation().collection.insertOne({
      _id: conversationId,
      queued: [{requestId: "later"}],
    });
    const turnTaskId = new mongoose.Types.ObjectId();
    setTimeout(() => {
      void registerHarnessMessage().collection.insertOne({
        conversationId,
        requestId: "later",
        turnTaskId,
      });
    }, 100);

    const claim = await claimChatRequest({
      historyId: String(history._id),
      isClosed: open,
      requestId: "later",
      userId,
    });

    expect(claim).toMatchObject({kind: "join", turnTaskId: String(turnTaskId)});
  });

  it("does not join another user's chat", async () => {
    const conversationId = new mongoose.Types.ObjectId();
    const history = await GptHistory.create({
      conversationId,
      prompts: [],
      userId: new mongoose.Types.ObjectId(),
    });
    await registerHarnessTask().collection.insertOne({
      deleted: false,
      requestId: turnRequestId(String(conversationId), "r1"),
    });

    const claim = await claimChatRequest({
      historyId: String(history._id),
      isClosed: open,
      requestId: "r1",
      userId,
    });

    expect(claim.kind).toBe("first");
  });
});
