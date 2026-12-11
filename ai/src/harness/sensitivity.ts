import type mongoose from "mongoose";

import type {HarnessModels} from "./commit";
import {loadConversationChain} from "./history";

type Id = mongoose.Types.ObjectId | string;

/** The models a sensitivity check reads. */
type SensitivityModels = Pick<HarnessModels, "conversation" | "message" | "task" | "trace">;

/** Whether any of these tasks writes under a trace marked sensitive. */
const isAnyTraceSensitive = async (models: SensitivityModels, taskIds: Id[]): Promise<boolean> => {
  if (taskIds.length === 0) {
    return false;
  }
  const traceIds: unknown[] = await models.task.distinct("traceId", {_id: {$in: taskIds}});
  const present = traceIds.filter((traceId): traceId is Id => Boolean(traceId));
  if (present.length === 0) {
    return false;
  }
  return (await models.trace.exists({_id: {$in: present}, sensitive: true})) !== null;
};

/** Whether the task's trace is marked sensitive, so its model failures keep no provider text. */
const isSensitiveTask = async (models: SensitivityModels, taskId: string): Promise<boolean> =>
  isAnyTraceSensitive(models, [taskId]);

/**
 * Whether a conversation holds sensitive content: some turn that wrote one of its messages, or one
 * of the messages a fork inherits from its ancestors (each up to its fork seq), ran under a
 * sensitive trace, or it or an ancestor was migrated from a legacy chat with a sensitive reply. Every model call on the conversation sends those messages (or a summary of
 * them), so it is sensitive whatever its own trace says.
 */
const isSensitiveConversation = async (
  models: SensitivityModels,
  conversationId: Id
): Promise<boolean> => {
  const chain = await loadConversationChain({
    conversationId: String(conversationId),
    conversationModel: models.conversation,
  });
  // A chat migrated from the legacy engine carries its legacy turns' sensitivity on the
  // conversation, since their messages have no harness turn to read it from.
  const migrated = await models.conversation.exists({
    _id: {$in: chain.map((link) => link.conversationId)},
    migratedSensitive: true,
  });
  if (migrated !== null) {
    return true;
  }
  const turnTaskIds: Id[] = [];
  for (const link of chain) {
    const found = (await models.message.distinct("turnTaskId", {
      conversationId: link.conversationId,
      ...(link.maxSeq === undefined ? {} : {seq: {$lte: link.maxSeq}}),
    })) as unknown[];
    turnTaskIds.push(...found.filter((taskId): taskId is Id => Boolean(taskId)));
  }
  return isAnyTraceSensitive(models, turnTaskIds);
};

/**
 * Whether a model call keeps no provider text when it fails (D35): sensitivity is the
 * conversation's, not the turn's. The call is sensitive when its own task's trace is, or when any
 * turn that wrote the conversation, or wrote the messages a fork inherits from its ancestors, ran
 * under a sensitive trace, since every call on it (turn request and fallback, block repair, title,
 * compaction) sends or summarizes that turn's text (D41).
 */
export const isSensitiveModelCall = async ({
  conversationId,
  models,
  taskId,
}: {
  conversationId: Id;
  models: SensitivityModels;
  taskId: string;
}): Promise<boolean> =>
  (await isSensitiveTask(models, taskId)) ||
  (await isSensitiveConversation(models, conversationId));
