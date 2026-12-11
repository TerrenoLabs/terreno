import {APIError} from "@terreno/api";
import {DateTime, Duration} from "luxon";
import mongoose from "mongoose";

import {registerHarnessConversation} from "../harness/models/harnessConversation";
import {registerHarnessMessage} from "../harness/models/harnessMessage";
import {registerHarnessTask} from "../harness/models/harnessTask";
import {turnRequestId} from "../harness/turnRequests";
import {GptHistory} from "../models/gptHistory";
import {GptRequestClaim} from "../models/gptRequestClaim";
import type {GptHistoryDocument} from "../types";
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
      const release = await takeRequestClaim({key, staleAfter});
      if (release) {
        return {kind: "first", release};
      }
    }
    await sleep(JOIN_POLL_INTERVAL_MS);
  }
  return {kind: "closed"};
};

/**
 * Takes the claim on `key`, or takes over one whose holder went stale. Returns the release of
 * the claim taken, or undefined while another request holds it.
 */
export const takeRequestClaim = async ({
  key,
  staleAfter = DEFAULT_CLAIM_STALE_AFTER,
}: {
  key: string;
  staleAfter?: Duration;
}): Promise<(() => Promise<void>) | undefined> => {
  const now = DateTime.now();
  const claimedAt = now.toJSDate();
  const expiresAt = now.plus(CLAIM_TTL).toJSDate();
  const release = async (): Promise<void> => {
    await GptRequestClaim.deleteOne({claimedAt, key});
  };
  try {
    await GptRequestClaim.create({claimedAt, expiresAt, key});
    return release;
  } catch (error: unknown) {
    if (!isDuplicateKeyError(error)) {
      throw error;
    }
  }
  const takenOver = await GptRequestClaim.findOneAndUpdate(
    {claimedAt: {$lte: now.minus(staleAfter).toJSDate()}, key},
    {$set: {claimedAt, expiresAt}}
  );
  return takenOver ? release : undefined;
};

/** What a legacy `/gpt/prompt` with an `x-request-id` does: run, stream the reply, or stop. */
export type LegacyRequestClaim =
  | {kind: "first"; release: () => Promise<void>}
  | {history: GptHistoryDocument; kind: "reply"}
  | {kind: "closed"}
  | {kind: "unclaimed"};

/**
 * Claims a legacy `/gpt/prompt` on its owner, history and `x-request-id` before it saves
 * anything, so two instances retrying one submission run it once (D53). A request that finds
 * the claim taken waits for the reply row the holder saves (keyed by `streamId`) and streams it;
 * when the holder failed (it released the claim) or died (the claim went stale), it runs.
 */
export const claimLegacyRequest = async ({
  historyId,
  isClosed,
  requestId,
  staleAfter = DEFAULT_CLAIM_STALE_AFTER,
  userId,
}: {
  historyId: unknown;
  isClosed: () => boolean;
  requestId: string | undefined;
  staleAfter?: Duration;
  userId: mongoose.Types.ObjectId | undefined;
}): Promise<LegacyRequestClaim> => {
  if (!requestId || typeof historyId !== "string" || !mongoose.isValidObjectId(historyId)) {
    return {kind: "unclaimed"};
  }
  const chatId = new mongoose.Types.ObjectId(historyId);
  // Its own key space: a legacy claim never stands for a durable request with the same id.
  const key = `legacy:${userId ? String(userId) : ""}:${chatId.toHexString()}:${requestId}`;
  while (!isClosed()) {
    const history = await GptHistory.findOneOrNone({
      _id: chatId,
      "prompts.streamId": requestId,
      ...(userId ? {userId} : {}),
    });
    if (history) {
      return {history, kind: "reply"};
    }
    const release = await takeRequestClaim({key, staleAfter});
    if (release) {
      return {kind: "first", release};
    }
    await sleep(JOIN_POLL_INTERVAL_MS);
  }
  return {kind: "closed"};
};
