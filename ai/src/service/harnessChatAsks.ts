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
import {type AskIdentity, askIdentityOf} from "./askIdentity";
import {approvalAskInput, approvalResponseOf, askKindFromToolName, parseAsk} from "./asks";
import {settleLatestAskRow} from "./gptProjection";

/**
 * The ask a pending tool call stands for: the model's `ask_<kind>` call, or a server-made approval.
 * Its `AskIdentity` names the chat, the turn that asked and the call.
 */
export type HarnessAsk = Ask &
  AskIdentity & {
    origin?: AskOrigin;
    simple: SimpleCard;
    toolName?: string;
  };

/**
 * The ask the conversation waits on, or undefined when the pending call is not an ask this
 * chat offers (asks turned off since, or an input that no longer parses).
 */
export const askOfPendingCall = ({
  askingTurn,
  historyId,
  options,
  pending,
}: {
  /**
   * The turn that asked when the pending call does not record it: the turn that just paused on
   * it, or undefined for a call restored or migrated without one. Never a later answering turn.
   */
  askingTurn: string | undefined;
  historyId: {toString(): string};
  options: GptRouteOptions;
  pending: HarnessPendingToolCall;
}): HarnessAsk | undefined => {
  const {toolName} = pending;
  // The ask belongs to the turn that made the call, never to a later turn that restores it.
  const asker = askIdentityOf({
    historyId,
    toolCallId: askIdOf(pending),
    turnTaskId: pending.turnTaskId ?? askingTurn,
  });
  const {toolCallId} = asker;
  try {
    if (pending.kind === "approval") {
      const ask: Ask = {
        input: approvalAskInput({
          asks: options.asks,
          description: options.tools?.[toolName]?.description,
          input: pending.input,
          // Built for the screen of the turn that asked, as the legacy engine does.
          surface: pending.surface === "compact" ? "compact" : "full",
          toolName,
        }),
        kind: "confirm",
      };
      return {
        ...ask,
        origin: "approval",
        simple: toSimpleCard({...ask, toolCallId}),
        toolName,
        ...asker,
      };
    }
    const kind = askKindFromToolName(toolName);
    if (!kind) {
      return undefined;
    }
    const ask = parseAsk({input: pending.input, kind});
    return {...ask, simple: toSimpleCard({...ask, toolCallId}), ...asker};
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
  session,
}: {
  /** The ask, with the chat it belongs to and the turn an answer names (D55). */
  ask: HarnessAsk;
  /** The transaction of the turn's outcome commit, when written from a finalizer. */
  session?: mongoose.ClientSession;
}): Promise<void> => {
  const {historyId, input, kind, origin, simple, toolCallId, toolName, turnTaskId} = ask;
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
          ...(turnTaskId ? {turnTaskId} : {}),
          ...(origin ? {approvalId: toolCallId, origin, toolName} : {}),
        },
      },
    },
    session ? {session} : {}
  );
};

/** The id clients know the pending call's ask by. */
export const askIdOf = (pending: HarnessPendingToolCall): string =>
  pending.askId ?? pending.toolCallId;

/**
 * Clears the pending ask once it is answered or cancelled. With `rowStatus`, the ask's display row
 * is settled too: the projection settles the rows of asks the harness made, but not a row the
 * legacy engine wrote for an ask a migrated conversation answers (an approval, by its approval id).
 */
export const clearPendingAsk = async ({
  created,
  historyId,
  rowStatus,
  session,
  toolCallId,
}: {
  historyId: mongoose.Types.ObjectId;
  rowStatus?: "answered" | "cancelled";
  toolCallId: string;
} & (
  | {
      created?: undefined;
      /**
       * The transaction that claims the answered call and starts its turn (`startWrites`): only
       * there is the ask with this id surely the consumed one, since a provider can reuse it.
       */
      session: mongoose.ClientSession;
    }
  | {
      /** When the ask that was read was made: a later ask that reuses its id is left alone. */
      created: Date;
      session?: undefined;
    }
)): Promise<void> => {
  // Fenced to the one ask being settled, never to its provider id alone (D45).
  const cleared = await GptHistory.updateOne(
    {
      _id: historyId,
      "pendingAsk.toolCallId": toolCallId,
      ...(created ? {"pendingAsk.created": created} : {}),
    },
    {$unset: {pendingAsk: 1}},
    session ? {session} : {}
  );
  if (!rowStatus || (created && cleared.modifiedCount === 0)) {
    return;
  }
  await settleLatestAskRow({historyId, session, status: rowStatus, toolCallId});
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
