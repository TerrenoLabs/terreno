import {beforeEach, describe, expect, it, spyOn} from "bun:test";
import {DateTime} from "luxon";
import mongoose from "mongoose";

import {keepAttachmentInPieces} from "../harness/attachmentPieces";
import type {Harness} from "../harness/harness";
import {registerHarnessAttachmentPiece} from "../harness/models/harnessAttachmentPiece";
import {registerHarnessConversation} from "../harness/models/harnessConversation";
import {registerHarnessOwner} from "../harness/models/harnessOwner";
import {registerHarnessTask} from "../harness/models/harnessTask";
import {GptHistory} from "../models/gptHistory";
import type {GptRouteOptions} from "../types";
import type {HarnessRecoverySweep} from "../types/harness";
import {createConversationCredentials} from "./conversationCredentials";
import {registerChatTurnFinalizer} from "./harnessChat";
import {
  closeForDelete,
  finishAbandonedChatDeletes,
  finishChatDeletesWithoutHarness,
  releaseDeleteTokens,
  renewDeleteToken,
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

  it("clears a sweep backoff left by an earlier delete, but keeps the one a held delete has", async () => {
    const backoff = {deleteSweepFailures: 4, deleteSweepRetryAt: new Date()};
    const reopened = await closedConversation({tokens: []});
    const held = await closedConversation({tokens: [tokenOf(30)]});
    await registerHarnessConversation().collection.updateMany(
      {_id: {$in: [reopened, held]}},
      {$set: backoff}
    );

    await closeForDelete({conversationId: reopened, deleteToken: "d1"});
    await closeForDelete({conversationId: held, deleteToken: "d2"});

    const stored = registerHarnessConversation().collection;
    const fresh = await stored.findOne({_id: reopened});
    expect(fresh?.deleteSweepFailures).toBeUndefined();
    expect(fresh?.deleteSweepRetryAt).toBeUndefined();
    expect(await stored.findOne({_id: held})).toMatchObject(backoff);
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
    // Nothing marks the delete done before its bytes are gone, so a later sweep still finds it.
    expect((await stateOf(conversationId)).deleted).toBe(false);
    // The failure puts off the next attempt by about a minute, by the database's clock.
    const backedOff = await registerHarnessConversation().collection.findOne({_id: conversationId});
    expect(backedOff?.deleteSweepFailures).toBe(1);
    const waitMs = DateTime.fromJSDate(backedOff?.deleteSweepRetryAt).diffNow().toMillis();
    expect(waitMs).toBeGreaterThan(30_000);
    expect(waitMs).toBeLessThanOrEqual(60_000);
    expect(await finishAbandonedChatDeletes({chat: undefined, force: true})).toBe(0);
    // Once its backoff lapses, the next sweep finishes it.
    await registerHarnessConversation().collection.updateOne(
      {_id: conversationId},
      {$set: {deleteSweepRetryAt: DateTime.now().minus({seconds: 1}).toJSDate()}}
    );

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

  /** A task the conversation owns, as a harness runner left it. */
  const taskOf = async ({
    conversationId,
    leaseMinutes,
    ownerKind = "conversation",
    rootTaskId,
    status,
  }: {
    conversationId: mongoose.Types.ObjectId;
    /** `task` for a child: `conversationId` is then its parent task's id. */
    ownerKind?: "conversation" | "task";
    /** Minutes until the lease lapses (negative: lapsed); no lease when left out. */
    leaseMinutes?: number;
    /** The tree's root; a conversation's own task is its own root. */
    rootTaskId?: mongoose.Types.ObjectId;
    status: string;
  }): Promise<mongoose.Types.ObjectId> => {
    const _id = new mongoose.Types.ObjectId();
    await registerHarnessTask().collection.insertOne({
      _id,
      ownership: {id: conversationId, kind: ownerKind},
      rootTaskId: rootTaskId ?? _id,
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

  describe("on an instance without a harness", () => {
    beforeEach(async () => {
      await registerHarnessTask().collection.deleteMany({});
      await registerHarnessOwner().collection.deleteMany({});
    });

    // No owner lease anywhere: a JobsRunner fleet holds none, so this is no sign of a rollback.
    for (const {label, leaseMinutes, status} of [
      {label: "pending (a JobsRunner job will claim it)", status: "pending"},
      {label: "waiting on an event", status: "waiting"},
      {label: "interrupted", status: "interrupted"},
      {label: "running under a lapsed lease", leaseMinutes: -5, status: "running"},
      {label: "running under a live lease", leaseMinutes: 5, status: "running"},
    ]) {
      it(`leaves a delete whose chat has a task ${label} for a harness, never fencing it or touching its token (R24 codex R3, R4)`, async () => {
        const historyId = await historyWith(true);
        const stale = tokenOf(30);
        const conversationId = await closedConversation({historyId, tokens: [stale]});
        await keepAttachmentInPieces({bytes: new Uint8Array([1, 2, 3]), conversationId});
        const taskId = await taskOf({conversationId, leaseMinutes, status});

        expect(await finishAbandonedChatDeletes({chat: undefined, force: true})).toBe(0);

        const state = await stateOf(conversationId);
        expect(state.deleted).toBe(false);
        expect(state.closed).toBe(true);
        // The token keeps its age, so a harness instance's sweep is never pushed back.
        expect(state.deletesInFlight).toEqual([stale]);
        expect(await registerHarnessAttachmentPiece().countDocuments({conversationId})).toBe(1);
        expect(await abortRequestedOf(taskId)).toBeUndefined();
      });
    }

    it("leaves a delete whose finished turn left a child task unfinished (R24 pregate)", async () => {
      const historyId = await historyWith(true);
      const stale = tokenOf(30);
      const conversationId = await closedConversation({historyId, tokens: [stale]});
      const root = await taskOf({conversationId, status: "completed"});
      // A child the turn created and never waited for outlives it.
      const child = await taskOf({
        conversationId: root,
        ownerKind: "task",
        rootTaskId: root,
        status: "pending",
      });

      expect(await finishAbandonedChatDeletes({chat: undefined, force: true})).toBe(0);

      expect(await stateOf(conversationId)).toMatchObject({
        deleted: false,
        deletesInFlight: [stale],
      });
      expect(await abortRequestedOf(child)).toBeUndefined();
    });

    it("finishes a delete once every task of the chat has ended", async () => {
      const historyId = await historyWith(true);
      const conversationId = await closedConversation({historyId, tokens: [tokenOf(30)]});
      await taskOf({conversationId, status: "completed"});
      await taskOf({conversationId, status: "aborted"});

      expect(await finishAbandonedChatDeletes({chat: undefined, force: true})).toBe(1);

      expect((await stateOf(conversationId)).deleted).toBe(true);
    });

    it("never lets deletes it cannot finish starve the ones it can", async () => {
      for (let i = 0; i < 25; i++) {
        const conversationId = await closedConversation({
          historyId: await historyWith(true),
          tokens: [tokenOf(60 + i)],
        });
        await taskOf({conversationId, status: "waiting"});
      }
      const finishable = await closedConversation({
        historyId: await historyWith(true),
        tokens: [tokenOf(30)],
      });

      expect(await finishAbandonedChatDeletes({chat: undefined, force: true})).toBe(1);

      expect((await stateOf(finishable)).deleted).toBe(true);
    });
  });

  describe("order", () => {
    it("finishes the oldest delete first, whatever the age of its chat (R24 claude R1, codex R5)", async () => {
      // Older chats hold fresher abandoned deletes; the newest chat holds the oldest one.
      const fresher: mongoose.Types.ObjectId[] = [];
      for (let i = 0; i < 20; i++) {
        fresher.push(
          await closedConversation({historyId: await historyWith(true), tokens: [tokenOf(15)]})
        );
      }
      const oldest = await closedConversation({
        historyId: await historyWith(true),
        tokens: [tokenOf(120)],
      });

      expect(await finishAbandonedChatDeletes({chat: undefined, force: true})).toBe(20);

      expect((await stateOf(oldest)).deleted).toBe(true);
      const left = await Promise.all(fresher.map(async (id) => (await stateOf(id)).deleted));
      expect(left.filter((deleted) => !deleted)).toHaveLength(1);
    });

    it("reaches an abandoned delete behind more than a scan's worth of deletes still in flight (R24 codex R5)", async () => {
      // Seven minutes old: in flight by the database's clock, so none of them is a candidate.
      for (let i = 0; i < 110; i++) {
        await closedConversation({historyId: await historyWith(true), tokens: [tokenOf(7)]});
      }
      const abandoned = await closedConversation({
        historyId: await historyWith(true),
        tokens: [tokenOf(30)],
      });

      expect(await finishAbandonedChatDeletes({chat: undefined, force: true})).toBe(1);

      expect((await stateOf(abandoned)).deleted).toBe(true);
    });

    it("backs off a delete that keeps failing, so failing deletes never take every slot (R24 pregate N1)", async () => {
      const failing: mongoose.Types.ObjectId[] = [];
      const failingTokens: Token[] = [];
      for (let i = 0; i < 21; i++) {
        const token = tokenOf(120 + i);
        failingTokens.push(token);
        failing.push(
          await closedConversation({historyId: await historyWith(true), tokens: [token]})
        );
      }
      const later = await closedConversation({
        historyId: await historyWith(true),
        tokens: [tokenOf(30)],
      });
      // Dropping the failing chats' files always fails, so finishing their deletes always throws.
      const failingIds = new Set(failing.map(String));
      const pieces = registerHarnessAttachmentPiece();
      const realDeleteMany = pieces.deleteMany.bind(pieces);
      const failingDrop = spyOn(pieces, "deleteMany").mockImplementation(((
        filter: {conversationId?: unknown},
        ...rest: unknown[]
      ) => {
        if (failingIds.has(String(filter?.conversationId))) {
          throw new Error("storage unavailable");
        }
        return (realDeleteMany as (...args: unknown[]) => unknown)(filter, ...rest);
      }) as never);
      try {
        // The oldest 20 take every slot of the first sweep and fail.
        expect(await finishAbandonedChatDeletes({chat: undefined, force: true})).toBe(0);
        expect((await stateOf(later)).deleted).toBe(false);

        // They wait out their backoff, so the next sweep reaches the later delete.
        expect(await finishAbandonedChatDeletes({chat: undefined, force: true})).toBe(1);
        expect((await stateOf(later)).deleted).toBe(true);
      } finally {
        failingDrop.mockRestore();
      }
      // A failure never changes a token's time, so no delete's age moves.
      const tokens = await Promise.all(
        failing.map(async (id) => (await stateOf(id)).deletesInFlight)
      );
      expect(tokens).toEqual(failingTokens.map((token) => [token]));
    });
  });
});

describe("finishChatDeletesWithoutHarness (an operator's run after a full rollback)", () => {
  beforeEach(async () => {
    await registerHarnessConversation().collection.deleteMany({});
    await registerHarnessAttachmentPiece().deleteMany({});
    await registerHarnessTask().collection.deleteMany({});
    await GptHistory.collection.deleteMany({});
  });

  const historyWith = async (deleted: boolean): Promise<mongoose.Types.ObjectId> => {
    const _id = new mongoose.Types.ObjectId();
    await GptHistory.collection.insertOne({_id, deleted, prompts: []});
    return _id;
  };

  const taskOf = async ({
    ownerId,
    leaseMinutes,
    ownerKind = "conversation",
    rootTaskId,
    status,
  }: {
    leaseMinutes?: number;
    ownerId: mongoose.Types.ObjectId;
    ownerKind?: "conversation" | "task";
    rootTaskId?: mongoose.Types.ObjectId;
    status: string;
  }): Promise<mongoose.Types.ObjectId> => {
    const _id = new mongoose.Types.ObjectId();
    await registerHarnessTask().collection.insertOne({
      _id,
      ownership: {id: ownerId, kind: ownerKind},
      rootTaskId: rootTaskId ?? _id,
      status,
      ...(leaseMinutes === undefined
        ? {}
        : {lease: {expiresAt: DateTime.now().plus({minutes: leaseMinutes}).toJSDate()}}),
    });
    return _id;
  };

  const abortRequestedOf = async (taskId: mongoose.Types.ObjectId): Promise<unknown> =>
    (await registerHarnessTask().collection.findOne({_id: taskId}))?.abortRequested?.at;

  it("fences every unfinished task of a deleted chat's tree and finishes its delete", async () => {
    const historyId = await historyWith(true);
    // Fresh: the legacy delete finished its own part a moment ago.
    const conversationId = await closedConversation({historyId, tokens: [tokenOf(1)]});
    await keepAttachmentInPieces({bytes: new Uint8Array([1, 2, 3]), conversationId});
    const parent = await taskOf({ownerId: conversationId, status: "waiting"});
    const child = await taskOf({
      ownerId: parent,
      ownerKind: "task",
      rootTaskId: parent,
      status: "pending",
    });
    const grandchild = await taskOf({
      ownerId: child,
      ownerKind: "task",
      rootTaskId: parent,
      status: "pending",
    });
    const lapsed = await taskOf({leaseMinutes: -5, ownerId: conversationId, status: "running"});
    // A child a finished turn never waited for.
    const finished = await taskOf({ownerId: conversationId, status: "completed"});
    const stray = await taskOf({
      ownerId: finished,
      ownerKind: "task",
      rootTaskId: finished,
      status: "waiting",
    });

    expect(await finishChatDeletesWithoutHarness()).toBe(1);

    expect((await stateOf(conversationId)).deleted).toBe(true);
    expect(await registerHarnessAttachmentPiece().countDocuments({conversationId})).toBe(0);
    for (const taskId of [parent, child, grandchild, lapsed, stray]) {
      expect(await abortRequestedOf(taskId)).toBeInstanceOf(Date);
    }
  });

  it("leaves a chat a runner still runs under a live lease, and a history not deleted", async () => {
    const leased = await closedConversation({
      historyId: await historyWith(true),
      tokens: [tokenOf(30)],
    });
    const taskId = await taskOf({leaseMinutes: 5, ownerId: leased, status: "running"});
    const live = await closedConversation({
      historyId: await historyWith(false),
      tokens: [tokenOf(30)],
    });

    expect(await finishChatDeletesWithoutHarness()).toBe(0);

    expect((await stateOf(leased)).deleted).toBe(false);
    expect(await abortRequestedOf(taskId)).toBeUndefined();
    expect((await stateOf(live)).deleted).toBe(false);
  });
});

describe("releasing an abandoned delete's token", () => {
  beforeEach(async () => {
    await registerHarnessConversation().collection.deleteMany({});
    await GptHistory.collection.deleteMany({});
  });

  it("keeps a chat closed when its delete renews the token between the reopen's read and its write (R24 codex R2)", async () => {
    const historyId = new mongoose.Types.ObjectId();
    await GptHistory.collection.insertOne({_id: historyId, deleted: false, prompts: []});
    const token = tokenOf(30);
    const conversationId = await closedConversation({historyId, tokens: [token]});
    const conversations = registerHarnessConversation();
    const read = conversations.aggregate.bind(conversations);
    // The stalled delete passes its soft-delete fence just after the reopen read its token.
    const spy = spyOn(conversations, "aggregate").mockImplementationOnce(((
      ...args: Parameters<typeof conversations.aggregate>
    ) =>
      read(...args).then(async (result: unknown) => {
        expect(await renewDeleteToken({conversationId, deleteToken: token.id})).toBe(true);
        return result;
      })) as never);
    try {
      await reopenAfterAbandonedDeletes({conversationId, historyId});
    } finally {
      spy.mockRestore();
    }

    const state = await stateOf(conversationId);
    expect(state.closed).toBe(true);
    expect(state.deletesInFlight?.map((kept) => kept.id)).toEqual([token.id]);
  });

  it("still takes back a failed soft delete's own fresh token", async () => {
    const historyId = new mongoose.Types.ObjectId();
    await GptHistory.collection.insertOne({_id: historyId, deleted: false, prompts: []});
    const token = tokenOf(0);
    const conversationId = await closedConversation({historyId, tokens: [token]});

    await releaseDeleteTokens({conversationId, deleteTokens: [token.id], historyId});

    expect(await stateOf(conversationId)).toMatchObject({closed: false, deletesInFlight: []});
  });
});

describe("the chat routes' recovery sweep on a harness", () => {
  beforeEach(async () => {
    await registerHarnessConversation().collection.deleteMany({});
    await registerHarnessTask().collection.deleteMany({});
    await GptHistory.collection.deleteMany({});
  });

  it("finishes a delete an instance without a harness left, with no delete traffic on this instance (R24 codex R4)", async () => {
    const sweeps: HarnessRecoverySweep[] = [];
    const noop = (): void => {};
    const interrupted: unknown[] = [];
    const harness = {
      abort: async (...args: unknown[]): Promise<void> => {
        interrupted.push(args);
      },
      addAnswerRestoreWriter: noop,
      addApiKeySource: noop,
      addModelInputLoader: noop,
      addRecoverySweep: (sweep: HarnessRecoverySweep): void => {
        sweeps.push(sweep);
      },
      addTurnAbortHandler: noop,
      addTurnFinalizer: noop,
      forceAbort: async (): Promise<void> => {},
    } as unknown as Harness;
    registerChatTurnFinalizer({
      credentials: createConversationCredentials(),
      harness,
      options: {harness, interruptWaitMs: 1000} as GptRouteOptions,
    });
    expect(sweeps).toHaveLength(1);

    // The legacy instance soft deleted the history and left the chat, which owned a waiting turn.
    const historyId = new mongoose.Types.ObjectId();
    await GptHistory.collection.insertOne({_id: historyId, deleted: true, prompts: []});
    const conversationId = await closedConversation({historyId, tokens: [tokenOf(30)]});
    const turnId = new mongoose.Types.ObjectId();
    await registerHarnessTask().collection.insertOne({
      _id: turnId,
      ownership: {id: conversationId, kind: "conversation"},
      rootTaskId: turnId,
      status: "waiting",
    });
    await registerHarnessConversation().collection.updateOne(
      {_id: conversationId},
      {$set: {activeTurnTaskId: turnId}}
    );

    await sweeps[0]?.();

    // The harness stops the waiting turn before the chat is marked deleted.
    expect(interrupted.map((args) => String((args as unknown[])[0]))).toEqual([String(turnId)]);
    expect((await stateOf(conversationId)).deleted).toBe(true);
  });
});
