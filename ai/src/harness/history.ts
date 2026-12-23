import type {HarnessConversationModel, HarnessMessageDocument} from "../types/harness";
import type {HarnessModels} from "./commit";

/** One conversation of a fork chain and the highest seq of it the chain reads. */
export interface ConversationChainLink {
  conversationId: string;
  /** Messages past this seq are not part of the chain; undefined for the conversation itself. */
  maxSeq?: number;
}

/**
 * The conversation and its ancestors, the conversation first. Each ancestor is read up to
 * the lowest fork seq between it and the conversation.
 */
export const loadConversationChain = async ({
  conversationId,
  conversationModel,
}: {
  conversationId: string;
  conversationModel: HarnessConversationModel;
}): Promise<ConversationChainLink[]> => {
  const chain: ConversationChainLink[] = [{conversationId}];
  const seen = new Set([conversationId]);
  let currentId = conversationId;
  let bound = Number.POSITIVE_INFINITY;
  for (;;) {
    const [row] = await conversationModel.find({_id: currentId}, {parent: 1}).limit(1).lean();
    const parent = row?.parent;
    if (!parent?.conversationId || typeof parent.seq !== "number") {
      return chain;
    }
    const parentId = String(parent.conversationId);
    if (seen.has(parentId)) {
      return chain;
    }
    seen.add(parentId);
    bound = Math.min(bound, parent.seq);
    chain.push({conversationId: parentId, maxSeq: bound});
    currentId = parentId;
  }
};

/**
 * The slice of a conversation's transcript a model request starts from: the newest
 * context boundary, then every other message past the seq the boundary covers. With no
 * boundary, the whole transcript. For a fork, the chain of ancestors (each up to its fork
 * seq) comes first and the newest boundary across the chain wins. Stored messages are
 * never changed or removed.
 */
export const loadContextHistory = async ({
  conversationId,
  models,
}: {
  conversationId: string;
  models: HarnessModels;
}): Promise<{boundary?: HarnessMessageDocument; messages: HarnessMessageDocument[]}> => {
  const chain = await loadConversationChain({
    conversationId,
    conversationModel: models.conversation,
  });
  let boundary: HarnessMessageDocument | undefined;
  // Newest segment first; each holds the messages it contributes after the boundary.
  const segments: HarnessMessageDocument[][] = [];
  for (const link of chain) {
    const seqBound = link.maxSeq === undefined ? {} : {$lte: link.maxSeq};
    const [found] = await models.message
      .find({
        conversationId: link.conversationId,
        "parts.type": "boundary",
        ...(link.maxSeq === undefined ? {} : {seq: seqBound}),
      })
      .sort({seq: -1})
      .limit(1);
    if (!found) {
      segments.push(
        await models.message
          .find({
            conversationId: link.conversationId,
            ...(link.maxSeq === undefined ? {} : {seq: seqBound}),
          })
          .sort({seq: 1})
      );
      continue;
    }
    const boundaryPart = found.parts.find((part) => part.type === "boundary");
    const coversToSeq = boundaryPart?.type === "boundary" ? boundaryPart.coversToSeq : 0;
    boundary = found;
    segments.push(
      await models.message
        .find({
          conversationId: link.conversationId,
          "parts.type": {$ne: "boundary"},
          seq:
            link.maxSeq === undefined ? {$gt: coversToSeq} : {$gt: coversToSeq, $lte: link.maxSeq},
        })
        .sort({seq: 1})
    );
    break;
  }
  const messages = segments.reverse().flat();
  return boundary ? {boundary, messages} : {messages};
};
