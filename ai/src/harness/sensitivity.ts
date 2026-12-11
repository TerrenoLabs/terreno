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

/** What a task last learned of its conversation's sensitivity, and the conversation seq it read. */
interface TaskSensitivity {
  conversationId: string;
  isSensitive: boolean;
  seq: number;
}

/** Most tasks a process remembers at once; the oldest is forgotten first. */
const TASK_SENSITIVITY_LIMIT = 10_000;

/**
 * Per task, for the run: the conversation's whole chain is read once, then only the messages
 * written since. A conversation never becomes less sensitive, so `true` is final. The cache relies
 * on `trace.sensitive` and `migratedSensitive` being written only when the trace or conversation
 * is created: a later write of either has to clear the cache.
 */
const taskSensitivity = new Map<string, TaskSensitivity>();

const rememberTaskSensitivity = (taskId: string, value: TaskSensitivity): void => {
  taskSensitivity.delete(taskId);
  taskSensitivity.set(taskId, value);
  if (taskSensitivity.size > TASK_SENSITIVITY_LIMIT) {
    const oldest = taskSensitivity.keys().next().value;
    if (oldest !== undefined) {
      taskSensitivity.delete(oldest);
    }
  }
};

/** Drops what a task remembered once it ended. */
export const forgetTaskSensitivity = (taskId: string): void => {
  taskSensitivity.delete(taskId);
};

/**
 * Starts a child task created on its parent's conversation from what the parent knows, so the
 * child's first commit reads only the messages written since.
 */
export const inheritTaskSensitivity = ({
  child,
  input,
  parent,
}: {
  child: Id;
  input: unknown;
  parent: {_id: Id; input?: unknown};
}): void => {
  const known = taskSensitivity.get(String(parent._id));
  const conversationId = (input as {conversationId?: unknown} | undefined)?.conversationId;
  if (known && conversationId === known.conversationId) {
    rememberTaskSensitivity(String(child), known);
  }
};

/**
 * `isSensitiveModelCall` for a task that commits many times: the first call reads the
 * conversation and its fork ancestors; later ones read only the turns that wrote messages since
 * (by the conversation's message seq), skipping the task's own. The task's own trace is read
 * by the first call, and never changes.
 */
export const isSensitiveTaskConversation = async ({
  conversationId,
  models,
  taskId,
}: {
  conversationId: string;
  models: SensitivityModels;
  taskId: string;
}): Promise<boolean> => {
  const known = taskSensitivity.get(taskId);
  if (known?.isSensitive && known.conversationId === conversationId) {
    return true;
  }
  // Read first: a message written while the rest is read is read again next time.
  const seq =
    (await models.conversation.findById(conversationId).select({seq: 1}).lean())?.seq ?? 0;
  if (known && known.conversationId === conversationId) {
    if (known.seq >= seq) {
      return false;
    }
    const writers = (await models.message.distinct("turnTaskId", {
      conversationId,
      seq: {$gt: known.seq},
      turnTaskId: {$ne: taskId},
    })) as unknown[];
    const isSensitive = await isAnyTraceSensitive(
      models,
      writers.filter((writer): writer is Id => Boolean(writer))
    );
    rememberTaskSensitivity(taskId, {conversationId, isSensitive, seq});
    return isSensitive;
  }
  const isSensitive = await isSensitiveModelCall({conversationId, models, taskId});
  rememberTaskSensitivity(taskId, {conversationId, isSensitive, seq});
  return isSensitive;
};
