import {type ConversationCredentials, createConversationCredentials} from "@terreno/ai";

let chatCredentials: ConversationCredentials | undefined;

/**
 * The per-request API keys (`x-ai-api-key`) of this process, by conversation id. The chat
 * routes write them and hand each turn its own key through the harness (`context.apiKey`).
 */
export const getChatCredentials = (): ConversationCredentials => {
  chatCredentials ??= createConversationCredentials();
  return chatCredentials;
};
