/**
 * Lets deterministic tests shorten the chat hook's retry backoff. Not exported from the package:
 * only `useGptConversation` and its tests import it.
 */
export const gptConversationTestHooks: {backoffScale: number} = {backoffScale: 1};
