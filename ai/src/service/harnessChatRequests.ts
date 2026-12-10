import {APIError} from "@terreno/api";
import {DateTime, Duration} from "luxon";
import mongoose from "mongoose";

import {registerHarnessConversation} from "../harness/models/harnessConversation";
import {registerHarnessMessage} from "../harness/models/harnessMessage";
import {registerHarnessTask} from "../harness/models/harnessTask";
import {turnRequestId} from "../harness/turnRequests";
import {GptHistory} from "../models/gptHistory";
import {GptRequestClaim} from "../models/gptRequestClaim";
import {isDuplicateKeyError} from "./chatTurn";

/** How long a claim is kept; by then the request's turn (or queue entry) answers a retry. */
const CLAIM_TTL = Duration.fromObject({days: 1});
/** A claim that started no turn in this long belongs to a request that died; a retry takes over. */
const DEFAULT_CLAIM_STALE_AFTER = Duration.fromObject({minutes: 2});
/** How often a retry looks for the turn the request it repeats is starting. */
const JOIN_POLL_INTERVAL_MS = 50;

/** Where a request with this id stands on the chat: its turn, or a queued entry. */
interface AcceptedRequest {
  conversationId?: mongoose.Types.ObjectId;
  historyId: mongoose.Types.ObjectId;
  isQueued: boolean;
  turnTaskId?: string;
}

/** What a request with an `x-request-id` does: run its effects, join its turn, or stop. */
export type ChatRequestClaim =
  | {
      kind: "first";
      /** Frees the claim when the request failed before its turn was accepted. */
      release: () => Promise<void>;
    }
  | {
      conversationId: mongoose.Types.ObjectId;
      historyId: mongoose.Types.ObjectId;
      kind: "join";
      turnTaskId: string;
    }
  | {kind: "closed"};

/**
 * A history's `conversationId` is server-made, but a row written before that rule, or by a host
 * script, could point at a conversation that is not the caller's. Refuse it as not found.
 */
export const conversationBelongsTo = async ({
  conversationId,
  historyId,
  userId,
}: {
  conversationId: mongoose.Types.ObjectId;
  historyId: mongoose.Types.ObjectId;
  userId: mongoose.Types.ObjectId | undefined;
}): Promise<boolean> => {
  const record = await registerHarnessConversation().findOneOrNone({_id: conversationId});
  const ownerMismatch = Boolean(userId && record?.userId && !record.userId.equals(userId));
  const linkMismatch = Boolean(record?.historyId && !record.historyId.equals(historyId));
  return Boolean(record) && !ownerMismatch && !linkMismatch;
};
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const unclaimed: ChatRequestClaim = {kind: "first", release: async () => {}};

/** The turn a request with `requestId` started on the chat, or its queued entry. */
const acceptedRequestOf = async ({
  historyId,
  requestId,
  userId,
}: {
  historyId: mongoose.Types.ObjectId;
  requestId: string;
  userId: mongoose.Types.ObjectId | undefined;
}): Promise<AcceptedRequest> => {
  const history = await GptHistory.findById(historyId)
    .select({conversationId: 1, userId: 1})
    .lean();
  const conversationId = history?.conversationId as mongoose.Types.ObjectId | undefined;
  if (!conversationId || (userId && history?.userId && !history.userId.equals(userId))) {
    return {historyId, isQueued: false};
  }
  // The same owner and link checks as a fresh request and the resume GET: a retry never joins,
  // or waits on, a conversation that is not this history's or not the caller's.
  if (!(await conversationBelongsTo({conversationId, historyId, userId}))) {
    throw new APIError({status: 404, title: "Conversation not found"});
  }
  const [task, message, queued] = await Promise.all([
    // Both keys are unique (a task's `requestId`, a message's `conversationId` + `requestId`).
    registerHarnessTask().findOneOrNone({
      deleted: {$in: [false, true]},
      requestId: turnRequestId(String(conversationId), requestId),
    }),
    registerHarnessMessage().findOneOrNone({conversationId, requestId}),
    registerHarnessConversation().exists({_id: conversationId, "queued.requestId": requestId}),
  ]);
  const turnTaskId = task?._id ?? message?.turnTaskId;
  return {
    conversationId,
    historyId,
    isQueued: Boolean(queued),
    ...(turnTaskId ? {turnTaskId: String(turnTaskId)} : {}),
  };
};

/**
 * Claims `x-request-id` on the chat before the request has any effect. The first request gets
 * `first` and runs: uploads, key, interrupt, submit. A retry of a request the chat accepted, or
 * one that overlaps it (another instance included), gets `join` with the turn that request
 * started, waiting while it prepares or queues, so it repeats none of those effects. A request
 * whose holder failed (it released the claim) or died (the claim went stale before any turn)
 * runs as `first` instead. `closed` when the client left while waiting.
 */
export const claimChatRequest = async ({
  historyId,
  isClosed,
  requestId,
  staleAfter = DEFAULT_CLAIM_STALE_AFTER,
  userId,
}: {
  historyId: unknown;
  isClosed: () => boolean;
  requestId: string;
  staleAfter?: Duration;
  userId: mongoose.Types.ObjectId | undefined;
}): Promise<ChatRequestClaim> => {
  // Without a history id a retry cannot name the chat it repeats, so there is nothing to claim.
  if (typeof historyId !== "string" || !mongoose.isValidObjectId(historyId)) {
    return unclaimed;
  }
  const chatId = new mongoose.Types.ObjectId(historyId);
  // Keyed by the normalized id, so two spellings of one history (hex letter case) share a claim.
  const key = `${userId ? String(userId) : ""}:${chatId.toHexString()}:${requestId}`;
  while (!isClosed()) {
    const accepted = await acceptedRequestOf({historyId: chatId, requestId, userId});
    if (accepted.turnTaskId && accepted.conversationId) {
      return {
        conversationId: accepted.conversationId,
        historyId: chatId,
        kind: "join",
        turnTaskId: accepted.turnTaskId,
      };
    }
    if (!accepted.isQueued) {
      const now = DateTime.now();
      const claimedAt = now.toJSDate();
      const expiresAt = now.plus(CLAIM_TTL).toJSDate();
      const release = async (): Promise<void> => {
        await GptRequestClaim.deleteOne({claimedAt, key});
      };
      try {
        await GptRequestClaim.create({claimedAt, expiresAt, key});
        return {kind: "first", release};
      } catch (error: unknown) {
        if (!isDuplicateKeyError(error)) {
          throw error;
        }
      }
      const takenOver = await GptRequestClaim.findOneAndUpdate(
        {claimedAt: {$lte: now.minus(staleAfter).toJSDate()}, key},
        {$set: {claimedAt, expiresAt}}
      );
      if (takenOver) {
        return {kind: "first", release};
      }
    }
    await sleep(JOIN_POLL_INTERVAL_MS);
  }
  return {kind: "closed"};
};
