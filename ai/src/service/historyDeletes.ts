import {randomUUID} from "node:crypto";
import {DateTime, Duration} from "luxon";
import mongoose from "mongoose";

import {dropConversationAttachmentPieces} from "../harness/attachmentPieces";
import type {Harness} from "../harness/harness";
import {registerHarnessConversation} from "../harness/models/harnessConversation";
import {registerHarnessOwner} from "../harness/models/harnessOwner";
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

/**
 * How many candidates one sweep looks at, counting the ones it cannot finish yet, so a run of
 * deletes held by a live run elsewhere bounds the sweep's work without starving the rest.
 */
const ABANDONED_DELETE_SCAN_LIMIT = ABANDONED_DELETE_SWEEP_LIMIT * 5;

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
  await registerHarnessConversation().collection.updateOne({_id: conversationId}, [
    {
      $set: {
        closed: true,
        ...(deleteToken
          ? {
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

/** A running task whose lease has not lapsed: a runner on some instance executes it now. */
const liveLeaseFilter = (now: DateTime): Record<string, unknown> => ({
  "lease.expiresAt": {$gt: now.toJSDate()},
  status: HARNESS_TASK_STATUSES.running,
});

/** The deepest task tree a fence walks; a harness nests subagents far less deep. */
const MAX_FENCE_DEPTH = 32;

/**
 * For an instance without a harness, which cannot stop a run: whether the conversation's tasks
 * hold its delete. While a harness runner is in the fleet (an owner lease held now, or within
 * `ABANDONED_DELETE_AGE`, which covers a restart), any unfinished task the conversation owns
 * holds it: a `waiting` or `pending` turn is a live state there, and the harness instance's own
 * sweep stops the whole tree (abort handlers, child tasks) before it finishes the delete (R23
 * codex R3). With no runner anywhere (a full rollback), no task advances, so only one `running`
 * under a lease that has not lapsed holds it; every other unfinished task of the conversation and
 * every task under them is fenced first, as `fenceForAbort` records it, so a runner that comes
 * back never claims one into a deleted chat (R23 pregate B1).
 */
const tasksHoldDelete = async (conversationId: mongoose.Types.ObjectId): Promise<boolean> => {
  const now = DateTime.now();
  const tasks = registerHarnessTask().collection;
  const owned = {"ownership.id": conversationId, "ownership.kind": "conversation"} as const;
  const unfinished = {status: {$nin: [...HARNESS_TERMINAL_STATUSES]}};
  const hasRunnerFleet =
    (await registerHarnessOwner().collection.countDocuments(
      {expiresAt: {$gt: now.minus(ABANDONED_DELETE_AGE).toJSDate()}},
      {limit: 1}
    )) > 0;
  if (hasRunnerFleet) {
    return (await tasks.countDocuments({...owned, ...unfinished}, {limit: 1})) > 0;
  }
  if ((await tasks.countDocuments({...owned, ...liveLeaseFilter(now)}, {limit: 1})) > 0) {
    return true;
  }
  const fence = {$set: {abortRequested: {at: now.toJSDate(), reason: "chat deleted"}}};
  let level = (await tasks.find({...owned, ...unfinished}, {projection: {_id: 1}}).toArray()).map(
    (task) => task._id
  );
  for (let depth = 0; level.length > 0 && depth < MAX_FENCE_DEPTH; depth++) {
    await tasks.updateMany(
      {_id: {$in: level}, "abortRequested.at": {$exists: false}, ...unfinished},
      fence
    );
    level = (
      await tasks
        .find(
          {"ownership.id": {$in: level}, "ownership.kind": "task", ...unfinished},
          {projection: {_id: 1}}
        )
        .toArray()
    ).map((task) => task._id);
  }
  return false;
};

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
}: {
  conversationId: mongoose.Types.ObjectId;
  deleteTokens: string[];
  /** Also take off tokens without an `{at, id}` shape, which are always abandoned. */
  dropMalformed?: boolean;
  historyId: mongoose.Types.ObjectId;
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
            {$not: [{$in: ["$$token.id", {$literal: deleteTokens}]}]},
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
  });
};

/** What finishing a chat's delete needs from the chat routes' options. */
export interface ChatDeleteOptions {
  conversationCredentials?: ConversationCredentials;
  harness?: Harness;
  interruptWaitMs?: number;
}

/**
 * Everything a history delete does after its soft delete: stops what the chat still runs (on any
 * instance), drops its queue, forgets the keys its requests
 * brought to this process, and deletes the file bytes kept for it, then marks the conversation
 * deleted. Each step is idempotent, and the mark comes last, so a sweep runs it again for a delete
 * whose process exited or failed part way. An instance without a harness cannot stop a task
 * another instance runs: while one holds the delete (`tasksHoldDelete`), it leaves the
 * conversation closed, its files and its delete token in place, so a later sweep finishes it
 * (R23 codex R3). In a full rollback, where no runner advances any task, only a live lease holds
 * it, so the deleted chat's files never stay behind (R23 pregate B1). Returns whether it finished.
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
  if (!chat?.harness && (await tasksHoldDelete(conversationId))) {
    return false;
  }
  // A turn still running stops before its chat is deleted, so it writes nothing more for a chat
  // the user removed; nothing running is not an error here.
  if (chat?.harness) {
    await interruptConversation({
      conversationId,
      harness: chat.harness,
      historyId,
      reason: "chat deleted",
      scope: "all",
      userId,
      waitMs: chat.interruptWaitMs,
    });
  }
  // A prompt that queued while the stop ran is dropped with the chat.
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
  return true;
};

/** When this process may next look for abandoned deletes, per set of chat routes. */
const nextAbandonedDeleteSweepAt = new WeakMap<object, DateTime>();

/** The throttle key of routes registered with no chat options. */
const NO_CHAT_OPTIONS = {};

/**
 * Finishes the deletes another process abandoned: a conversation a delete closed whose token has
 * outlived any delete is finished (`finishChatDelete`) when its history was soft deleted, and
 * reopened when it was not. The token is the delete's durable record, so a delete whose process
 * exited between its soft delete and its cleanup leaves no running chat, queue or kept file once
 * any later delete runs this. At most once per `ABANDONED_DELETE_SWEEP_INTERVAL` per process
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
    // The index narrows by this instance's clock with a margin; each candidate is then aged by
    // the database's clock, as `reopenAfterAbandonedDeletes` ages it.
    const candidates = await registerHarnessConversation()
      .find({
        deleted: {$ne: true},
        "deletesInFlight.at": {
          $lte: DateTime.now().minus(ABANDONED_DELETE_AGE).plus({minutes: 5}).toJSDate(),
        },
      })
      .select({historyId: 1, userId: 1})
      // Oldest first; a delete held up is renewed below, which moves it behind the others.
      .sort({_id: 1, "deletesInFlight.at": 1})
      .limit(ABANDONED_DELETE_SCAN_LIMIT)
      .lean();
    let handled = 0;
    for (const candidate of candidates) {
      if (handled >= ABANDONED_DELETE_SWEEP_LIMIT) {
        break;
      }
      const conversationId = candidate._id as mongoose.Types.ObjectId;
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
          // A delete this instance cannot finish yet keeps its tokens, for a later sweep,
          // renewed: it leaves the candidates until it is old again, so deletes held up by a live
          // run elsewhere never take every slot of the sweeps after this one.
          if (
            !(await finishChatDelete({chat, conversationId, historyId, userId: candidate.userId}))
          ) {
            for (const deleteToken of abandoned.ids) {
              await renewDeleteToken({conversationId, deleteToken});
            }
            continue;
          }
          finished += 1;
        }
        handled += 1;
        await releaseDeleteTokens({
          conversationId,
          deleteTokens: abandoned.ids,
          dropMalformed: abandoned.hasMalformed,
          historyId,
        });
      } catch (error: unknown) {
        logFailureRef({
          context: {conversationId: logToken(String(conversationId))},
          error,
          message: "Could not finish a chat delete another process abandoned",
        });
      }
    }
  } catch (error: unknown) {
    logFailureRef({error, message: "Could not look for abandoned chat deletes"});
  }
  return finished;
};
