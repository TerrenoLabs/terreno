import type {HarnessConversationDocument} from "../types/harness";
import {AGENT_TURN_TASK_NAME} from "./agentTaskNames";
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

/** How far `turnRequiresApiKey` follows a task's owners up to the turn that started it. */
const OWNER_DEPTH_LIMIT = 8;

/**
 * Whether the turn a task belongs to runs on the caller's key. A turn records the requirement
 * its submission had when it was accepted (`input.requiresApiKey`), so a keyed request that
 * runs first (a Send now) never moves a prompt accepted without a key onto one. A task a turn
 * started (a tool call, a subagent, a compaction) reads its turn's. A turn from before the
 * field, a task no turn started, or no task at all reads the conversation's flag, which stays
 * set once any keyed turn starts: the chat's default for later requests.
 */
export const turnRequiresApiKey = async ({
  conversation,
  models,
  taskId,
}: {
  conversation: Pick<HarnessConversationDocument, "requiresApiKey">;
  models: Pick<HarnessModels, "task">;
  taskId: string | undefined;
}): Promise<boolean> => {
  let current = taskId;
  for (let depth = 0; current && depth < OWNER_DEPTH_LIMIT; depth++) {
    const record = await models.task
      .findById(current)
      .select({input: 1, name: 1, ownership: 1})
      .lean();
    // Only a turn's own snapshot counts: another task's input is a host's or a model's.
    const snapshot =
      record?.name === AGENT_TURN_TASK_NAME
        ? (record.input as {requiresApiKey?: unknown} | undefined)?.requiresApiKey
        : undefined;
    if (typeof snapshot === "boolean") {
      return snapshot;
    }
    current =
      record?.ownership?.kind === "task" && record.ownership.id
        ? String(record.ownership.id)
        : undefined;
  }
  return Boolean(conversation.requiresApiKey);
};
