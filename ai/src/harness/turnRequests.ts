import type {HarnessApiKeySource, HarnessConversationDocument} from "../types/harness";
import {AGENT_TURN_TASK_NAME} from "./agentTaskNames";
import type {HarnessModels} from "./commit";

/** Turn `requestId`s are namespaced so two conversations can reuse a caller's key. */
export const turnRequestId = (conversationId: string, requestId: string): string =>
  `harness-conversation:${conversationId}:${requestId}`;

/** The id a turn was submitted with, from its task's `requestId`, or undefined for other tasks. */
const submittedRequestIdOf = ({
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
const turnSubmittedRequestIdOf = async ({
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

/** How far `turnKeyBinding` follows a task's owners up to the turn that started it. */
const OWNER_DEPTH_LIMIT = 8;

/**
 * Where a task's key comes from: the submitted turn that owns it, followed through its owners as
 * `turnRequiresApiKey` follows them. A tool call, a compaction or a subagent's turn (on its own
 * conversation) reads its owning turn's requirement, and its key from that turn's conversation and
 * the id that turn was submitted with, so it gets the key bound in memory to the owning turn's
 * request (D78).
 *
 * A turn records the requirement its submission had when it was accepted (`input.requiresApiKey`),
 * so a keyed request that runs first (a Send now) never moves a prompt accepted without a key onto
 * one. A turn from before the field, a task no turn started, or no task at all reads the
 * conversation's flag, which stays set once any keyed turn starts, and the task's (or its
 * owner's) submitted id.
 */
export interface TurnKeyBinding {
  /** The conversation the key is bound to: the owning turn's. */
  conversationId: string;
  /** The id the owning turn was submitted with. */
  requestId?: string;
  requiresApiKey: boolean;
}

/** The binding of the submitted turn `taskId` belongs to, following its owners and origin. */
const owningTurnBinding = async ({
  models,
  taskId,
}: {
  models: Pick<HarnessModels, "task">;
  taskId: string | undefined;
}): Promise<TurnKeyBinding | undefined> => {
  let current = taskId;
  for (let depth = 0; current && depth < OWNER_DEPTH_LIMIT; depth++) {
    const record = await models.task
      .findById(current)
      .select({input: 1, name: 1, ownership: 1, requestId: 1})
      .lean();
    const input = record?.input as
      | {conversationId?: unknown; requiresApiKey?: unknown; turnTaskId?: unknown}
      | undefined;
    if (
      record?.name === AGENT_TURN_TASK_NAME &&
      typeof input?.requiresApiKey === "boolean" &&
      typeof input.conversationId === "string"
    ) {
      const requestId = submittedRequestIdOf({
        conversationId: input.conversationId,
        taskRequestId: record.requestId,
      });
      return {
        conversationId: input.conversationId,
        requiresApiKey: input.requiresApiKey,
        ...(requestId ? {requestId} : {}),
      };
    }
    // A background compaction names the turn that started it (`CompactionInput.turnTaskId`); any
    // other task is followed up through the task that owns it.
    const origin =
      record?.name !== AGENT_TURN_TASK_NAME && typeof input?.turnTaskId === "string"
        ? input.turnTaskId
        : undefined;
    current =
      origin ??
      (record?.ownership?.kind === "task" && record.ownership.id
        ? String(record.ownership.id)
        : undefined);
  }
  return undefined;
};

export const turnKeyBinding = async ({
  conversation,
  models,
  taskId,
}: {
  conversation: Pick<HarnessConversationDocument, "_id" | "requiresApiKey"> &
    Partial<Pick<HarnessConversationDocument, "ownership">>;
  models: Pick<HarnessModels, "task">;
  taskId: string | undefined;
}): Promise<TurnKeyBinding> => {
  const own = await owningTurnBinding({models, taskId});
  if (own) {
    return own;
  }
  // A subagent's conversation is owned by the task that started it: work on it that no turn
  // started (a compaction from before compactions named their turn) is bound to that task's turn,
  // never read as unkeyed because the subagent's conversation carries no flag of its own.
  if (conversation.ownership?.kind === "task" && conversation.ownership.id) {
    const owner = await owningTurnBinding({models, taskId: String(conversation.ownership.id)});
    if (owner) {
      return owner;
    }
  }
  const conversationId = String(conversation._id);
  const requestId = taskId
    ? await turnSubmittedRequestIdOf({conversationId, models, taskId})
    : undefined;
  return {
    conversationId,
    requiresApiKey: Boolean(conversation.requiresApiKey),
    ...(requestId ? {requestId} : {}),
  };
};

/** The key the first source holds for `binding`, or undefined when no source in this process does. */
export const apiKeyFor = ({
  binding,
  sources,
}: {
  binding: TurnKeyBinding;
  sources: ReadonlyArray<HarnessApiKeySource>;
}): string | undefined => {
  for (const source of sources) {
    const apiKey = source({
      conversationId: binding.conversationId,
      ...(binding.requestId ? {requestId: binding.requestId} : {}),
    });
    if (apiKey) {
      return apiKey;
    }
  }
  return undefined;
};
