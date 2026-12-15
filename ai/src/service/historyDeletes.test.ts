import {beforeEach, describe, expect, it, spyOn} from "bun:test";
import {DateTime} from "luxon";
import mongoose from "mongoose";

import {keepAttachmentInPieces} from "../harness/attachmentPieces";
import {registerHarnessAttachmentPiece} from "../harness/models/harnessAttachmentPiece";
import {registerHarnessConversation} from "../harness/models/harnessConversation";
import {registerHarnessOwner} from "../harness/models/harnessOwner";
import {registerHarnessTask} from "../harness/models/harnessTask";
import {GptHistory} from "../models/gptHistory";
import {
  closeForDelete,
  finishAbandonedChatDeletes,
  reopenAfterAbandonedDeletes,
} from "./historyDeletes";

interface Token {
  at?: Date;
  id: string;
}

/** A delete token stamped `minutesAgo` minutes ago. */
const tokenOf = (minutesAgo: number): Token => ({
  at: DateTime.now().minus({minutes: minutesAgo}).toJSDate(),
  id: crypto.randomUUID(),
});

/** A closed conversation holding `tokens`, linked to `historyId` when given. */
const closedConversation = async ({
  historyId,
  tokens,
}: {
  historyId?: mongoose.Types.ObjectId;
  tokens: Token[];
}): Promise<mongoose.Types.ObjectId> => {
  const _id = new mongoose.Types.ObjectId();
  await registerHarnessConversation().collection.insertOne({
    _id,
    closed: true,
    deleted: false,
    deletesInFlight: tokens,
    ...(historyId ? {historyId} : {}),
    queued: [{content: "queued", requestId: "r1"}],
    updated: new Date(),
  });
  return _id;
};

const stateOf = async (
  conversationId: mongoose.Types.ObjectId
): Promise<{closed?: boolean; deleted?: boolean; deletesInFlight?: Token[]}> => {
  const stored = await registerHarnessConversation().collection.findOne({_id: conversationId});
  return {
    closed: stored?.closed,
    deleted: stored?.deleted,
    deletesInFlight: stored?.deletesInFlight,
  };
};

const reopen = async (conversationId: mongoose.Types.ObjectId): Promise<unknown> => {
  await reopenAfterAbandonedDeletes({conversationId, historyId: new mongoose.Types.ObjectId()});
  const {closed, deletesInFlight} = await stateOf(conversationId);
  return {closed, deletesInFlight};
};

describe("reopenAfterAbandonedDeletes", () => {
  beforeEach(async () => {
    await registerHarnessConversation().collection.deleteMany({});
  });

  it("reopens a chat whose only delete token is older than any delete takes", async () => {
    const conversationId = await closedConversation({tokens: [tokenOf(30)]});
    expect(await reopen(conversationId)).toEqual({closed: false, deletesInFlight: []});
  });

  it("keeps a chat closed while a recent delete holds its token", async () => {
    const fresh = tokenOf(1);
    const conversationId = await closedConversation({tokens: [tokenOf(30), fresh]});
    expect(await reopen(conversationId)).toEqual({closed: true, deletesInFlight: [fresh]});
  });

  it("releases a token with no time, so a malformed token never holds a chat closed", async () => {
    const conversationId = await closedConversation({tokens: [{id: crypto.randomUUID()}]});
    expect(await reopen(conversationId)).toEqual({closed: false, deletesInFlight: []});
  });
});

describe("reopenAfterAbandonedDeletes with tokens from earlier builds", () => {
  beforeEach(async () => {
    await registerHarnessConversation().collection.deleteMany({});
  });

  it("releases a bare string token and an id-less one, so the chat does not stay closed", async () => {
    const conversationId = await closedConversation({
      tokens: ["legacy-token", {at: DateTime.now().minus({hours: 1}).toJSDate()}] as never,
    });
    expect(await reopen(conversationId)).toEqual({closed: false, deletesInFlight: []});
  });

  it("drops malformed tokens but keeps the chat closed while a recent delete holds its token", async () => {
    const fresh = tokenOf(1);
    const conversationId = await closedConversation({
      tokens: ["legacy-token", fresh] as never,
    });
    expect(await reopen(conversationId)).toEqual({closed: true, deletesInFlight: [fresh]});
  });
});

describe("closeForDelete", () => {
  beforeEach(async () => {
    await registerHarnessConversation().collection.deleteMany({});
  });

  it("stamps the delete with the database's time, so an instance's clock cannot age it", async () => {
    const conversationId = await closedConversation({tokens: []});
    await registerHarnessConversation().collection.updateOne(
      {_id: conversationId},
      {$set: {closed: false}}
    );
    const before = DateTime.now().minus({seconds: 5});

    await closeForDelete({conversationId, deleteToken: "d1"});

    const {closed, deletesInFlight} = await stateOf(conversationId);
    expect(closed).toBe(true);
    expect(deletesInFlight?.map((token) => token.id)).toEqual(["d1"]);
    const stamped = DateTime.fromJSDate(deletesInFlight?.[0]?.at as Date);
    expect(stamped >= before && stamped <= DateTime.now().plus({seconds: 5})).toBe(true);
    // Fresh by the database's clock: a send does not reopen the chat while the delete runs.
    expect(await reopen(conversationId)).toEqual({closed: true, deletesInFlight});
  });
});

describe("finishAbandonedChatDeletes", () => {
  beforeEach(async () => {
    await registerHarnessConversation().collection.deleteMany({});
    await registerHarnessAttachmentPiece().deleteMany({});
    await GptHistory.collection.deleteMany({});
  });

  const historyWith = async (deleted: boolean): Promise<mongoose.Types.ObjectId> => {
    const _id = new mongoose.Types.ObjectId();
    await GptHistory.collection.insertOne({
      _id,
      deleted,
      prompts: [],
      userId: new mongoose.Types.ObjectId(),
    });
    return _id;
  };

  it("finishes a delete whose process exited after the soft delete and before its cleanup", async () => {
    const historyId = await historyWith(true);
    const conversationId = await closedConversation({historyId, tokens: [tokenOf(30)]});
    await keepAttachmentInPieces({bytes: new Uint8Array([1, 2, 3]), conversationId});

    expect(await finishAbandonedChatDeletes({chat: undefined, force: true})).toBe(1);

    const state = await stateOf(conversationId);
    expect(state.closed).toBe(true);
    expect(state.deleted).toBe(true);
    expect(state.deletesInFlight).toEqual([]);
    const stored = await registerHarnessConversation().collection.findOne({_id: conversationId});
    expect(stored?.queued).toEqual([]);
    expect(await registerHarnessAttachmentPiece().countDocuments({conversationId})).toBe(0);
  });

  it("keeps a delete whose file bytes could not be dropped for the next sweep to finish", async () => {
    const historyId = await historyWith(true);
    const conversationId = await closedConversation({historyId, tokens: [tokenOf(30)]});
    await keepAttachmentInPieces({bytes: new Uint8Array([1, 2, 3]), conversationId});
    // The process stops (or storage fails) between the chat's tombstone and its bytes.
    const pieces = registerHarnessAttachmentPiece();
    const failing = spyOn(pieces, "deleteMany").mockImplementationOnce((() => {
      throw new Error("storage unavailable");
    }) as never);
    try {
      expect(await finishAbandonedChatDeletes({chat: undefined, force: true})).toBe(0);
    } finally {
      failing.mockRestore();
    }
    // Nothing marks the delete done before its bytes are gone, so the next sweep still finds it.
    expect((await stateOf(conversationId)).deleted).toBe(false);

    expect(await finishAbandonedChatDeletes({chat: undefined, force: true})).toBe(1);

    expect((await stateOf(conversationId)).deleted).toBe(true);
    expect(await registerHarnessAttachmentPiece().countDocuments({conversationId})).toBe(0);
  });

  it("drops a deleted chat's pieces through an index on their conversation, not a scan", () => {
    const keys = registerHarnessAttachmentPiece()
      .schema.indexes()
      .map(([fields]) => Object.keys(fields)[0]);
    expect(keys).toContain("conversationId");
  });

  it("reopens a live history's chat whose delete was abandoned before the soft delete", async () => {
    const historyId = await historyWith(false);
    const conversationId = await closedConversation({historyId, tokens: [tokenOf(30)]});

    expect(await finishAbandonedChatDeletes({chat: undefined, force: true})).toBe(0);

    expect(await stateOf(conversationId)).toEqual({
      closed: false,
      deleted: false,
      deletesInFlight: [],
    });
  });

  it("leaves a delete still in flight, and waits its interval unless forced", async () => {
    const chat = {};
    const historyId = await historyWith(true);
    const fresh = tokenOf(1);
    const conversationId = await closedConversation({historyId, tokens: [fresh]});

    expect(await finishAbandonedChatDeletes({chat})).toBe(0);
    expect(await stateOf(conversationId)).toEqual({
      closed: true,
      deleted: false,
      deletesInFlight: [fresh],
    });
    await registerHarnessConversation().collection.updateOne(
      {_id: conversationId},
      {$set: {deletesInFlight: [tokenOf(30)]}}
    );
    expect(await finishAbandonedChatDeletes({chat})).toBe(0);
    expect((await stateOf(conversationId)).deleted).toBe(false);
    expect(await finishAbandonedChatDeletes({chat, force: true})).toBe(1);
  });

  describe("on an instance without a harness (a full rollback)", () => {
    beforeEach(async () => {
      await registerHarnessTask().collection.deleteMany({});
      await registerHarnessOwner().collection.deleteMany({});
    });

    /** A task the conversation owns, as a harness runner left it. */
    const taskOf = async ({
      conversationId,
      leaseMinutes,
      ownerKind = "conversation",
      status,
    }: {
      conversationId: mongoose.Types.ObjectId;
      /** `task` for a child: `conversationId` is then its parent task's id. */
      ownerKind?: "conversation" | "task";
      /** Minutes until the lease lapses (negative: lapsed); no lease when left out. */
      leaseMinutes?: number;
      status: string;
    }): Promise<mongoose.Types.ObjectId> => {
      const _id = new mongoose.Types.ObjectId();
      await registerHarnessTask().collection.insertOne({
        _id,
        ownership: {id: conversationId, kind: ownerKind},
        status,
        ...(leaseMinutes === undefined
          ? {}
          : {
              lease: {
                expiresAt: DateTime.now().plus({minutes: leaseMinutes}).toJSDate(),
                owner: "harness-1",
                token: "t",
              },
            }),
      });
      return _id;
    };

    const abortRequestedOf = async (taskId: mongoose.Types.ObjectId): Promise<unknown> =>
      (await registerHarnessTask().collection.findOne({_id: taskId}))?.abortRequested?.at;

    for (const {label, leaseMinutes, status} of [
      {label: "pending", status: "pending"},
      {label: "waiting on an event", status: "waiting"},
      {label: "interrupted", status: "interrupted"},
      {label: "running under a lapsed lease", leaseMinutes: -5, status: "running"},
    ]) {
      it(`finishes a delete whose chat has a task ${label}, which no runner advances, and fences it`, async () => {
        const historyId = await historyWith(true);
        const conversationId = await closedConversation({historyId, tokens: [tokenOf(30)]});
        await keepAttachmentInPieces({bytes: new Uint8Array([1, 2, 3]), conversationId});
        const taskId = await taskOf({conversationId, leaseMinutes, status});

        expect(await finishAbandonedChatDeletes({chat: undefined, force: true})).toBe(1);

        expect((await stateOf(conversationId)).deleted).toBe(true);
        expect(await registerHarnessAttachmentPiece().countDocuments({conversationId})).toBe(0);
        // A harness runner that comes back never claims a task of the deleted chat.
        expect(await abortRequestedOf(taskId)).toBeInstanceOf(Date);
      });
    }

    it("leaves a delete whose chat a runner still holds a live lease on, and moves it to the back", async () => {
      const historyId = await historyWith(true);
      const stale = tokenOf(30);
      const conversationId = await closedConversation({historyId, tokens: [stale]});
      const taskId = await taskOf({conversationId, leaseMinutes: 5, status: "running"});

      expect(await finishAbandonedChatDeletes({chat: undefined, force: true})).toBe(0);

      const state = await stateOf(conversationId);
      expect(state.deleted).toBe(false);
      expect(state.closed).toBe(true);
      // Its token is kept, renewed, so the next sweeps take other deletes first.
      expect(state.deletesInFlight?.map((token) => token.id)).toEqual([stale.id]);
      expect(state.deletesInFlight?.[0]?.at?.getTime()).toBeGreaterThan(stale.at?.getTime() ?? 0);
      // The run in flight is not fenced: the instance holding it finishes or stops it.
      expect(await abortRequestedOf(taskId)).toBeUndefined();
    });

    it("fences every task under the chat's turn, so no runner that comes back claims a child", async () => {
      const historyId = await historyWith(true);
      const conversationId = await closedConversation({historyId, tokens: [tokenOf(30)]});
      const parent = await taskOf({conversationId, status: "waiting"});
      const child = await taskOf({conversationId: parent, ownerKind: "task", status: "pending"});
      const grandchild = await taskOf({
        conversationId: child,
        ownerKind: "task",
        status: "pending",
      });

      expect(await finishAbandonedChatDeletes({chat: undefined, force: true})).toBe(1);

      for (const taskId of [parent, child, grandchild]) {
        expect(await abortRequestedOf(taskId)).toBeInstanceOf(Date);
      }
    });

    it("leaves a waiting turn's delete to the harness while a runner is in the fleet", async () => {
      // A harness instance holds the owner lease: its sweep stops the whole tree properly.
      await registerHarnessOwner().collection.insertOne({
        expiresAt: DateTime.now().plus({seconds: 30}).toJSDate(),
        key: "default",
        owner: "harness-1",
      });
      const historyId = await historyWith(true);
      const stale = tokenOf(30);
      const conversationId = await closedConversation({historyId, tokens: [stale]});
      const taskId = await taskOf({conversationId, status: "waiting"});

      expect(await finishAbandonedChatDeletes({chat: undefined, force: true})).toBe(0);

      const state = await stateOf(conversationId);
      expect(state.deleted).toBe(false);
      expect(state.deletesInFlight?.[0]?.at?.getTime()).toBeGreaterThan(stale.at?.getTime() ?? 0);
      expect(await abortRequestedOf(taskId)).toBeUndefined();
    });

    it("never lets deletes it cannot finish starve the ones it can", async () => {
      for (let i = 0; i < 25; i++) {
        const conversationId = await closedConversation({
          historyId: await historyWith(true),
          tokens: [tokenOf(60 + i)],
        });
        await taskOf({conversationId, leaseMinutes: 5, status: "running"});
      }
      const finishable = await closedConversation({
        historyId: await historyWith(true),
        tokens: [tokenOf(30)],
      });

      expect(await finishAbandonedChatDeletes({chat: undefined, force: true})).toBe(1);

      expect((await stateOf(finishable)).deleted).toBe(true);
    });
  });
});
