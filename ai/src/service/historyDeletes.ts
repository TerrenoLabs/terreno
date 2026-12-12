import {randomUUID} from "node:crypto";
import {DateTime, Duration} from "luxon";
import type mongoose from "mongoose";

import {registerHarnessConversation} from "../harness/models/harnessConversation";
import {GptHistory} from "../models/gptHistory";
import {logFailureRef, logToken} from "./safeLog";

/**
 * How long a history delete may hold its chat closed. A delete closes the chat, soft deletes the
 * history, then finishes or takes its token back, all within one request; a token older than this
 * belongs to a delete whose process exited between those writes.
 */
const ABANDONED_DELETE_AGE = Duration.fromObject({minutes: 10});

/** A delete's token: its mint time, so an abandoned one can be told from one in flight, and a UUID. */
export const newDeleteToken = (): string => `${DateTime.now().toMillis()}:${randomUUID()}`;

/**
 * Whether `token` was minted longer ago than any delete takes, judged against the database's clock
 * (`now`), so every instance ages a token the same way. A token with no mint time (minted before
 * tokens carried one) is old only once the conversation's last write (`updated`, which the close
 * made) is: during a rolling deploy such a delete may still be in flight.
 */
const isAbandonedToken = ({
  now,
  token,
  updated,
}: {
  now: DateTime;
  token: string;
  updated: DateTime | undefined;
}): boolean => {
  const minted = Number(token.split(":")[0]);
  const since =
    Number.isFinite(minted) && minted > 0 && token.includes(":")
      ? DateTime.fromMillis(minted)
      : updated;
  if (!since) {
    return true;
  }
  return now.diff(since) > ABANDONED_DELETE_AGE;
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
  historyId,
}: {
  conversationId: mongoose.Types.ObjectId;
  deleteTokens: string[];
  historyId: mongoose.Types.ObjectId;
}): Promise<void> => {
  if (deleteTokens.length === 0) {
    return;
  }
  try {
    // A raw read: isDeletedPlugin hides a soft-deleted history from every model query.
    const deleted = await GptHistory.collection.countDocuments(
      {_id: historyId, deleted: true},
      {limit: 1}
    );
    const remaining = {$setDifference: [{$ifNull: ["$deletesInFlight", []]}, deleteTokens]};
    // A raw write: the conversation model's update hook adds a `$set`, which a pipeline cannot take.
    await registerHarnessConversation().collection.updateOne(
      {_id: conversationId, deletesInFlight: {$in: deleteTokens}},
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
  // The database's own time comes back with the read, so no instance's clock decides alone.
  const [conversation] = await registerHarnessConversation().aggregate<{
    closed?: boolean;
    deletesInFlight?: string[];
    now: Date;
    updated?: Date;
  }>([
    {$match: {_id: conversationId}},
    {$project: {closed: 1, deletesInFlight: 1, now: "$$NOW", updated: 1}},
  ]);
  if (!conversation?.closed) {
    return;
  }
  const now = DateTime.fromJSDate(conversation.now);
  const updated = conversation.updated ? DateTime.fromJSDate(conversation.updated) : undefined;
  const abandoned = (conversation.deletesInFlight ?? []).filter((token) =>
    isAbandonedToken({now, token, updated})
  );
  await releaseDeleteTokens({conversationId, deleteTokens: abandoned, historyId});
};
