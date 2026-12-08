import type {HarnessModels} from "./commit";

/** Turn `requestId`s are namespaced so two conversations can reuse a caller's key. */
export const turnRequestId = (conversationId: string, requestId: string): string =>
  `harness-conversation:${conversationId}:${requestId}`;

/** The id a turn was submitted with, from its task's `requestId`, or undefined for other tasks. */
export const submittedRequestIdOf = ({
  conversationId,
  taskRequestId,
}: {
  conversationId: string;
  taskRequestId: string | undefined;
}): string | undefined => {
  const prefix = turnRequestId(conversationId, "");
  return taskRequestId?.startsWith(prefix) ? taskRequestId.slice(prefix.length) : undefined;
};

/**
 * The id the turn a task belongs to was submitted with: the task's own when it is a turn, else
 * that of the turn that started it (a compaction or tool the turn created). Undefined for a task
 * no submitted turn started, such as a background compaction.
 */
export const turnSubmittedRequestIdOf = async ({
  conversationId,
  models,
  taskId,
}: {
  conversationId: string;
  models: Pick<HarnessModels, "task">;
  taskId: string;
}): Promise<string | undefined> => {
  const record = await models.task.findById(taskId).select({ownership: 1, requestId: 1}).lean();
  const own = submittedRequestIdOf({conversationId, taskRequestId: record?.requestId});
  if (own || record?.ownership?.kind !== "task" || !record.ownership.id) {
    return own;
  }
  const owner = await models.task.findById(record.ownership.id).select({requestId: 1}).lean();
  return submittedRequestIdOf({conversationId, taskRequestId: owner?.requestId});
};
