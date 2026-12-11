import {HARNESS_MESSAGE_ROLES} from "../types/harness";
import type {HarnessModels} from "./commit";
import {toolPartRefsOf, unansweredCalls} from "./toolModelOutput";

/**
 * Mark assistant messages from this turn aborted when they still contain a tool call
 * with no stored result. The next request skips those messages, so a provider never
 * sees a tool call without its tool result.
 */
export const markUnansweredToolCallsAborted = async ({
  conversationId,
  models,
  turnTaskId,
}: {
  conversationId: string;
  models: HarnessModels;
  turnTaskId: string;
}): Promise<void> => {
  // Plain rows, so each part keeps one identity for the pairing below.
  const messages = await models.message.find({conversationId, turnTaskId}).sort({seq: 1}).lean();
  // Each call is matched to its own result by order (D40), so a later step's call that reuses an
  // id an earlier step answered is still unanswered.
  const open = new Set<object>(
    unansweredCalls(toolPartRefsOf(messages.filter((message) => !message.aborted)))
  );
  const orphanIds = messages
    .filter((message) => message.role === HARNESS_MESSAGE_ROLES.assistant && !message.aborted)
    .filter((message) => message.parts.some((part) => open.has(part)))
    .map((message) => message._id);
  if (orphanIds.length === 0) {
    return;
  }
  await models.message.updateMany({_id: {$in: orphanIds}}, {$set: {aborted: true}});
};
