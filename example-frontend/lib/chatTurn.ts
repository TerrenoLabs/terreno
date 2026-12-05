/**
 * One `/gpt/prompt` turn the AI screen has started. The server keeps running a turn whose client
 * stops reading, but never sees a request aborted before it went out. So the chat never aborts a
 * turn's request: leaving the chat or pressing Send now releases the turn instead. A released turn
 * stops touching the transcript at once and stops reading its stream once the response arrives.
 */
export interface ChatTurn {
  /** Whether the turn has called `fetch`: its prompt is on the way to the server. */
  isSent: () => boolean;
  /** Whether the chat let this turn go: it must not touch the transcript from then on. */
  isReleased: () => boolean;
  /** Call just before the request goes out. */
  markSent: () => void;
  /** Call when the turn ends, sent or not, so a waiting release settles. */
  markEnded: () => void;
  /**
   * Lets the turn go now, and resolves once its request is on the way (or it ended unsent), so a
   * Send now that follows reaches the server after it and can stop it.
   */
  release: () => Promise<void>;
}

export const createChatTurn = (): ChatTurn => {
  let isSent = false;
  let isReleased = false;
  let settle: () => void = () => {};
  const settled = new Promise<void>((resolve) => {
    settle = resolve;
  });

  return {
    isReleased: (): boolean => isReleased,
    isSent: (): boolean => isSent,
    markEnded: (): void => {
      settle();
    },
    markSent: (): void => {
      isSent = true;
      settle();
    },
    release: (): Promise<void> => {
      isReleased = true;
      return settled;
    },
  };
};
