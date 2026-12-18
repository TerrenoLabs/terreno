import {APIError} from "@terreno/api";
import type {ClientSession} from "mongoose";
import {registerHarnessConversation} from "../harness/models/harnessConversation";
import {GptHistory} from "../models/gptHistory";
import type {HarnessConversationDocument, HarnessTaskDocument} from "../types/harness";

interface ChatWrite {
  conversation: HarnessConversationDocument;
  session: ClientSession;
  task: HarnessTaskDocument;
}

// Only the harness can create the association. A history PATCH cannot change engines.
export const isHarnessChat = async (id: string): Promise<boolean> =>
  Boolean(
    await registerHarnessConversation().exists({_id: id, projectionName: gptHistoryProjection.name})
  );

const beginChatReply = async ({
  conversation,
  content,
  session,
  task,
}: ChatWrite & {content: string}): Promise<void> => {
  const result = await GptHistory.updateOne(
    {_id: conversation._id, userId: conversation.userId},
    {
      $push: {
        prompts: {
          $each: [
            {text: content, type: "user"},
            {status: "streaming", streamId: String(task._id), text: "", type: "assistant"},
          ],
        },
      },
    },
    {session}
  );
  if (!result.matchedCount) {
    throw new APIError({status: 404, title: "History not found"});
  }
};

// Only publish the winning attempt. A stale worker cannot write outside the lease fence.
const finishChatReply = async ({conversation, session, task}: ChatWrite): Promise<void> => {
  const result = task.outcome?.result as {text?: unknown} | undefined;
  const completed = task.status === "completed" && typeof result?.text === "string";
  await GptHistory.updateOne(
    {
      _id: conversation._id,
      prompts: {$elemMatch: {status: "streaming", streamId: String(task._id)}},
      userId: conversation.userId,
    },
    {
      $set: {
        "prompts.$.status": completed
          ? "complete"
          : task.status === "aborted"
            ? "interrupted"
            : "error",
        "prompts.$.text": completed ? result?.text : "",
        "prompts.$.traceId": String(task.traceId),
      },
    },
    {session}
  );
};

export const gptHistoryProjection: import("../types/harness").HarnessConversationProjection = {
  begin: beginChatReply,
  async create({conversation, session}) {
    await GptHistory.create([{_id: conversation._id, userId: conversation.userId}], {session});
  },
  finish: finishChatReply,
  name: "gpt.history",
};
