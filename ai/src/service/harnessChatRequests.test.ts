import {afterAll, beforeEach, describe, expect, it, spyOn} from "bun:test";
import {DateTime, Duration} from "luxon";
import mongoose from "mongoose";

import {registerHarnessConversation} from "../harness/models/harnessConversation";
import {registerHarnessMessage} from "../harness/models/harnessMessage";
import {registerHarnessTask} from "../harness/models/harnessTask";
import {turnRequestId} from "../harness/turnRequests";
import {GptHistory} from "../models/gptHistory";
import {GptRequestClaim} from "../models/gptRequestClaim";
import {claimChatRequest, claimLegacyRequest, isRequestRecorded} from "./harnessChatRequests";

const open = (): boolean => false;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Closed after `checks` looks, so a waiting request gives up instead of hanging the test. */
const closedAfter = (checks: number): (() => boolean) => {
  let seen = 0;
  return () => {
    seen += 1;
    return seen > checks;
  };
};

describe("isRequestRecorded", () => {
  beforeEach(async () => {
    await Promise.all([
      registerHarnessConversation().collection.deleteMany({}),
      registerHarnessMessage().collection.deleteMany({}),
      registerHarnessTask().collection.deleteMany({}),
    ]);
  });

  it("finds a request the conversation queued, and none it never recorded", async () => {
    const conversationId = new mongoose.Types.ObjectId();
    await registerHarnessConversation().collection.insertOne({
      _id: conversationId,
      queued: [{content: "hi", requestId: "queued-one", whenBusy: "queue"}],
    });

    expect(await isRequestRecorded({conversationId, requestId: "queued-one"})).toBe(true);
    expect(await isRequestRecorded({conversationId, requestId: "never-sent"})).toBe(false);
  });

  it("finds a request whose queued entry starts its turn between the reads (D84)", async () => {
    const conversationId = new mongoose.Types.ObjectId();
    const requestId = "moving-one";
    await registerHarnessConversation().collection.insertOne({
      _id: conversationId,
      queued: [{content: "hi", requestId, whenBusy: "queue"}],
    });
    const tasks = registerHarnessTask();
    const conversations = registerHarnessConversation();
    // The commit that starts a queued turn: its entry leaves the queue as its task is created.
    const startQueuedTurn = async (): Promise<void> => {
      await conversations.collection.updateOne({_id: conversationId}, {
        $pull: {queued: {requestId}},
      } as never);
      await tasks.collection.insertOne({
        deleted: false,
        name: "terreno.agent.turn",
        requestId: turnRequestId(String(conversationId), requestId),
        status: "running",
      });
    };
    // The turn is read before that commit whenever its read started first; the queue after it.
    const realFindTask = tasks.findOneOrNone.bind(tasks);
    let taskRead: Promise<unknown> | undefined;
    const taskSpy = spyOn(tasks, "findOneOrNone").mockImplementation(((
      ...args: Parameters<typeof tasks.findOneOrNone>
    ) => {
      taskRead = realFindTask(...args);
      return taskRead;
    }) as never);
    const realFindById = conversations.findById.bind(conversations);
    const queueSpy = spyOn(conversations, "findById").mockImplementation(((id: unknown) => ({
      select: (fields: Record<string, number>) => ({
        lean: async () => {
          await taskRead;
          await startQueuedTurn();
          return realFindById(id).select(fields).lean();
        },
      }),
    })) as never);
    try {
      expect(await isRequestRecorded({conversationId, requestId})).toBe(true);
    } finally {
      taskSpy.mockRestore();
      queueSpy.mockRestore();
    }
  });

  it("counts a request as recorded when its state cannot be read, so it is never called refused", async () => {
    const spy = spyOn(registerHarnessMessage(), "findOneOrNone").mockImplementationOnce(() =>
      Promise.reject(new Error("primary stepped down"))
    );
    try {
      expect(
        await isRequestRecorded({conversationId: new mongoose.Types.ObjectId(), requestId: "r1"})
      ).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});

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

  it("hands a request with a malformed history id handles that write and free nothing", async () => {
    await GptRequestClaim.create({
      claimedAt: DateTime.now().toJSDate(),
      expiresAt: DateTime.now().plus({days: 1}).toJSDate(),
      holder: "someone-else",
      key: "unrelated",
    });
    const claim = await claimChatRequest({
      historyId: "not-an-object-id",
      isClosed: open,
      requestId: "r1",
      userId,
    });

    expect(claim.kind).toBe("first");
    if (claim.kind === "first") {
      claim.stop();
      await claim.release();
    }
    // Another request's claim is untouched, and no claim was taken for this one.
    expect(await GptRequestClaim.find({}).distinct("key")).toEqual(["unrelated"]);
  });

  it("rethrows a claim write failure that is not a duplicate key", async () => {
    const historyId = new mongoose.Types.ObjectId().toHexString();
    const spy = spyOn(GptRequestClaim, "create").mockImplementation((async () => {
      throw new Error("disk full");
    }) as never);
    try {
      await expect(
        claimChatRequest({historyId, isClosed: open, requestId: "r1", userId})
      ).rejects.toThrow("disk full");
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
    expect(await GptRequestClaim.countDocuments({})).toBe(0);
  });

  it("keeps beating after a failed heartbeat, so the holder keeps its claim", async () => {
    const historyId = new mongoose.Types.ObjectId().toHexString();
    const staleAfter = Duration.fromMillis(300);
    let failedBeats = 0;
    const spy = spyOn(GptRequestClaim, "updateOne").mockImplementation((() => {
      failedBeats += 1;
      return Promise.reject(new Error("primary stepped down"));
    }) as never);
    const holder = await claimChatRequest({
      historyId,
      isClosed: open,
      requestId: "r1",
      staleAfter,
      userId,
    });
    expect(holder.kind).toBe("first");
    try {
      // Every beat in this window fails (each third of the stale window is 100ms).
      await sleep(250);
      expect(failedBeats).toBeGreaterThanOrEqual(1);
    } finally {
      spy.mockRestore();
    }
    const beforeRecovery = (await GptRequestClaim.find({}).lean())[0]?.claimedAt;
    // The next beats succeed and move the claim's time forward.
    await sleep(250);
    const afterRecovery = (await GptRequestClaim.find({}).lean())[0]?.claimedAt;
    expect(beforeRecovery).toBeDefined();
    expect(afterRecovery?.getTime()).toBeGreaterThan(beforeRecovery?.getTime() ?? 0);

    const retry = await claimChatRequest({
      historyId,
      isClosed: closedAfter(3),
      requestId: "r1",
      staleAfter,
      userId,
    });
    expect(retry.kind).toBe("closed");
    if (holder.kind === "first") {
      await holder.release();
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

  it("keeps a live holder's claim from going stale while its first part runs", async () => {
    const historyId = new mongoose.Types.ObjectId().toHexString();
    const staleAfter = Duration.fromMillis(300);
    const holder = await claimChatRequest({
      historyId,
      isClosed: open,
      requestId: "r1",
      staleAfter,
      userId,
    });
    expect(holder.kind).toBe("first");
    // Well past the stale window: only the holder's heartbeat keeps the claim.
    await sleep(900);

    const retry = await claimChatRequest({
      historyId,
      isClosed: closedAfter(3),
      requestId: "r1",
      staleAfter,
      userId,
    });

    expect(retry.kind).toBe("closed");
    if (holder.kind === "first") {
      await holder.release();
    }
    expect(await GptRequestClaim.countDocuments({})).toBe(0);
  });

  it("lets a retry take over once the holder stops keeping its claim alive", async () => {
    const historyId = new mongoose.Types.ObjectId().toHexString();
    // A long window, so no heartbeat is due (or in flight) when the holder stops under suite
    // load; the stopped holder's claim is aged past it on purpose instead of waited out.
    const staleAfter = Duration.fromObject({minutes: 1});
    const holder = await claimChatRequest({
      historyId,
      isClosed: open,
      requestId: "r1",
      staleAfter,
      userId,
    });
    if (holder.kind === "first") {
      holder.stop();
    }
    await GptRequestClaim.updateMany(
      {},
      {$set: {claimedAt: DateTime.now().minus({hours: 1}).toJSDate()}}
    );

    const retry = await claimChatRequest({
      historyId,
      // A regression gives up as `closed` instead of waiting out the suite's timeout.
      isClosed: closedAfter(3),
      requestId: "r1",
      staleAfter,
      userId,
    });

    expect(retry.kind).toBe("first");
    if (retry.kind === "first") {
      // The first holder's release frees only its own claim, never the one taken over.
      if (holder.kind === "first") {
        await holder.release();
      }
      expect(await GptRequestClaim.countDocuments({})).toBe(1);
      await retry.release();
    }
  });

  it("joins a turn a holder started and released between the retry's read and its claim", async () => {
    const conversationId = new mongoose.Types.ObjectId();
    const history = await GptHistory.create({conversationId, prompts: [], userId});
    await registerHarnessConversation().collection.insertOne({
      _id: conversationId,
      historyId: history._id,
      userId,
    });
    const turnTaskId = new mongoose.Types.ObjectId();
    const TaskModel = registerHarnessTask();
    const original = TaskModel.findOneOrNone.bind(TaskModel);
    let isFirst = true;
    const spy = spyOn(TaskModel, "findOneOrNone").mockImplementation((async (
      ...args: Parameters<typeof original>
    ) => {
      const found = await original(...args);
      if (isFirst) {
        isFirst = false;
        // The holder's turn starts right after this read misses it.
        await TaskModel.collection.insertOne({
          _id: turnTaskId,
          deleted: false,
          requestId: turnRequestId(String(conversationId), "r1"),
        });
      }
      return found;
    }) as never);
    try {
      const claim = await claimChatRequest({
        historyId: String(history._id),
        isClosed: open,
        requestId: "r1",
        userId,
      });
      expect(claim).toMatchObject({kind: "join", turnTaskId: String(turnTaskId)});
    } finally {
      spy.mockRestore();
    }
    expect(await GptRequestClaim.countDocuments({})).toBe(0);
  });

  it("frees the claim it just took when the read that follows fails, so the same request id can retry", async () => {
    const historyId = new mongoose.Types.ObjectId().toHexString();
    const original = GptHistory.findById.bind(GptHistory);
    let reads = 0;
    const spy = spyOn(GptHistory, "findById").mockImplementation(((
      ...args: Parameters<typeof original>
    ) => {
      reads += 1;
      if (reads === 2) {
        return {
          select: () => ({
            lean: async () => {
              throw new Error("read failed");
            },
          }),
        };
      }
      return original(...args);
    }) as never);
    try {
      await expect(
        claimChatRequest({historyId, isClosed: open, requestId: "r9", userId})
      ).rejects.toThrow("read failed");
      expect(await GptRequestClaim.countDocuments({})).toBe(0);
      const retry = await claimChatRequest({historyId, isClosed: open, requestId: "r9", userId});
      expect(retry.kind).toBe("first");
      if (retry.kind === "first") {
        await retry.release();
      }
    } finally {
      spy.mockRestore();
    }
  });

  it("acknowledges a queued request once, then joins the turn it starts", async () => {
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
    }, 200);
    let acknowledged = 0;

    const claim = await claimChatRequest({
      historyId: String(history._id),
      isClosed: open,
      onQueued: () => {
        acknowledged += 1;
      },
      requestId: "later",
      userId,
    });

    expect(acknowledged).toBe(1);
    expect(claim).toMatchObject({kind: "join", turnTaskId: String(turnTaskId)});
  });
});

describe("claimLegacyRequest", () => {
  const userId = new mongoose.Types.ObjectId();

  // Later files in a shared test database count histories from a clean slate.
  afterAll(async () => {
    await Promise.all([GptRequestClaim.deleteMany({}), GptHistory.collection.deleteMany({})]);
  });

  beforeEach(async () => {
    await Promise.all([GptRequestClaim.deleteMany({}), GptHistory.collection.deleteMany({})]);
  });

  it("leaves a request without a request id or a valid history id unclaimed", async () => {
    const history = await GptHistory.create({prompts: [], userId});
    const historyId = String(history._id);

    expect(
      await claimLegacyRequest({historyId, isClosed: open, requestId: undefined, userId})
    ).toEqual({kind: "unclaimed"});
    expect(
      await claimLegacyRequest({historyId: "nope", isClosed: open, requestId: "r1", userId})
    ).toEqual({kind: "unclaimed"});
    expect(await GptRequestClaim.countDocuments({})).toBe(0);
  });

  it("streams the reply a holder saved and released between the retry's read and its claim", async () => {
    const history = await GptHistory.create({prompts: [], userId});
    const historyId = String(history._id);
    const holder = await claimLegacyRequest({historyId, isClosed: open, requestId: "r1", userId});
    expect(holder.kind).toBe("first");
    const original = GptHistory.findOneOrNone.bind(GptHistory);
    let isFirst = true;
    const spy = spyOn(GptHistory, "findOneOrNone").mockImplementation((async (
      ...args: Parameters<typeof original>
    ) => {
      const found = await original(...args);
      if (isFirst) {
        isFirst = false;
        // The holder saves its reply and releases right after this read misses it.
        await GptHistory.collection.updateOne({_id: history._id}, {
          $push: {prompts: {status: "complete", streamId: "r1", text: "Hi", type: "assistant"}},
        } as never);
        if (holder.kind === "first") {
          await holder.release();
        }
      }
      return found;
    }) as never);
    try {
      const retry = await claimLegacyRequest({historyId, isClosed: open, requestId: "r1", userId});
      expect(retry.kind).toBe("reply");
    } finally {
      spy.mockRestore();
    }
    expect(await GptRequestClaim.countDocuments({})).toBe(0);
  });

  it("frees the claim it just took when the read that follows fails, so the same request id can retry", async () => {
    const history = await GptHistory.create({prompts: [], userId});
    const historyId = String(history._id);
    const original = GptHistory.findOneOrNone.bind(GptHistory);
    let reads = 0;
    const spy = spyOn(GptHistory, "findOneOrNone").mockImplementation((async (
      ...args: Parameters<typeof original>
    ) => {
      reads += 1;
      if (reads === 2) {
        throw new Error("read failed");
      }
      return original(...args);
    }) as never);
    try {
      await expect(
        claimLegacyRequest({historyId, isClosed: open, requestId: "r9", userId})
      ).rejects.toThrow("read failed");
      expect(await GptRequestClaim.countDocuments({})).toBe(0);
      const retry = await claimLegacyRequest({historyId, isClosed: open, requestId: "r9", userId});
      expect(retry.kind).toBe("first");
      if (retry.kind === "first") {
        await retry.release();
      }
    } finally {
      spy.mockRestore();
    }
  });

  it("surfaces the read's failure, not the release's, when freeing the claim also fails", async () => {
    const history = await GptHistory.create({prompts: [], userId});
    const historyId = String(history._id);
    const original = GptHistory.findOneOrNone.bind(GptHistory);
    let reads = 0;
    const readSpy = spyOn(GptHistory, "findOneOrNone").mockImplementation((async (
      ...args: Parameters<typeof original>
    ) => {
      reads += 1;
      if (reads === 2) {
        throw new Error("read failed");
      }
      return original(...args);
    }) as never);
    const deleteSpy = spyOn(GptRequestClaim, "deleteOne").mockImplementation((() =>
      Promise.reject(new Error("delete failed"))) as never);
    try {
      await expect(
        claimLegacyRequest({historyId, isClosed: open, requestId: "r7", userId})
      ).rejects.toThrow("read failed");
      expect(deleteSpy).toHaveBeenCalledTimes(1);
    } finally {
      readSpy.mockRestore();
      deleteSpy.mockRestore();
    }
    // The claim could not be freed, so it stays until it goes stale.
    expect(await GptRequestClaim.countDocuments({})).toBe(1);
  });

  it("keeps a live holder's claim while its first part outlasts the stale window", async () => {
    const history = await GptHistory.create({prompts: [], userId});
    const historyId = String(history._id);
    const staleAfter = Duration.fromMillis(300);
    const holder = await claimLegacyRequest({
      historyId,
      isClosed: open,
      requestId: "r1",
      staleAfter,
      userId,
    });
    await sleep(900);

    const retry = await claimLegacyRequest({
      historyId,
      isClosed: closedAfter(3),
      requestId: "r1",
      staleAfter,
      userId,
    });

    expect(retry.kind).toBe("closed");
    if (holder.kind === "first") {
      await holder.release();
    }
  });
});
