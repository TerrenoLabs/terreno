import {generateObjectId} from "@terreno/syncdb";
import {useCallback, useEffect, useRef} from "react";
import type {ChatSelection} from "@/lib/chatSelection";
import {createSendChains, type SendChains, sendChainKeys} from "@/lib/sendChains";

export interface PromptChats {
  /**
   * Enters a prompt typed in `typedIn` into its chat's order (see `createSendChains`). `previous`
   * settles once every earlier prompt of that chat was handed off; call `release` once this one
   * went out or was dropped.
   */
  enter: (typedIn: ChatSelection) => {previous: Promise<void>; release: () => void};
  /**
   * The chat a prompt was typed in, with the id its chat session learned since it was typed. A
   * prompt typed in a new chat before its id landed is then routed and fenced by that id.
   */
  resolve: (typedIn: ChatSelection) => ChatSelection;
  /**
   * The id a prompt from `session` goes to off screen: the id the session learned, or one minted
   * now and kept for the session, so every prompt of a chat that never got an id on screen goes to
   * the same new chat.
   */
  claimChat: (session: number) => string;
}

/**
 * Orders and routes the AI screen's prompts by the chat they were typed in. Once the open chat's
 * id lands (`landedHistoryId`), the open chat session (`chatSession`) is linked to it, so a prompt
 * typed there before the id was known waits for and goes to that chat, also after the user left
 * it and opened it again.
 */
export const usePromptChats = ({
  chatSession,
  landedHistoryId,
}: {
  chatSession: number;
  landedHistoryId?: string;
}): PromptChats => {
  const chainsRef = useRef<SendChains>(createSendChains());

  // Link the open chat session to its chat once the id lands, for prompts sent before it did.
  useEffect(() => {
    if (landedHistoryId) {
      chainsRef.current.linkChat({historyId: landedHistoryId, session: chatSession});
    }
  }, [chatSession, landedHistoryId]);

  const resolve = useCallback(
    (typedIn: ChatSelection): ChatSelection => ({
      ...typedIn,
      historyId: typedIn.historyId ?? chainsRef.current.chatOf(typedIn.session),
    }),
    []
  );

  const enter = useCallback(
    (typedIn: ChatSelection): {previous: Promise<void>; release: () => void} => {
      const {historyId, session} = resolve(typedIn);
      return chainsRef.current.enter(sendChainKeys({historyId, session}));
    },
    [resolve]
  );

  const claimChat = useCallback((session: number): string => {
    const known = chainsRef.current.chatOf(session);
    if (known) {
      return known;
    }
    const minted = generateObjectId();
    chainsRef.current.linkChat({historyId: minted, session});
    return minted;
  }, []);

  return {claimChat, enter, resolve};
};
