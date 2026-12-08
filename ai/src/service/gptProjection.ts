import {ASK_KINDS} from "@terreno/blocks";
import type mongoose from "mongoose";

import {registerHarnessConversation} from "../harness/models/harnessConversation";
import {registerHarnessTask} from "../harness/models/harnessTask";
import {GptHistory} from "../models/gptHistory";
import type {HarnessCommitWriter, HarnessFilePart, HarnessMessageDocument} from "../types/harness";
import type {GptHistoryPrompt, MessageContentPart} from "../types/index";
import {withoutStoredImage} from "./generateImageTool";

/** The concatenated text parts of a message; other parts (tool calls, boundaries) add none. */
const textOf = (message: HarnessMessageDocument): string =>
  message.parts.map((part) => (part.type === "text" ? part.text : "")).join("");

/** The history content part for an attachment: an image, or a file with its filename. */
const contentPartOf = (part: HarnessFilePart): MessageContentPart => {
  const mimeType = part.mediaType;
  const stored = {...(part.gcsKey ? {gcsKey: part.gcsKey} : {}), url: part.url ?? ""};
  if (mimeType?.startsWith("image/")) {
    return {...stored, mimeType, type: "image"};
  }
  return {
    ...stored,
    ...(part.filename ? {filename: part.filename} : {}),
    mimeType: mimeType ?? "application/octet-stream",
    type: "file",
  };
};

/**
 * The `ask` marker of a tool-call row that is an ask tool (`ask_<kind>`), or undefined for any
 * other tool: the chat shows the row as an ask control. An ask with no result yet is pending;
 * one whose result is a `cancel` is cancelled; otherwise it is answered.
 */
const askMarkerOf = ({
  results,
  toolCallId,
  toolName,
}: {
  results: ReadonlyMap<string, unknown>;
  toolCallId: string;
  toolName: string;
}): GptHistoryPrompt["ask"] => {
  const kind = ASK_KINDS.find((candidate) => `ask_${candidate}` === toolName);
  if (!kind) {
    return undefined;
  }
  if (!results.has(toolCallId)) {
    return {kind, status: "pending"};
  }
  const output = results.get(toolCallId) as {action?: string} | undefined;
  return {kind, status: output?.action === "cancel" ? "cancelled" : "answered"};
};

interface ProjectOptions {
  messages: ReadonlyArray<HarnessMessageDocument>;
  model?: string;
  traceIds: ReadonlyMap<string, string>;
}

/**
 * The `prompts[]` rows for the text a transcript adds. Boundaries and recorded system
 * prompts are not projected, so a row's index never moves when the model's history is
 * compacted or reset.
 */
const rowsFor = ({messages, model, traceIds}: ProjectOptions): GptHistoryPrompt[] => {
  const rows: GptHistoryPrompt[] = [];
  const results = new Map<string, unknown>();
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type === "tool-result") {
        results.set(part.toolCallId, part.output);
      }
    }
  }
  for (const message of [...messages].sort((a, b) => a.seq - b.seq)) {
    const text = textOf(message);
    if (message.role === "user" && text) {
      const files = message.parts.filter((part) => part.type === "file");
      rows.push({
        text,
        type: "user",
        ...(files.length > 0
          ? {content: [{text, type: "text" as const}, ...files.map(contentPartOf)]}
          : {}),
      });
      continue;
    }
    if (message.role === "tool") {
      for (const part of message.parts) {
        if (part.type === "tool-result") {
          rows.push({
            result: withoutStoredImage(part.output),
            text: `Tool result: ${part.toolName}`,
            toolCallId: part.toolCallId,
            toolName: part.toolName,
            type: "tool-result",
          });
        }
      }
      continue;
    }
    if (message.role !== "assistant") {
      continue;
    }
    const turnId = message.turnTaskId ? String(message.turnTaskId) : undefined;
    const traceId = turnId ? traceIds.get(turnId) : undefined;
    if (text) {
      rows.push({
        ...(model ? {model} : {}),
        status: "complete",
        ...(turnId ? {streamId: turnId} : {}),
        text,
        ...(traceId ? {traceId} : {}),
        type: "assistant",
      });
    }
    for (const part of message.parts) {
      if (part.type === "tool-call") {
        const ask = askMarkerOf({
          results,
          toolCallId: part.toolCallId,
          toolName: part.toolName,
        });
        rows.push({
          args: (part.input ?? {}) as Record<string, unknown>,
          ...(ask ? {ask} : {}),
          text: `Tool call: ${part.toolName}`,
          toolCallId: part.toolCallId,
          toolName: part.toolName,
          type: "tool-call",
        });
      }
    }
  }
  return rows;
};

const loadTraceIds = async ({
  messages,
  session,
}: {
  messages: ReadonlyArray<HarnessMessageDocument>;
  session: mongoose.ClientSession;
}): Promise<Map<string, string>> => {
  const turnIds = [
    ...new Set(
      messages
        .filter((message) => message.role === "assistant" && message.turnTaskId)
        .map((message) => String(message.turnTaskId))
    ),
  ];
  if (turnIds.length === 0) {
    return new Map();
  }
  const tasks = await registerHarnessTask()
    .find({_id: {$in: turnIds}})
    .select({traceId: 1})
    .session(session)
    .lean();
  return new Map(
    tasks.filter((task) => task.traceId).map((task) => [String(task._id), String(task.traceId)])
  );
};

/**
 * Commit writer that keeps `GptHistory.prompts` in step with a harness conversation's
 * transcript. It appends only the rows a commit adds (`$push`), inside the commit's
 * transaction, so a failure rolls the message back too, and the rows a client already
 * rated or read keep their index. A conversation no history points at is left alone.
 */
export const projectGptHistory: HarnessCommitWriter = async ({
  conversationId,
  messages,
  session,
}) => {
  const history = await GptHistory.exists({conversationId}).session(session);
  if (!history) {
    return;
  }
  const traceIds = await loadTraceIds({messages, session});
  const conversation = messages.some((message) => message.role === "assistant")
    ? await registerHarnessConversation()
        .findById(conversationId)
        .select({"agent.model": 1})
        .session(session)
        .lean()
    : null;
  const rows = rowsFor({messages, model: conversation?.agent?.model?.modelId, traceIds});
  if (rows.length === 0) {
    return;
  }
  // An ask asked in an earlier commit is answered by a result in this one: settle its row.
  const settled = new Set(
    rows.filter((row) => row.type === "tool-call").map((row) => row.toolCallId)
  );
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type !== "tool-result" || settled.has(part.toolCallId)) {
        continue;
      }
      const isAsk = ASK_KINDS.some((kind) => `ask_${kind}` === part.toolName);
      if (!isAsk) {
        continue;
      }
      const output = part.output as {action?: string} | undefined;
      await GptHistory.updateOne(
        {_id: history._id},
        {
          $set: {
            "prompts.$[row].ask.status": output?.action === "cancel" ? "cancelled" : "answered",
          },
        },
        {
          arrayFilters: [
            {
              "row.ask.status": "pending",
              "row.toolCallId": part.toolCallId,
              "row.type": "tool-call",
            },
          ],
          session,
        }
      );
    }
  }
  await GptHistory.updateOne({_id: history._id}, {$push: {prompts: {$each: rows}}}, {session});
  // A result for the call the history's pending ask names settles that ask with the commit.
  const answeredIds = messages.flatMap((message) =>
    message.parts.flatMap((part) => (part.type === "tool-result" ? [part.toolCallId] : []))
  );
  if (answeredIds.length > 0) {
    await GptHistory.updateOne(
      {_id: history._id, "pendingAsk.toolCallId": {$in: answeredIds}},
      {$unset: {pendingAsk: 1}},
      {session}
    );
  }
};
