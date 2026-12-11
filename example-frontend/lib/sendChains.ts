/**
 * Orders the prompts of one chat while they prepare their attachments, so a Send now pressed
 * while an earlier prompt still reads its files goes out after it, and stops it. Prompts of
 * different chats never wait on each other: a file read that stalls in one chat holds only that
 * chat.
 *
 * A prompt names every key of its chat: the chat session it was typed in and, once known, the
 * chat's id. It waits for the prompt before it under any of them, so a new chat whose id lands
 * while its first prompt prepares, or a chat left and opened again, keeps its order.
 */
export interface SendChains {
  /**
   * Enters a prompt under `keys`. `previous` settles once every earlier prompt under any of those
   * keys was handed off; `release` hands this one off (call it once it went out, or was dropped).
   */
  enter: (keys: readonly string[]) => {previous: Promise<void>; release: () => void};
  /** How many keys still hold a prompt; a released tail lets its key go. */
  size: () => number;
}

export const createSendChains = (): SendChains => {
  const tails = new Map<string, Promise<void>>();
  return {
    enter: (keys) => {
      const unique = [...new Set(keys)];
      const previous = Promise.all(unique.map((key) => tails.get(key) ?? Promise.resolve())).then(
        () => undefined
      );
      let resolve: () => void = () => {};
      const handedOff = new Promise<void>((done) => {
        resolve = done;
      });
      // This prompt's tail settles only after its own wait, so a later prompt keeps the order of
      // every key this one waited on.
      const tail = Promise.all([previous, handedOff]).then(() => undefined);
      for (const key of unique) {
        tails.set(key, tail);
      }
      void tail.then(() => {
        for (const key of unique) {
          if (tails.get(key) === tail) {
            tails.delete(key);
          }
        }
      });
      return {previous, release: resolve};
    },
    size: () => tails.size,
  };
};

/** The keys of the chat a prompt was typed in: its session and, once known, its id. */
export const sendChainKeys = ({
  historyId,
  session,
}: {
  historyId?: string;
  session: number;
}): string[] => [`session:${session}`, ...(historyId ? [`chat:${historyId}`] : [])];
