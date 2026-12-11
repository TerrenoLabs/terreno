/**
 * The chat open on the AI screen when an async step began: the session counter the screen bumps
 * on every chat switch, and the open chat's id (undefined for a new chat with no id yet).
 */
export interface ChatSelection {
  /** The counter the screen bumps whenever the signed-in account changes. */
  account?: number;
  historyId?: string;
  session: number;
  /** The counter the screen bumps on every turn it starts (a prompt or an answer). */
  turn?: number;
}

/** Where a prompt goes once its attachments are read. */
export type PromptTarget = "conversation" | "detached" | "dropped";

/**
 * Picks where a prompt typed in `typedIn` goes now that `current` is open. A prompt typed before
 * another account signed in, or in a chat the user deleted since, is dropped. The open conversation takes it only when it is still the
 * chat it was typed in. Otherwise a plain prompt goes to that chat on its own, and a Send now is
 * dropped, since it would stop a reply nobody watches.
 */
export const promptTargetFor = ({
  current,
  deletedHistoryIds,
  interrupt,
  typedIn,
}: {
  current: ChatSelection;
  /** Chats the user deleted; a prompt typed in one of them goes nowhere. */
  deletedHistoryIds?: ReadonlySet<string>;
  interrupt: boolean;
  typedIn: ChatSelection;
}): PromptTarget => {
  if (current.account !== typedIn.account) {
    return "dropped";
  }
  if (typedIn.historyId !== undefined && deletedHistoryIds?.has(typedIn.historyId)) {
    return "dropped";
  }
  const isSameChat =
    current.session === typedIn.session ||
    (typedIn.historyId !== undefined && current.historyId === typedIn.historyId);
  if (isSameChat) {
    return "conversation";
  }
  return interrupt ? "dropped" : "detached";
};

/**
 * Loads something for the chat open now and applies it only when that chat is still open, under
 * the same account, when it arrives. A late result never reopens or overwrites a chat the user has
 * left or another account's screen. With `scope: "turn"` (the default) it also applies only when
 * no newer turn started in the chat, so it never replaces that turn's live reply; `"chat"` is for
 * results about saved rows, such as a vote. A refused load applies nothing and rethrows. Returns
 * whether it was applied.
 */
export const applyToOpenChat = async <T>({
  apply,
  getSelection,
  load,
  scope = "turn",
}: {
  apply: (value: T) => void;
  getSelection: () => ChatSelection;
  load: () => Promise<T>;
  scope?: "chat" | "turn";
}): Promise<boolean> => {
  const started = getSelection();
  const value = await load();
  const current = getSelection();
  if (
    current.account !== started.account ||
    current.session !== started.session ||
    (scope === "turn" && current.turn !== started.turn)
  ) {
    return false;
  }
  apply(value);
  return true;
};
