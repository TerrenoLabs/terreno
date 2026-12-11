import {APIError} from "@terreno/api";
import {DateTime} from "luxon";
import type mongoose from "mongoose";

import {historyToolRefsOf, unansweredCalls} from "../harness/toolModelOutput";
import {GptHistory} from "../models/gptHistory";
import type {GptHistoryPrompt} from "../types";
import {onLegacyEngine} from "./legacyEngine";
import {aiLog, clientIdToken, logToken} from "./safeLog";

/** The reason stored on the tool result of a call a stopped turn left unanswered. */
export const INTERRUPTED_TOOL_RESULT = {cancelled: true, reason: "interrupted"} as const;

/**
 * An interrupted result for each tool call in `rows` (from `fromIndex` on) that no result
 * answers. A result answers its own call, paired by order and turn (D40), so a call that reuses
 * an id an earlier call's result already used still gets one.
 */
export const interruptedResultsFor = (
  rows: ReadonlyArray<GptHistoryPrompt>,
  fromIndex = 0
): GptHistoryPrompt[] =>
  unansweredCalls(historyToolRefsOf(rows))
    .filter((index) => index >= fromIndex)
    .map((index) => rows[index] as GptHistoryPrompt)
    .map((call) => ({
      result: INTERRUPTED_TOOL_RESULT,
      text: `Tool result: ${call.toolName}`,
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      type: "tool-result",
    }));

/** How long an interrupting prompt waits for the stopped turn to save, by default. */
const DEFAULT_INTERRUPT_WAIT_MS = 10_000;

/** How often an interrupting prompt checks whether the stopped turn has saved, by default: the
 * resume stream's poll interval. A turn on this instance resolves the wait directly. */
const INTERRUPT_POLL_INTERVAL_MS = 500;

interface RunningTurn {
  controller: AbortController;
  streamId: string;
  /** Settles once the turn has saved its rows and ended its stream. */
  finished: Promise<void>;
}

/**
 * Turns running in this process, by conversation id. An interrupt for a turn here aborts it at
 * once, even before its reply row is saved; a turn on another instance notices the request on
 * its next persist tick. A conversation can hold more than one turn (a request still in setup
 * beside one that streams), so each id keeps a set and an interrupt stops them all.
 */
const runningTurns = new Map<string, Set<RunningTurn>>();

/** Registers a running turn so an interrupt on this instance can abort it without waiting. */
export const registerRunningTurn = ({
  controller,
  historyId,
  streamId,
}: {
  controller: AbortController;
  historyId: string;
  streamId: string;
}): (() => void) => {
  let resolveFinished: (() => void) | undefined;
  const finished = new Promise<void>((resolve) => {
    resolveFinished = resolve;
  });
  const turn = {controller, finished, streamId};
  const turns = runningTurns.get(historyId) ?? new Set<RunningTurn>();
  turns.add(turn);
  runningTurns.set(historyId, turns);
  return (): void => {
    turns.delete(turn);
    if (turns.size === 0 && runningTurns.get(historyId) === turns) {
      runningTurns.delete(historyId);
    }
    resolveFinished?.();
  };
};

/** Whether this instance is running the turn `streamId` of `historyId`. */
export const isTurnRunning = ({
  historyId,
  streamId,
}: {
  historyId: string;
  streamId: string;
}): boolean => [...(runningTurns.get(historyId) ?? [])].some((turn) => turn.streamId === streamId);

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Whether the reply `streamId` of `historyId` is still streaming. */
const isStillStreaming = async (historyId: string, streamId: string): Promise<boolean> => {
  const current = await GptHistory.findById(historyId);
  return current?.prompts.some((p) => p.streamId === streamId && p.status === "streaming") ?? false;
};

/**
 * Saves a reply whose turn never finished stopping (its process died, or it ignored the request):
 * the reply keeps its partial text as `interrupted`, and every tool call it left unanswered gets a
 * cancelled result, so the conversation stays valid for the next turn.
 */
const finalizeAbandonedReply = async (historyId: string, streamId: string): Promise<void> => {
  const history = await GptHistory.findById(historyId);
  if (!history) {
    return;
  }
  const replyIndex = history.prompts.findIndex(
    (p) => p.streamId === streamId && p.status === "streaming"
  );
  if (replyIndex === -1) {
    return;
  }
  const cancelled = interruptedResultsFor(history.prompts, replyIndex);
  const updated = await GptHistory.updateOne(
    onLegacyEngine({_id: history._id, prompts: {$elemMatch: {status: "streaming", streamId}}}),
    {$set: {"prompts.$.interruptRequested": true, "prompts.$.status": "interrupted"}}
  );
  if (updated.modifiedCount === 0 || cancelled.length === 0) {
    return;
  }
  await GptHistory.updateOne(onLegacyEngine({_id: history._id}), {
    $push: {
      prompts: {
        $each: cancelled,
      },
    },
  });
};

/**
 * Stops the reply `historyId` is still streaming, if any, and resolves once that turn has saved
 * what it had: a turn on this instance is aborted at once, one on another instance stops on its
 * next persist tick. After `waitMs` the reply is saved as interrupted here. With no reply
 * streaming (it already finished) this does nothing.
 */
export const interruptRunningTurn = async ({
  historyId,
  pollIntervalMs = INTERRUPT_POLL_INTERVAL_MS,
  userId,
  waitMs = DEFAULT_INTERRUPT_WAIT_MS,
}: {
  historyId: unknown;
  pollIntervalMs?: number;
  userId: mongoose.Types.ObjectId | undefined;
  waitMs?: number;
}): Promise<void> => {
  if (typeof historyId !== "string" || !/^[0-9a-fA-F]{24}$/.test(historyId)) {
    return;
  }
  const history = await GptHistory.findById(historyId);
  if (!history) {
    return;
  }
  if (history.userId.toString() !== userId?.toString()) {
    throw new APIError({status: 403, title: "Not authorized to access this history"});
  }
  // The durable engine owns a migrated chat; its migration already stopped any legacy reply.
  if (history.conversationId) {
    return;
  }
  const locals = [...(runningTurns.get(historyId) ?? [])];
  const reply = history.prompts.findLast((p) => p.status === "streaming");
  const streamId = reply?.streamId ?? locals[0]?.streamId;
  if (!streamId) {
    return;
  }
  await GptHistory.updateOne(
    onLegacyEngine({_id: history._id, prompts: {$elemMatch: {status: "streaming", streamId}}}),
    {$set: {"prompts.$.interruptRequested": true}}
  );
  for (const local of locals) {
    local.controller.abort();
  }
  const deadline = DateTime.now().plus({milliseconds: waitMs});
  if (locals.length > 0) {
    await Promise.race([Promise.all(locals.map((local) => local.finished)), sleep(waitMs)]);
  }
  while (DateTime.now() < deadline && (await isStillStreaming(historyId, streamId))) {
    await sleep(pollIntervalMs);
  }
  if (await isStillStreaming(historyId, streamId)) {
    aiLog.warn("An interrupted turn did not stop in time; saving its reply as interrupted", {
      historyId: logToken(historyId),
      streamId: clientIdToken(streamId),
      waitMs,
    });
    await finalizeAbandonedReply(historyId, streamId);
  }
};
