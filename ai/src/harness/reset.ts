import {DateTime} from "luxon";
import mongoose from "mongoose";
import type {HarnessMessageDocument} from "../types/harness";
import {HARNESS_EVENT_TYPES, HARNESS_MESSAGE_ROLES, HARNESS_WHEN_BUSY} from "../types/harness";
import type {HarnessModels} from "./commit";
import {appendEvents, insertMessages} from "./events";
import {allocateSeqs} from "./seqs";

/** Text of the input queued after a reset so the agent starts the fresh context. */
export const RESET_CONTINUE_TEXT = "Continue.";

/**
 * Commit a `reset` boundary covering every message so far, append `context.reset`, and
 * queue the "Continue." input that starts the next turn, all in the caller's transaction.
 * `boundaryRequestId` makes the boundary idempotent: callers check for it first.
 */
export const writeResetBoundary = async ({
  boundaryRequestId,
  conversationId,
  models,
  note,
  session,
}: {
  boundaryRequestId: string;
  conversationId: string;
  models: HarnessModels;
  note: string;
  session: mongoose.ClientSession;
}): Promise<HarnessMessageDocument> => {
  const seq = await allocateSeqs({conversationId, count: 1, models, session});
  const [boundary] = await insertMessages({
    messages: [
      {
        conversationId: new mongoose.Types.ObjectId(conversationId),
        parts: [{coversToSeq: seq - 1, kind: "reset", text: note, type: "boundary"}],
        requestId: boundaryRequestId,
        role: HARNESS_MESSAGE_ROLES.system,
        seq,
      },
    ],
    models,
    session,
  });
  await appendEvents({
    events: [{payload: {boundarySeq: seq}, type: HARNESS_EVENT_TYPES.contextReset}],
    models,
    session,
    streamId: conversationId,
  });
  return boundary as HarnessMessageDocument;
};

/** Queue the "Continue." input that starts the turn after a reset, once per `requestId`. */
export const queueResetContinue = async ({
  conversationId,
  models,
  requestId,
  session,
}: {
  conversationId: string;
  models: HarnessModels;
  requestId: string;
  session: mongoose.ClientSession;
}): Promise<void> => {
  await models.conversation.updateOne(
    {_id: conversationId, "queued.requestId": {$ne: requestId}},
    {
      $push: {
        queued: {
          content: RESET_CONTINUE_TEXT,
          requestId: requestId,
          submittedAt: DateTime.now().toJSDate(),
          whenBusy: HARNESS_WHEN_BUSY.queue,
        },
      },
    },
    {session}
  );
};
