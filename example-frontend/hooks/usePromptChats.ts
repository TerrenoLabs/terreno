import {generateObjectId} from "@terreno/syncdb";
import {useCallback, useEffect, useRef} from "react";
import {type ChatSelection, promptTargetFor} from "@/lib/chatSelection";
import {createSendChains, type SendChains, sendChainKeys} from "@/lib/sendChains";

export interface PromptChats {
  /**
   * Enters a prompt typed in `typedIn` into its chat's order (see `createSendChains`). `previous`
   * settles once every earlier prompt of that chat was handed off; call `release` once this one
   * went out or was dropped.
   */
  enter: (typedIn: ChatSelection) => {previous: Promise<void>; release: () => void};
  /**
   * Links the chat session `session` to the chat `historyId` a send from it belongs to, as soon
   * as the conversation names it (its `onChat`), before that chat shows. A later prompt of the
   * session then goes to that chat, also when the user left before it showed.
   */
  linkChat: (args: {historyId: string; session: number}) => void;
  /**
   * Where a prompt typed in `typedIn` goes now that `current` is open (see `promptTargetFor`),
   * judged by the id its chat session learned since it was typed, so a prompt typed in a new chat
   * before its id landed goes to that chat, also after the user left and reopened it, and is
   * dropped once that chat was deleted. A detached prompt names its chat: the learned id, or one
   * minted now and kept for the session, so every prompt of a chat that never showed an id goes
   * to the same new chat.
   */
  route: (args: {
    current: ChatSelection;
    deletedHistoryIds?: ReadonlySet<string>;
    interrupt: boolean;
    typedIn: ChatSelection;
  }) => PromptRoute;
}

/** Where one prompt goes; `historyId` is the chat a detached prompt is sent to. */
type PromptRoute =
  | {target: "conversation"}
  | {target: "dropped"}
  | {historyId: string; target: "detached"};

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

  const route = useCallback(
    ({
      current,
      deletedHistoryIds,
      interrupt,
      typedIn,
    }: {
      current: ChatSelection;
      deletedHistoryIds?: ReadonlySet<string>;
      interrupt: boolean;
      typedIn: ChatSelection;
    }): PromptRoute => {
      const sentFrom = resolve(typedIn);
      const target = promptTargetFor({current, deletedHistoryIds, interrupt, typedIn: sentFrom});
      if (target === "conversation" || target === "dropped") {
        return {target};
      }
      if (sentFrom.historyId) {
        return {historyId: sentFrom.historyId, target};
      }
      const minted = generateObjectId();
      chainsRef.current.linkChat({historyId: minted, session: typedIn.session});
      return {historyId: minted, target};
    },
    [resolve]
  );

  const linkChat = useCallback((args: {historyId: string; session: number}): void => {
    chainsRef.current.linkChat(args);
  }, []);

  return {enter, linkChat, route};
};
