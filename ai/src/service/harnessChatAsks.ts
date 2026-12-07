import {
  ASK_CANCEL_REASONS,
  type Ask,
  type AskResponse,
  type AskValidationError,
  type SimpleCard,
  toSimpleCard,
  validateAskResponse,
} from "@terreno/blocks";
import {DateTime} from "luxon";
import type mongoose from "mongoose";

import {registerHarnessConversation} from "../harness/models/harnessConversation";
import {GptHistory} from "../models/gptHistory";
import type {GptRouteOptions} from "../types";
import type {HarnessPendingToolCall} from "../types/harness";
import type {AskOrigin} from "../types/index";
import {invalidAskResponseError} from "./askFiles";
import {approvalAskInput, approvalResponseOf, askKindFromToolName, parseAsk} from "./asks";

/** The ask a pending tool call stands for: the model's `ask_<kind>` call, or a server-made approval. */
export type HarnessAsk = Ask & {
  origin?: AskOrigin;
  simple: SimpleCard;
  toolCallId: string;
  toolName?: string;
};

/**
 * The ask the conversation waits on, or undefined when the pending call is not an ask this
 * chat offers (asks turned off since, or an input that no longer parses).
 */
export const askOfPendingCall = ({
  options,
  pending,
}: {
  options: GptRouteOptions;
  pending: HarnessPendingToolCall;
}): HarnessAsk | undefined => {
  const {toolCallId, toolName} = pending;
  try {
    if (pending.kind === "approval") {
      const ask: Ask = {
        input: approvalAskInput({
          asks: options.asks,
          description: options.tools?.[toolName]?.description,
          input: pending.input,
          surface: "full",
          toolName,
        }),
        kind: "confirm",
      };
      return {
        ...ask,
        origin: "approval",
        simple: toSimpleCard({...ask, toolCallId}),
        toolCallId,
        toolName,
      };
    }
    const kind = askKindFromToolName(toolName);
    if (!kind) {
      return undefined;
    }
    const ask = parseAsk({input: pending.input, kind});
    return {...ask, simple: toSimpleCard({...ask, toolCallId}), toolCallId};
  } catch {
    return undefined;
  }
};

/** Throws the 400 for an answer that does not fit the ask. */
export const assertValidAnswer = ({
  ask,
  response,
}: {
  ask: HarnessAsk;
  response: Record<string, unknown>;
}): void => {
  const fields: AskValidationError[] = validateAskResponse({
    input: ask.input,
    kind: ask.kind,
    response,
  });
  if (fields.length > 0) {
    throw invalidAskResponseError(fields);
  }
};

/**
 * The tool result the harness records for an answer: the answer itself for an ask the model
 * made, and `{approved, reason?}` for an approval, which the harness reads to run the tool.
 */
export const toolResultOfAnswer = ({
  answer,
  pending,
}: {
  answer: AskResponse;
  pending: HarnessPendingToolCall;
}): unknown => (pending.kind === "approval" ? approvalResponseOf(answer) : answer);

/** The result that cancels a pending call because the user sent a message instead. */
export const cancelResultOf = (pending: HarnessPendingToolCall): unknown =>
  pending.kind === "approval"
    ? {approved: false, reason: ASK_CANCEL_REASONS.userSentMessage}
    : {action: "cancel", reason: ASK_CANCEL_REASONS.userSentMessage};

/** Records the ask on the history so clients can list it and answer after a reload. */
export const writePendingAsk = async ({
  ask,
  historyId,
}: {
  ask: HarnessAsk;
  historyId: mongoose.Types.ObjectId;
}): Promise<void> => {
  const {input, kind, origin, simple, toolCallId, toolName} = ask;
  await GptHistory.updateOne(
    {_id: historyId},
    {
      $set: {
        pendingAsk: {
          created: DateTime.now().toJSDate(),
          input,
          kind,
          promptIndex: 0,
          responseMessages: [],
          simple,
          toolCallId,
          ...(origin ? {approvalId: toolCallId, origin, toolName} : {}),
        },
      },
    }
  );
};

/** Clears the pending ask once it is answered or cancelled. */
export const clearPendingAsk = async ({
  historyId,
  toolCallId,
}: {
  historyId: mongoose.Types.ObjectId;
  toolCallId: string;
}): Promise<void> => {
  await GptHistory.updateOne(
    {_id: historyId, "pendingAsk.toolCallId": toolCallId},
    {$unset: {pendingAsk: 1}}
  );
};

/**
 * Drops a history's pending ask when the conversation no longer waits on it, for instance when
 * a queued prompt started and settled the ask. Returns the stale ask's tool call id, if any.
 */
export const clearStalePendingAsk = async ({
  conversationId,
  historyId,
}: {
  conversationId: mongoose.Types.ObjectId;
  historyId: mongoose.Types.ObjectId;
}): Promise<string | undefined> => {
  const history = await GptHistory.findById(historyId).select({pendingAsk: 1}).lean();
  const staleId = history?.pendingAsk?.toolCallId;
  if (!staleId) {
    return undefined;
  }
  const pending = await registerHarnessConversation()
    .findById(conversationId)
    .select({pendingToolCall: 1})
    .lean();
  if (pending?.pendingToolCall?.toolCallId === staleId) {
    return undefined;
  }
  await clearPendingAsk({historyId, toolCallId: staleId});
  return staleId;
};

/** The call the conversation waits on, read fresh from storage. */
export const loadPendingCall = async (
  conversationId: mongoose.Types.ObjectId
): Promise<HarnessPendingToolCall | undefined> => {
  const conversation = await registerHarnessConversation()
    .findById(conversationId)
    .select({pendingToolCall: 1})
    .lean();
  return conversation?.pendingToolCall ?? undefined;
};
