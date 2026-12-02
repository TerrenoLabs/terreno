import type mongoose from "mongoose";
import type {HarnessModels} from "./commit";
import {harnessError} from "./errors";

/** Hand out `count` consecutive message seqs for a conversation inside a transaction. */
export const allocateSeqs = async ({
  conversationId,
  count,
  models,
  session,
}: {
  conversationId: string;
  count: number;
  models: HarnessModels;
  session: mongoose.ClientSession;
}): Promise<number> => {
  const updated = await models.conversation.findOneAndUpdate(
    {_id: conversationId},
    {$inc: {seq: count}},
    {returnDocument: "after", session}
  );
  if (!updated) {
    throw harnessError({
      detail: `Conversation ${conversationId} no longer exists`,
      kind: "notFound",
    });
  }
  return updated.seq - count + 1;
};
