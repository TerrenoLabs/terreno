import type mongoose from "mongoose";

import type {HarnessModels} from "./commit";

type Id = mongoose.Types.ObjectId | string;

/** The models a sensitivity check reads. */
type SensitivityModels = Pick<HarnessModels, "message" | "task" | "trace">;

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
export const isSensitiveTask = async (
  models: SensitivityModels,
  taskId: string
): Promise<boolean> => isAnyTraceSensitive(models, [taskId]);

/**
 * Whether a conversation holds sensitive content: some turn that wrote one of its messages ran
 * under a sensitive trace. A compaction sends those messages (or a summary of them) to its
 * summarizer, so it is sensitive whatever its own trace says.
 */
export const isSensitiveConversation = async (
  models: SensitivityModels,
  conversationId: Id
): Promise<boolean> =>
  isAnyTraceSensitive(
    models,
    ((await models.message.distinct("turnTaskId", {conversationId})) as unknown[]).filter(
      (taskId): taskId is Id => Boolean(taskId)
    )
  );

/**
 * Whether a model call keeps no provider text when it fails (D35): sensitivity is the
 * conversation's, not the turn's. The call is sensitive when its own task's trace is, or when any
 * turn that wrote the conversation ran under a sensitive trace, since every call on it (turn
 * request and fallback, block repair, title, compaction) sends or summarizes that turn's text.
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
