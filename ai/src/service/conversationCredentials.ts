import {DateTime, Duration} from "luxon";

/** How long a key stays after its last use. */
export const CONVERSATION_API_KEY_TTL = Duration.fromObject({hours: 24});

/**
 * Per-request API keys (`x-ai-api-key`) held in this process only, by conversation id. A key is
 * never written to Mongo, logs or spans, so a turn resumed on another instance asks the client
 * to send it again.
 */
export interface ConversationCredentials {
  /** The key for a conversation, which counts as a use. Undefined once it expired. */
  get: (conversationId: string) => string | undefined;
  /** Forgets a conversation's key. */
  remove: (conversationId: string) => void;
  /** Stores the key, replacing an older one, and restarts its 24 hour clock. */
  set: (args: {apiKey: string; conversationId: string}) => void;
}

interface Entry {
  apiKey: string;
  lastUsedAt: DateTime;
}

export const createConversationCredentials = (): ConversationCredentials => {
  const entries = new Map<string, Entry>();
  const isExpired = (entry: Entry): boolean =>
    DateTime.now().diff(entry.lastUsedAt) > CONVERSATION_API_KEY_TTL;
  const sweep = (): void => {
    for (const [conversationId, entry] of entries) {
      if (isExpired(entry)) {
        entries.delete(conversationId);
      }
    }
  };
  return {
    get: (conversationId) => {
      sweep();
      const entry = entries.get(conversationId);
      if (!entry) {
        return undefined;
      }
      entry.lastUsedAt = DateTime.now();
      return entry.apiKey;
    },
    remove: (conversationId) => {
      entries.delete(conversationId);
    },
    set: ({apiKey, conversationId}) => {
      sweep();
      entries.set(conversationId, {apiKey, lastUsedAt: DateTime.now()});
    },
  };
};
