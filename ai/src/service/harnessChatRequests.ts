import {randomUUID} from "node:crypto";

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
import {chatError} from "./safeLog";

/** How long a claim is kept; by then the request's turn (or queue entry) answers a retry. */
const CLAIM_TTL = Duration.fromObject({days: 1});
/**
 * How long a legacy request whose turn failed answers its repeats with the failure (D86): long
 * enough to cover a client's retries and off-screen deliveries of one send, which reuse its id.
 */
const FAILED_REQUEST_TTL = Duration.fromObject({minutes: 10});
/**
 * A claim its holder has not kept alive in this long belongs to a request that died; a retry
 * takes over. A live holder keeps it alive every third of this, however slow its first part is.
 */
const DEFAULT_CLAIM_STALE_AFTER = Duration.fromObject({minutes: 2});
/** How many times per stale window a holder keeps its claim alive. */
const HEARTBEATS_PER_STALE_WINDOW = 3;
/** How often a retry looks for the turn the request it repeats is starting. */
const JOIN_POLL_INTERVAL_MS = 50;

/** Where a request with this id stands on the chat: its turn, or a queued entry. */
interface AcceptedRequest {
  conversationId?: mongoose.Types.ObjectId;
  historyId: mongoose.Types.ObjectId;
  isQueued: boolean;
  /** Send now: the turn the queued entry stops, recorded when it was queued. */
  stopTurnTaskId?: string;
  turnTaskId?: string;
}

/** A request found waiting in the chat's queue: what its retry acknowledges and applies. */
export interface QueuedChatRequest {
  conversationId: mongoose.Types.ObjectId;
  /** Send now: the turn the request stops, recorded with its acceptance (D64). */
  stopTurnTaskId?: string;
}

/** What a request with an `x-request-id` does: run its effects, join its turn, or stop. */
export type ChatRequestClaim =
  | ({kind: "first"} & HeldRequestClaim)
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

const unclaimed: ChatRequestClaim = {
  fail: async () => false,
  isHeld: async () => true,
  kind: "first",
  release: async () => {},
  stop: () => {},
};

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
    throw chatError({status: 404, title: "Conversation not found"});
  }
  const recorded = await recordedRequestOf({conversationId, requestId});
  return {
    conversationId,
    historyId,
    isQueued: recorded.isQueued,
    ...(recorded.stopTurnTaskId ? {stopTurnTaskId: recorded.stopTurnTaskId} : {}),
    ...(recorded.turnTaskId ? {turnTaskId: recorded.turnTaskId} : {}),
  };
};

/** What the conversation has committed for a request: the turn it started, or its queued entry. */
const recordedRequestOf = async ({
  conversationId,
  requestId,
}: {
  conversationId: mongoose.Types.ObjectId;
  requestId: string;
}): Promise<{isQueued: boolean; stopTurnTaskId?: string; turnTaskId?: string}> => {
  // The queue is read first, then the turn: a queued entry leaves the queue in the transaction
  // that starts its turn, so a request that moved from one to the other between the reads is
  // still found in one of them. Read together, the queue could be read after that commit and the
  // turn before it, and an accepted request would look refused (D84).
  const queued = await registerHarnessConversation()
    .findById(conversationId)
    .select({queued: 1})
    .lean();
  const [task, message] = await Promise.all([
    // Both keys are unique (a task's `requestId`, a message's `conversationId` + `requestId`).
    registerHarnessTask().findOneOrNone({
      deleted: {$in: [false, true]},
      requestId: turnRequestId(String(conversationId), requestId),
    }),
    registerHarnessMessage().findOneOrNone({conversationId, requestId}),
  ]);
  const turnTaskId = task?._id ?? message?.turnTaskId;
  const entry = queued?.queued?.find((submission) => submission.requestId === requestId);
  return {
    isQueued: Boolean(entry),
    ...(entry?.stopTurnTaskId ? {stopTurnTaskId: entry.stopTurnTaskId} : {}),
    ...(turnTaskId ? {turnTaskId: String(turnTaskId)} : {}),
  };
};

/**
 * Whether the conversation committed the request with `requestId` (a started turn, a message or a
 * queued entry), whatever the call that committed it returned. A request it committed was
 * accepted, so it is never reported as refused (D83). A state that cannot be read counts as
 * committed: `refused` promises nothing was recorded, so it is only sent when that is known.
 */
export const isRequestRecorded = async ({
  conversationId,
  requestId,
}: {
  conversationId: mongoose.Types.ObjectId;
  requestId: string;
}): Promise<boolean> => {
  try {
    const recorded = await recordedRequestOf({conversationId, requestId});
    return recorded.isQueued || recorded.turnTaskId !== undefined;
  } catch {
    return true;
  }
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
  onQueued,
  requestId,
  staleAfter = DEFAULT_CLAIM_STALE_AFTER,
  userId,
}: {
  historyId: unknown;
  isClosed: () => boolean;
  /**
   * Called once when the request is found queued: the retry acknowledges it as the first
   * request did, since the first request's acknowledgement may never have reached the client,
   * and applies the Send now stop the first request may have died before making.
   */
  onQueued?: (queued: QueuedChatRequest) => Promise<void> | void;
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
  const read = async (): Promise<
    ChatRequestClaim | ({kind: "queued"} & QueuedChatRequest) | undefined
  > => {
    const accepted = await acceptedRequestOf({historyId: chatId, requestId, userId});
    if (accepted.turnTaskId && accepted.conversationId) {
      return {
        conversationId: accepted.conversationId,
        historyId: chatId,
        kind: "join",
        turnTaskId: accepted.turnTaskId,
      };
    }
    if (!accepted.isQueued || !accepted.conversationId) {
      return undefined;
    }
    return {
      conversationId: accepted.conversationId,
      kind: "queued",
      ...(accepted.stopTurnTaskId ? {stopTurnTaskId: accepted.stopTurnTaskId} : {}),
    };
  };
  let isAcknowledged = false;
  while (!isClosed()) {
    const found = await claimUnlessFound({key, read, staleAfter});
    if (found === undefined) {
      await sleep(JOIN_POLL_INTERVAL_MS);
      continue;
    }
    if (found.kind !== "queued") {
      return found;
    }
    if (!isAcknowledged) {
      isAcknowledged = true;
      const {kind: _kind, ...queued} = found;
      await onQueued?.(queued);
    }
    await sleep(JOIN_POLL_INTERVAL_MS);
  }
  return {kind: "closed"};
};

/** A claim a request holds: kept alive until it is released or stopped. */
export interface HeldRequestClaim {
  /**
   * Whether this request still holds its claim: one whose heartbeat went stale (a stalled
   * process) can be taken over by a retry, which then runs the request's effects in its place.
   */
  isHeld: () => Promise<boolean>;
  /**
   * Turns the claim into a short-lived failure marker (`failedAt`) while this request still holds
   * it: a repeat of the request gets the failure instead of running (D86). False when another
   * request took the claim over, which then answers the send.
   */
  fail: () => Promise<boolean>;
  /** Stops keeping the claim alive and frees it, for a request that failed before acceptance. */
  release: () => Promise<void>;
  /** Stops keeping the claim alive and leaves it, for a request whose acceptance answers retries. */
  stop: () => void;
}

/**
 * The one step of every claim loop: what `read` finds for the request (its turn, reply or
 * queued entry), or else the claim, taken or taken over. `read` runs again once the claim is
 * taken, and the claim is released when it finds something: a holder that committed its work and
 * released between the first read and the claim must not leave its request to run twice.
 */
const claimUnlessFound = async <T>({
  key,
  read,
  staleAfter,
}: {
  key: string;
  read: () => Promise<T | undefined>;
  staleAfter: Duration;
}): Promise<T | ({kind: "first"} & HeldRequestClaim) | undefined> => {
  const found = await read();
  if (found !== undefined) {
    return found;
  }
  const held = await takeRequestClaim({key, staleAfter});
  if (!held) {
    return undefined;
  }
  let after: T | undefined;
  try {
    after = await read();
  } catch (error: unknown) {
    // The caller never gets the handles, so nothing else would stop the heartbeat or free the claim.
    await held.release().catch(() => undefined);
    throw error;
  }
  if (after !== undefined) {
    await held.release();
    return after;
  }
  return {kind: "first", ...held};
};

/**
 * Takes the claim on `key`, or takes over one whose holder went stale, under a new holder id.
 * The holder keeps it alive every third of `staleAfter` until it releases or stops, so a live
 * request is never taken over however long its first part takes. Undefined while another
 * request holds it.
 */
const takeRequestClaim = async ({
  key,
  staleAfter,
}: {
  key: string;
  staleAfter: Duration;
}): Promise<HeldRequestClaim | undefined> => {
  const holder = randomUUID();
  const now = DateTime.now();
  const claimedAt = now.toJSDate();
  const expiresAt = now.plus(CLAIM_TTL).toJSDate();
  let isTaken = false;
  try {
    await GptRequestClaim.create({claimedAt, expiresAt, holder, key});
    isTaken = true;
  } catch (error: unknown) {
    if (!isDuplicateKeyError(error)) {
      throw error;
    }
  }
  if (!isTaken) {
    // A failure marker is never taken over while it stands; one past its expiry that Mongo's TTL
    // sweep has not removed yet is taken over and stops being a marker.
    const takenOver = await GptRequestClaim.findOneAndUpdate(
      {
        $or: [
          {claimedAt: {$lte: now.minus(staleAfter).toJSDate()}, failedAt: {$exists: false}},
          {expiresAt: {$lte: claimedAt}, failedAt: {$exists: true}},
        ],
        key,
      },
      {$set: {claimedAt, expiresAt, holder}, $unset: {failedAt: 1}}
    );
    if (!takenOver) {
      return undefined;
    }
  }
  const heartbeat = setInterval(
    () => {
      GptRequestClaim.updateOne({holder, key}, {$set: {claimedAt: DateTime.now().toJSDate()}}).then(
        (kept) => {
          // Taken over (the holder missed its window): nothing left to keep alive.
          if (kept.matchedCount === 0) {
            clearInterval(heartbeat);
          }
        },
        () => {
          // A missed beat is retried on the next one; the claim stays the holder's until stale.
        }
      );
    },
    Math.max(1, staleAfter.toMillis() / HEARTBEATS_PER_STALE_WINDOW)
  );
  heartbeat.unref?.();
  const stop = (): void => {
    clearInterval(heartbeat);
  };
  return {
    fail: async (): Promise<boolean> => {
      stop();
      const failedAt = DateTime.now();
      const marked = await GptRequestClaim.updateOne(
        {holder, key},
        {
          $set: {
            claimedAt: failedAt.toJSDate(),
            expiresAt: failedAt.plus(FAILED_REQUEST_TTL).toJSDate(),
            failedAt: failedAt.toJSDate(),
          },
          // No holder: nothing keeps the marker alive or releases it; it expires.
          $unset: {holder: 1},
        }
      );
      return marked.matchedCount > 0;
    },
    isHeld: async (): Promise<boolean> => Boolean(await GptRequestClaim.exists({holder, key})),
    release: async (): Promise<void> => {
      stop();
      // Only this holder's claim: one taken over since belongs to the request that took it.
      await GptRequestClaim.deleteOne({holder, key});
    },
    stop,
  };
};

/** The claim key of a legacy request: its owner, history and `x-request-id`. */
const legacyClaimKey = ({
  chatId,
  requestId,
  userId,
}: {
  chatId: mongoose.Types.ObjectId;
  requestId: string;
  userId: mongoose.Types.ObjectId | undefined;
}): string =>
  // Its own key space: a legacy claim never stands for a durable request with the same id.
  `legacy:${userId ? String(userId) : ""}:${chatId.toHexString()}:${requestId}`;

/**
 * Where a legacy request's claim stands, for a resume that follows the request before its turn
 * saved a row (D86): `live` while a holder keeps it alive, `failed` while its failure marker
 * stands, else `none` (released, gone stale, or expired).
 */
export const legacyRequestClaimState = async ({
  historyId,
  requestId,
  staleAfter = DEFAULT_CLAIM_STALE_AFTER,
  userId,
}: {
  historyId: mongoose.Types.ObjectId;
  requestId: string;
  staleAfter?: Duration;
  userId: mongoose.Types.ObjectId | undefined;
}): Promise<"failed" | "live" | "none"> => {
  const now = DateTime.now();
  // The key is unique, so this is the claim or none.
  const [claim] = await GptRequestClaim.find({
    key: legacyClaimKey({chatId: historyId, requestId, userId}),
  })
    .limit(1)
    .lean();
  if (!claim) {
    return "none";
  }
  if (claim.failedAt) {
    // Read as gone once expired: Mongo's TTL sweep runs about once a minute.
    return claim.expiresAt > now.toJSDate() ? "failed" : "none";
  }
  return claim.claimedAt > now.minus(staleAfter).toJSDate() ? "live" : "none";
};

/** What a legacy `/gpt/prompt` with an `x-request-id` does: run, stream the reply, or stop. */
export type LegacyRequestClaim =
  | ({kind: "first"} & HeldRequestClaim)
  | {history: GptHistoryDocument; kind: "reply"}
  /**
   * The request's turn failed with nothing saved under its id, within `FAILED_REQUEST_TTL`: the
   * repeat is answered with the failure, not run again (D86). `history` is the chat, if saved.
   */
  | {history: GptHistoryDocument | null; kind: "failed"}
  | {kind: "closed"}
  | {kind: "unclaimed"};

/**
 * Claims a legacy `/gpt/prompt` on its owner, history and `x-request-id` before it saves
 * anything, so two instances retrying one submission run it once (D53). A request that finds
 * the claim taken waits for the reply row the holder saves (keyed by `streamId`) and streams it;
 * when the holder failed (it released the claim) or died (it stopped keeping the claim alive and
 * it went stale), it runs (D57). A request whose turn failed leaves a marker instead of a reply
 * (`HeldRequestClaim.fail`): until it expires a repeat gets `failed`, since a failed legacy turn
 * keeps no row under the request id and would otherwise run again (D86).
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
  const key = legacyClaimKey({chatId, requestId, userId});
  const read = async (): Promise<LegacyRequestClaim | undefined> => {
    const owned = {_id: chatId, ...(userId ? {userId} : {})};
    const history = await GptHistory.findOneOrNone({...owned, "prompts.streamId": requestId});
    if (history) {
      return {history, kind: "reply"};
    }
    // Read as gone once expired: Mongo's TTL sweep runs about once a minute.
    const isFailed = await GptRequestClaim.exists({
      expiresAt: {$gt: DateTime.now().toJSDate()},
      failedAt: {$exists: true},
      key,
    });
    return isFailed ? {history: await GptHistory.findOneOrNone(owned), kind: "failed"} : undefined;
  };
  while (!isClosed()) {
    const found = await claimUnlessFound({key, read, staleAfter});
    if (found) {
      return found;
    }
    await sleep(JOIN_POLL_INTERVAL_MS);
  }
  return {kind: "closed"};
};
