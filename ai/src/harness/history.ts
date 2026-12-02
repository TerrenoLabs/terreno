import type {HarnessMessageDocument} from "../types/harness";
import type {HarnessModels} from "./commit";

/**
 * The slice of a conversation's transcript a model request starts from: the newest
 * context boundary, then every other message past the seq the boundary covers. With no
 * boundary, the whole transcript. Stored messages are never changed or removed.
 */
export const loadContextHistory = async ({
  conversationId,
  models,
}: {
  conversationId: string;
  models: HarnessModels;
}): Promise<{boundary?: HarnessMessageDocument; messages: HarnessMessageDocument[]}> => {
  const boundary = await models.message
    .findOne({conversationId, "parts.type": "boundary"})
    .sort({seq: -1});
  if (!boundary) {
    const messages = await models.message.find({conversationId}).sort({seq: 1});
    return {messages};
  }
  const boundaryPart = boundary.parts.find((part) => part.type === "boundary");
  const coversToSeq = boundaryPart?.type === "boundary" ? boundaryPart.coversToSeq : 0;
  const messages = await models.message
    .find({conversationId, "parts.type": {$ne: "boundary"}, seq: {$gt: coversToSeq}})
    .sort({seq: 1});
  return {boundary, messages};
};
