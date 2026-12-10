import {ASK_CANCEL_REASONS, ASK_KINDS, parseBlocks} from "@terreno/blocks";
import type mongoose from "mongoose";

import {registerHarnessConversation} from "../harness/models/harnessConversation";
import {registerHarnessTask} from "../harness/models/harnessTask";
import {GptHistory} from "../models/gptHistory";
import type {HarnessCommitWriter, HarnessFilePart, HarnessMessageDocument} from "../types/harness";
import type {GptHistoryPrompt, MessageContentPart} from "../types/index";
import {storedImageOf, withoutStoredImage} from "./generateImageTool";
import {storedFileOf, withoutStoredFile} from "./toolFiles";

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

/**
 * Whether a reply is (or starts as) a block document: one that parses, or an incomplete one
 * whose `blocks:` line opens the list (bare, or a flow list). Prose such as `blocks: three` is
 * not a draft, so a plain chat's failed reply keeps its text.
 */
const isBlockDocumentDraft = (text: string): boolean =>
  parseBlocks(text).ok || /^blocks:[ \t]*(\[|$)/m.test(text);

/**
 * Answer rows whose block document the projection held back for the chat finalizer, which
 * validates and sanitizes it before it stores the text. They still fill a turn's image row.
 */
const heldReplyRows = new WeakSet<GptHistoryPrompt>();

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
      const media: MessageContentPart[] = [];
      for (const part of message.parts) {
        if (part.type === "tool-result") {
          rows.push({
            result: withoutStoredFile(withoutStoredImage(part.output)),
            text: `Tool result: ${part.toolName}`,
            toolCallId: part.toolCallId,
            toolName: part.toolName,
            type: "tool-result",
          });
          const image = storedImageOf(part.output);
          if (image) {
            media.push({...image, type: "image"});
          }
          // A returned file stays downloadable from the transcript when it is a stored key or a
          // link; a file kept as a data URL holds its bytes, which the history never stores.
          const file = storedFileOf(part.output);
          if (file && !file.url.startsWith("data:")) {
            media.push({...file, type: "file"});
          }
        }
      }
      // The images and files land with their results, on a reply row the turn's answer then fills, so a
      // turn that fails after making them still keeps them.
      if (media.length > 0) {
        rows.push({
          content: media,
          ...(model ? {model} : {}),
          status: "complete",
          ...(message.turnTaskId ? {streamId: String(message.turnTaskId)} : {}),
          text: "",
          type: "assistant",
        });
      }
      continue;
    }
    if (message.role !== "assistant") {
      continue;
    }
    const turnId = message.turnTaskId ? String(message.turnTaskId) : undefined;
    const traceId = turnId ? traceIds.get(turnId) : undefined;
    // Images the model returned inline sit on its reply row, as the legacy engine saves them.
    const files = message.parts.filter((part) => part.type === "file");
    // Text beside a tool call is the model thinking aloud: the legacy engine keeps it out of the
    // reply, and the finalizer stores a tool step's block document when it is the whole reply.
    const replyText = message.parts.some((part) => part.type === "tool-call") ? "" : text;
    // A block document reaches the history only once the chat finalizer has validated it and
    // sanitized its html: until then its row holds no text, so no sync client reads the draft.
    // A failed request's draft is never finalized, so its error row keeps no text either.
    const isHeld = replyText !== "" && isBlockDocumentDraft(replyText);
    if (replyText || files.length > 0) {
      const row: GptHistoryPrompt = {
        ...(files.length > 0 ? {content: files.map(contentPartOf)} : {}),
        ...(model ? {model} : {}),
        status: message.status === "error" ? "error" : "complete",
        ...(turnId ? {streamId: turnId} : {}),
        text: isHeld ? "" : replyText,
        ...(traceId ? {traceId} : {}),
        type: "assistant",
      };
      if (isHeld) {
        heldReplyRows.add(row);
      }
      rows.push(row);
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

/** A reply row that holds only a turn's images, waiting for the turn's answer text. */
const isImageReplyRow = (row: GptHistoryPrompt | undefined, turnId: string): boolean =>
  row?.type === "assistant" &&
  row.streamId === turnId &&
  !row.text &&
  (row.content ?? []).length > 0 &&
  (row.content ?? []).every((part) => part.type === "image");

/**
 * When a commit's first row is a turn's answer and the history ends with that turn's image reply
 * row, the answer fills that row instead of adding one, so the reply keeps its images as on the
 * legacy engine. Returns the rows still to push.
 */
const fillImageReplyRow = async ({
  historyId,
  rows,
  session,
}: {
  historyId: mongoose.Types.ObjectId;
  rows: GptHistoryPrompt[];
  session: mongoose.ClientSession;
}): Promise<GptHistoryPrompt[]> => {
  const [first, ...rest] = rows;
  if (first?.type !== "assistant" || !(first.text || heldReplyRows.has(first)) || !first.streamId) {
    return rows;
  }
  const [tail] = await GptHistory.aggregate<{count: number; last?: GptHistoryPrompt}>([
    {$match: {_id: historyId}},
    {$project: {count: {$size: "$prompts"}, last: {$arrayElemAt: ["$prompts", -1]}}},
  ]).session(session);
  const last = tail?.last;
  if (!tail || !isImageReplyRow(last, first.streamId)) {
    return rows;
  }
  const index = tail.count - 1;
  await GptHistory.updateOne(
    {_id: historyId, [`prompts.${index}.streamId`]: first.streamId},
    {
      $set: {
        [`prompts.${index}.content`]: [...(last?.content ?? []), ...(first.content ?? [])],
        [`prompts.${index}.text`]: first.text,
        ...(first.traceId ? {[`prompts.${index}.traceId`]: first.traceId} : {}),
      },
    },
    {session}
  );
  return rest;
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
  const pushed = await fillImageReplyRow({historyId: history._id, rows, session});
  if (pushed.length > 0) {
    await GptHistory.updateOne({_id: history._id}, {$push: {prompts: {$each: pushed}}}, {session});
  }
  // A result for the call the history's pending ask names settles that ask with the commit.
  const answeredIds = messages.flatMap((message) =>
    message.parts.flatMap((part) => (part.type === "tool-result" ? [part.toolCallId] : []))
  );
  if (answeredIds.length === 0) {
    return;
  }
  // A legacy approval ask carried over by migration is known by its approval id; its paused
  // messages name the host call the harness answers. Its display row is settled with it.
  const [migratedApproval] = await GptHistory.find({
    _id: history._id,
    "pendingAsk.origin": "approval",
    "pendingAsk.responseMessages.content.toolCallId": {$in: answeredIds},
  })
    .select({"pendingAsk.toolCallId": 1})
    .limit(1)
    .session(session)
    .lean();
  const approvalAskId = migratedApproval?.pendingAsk?.toolCallId;
  if (approvalAskId) {
    const result = messages
      .flatMap((message) => message.parts)
      .find((part) => part.type === "tool-result" && answeredIds.includes(part.toolCallId));
    const output = (result?.type === "tool-result" ? result.output : undefined) as
      | {reason?: string}
      | undefined;
    await GptHistory.updateOne(
      {_id: history._id},
      {
        $set: {
          "prompts.$[row].ask.status":
            output?.reason === ASK_CANCEL_REASONS.userSentMessage ? "cancelled" : "answered",
        },
      },
      {
        arrayFilters: [
          {"row.ask.status": "pending", "row.toolCallId": approvalAskId, "row.type": "tool-call"},
        ],
        session,
      }
    );
  }
  await GptHistory.updateOne(
    {
      _id: history._id,
      "pendingAsk.toolCallId": {$in: [...answeredIds, ...(approvalAskId ? [approvalAskId] : [])]},
    },
    {$unset: {pendingAsk: 1}},
    {session}
  );
};
