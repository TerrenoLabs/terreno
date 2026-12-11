import type {Ask, AskResponse, SimpleCard} from "@terreno/blocks";

/** Where an ask stands in the conversation. */
export type ChatAskStatus = "pending" | "answered" | "cancelled";

export interface ChatAskState {
  /**
   * The chat that asked, when the host knows it. With `turnTaskId` and `toolCallId` it names one
   * ask: a provider can reuse a call id, so the id alone does not.
   */
  historyId?: string;
  /**
   * Which call with this `toolCallId` in the asking turn the ask is (1 for the first), when the
   * host knows it. A later step of the same turn can reuse the call id for another ask.
   */
  occurrence?: number;
  /** The answer the ask received. Set once the ask is answered or cancelled. */
  response?: AskResponse;
  /** The simple card the server derived when the model asked. Derived on the client when absent. */
  simple?: SimpleCard;
  status: ChatAskStatus;
  /** The model's tool call id. Answers are matched to the ask by this id and the turn. */
  toolCallId: string;
  /** The turn that asked, when the host knows it. */
  turnTaskId?: string;
}

/** An ask as the chat shows it: the model's ask (`kind` and `input`) and where it stands. */
export type ChatAsk = Ask & ChatAskState;

/** What the host receives when the user answers an ask. */
export interface AskSubmission {
  /**
   * The chat whose ask the card showed, fixed when the card rendered: `GPTChat` sets it from the
   * ask's `historyId`, else its `currentHistoryId`. A host refuses an answer whose chat or turn is
   * no longer the pending ask's, such as a `files` answer whose files were still being prepared
   * when the user switched chats.
   */
  historyId?: string;
  /** Which call with this id in the asking turn the ask is, from the ask's `occurrence`. */
  occurrence?: number;
  response: AskResponse;
  toolCallId: string;
  /** The turn that asked, from the ask's `turnTaskId`. */
  turnTaskId?: string;
}

export type AskSubmitHandler = (submission: AskSubmission) => void | Promise<void>;
