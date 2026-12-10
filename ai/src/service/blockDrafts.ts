import {parseBlocks} from "@terreno/blocks";
import type mongoose from "mongoose";

import {registerHarnessConversation} from "../harness/models/harnessConversation";

/**
 * Whether a reply is (or starts as) a block document: one that parses, or an incomplete one
 * whose `blocks:` line opens the list (bare, or a flow list). Prose such as `blocks: three` is
 * not a draft.
 */
const isBlockDocumentDraft = (text: string): boolean =>
  parseBlocks(text).ok || /^blocks:[ \t]*(\[|$)/m.test(text);

/**
 * The one rule for a reply's raw text: whether it must wait for the chat finalizer, which
 * validates and sanitizes a block document, before the history or any stream shows it. A chat
 * with blocks on holds every reply; a plain chat holds none, so a reply with a `blocks:` line
 * keeps its text. A conversation from before `uiBlocks` was stored holds only a reply that looks
 * like a block document (D26).
 */
export const isHeldReplyText = ({
  text,
  uiBlocks,
}: {
  text: string;
  uiBlocks: boolean | undefined;
}): boolean => {
  if (text === "" || uiBlocks === false) {
    return false;
  }
  return uiBlocks === true || isBlockDocumentDraft(text);
};

/** The raw reply text a client or the history may see: empty while the finalizer holds it. */
export const publicReplyText = (reply: {text: string; uiBlocks: boolean | undefined}): string =>
  isHeldReplyText(reply) ? "" : reply.text;

/** The conversation's stored `uiBlocks` flag (undefined for one from before the flag). */
export const conversationUiBlocksOf = async ({
  conversationId,
  session,
}: {
  conversationId: mongoose.Types.ObjectId | string;
  session?: mongoose.ClientSession;
}): Promise<boolean | undefined> => {
  const conversation = await registerHarnessConversation()
    .findById(conversationId)
    .select({uiBlocks: 1})
    .session(session ?? null)
    .lean();
  return conversation?.uiBlocks ?? undefined;
};

/**
 * Whether a chat's streams hold the reply's deltas until the finalizer sends the document: the
 * route has blocks on and the conversation is not a plain chat, the same rule the finalizer
 * validates by, so a plain chat served by a blocks route streams its text.
 */
export const isHoldingStreamText = async ({
  conversationId,
  isRouteBlocks,
}: {
  conversationId: mongoose.Types.ObjectId | string;
  isRouteBlocks: boolean;
}): Promise<boolean> => isRouteBlocks && (await conversationUiBlocksOf({conversationId})) !== false;
