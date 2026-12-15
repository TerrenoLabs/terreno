import {randomUUID} from "node:crypto";
import {DateTime, Duration} from "luxon";
import mongoose from "mongoose";

import {dropConversationAttachmentPieces} from "../harness/attachmentPieces";
import type {Harness} from "../harness/harness";
import {registerHarnessConversation} from "../harness/models/harnessConversation";
import {registerHarnessTask} from "../harness/models/harnessTask";
import {GptHistory} from "../models/gptHistory";
import {HARNESS_TASK_STATUSES, HARNESS_TERMINAL_STATUSES} from "../types/harness";
import type {ConversationCredentials} from "./conversationCredentials";
import {chatCredentialsOf} from "./conversationCredentials";
import {interruptConversation} from "./harnessChatControl";
import {logFailureRef, logToken} from "./safeLog";

/**
 * How long a history delete may hold its chat closed. A delete closes the chat, soft deletes the
 * history, then finishes or takes its token back, all within one request; a token older than this
 * belongs to a delete whose process exited between those writes.
 */
const ABANDONED_DELETE_AGE = Duration.fromObject({minutes: 10});

/** How often one process looks for deletes another process abandoned. */
const ABANDONED_DELETE_SWEEP_INTERVAL = Duration.fromObject({minutes: 1});

/** How many abandoned deletes one sweep finishes (or reopens). */
const ABANDONED_DELETE_SWEEP_LIMIT = 20;

/** How long a sweep leaves a delete it failed to finish, doubled for each failure in a row. */
const DELETE_SWEEP_RETRY_BASE = Duration.fromObject({minutes: 1});

/** The longest a sweep leaves a delete that keeps failing. */
const DELETE_SWEEP_RETRY_CAP = Duration.fromObject({hours: 1});

/** The failure count past which the backoff stays at its cap, so the count stays small. */
const DELETE_SWEEP_MAX_FAILURES = 10;

/** A delete's own id. Its time is the database's, stamped when the delete closes the chat. */
export const newDeleteToken = (): string => randomUUID();

/** A delete in flight on a conversation, as `closeForDelete` stamped it. */
interface DeleteInFlight {
  at?: Date;
  id?: string;
}

/**
 * Whether `token` was stamped longer ago than any delete takes, judged against the database's
 * clock (`now`), which also stamped it, so no instance's clock decides. A token with no time is
 * malformed and counts as abandoned, so it can never hold a chat closed for good.
 */
const isAbandonedToken = ({now, token}: {now: DateTime; token: DeleteInFlight}): boolean => {
  if (isMalformedToken(token) || !token.at) {
    return true;
  }
  return now.diff(DateTime.fromJSDate(token.at)) > ABANDONED_DELETE_AGE;
};

/**
 * Closes `conversationId` for the delete `deleteToken` and drops its queue, recording the delete
 * with the database's time in the same write. Raw, so the conversation model's update hook (which
 * adds a `$set`, which a pipeline cannot take) stays out; `updated` is set here instead.
 */
export const closeForDelete = async ({
  conversationId,
  deleteToken,
}: {
  conversationId: mongoose.Types.ObjectId;
  deleteToken?: string;
}): Promise<void> => {
  // A delete that first closes a chat no other delete holds starts with no sweep backoff left
  // over from a delete an earlier sweep failed to finish.
  const keepBackoff = (field: string): Record<string, unknown> => ({
    $cond: [{$gt: [{$size: {$ifNull: ["$deletesInFlight", []]}}, 0]}, `$${field}`, "$$REMOVE"],
  });
  await registerHarnessConversation().collection.updateOne({_id: conversationId}, [
    {
      $set: {
        closed: true,
        ...(deleteToken
          ? {
              deleteSweepFailures: keepBackoff("deleteSweepFailures"),
              deleteSweepRetryAt: keepBackoff("deleteSweepRetryAt"),
              // A delete that closes the chat again (its postDelete) keeps the one token it holds.
              deletesInFlight: {
                $cond: [
                  {$in: [{$literal: deleteToken}, {$ifNull: ["$deletesInFlight.id", []]}]},
                  "$deletesInFlight",
                  {
                    $concatArrays: [
                      {$ifNull: ["$deletesInFlight", []]},
                      [{at: "$$NOW", id: {$literal: deleteToken}}],
                    ],
                  },
                ],
              },
            }
          : {}),
        queued: {$literal: []},
        updated: "$$NOW",
      },
    },
  ]);
};

/**
 * Whether the delete `deleteToken` still holds `conversationId`, restamping its token with the
 * database's time in the same single write. Its soft delete runs this just before it writes: a
 * delete that stalled past `ABANDONED_DELETE_AGE` may have had its token released by a prompt
 * that reopened the chat, and must then delete nothing; a delete that still holds it is fresh
 * again, so no reopen can release it between this write and the soft delete (R23 codex R4).
 */
export const renewDeleteToken = async ({
  conversationId,
  deleteToken,
}: {
  conversationId: mongoose.Types.ObjectId;
  deleteToken: string;
}): Promise<boolean> => {
  // A raw write: the conversation model's update hook adds a `$set`, which a pipeline cannot take.
  const renewed = await registerHarnessConversation().collection.updateOne(
    {_id: conversationId, "deletesInFlight.id": deleteToken},
    [
      {
        $set: {
          deletesInFlight: {
            $map: {
              as: "token",
              in: {
                $cond: [
                  {$eq: ["$$token.id", {$literal: deleteToken}]},
                  {at: "$$NOW", id: "$$token.id"},
                  "$$token",
                ],
              },
              input: "$deletesInFlight",
            },
          },
        },
      },
    ]
  );
  return renewed.matchedCount > 0;
};

/** A task that has not ended. */
const UNFINISHED = {status: {$nin: [...HARNESS_TERMINAL_STATUSES]}};

/**
 * The filter of every task in the trees of the conversation's own tasks: each task it owns and
 * everything under it, subagent turns included, found by the tree's root (`rootTaskId`, indexed).
 * A finished turn can leave a child it never waited for, so the tree counts, not only its root.
 */
const conversationTreeFilter = async (
  conversationId: mongoose.Types.ObjectId
): Promise<Record<string, unknown>> => {
  const roots = (
    await registerHarnessTask()
      .collection.find(
        {"ownership.id": conversationId, "ownership.kind": "conversation"},
        {projection: {_id: 1}}
      )
      .toArray()
  ).map((task) => task._id);
  return {$or: [{_id: {$in: roots}}, {rootTaskId: {$in: roots}}]};
};

/**
 * Whether a task of the conversation's trees has not ended. An instance without a harness cannot
 * stop one, wherever it runs (an in-process runner, a JobsRunner job, or none yet), and never
 * guesses which: such a task holds the delete for a harness instance (D85).
 */
const hasUnfinishedTask = async (conversationId: mongoose.Types.ObjectId): Promise<boolean> =>
  (await registerHarnessTask().collection.countDocuments(
    {...(await conversationTreeFilter(conversationId)), ...UNFINISHED},
    {limit: 1}
  )) > 0;

/**
 * Takes delete tokens off the conversation they closed and, in the same single write, reopens the
 * chat (still listed, so it takes prompts again) when that leaves no token (D78). Removing the
 * tokens and deciding to reopen in one write means the last delete to give its token back reopens
 * it, whatever order overlapping deletes end in, and none can reopen a chat another delete closed
 * and is about to tombstone (that delete still holds its token). A history some delete did soft
 * delete, or a conversation already marked deleted, stays closed. Never throws.
 */
export const releaseDeleteTokens = async ({
  conversationId,
  deleteTokens,
  dropMalformed = false,
  historyId,
  onlyAbandoned = false,
}: {
  conversationId: mongoose.Types.ObjectId;
  deleteTokens: string[];
  /** Also take off tokens without an `{at, id}` shape, which are always abandoned. */
  dropMalformed?: boolean;
  historyId: mongoose.Types.ObjectId;
  /**
   * Take a token off only while, by the database's clock in this same write, it is still older
   * than any delete takes: a delete that renewed it at its soft-delete fence after the caller
   * read it keeps it, and its chat stays closed (R24 codex R2). Every caller releasing someone
   * else's token passes it; a failed soft delete taking back its own does not.
   */
  onlyAbandoned?: boolean;
}): Promise<void> => {
  if (deleteTokens.length === 0 && !dropMalformed) {
    return;
  }
  try {
    // A raw read: isDeletedPlugin hides a soft-deleted history from every model query.
    const deleted = await GptHistory.collection.countDocuments(
      {_id: historyId, deleted: true},
      {limit: 1}
    );
    const remaining = {
      $filter: {
        as: "token",
        cond: {
          $and: [
            ...(dropMalformed
              ? [{$eq: [{$type: "$$token"}, "object"]}, {$eq: [{$type: "$$token.id"}, "string"]}]
              : []),
            {
              $not: [
                {
                  $and: [
                    {$in: ["$$token.id", {$literal: deleteTokens}]},
                    ...(onlyAbandoned
                      ? [
                          {
                            $lt: [
                              {$ifNull: ["$$token.at", new Date(0)]},
                              {$subtract: ["$$NOW", ABANDONED_DELETE_AGE.toMillis()]},
                            ],
                          },
                        ]
                      : []),
                  ],
                },
              ],
            },
          ],
        },
        input: {$ifNull: ["$deletesInFlight", []]},
      },
    };
    // A raw write: the conversation model's update hook adds a `$set`, which a pipeline cannot take.
    await registerHarnessConversation().collection.updateOne(
      {
        _id: conversationId,
        ...(dropMalformed
          ? {
              $or: [
                {"deletesInFlight.id": {$in: deleteTokens}},
                // A bare string token, or an object one with no string id.
                {deletesInFlight: {$type: "string"}},
                {deletesInFlight: {$elemMatch: {id: {$not: {$type: "string"}}}}},
              ],
            }
          : {"deletesInFlight.id": {$in: deleteTokens}}),
      },
      [
        {
          $set: {
            closed: {
              $cond: [
                {
                  $and: [
                    {$eq: [{$size: remaining}, 0]},
                    {$ne: ["$deleted", true]},
                    {$literal: deleted === 0},
                  ],
                },
                false,
                "$closed",
              ],
            },
            deletesInFlight: remaining,
            updated: "$$NOW",
          },
        },
      ]
    );
  } catch (error: unknown) {
    logFailureRef({
      context: {historyId: logToken(String(historyId))},
      error,
      message: "Could not reopen a chat whose delete did not finish",
    });
  }
};

/** The conversation a delete closed, its delete tokens and the database's time, read together. */
const readDeletesInFlight = async (
  conversationId: mongoose.Types.ObjectId
): Promise<{closed?: boolean; deletesInFlight?: DeleteInFlight[]; now: Date} | undefined> => {
  const [conversation] = await registerHarnessConversation().aggregate<{
    closed?: boolean;
    deletesInFlight?: DeleteInFlight[];
    now: Date;
  }>([{$match: {_id: conversationId}}, {$project: {closed: 1, deletesInFlight: 1, now: "$$NOW"}}]);
  return conversation;
};

/**
 * Whether `token` lacks the `{at, id}` shape `closeForDelete` writes: a bare string or an id-less
 * object, as earlier builds of this branch wrote. It has no time, so it is abandoned, and no id,
 * so only `dropMalformed` on `releaseDeleteTokens` can take it off.
 */
const isMalformedToken = (token: unknown): boolean =>
  typeof token !== "object" || token === null || typeof (token as DeleteInFlight).id !== "string";

/** The abandoned deletes among `tokens`, by the database's time `now`: their ids, and any malformed. */
const abandonedOf = ({
  now,
  tokens,
}: {
  now: Date;
  tokens: DeleteInFlight[];
}): {hasMalformed: boolean; ids: string[]} => {
  const abandoned = tokens.filter((token) =>
    isAbandonedToken({now: DateTime.fromJSDate(now), token})
  );
  return {
    hasMalformed: abandoned.some(isMalformedToken),
    ids: abandoned.filter((token) => !isMalformedToken(token)).map((token) => token.id as string),
  };
};

/**
 * Reopens a live history's chat that a delete closed and never finished: its process exited after
 * closing the chat and before the soft delete or its failure's undo, so no in-process callback is
 * left to give the token back. Run before a prompt is taken for the history. Only tokens older than
 * any delete takes are released; a delete still in flight keeps the chat closed.
 */
export const reopenAfterAbandonedDeletes = async ({
  conversationId,
  historyId,
}: {
  conversationId: mongoose.Types.ObjectId;
  historyId: mongoose.Types.ObjectId;
}): Promise<void> => {
  const conversation = await readDeletesInFlight(conversationId);
  if (!conversation?.closed) {
    return;
  }
  const abandoned = abandonedOf({
    now: conversation.now,
    tokens: conversation.deletesInFlight ?? [],
  });
  await releaseDeleteTokens({
    conversationId,
    deleteTokens: abandoned.ids,
    dropMalformed: abandoned.hasMalformed,
    historyId,
    onlyAbandoned: true,
  });
};

/** What finishing a chat's delete needs from the chat routes' options. */
export interface ChatDeleteOptions {
  conversationCredentials?: ConversationCredentials;
  harness?: Harness;
  interruptWaitMs?: number;
}

/**
 * Fences every unfinished task of the conversation's trees, as `fenceForAbort` records it, so a
 * runner that comes back never claims one into a deleted chat. Only the operator's run after a
 * full rollback does this (`finishChatDeletesWithoutHarness`).
 */
const fenceConversationTasks = async (conversationId: mongoose.Types.ObjectId): Promise<void> => {
  await registerHarnessTask().collection.updateMany(
    {
      ...(await conversationTreeFilter(conversationId)),
      ...UNFINISHED,
      "abortRequested.at": {$exists: false},
    },
    {$set: {abortRequested: {at: new Date(), reason: "chat deleted"}}}
  );
};

/**
 * Everything a history delete does after its soft delete once nothing can still run in its chat:
 * drops its queue, forgets the keys its requests brought to this process, deletes the file bytes
 * kept for it, then marks the conversation deleted. Each step is idempotent, and the mark comes
 * last, so a sweep runs it again for a delete whose process exited or failed part way.
 */
const completeChatDelete = async ({
  chat,
  conversationId,
}: {
  chat: ChatDeleteOptions | undefined;
  conversationId: mongoose.Types.ObjectId;
}): Promise<void> => {
  // A prompt that queued while a stop ran is dropped with the chat.
  await registerHarnessConversation().updateOne({_id: conversationId}, {$set: {queued: []}});
  // A deleted chat's per-request key (and every key a request of it brought) goes with it.
  if (chat) {
    chatCredentialsOf(chat).remove(String(conversationId));
  }
  // So do the file bytes kept for it (a tool's file kept in pieces without file storage).
  await dropConversationAttachmentPieces(conversationId);
  // The tombstone is the delete's last write: until it lands the abandoned-delete sweep still
  // finds the chat, so a process that exits or a step that fails before it leaves nothing behind.
  await registerHarnessConversation().updateOne({_id: conversationId}, {$set: {deleted: true}});
};

/**
 * Everything a history delete does after its soft delete. An instance with a harness stops what
 * the chat still runs (on any instance, the whole task tree with its abort handlers) and finishes.
 * An instance without one never reads the fleet's state and never fences a task (D85): it
 * finishes only when the chat owns no unfinished task, and otherwise leaves the conversation
 * closed with its files and its delete token, for a harness instance's sweep (or, after a full
 * rollback, an operator's `finishChatDeletesWithoutHarness`). Returns whether it finished.
 */
export const finishChatDelete = async ({
  chat,
  conversationId,
  historyId,
  userId,
}: {
  chat: ChatDeleteOptions | undefined;
  conversationId: mongoose.Types.ObjectId;
  historyId: mongoose.Types.ObjectId;
  userId: mongoose.Types.ObjectId | undefined;
}): Promise<boolean> => {
  if (!chat?.harness) {
    if (await hasUnfinishedTask(conversationId)) {
      return false;
    }
    await completeChatDelete({chat, conversationId});
    return true;
  }
  // A turn still running stops before its chat is deleted, so it writes nothing more for a chat
  // the user removed; nothing running is not an error here.
  await interruptConversation({
    conversationId,
    harness: chat.harness,
    historyId,
    reason: "chat deleted",
    scope: "all",
    userId,
    waitMs: chat.interruptWaitMs,
  });
  await completeChatDelete({chat, conversationId});
  return true;
};

/** When this process may next look for abandoned deletes, per set of chat routes. */
const nextAbandonedDeleteSweepAt = new WeakMap<object, DateTime>();

/** The throttle key of routes registered with no chat options. */
const NO_CHAT_OPTIONS = {};

/** An abandoned-delete candidate: the conversation, its history and its owner. */
interface DeleteCandidate {
  _id: mongoose.Types.ObjectId;
  historyId?: mongoose.Types.ObjectId;
  userId?: mongoose.Types.ObjectId;
}

/**
 * The conversations holding an abandoned delete, oldest delete first (an array sorts by its least
 * element, so by the oldest token), at most `limit`. A token is abandoned by the database's clock
 * (`$$NOW`), in the query, so no delete still in flight takes a slot (R24 codex R5); the index
 * narrows first by this instance's clock with a margin. Without a harness, chats that still own an
 * unfinished task are left out, so deletes only a harness can finish never take every slot.
 */
const abandonedDeleteCandidates = async ({
  hasHarness,
  limit,
}: {
  hasHarness: boolean;
  limit: number;
}): Promise<DeleteCandidate[]> => {
  const tasks = registerHarnessTask();
  return registerHarnessConversation().aggregate<DeleteCandidate>([
    {
      $match: {
        $expr: {
          $and: [
            {
              $lte: [
                {$min: "$deletesInFlight.at"},
                {$subtract: ["$$NOW", ABANDONED_DELETE_AGE.toMillis()]},
              ],
            },
            // A delete a sweep failed to finish waits out its backoff (R24 pregate N1).
            {$lte: [{$ifNull: ["$deleteSweepRetryAt", new Date(0)]}, "$$NOW"]},
          ],
        },
        deleted: {$ne: true},
        "deletesInFlight.at": {
          $lte: DateTime.now().minus(ABANDONED_DELETE_AGE).plus({minutes: 5}).toJSDate(),
        },
      },
    },
    // biome-ignore assist/source/useSortedKeys: token age leads; _id only breaks ties
    {$sort: {"deletesInFlight.at": 1, _id: 1}},
    ...(hasHarness
      ? []
      : [
          // The chat's own tasks, then any unfinished task in their trees, by root (indexed).
          {
            $lookup: {
              as: "ownedTasks",
              foreignField: "ownership.id",
              from: tasks.collection.collectionName,
              localField: "_id",
              pipeline: [{$match: {"ownership.kind": "conversation"}}, {$project: {status: 1}}],
            },
          },
          {$match: {ownedTasks: {$not: {$elemMatch: UNFINISHED}}}},
          {
            $lookup: {
              as: "unfinishedTree",
              foreignField: "rootTaskId",
              from: tasks.collection.collectionName,
              localField: "ownedTasks._id",
              // A chat that owns no task has no roots, which would match every rootless task.
              pipeline: [
                {$match: {...UNFINISHED, rootTaskId: {$ne: null}}},
                {$limit: 1},
                {$project: {_id: 1}},
              ],
            },
          },
          {$match: {unfinishedTree: {$size: 0}}},
        ]),
    {$limit: limit},
    {$project: {historyId: 1, userId: 1}},
  ]);
};

/**
 * Puts off the next sweep's attempt at a delete it just failed to finish, by the database's
 * clock: one minute after the first failure, doubling for each failure in a row, at most an
 * hour. A delete that keeps failing (a malformed history, a persistent error on one chat) then
 * never takes every slot from the deletes behind it. Its token keeps its time, so no sweep
 * postpones a delete's age (R24 codex R4); only the sweep's own retry time moves. Never throws.
 */
const backOffDeleteSweep = async (conversationId: mongoose.Types.ObjectId): Promise<void> => {
  const failures = {$ifNull: ["$deleteSweepFailures", 0]};
  try {
    // A raw write: the conversation model's update hook adds a `$set`, which a pipeline cannot take.
    await registerHarnessConversation().collection.updateOne({_id: conversationId}, [
      {
        $set: {
          deleteSweepFailures: {$min: [{$add: [failures, 1]}, DELETE_SWEEP_MAX_FAILURES]},
          deleteSweepRetryAt: {
            $add: [
              "$$NOW",
              {
                $min: [
                  DELETE_SWEEP_RETRY_CAP.toMillis(),
                  {$multiply: [DELETE_SWEEP_RETRY_BASE.toMillis(), {$pow: [2, failures]}]},
                ],
              },
            ],
          },
        },
      },
    ]);
  } catch (error: unknown) {
    logFailureRef({
      context: {conversationId: logToken(String(conversationId))},
      error,
      message: "Could not put off the next attempt at an abandoned chat delete",
    });
  }
};

/**
 * Finishes the deletes another process abandoned: a conversation a delete closed whose token has
 * outlived any delete is finished (`finishChatDelete`) when its history was soft deleted, and
 * reopened when it was not. The token is the delete's durable record, so a delete whose process
 * exited between its soft delete and its cleanup leaves no running chat, queue or kept file once a
 * sweep runs this. It never renews a token: a token's time changes only when its own delete
 * closes the chat or passes its soft-delete fence, so no sweep postpones another (R24 codex R4).
 * A delete it fails to finish waits out a backoff of its own (`deleteSweepRetryAt`, one minute
 * doubling to an hour), so deletes that keep failing never take every slot (R24 pregate N1).
 * A harness instance runs it from its runner's heartbeat (`registerChatTurnFinalizer`), and any
 * history delete runs it too. At most once per `ABANDONED_DELETE_SWEEP_INTERVAL` per process
 * unless `force`. Never throws; returns how many deletes it finished.
 */
export const finishAbandonedChatDeletes = async ({
  chat,
  force = false,
}: {
  chat: ChatDeleteOptions | undefined;
  force?: boolean;
}): Promise<number> => {
  const throttleKey = chat ?? NO_CHAT_OPTIONS;
  const nextAt = nextAbandonedDeleteSweepAt.get(throttleKey);
  if (!force && nextAt && DateTime.now() < nextAt) {
    return 0;
  }
  nextAbandonedDeleteSweepAt.set(throttleKey, DateTime.now().plus(ABANDONED_DELETE_SWEEP_INTERVAL));
  let finished = 0;
  try {
    const candidates = await abandonedDeleteCandidates({
      hasHarness: Boolean(chat?.harness),
      limit: ABANDONED_DELETE_SWEEP_LIMIT,
    });
    for (const candidate of candidates) {
      const conversationId = candidate._id;
      try {
        const conversation = await readDeletesInFlight(conversationId);
        const abandoned = conversation
          ? abandonedOf({now: conversation.now, tokens: conversation.deletesInFlight ?? []})
          : {hasMalformed: false, ids: []};
        const historyId = candidate.historyId;
        if ((abandoned.ids.length === 0 && !abandoned.hasMalformed) || !historyId) {
          continue;
        }
        // A raw read: isDeletedPlugin hides a soft-deleted history from every model query.
        const isHistoryDeleted =
          (await GptHistory.collection.countDocuments(
            {_id: new mongoose.Types.ObjectId(String(historyId)), deleted: true},
            {limit: 1}
          )) > 0;
        if (isHistoryDeleted) {
          // Without a harness, a task that started since the candidates were read holds it.
          if (
            !(await finishChatDelete({chat, conversationId, historyId, userId: candidate.userId}))
          ) {
            continue;
          }
          finished += 1;
        }
        await releaseDeleteTokens({
          conversationId,
          deleteTokens: abandoned.ids,
          dropMalformed: abandoned.hasMalformed,
          historyId,
          onlyAbandoned: true,
        });
      } catch (error: unknown) {
        logFailureRef({
          context: {conversationId: logToken(String(conversationId))},
          error,
          message: "Could not finish a chat delete another process abandoned",
        });
        await backOffDeleteSweep(conversationId);
      }
    }
  } catch (error: unknown) {
    logFailureRef({error, message: "Could not look for abandoned chat deletes"});
  }
  return finished;
};

/**
 * For an operator, after a full rollback to instances without a harness: finishes every chat
 * delete that unfinished tasks hold, which no instance without a harness finishes by itself (D85).
 * For each chat a delete closed whose history is soft deleted, it skips one with a task running
 * under a lease that has not lapsed (a runner still executes it) and otherwise fences every
 * unfinished task of the chat's tree, as `fenceForAbort` records it (no runner that comes back
 * claims one, and its approvals leave the inbox), then drops the chat's queue and kept files and
 * marks it deleted. Run it only once no harness runner of any kind (in-process or JobsRunner)
 * is left: a live runner would see its waiting turn fenced without its abort handlers. Returns
 * how many deletes it finished; never throws for one chat, logging it by ref instead.
 */
export const finishChatDeletesWithoutHarness = async (): Promise<number> => {
  const tasks = registerHarnessTask().collection;
  const conversations = registerHarnessConversation()
    .collection.find(
      {deleted: {$ne: true}, "deletesInFlight.0": {$exists: true}},
      {projection: {_id: 1, historyId: 1}}
    )
    .sort({_id: 1});
  let finished = 0;
  for await (const conversation of conversations) {
    const conversationId = conversation._id as mongoose.Types.ObjectId;
    try {
      // A raw read: isDeletedPlugin hides a soft-deleted history from every model query.
      const isHistoryDeleted =
        conversation.historyId !== undefined &&
        (await GptHistory.collection.countDocuments(
          {_id: conversation.historyId, deleted: true},
          {limit: 1}
        )) > 0;
      if (!isHistoryDeleted) {
        continue;
      }
      const isRunning =
        (await tasks.countDocuments(
          {
            ...(await conversationTreeFilter(conversationId)),
            "lease.expiresAt": {$gt: new Date()},
            status: HARNESS_TASK_STATUSES.running,
          },
          {limit: 1}
        )) > 0;
      if (isRunning) {
        continue;
      }
      await fenceConversationTasks(conversationId);
      await completeChatDelete({chat: undefined, conversationId});
      finished += 1;
    } catch (error: unknown) {
      logFailureRef({
        context: {conversationId: logToken(String(conversationId))},
        error,
        message: "Could not finish a held chat delete after a rollback",
      });
    }
  }
  return finished;
};
