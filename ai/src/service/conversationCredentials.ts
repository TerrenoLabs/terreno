import {DateTime, Duration} from "luxon";

/** How long a key stays after its last use. */
const CONVERSATION_API_KEY_TTL = Duration.fromObject({hours: 24});

/**
 * Per-request API keys (`x-ai-api-key`) held in this process only, by conversation id. A key is
 * never written to Mongo, logs or spans, so a turn resumed on another instance asks the client
 * to send it again.
 */
export interface ConversationCredentials {
  /**
   * Binds the key a request brought to the turn it starts, so a later request's key never
   * changes that turn. Expires like a conversation's key.
   */
  bindRequest: (args: {apiKey: string; conversationId: string; requestId: string}) => void;
  /** The key for a conversation, which counts as a use. Undefined once it expired. */
  get: (conversationId: string) => string | undefined;
  /** The key bound to a request of a conversation, which counts as a use. */
  getForRequest: (args: {conversationId: string; requestId: string}) => string | undefined;
  /** Forgets a conversation's key. */
  remove: (conversationId: string) => void;
  /** Stores the key, replacing an older one, and restarts its 24 hour clock. */
  set: (args: {apiKey: string; conversationId: string}) => void;
}

interface Entry {
  apiKey: string;
  lastUsedAt: DateTime;
}

const requestKeyOf = ({
  conversationId,
  requestId,
}: {
  conversationId: string;
  requestId: string;
}): string => `${conversationId}\u0000${requestId}`;

/** One store per harness, shared by every route registrar the harness serves. */
const storesByHarness = new WeakMap<object, ConversationCredentials>();

/**
 * The store a set of chat routes uses: `conversationCredentials` when the host passed one, else
 * the one store of the harness, so `addGptRoutes` (SSE turns, the runner's key source) and
 * `addGptHistoryRoutes` (headless turns) read and write the same keys. Without either, a new store.
 */
export const chatCredentialsOf = ({
  conversationCredentials,
  harness,
}: {
  conversationCredentials?: ConversationCredentials;
  harness?: object;
}): ConversationCredentials => {
  if (conversationCredentials) {
    return conversationCredentials;
  }
  if (!harness) {
    return createConversationCredentials();
  }
  const existing = storesByHarness.get(harness);
  if (existing) {
    return existing;
  }
  const created = createConversationCredentials();
  storesByHarness.set(harness, created);
  return created;
};

export const createConversationCredentials = (): ConversationCredentials => {
  const entries = new Map<string, Entry>();
  const requestEntries = new Map<string, Entry>();
  const isExpired = (entry: Entry): boolean =>
    DateTime.now().diff(entry.lastUsedAt) > CONVERSATION_API_KEY_TTL;
  const sweep = (): void => {
    for (const map of [entries, requestEntries]) {
      for (const [key, entry] of map) {
        if (isExpired(entry)) {
          map.delete(key);
        }
      }
    }
  };
  const use = (map: Map<string, Entry>, key: string): string | undefined => {
    sweep();
    const entry = map.get(key);
    if (!entry) {
      return undefined;
    }
    entry.lastUsedAt = DateTime.now();
    return entry.apiKey;
  };
  return {
    bindRequest: ({apiKey, conversationId, requestId}) => {
      sweep();
      requestEntries.set(requestKeyOf({conversationId, requestId}), {
        apiKey,
        lastUsedAt: DateTime.now(),
      });
    },
    get: (conversationId) => use(entries, conversationId),
    getForRequest: (args) => use(requestEntries, requestKeyOf(args)),
    remove: (conversationId) => {
      entries.delete(conversationId);
      for (const key of requestEntries.keys()) {
        if (key.startsWith(`${conversationId}\u0000`)) {
          requestEntries.delete(key);
        }
      }
    },
    set: ({apiKey, conversationId}) => {
      sweep();
      entries.set(conversationId, {apiKey, lastUsedAt: DateTime.now()});
    },
  };
};
