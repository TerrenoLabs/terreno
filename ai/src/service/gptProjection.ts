import {ASK_CANCEL_REASONS, ASK_KINDS} from "@terreno/blocks";
import type mongoose from "mongoose";

import {registerHarnessConversation} from "../harness/models/harnessConversation";
import {registerHarnessTask} from "../harness/models/harnessTask";
import {pairToolParts, toolPartRefsOf} from "../harness/toolModelOutput";
import {GptHistory} from "../models/gptHistory";
import type {HarnessCommitWriter, HarnessFilePart, HarnessMessageDocument} from "../types/harness";
import type {GptHistoryPrompt, MessageContentPart} from "../types/index";
import {isHeldReplyText} from "./blockDrafts";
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
  callRef,
  results,
  toolName,
}: {
  callRef: string;
  /** The output of each call's own result, by the call's place (`pairToolParts`). */
  results: ReadonlyMap<string, unknown>;
  toolName: string;
}): GptHistoryPrompt["ask"] => {
  const kind = ASK_KINDS.find((candidate) => `ask_${candidate}` === toolName);
  if (!kind) {
    return undefined;
  }
  if (!results.has(callRef)) {
    return {kind, status: "pending"};
  }
  const output = results.get(callRef) as {action?: string} | undefined;
  return {kind, status: output?.action === "cancel" ? "cancelled" : "answered"};
};

/**
 * Each tool call's own result in `messages` (in the order given), paired by order and turn, as
 * the agent loop pairs them (`pairToolParts`): a provider can reuse a call id (D40). Parts are
 * named by their place (`message:part`), since a document's subdocuments need not keep their
 * identity between reads.
 */
const toolPairsOf = (
  messages: ReadonlyArray<HarnessMessageDocument>
): {callOutputs: Map<string, unknown>; pairedResults: Set<string>} => {
  const refs = messages.flatMap((message, messageIndex) =>
    toolPartRefsOf([
      {
        parts: message.parts.map((part, partIndex) => ({
          ref: `${messageIndex}:${partIndex}` as string,
          toolCallId: "toolCallId" in part ? part.toolCallId : undefined,
          type: part.type,
        })),
        turnTaskId: message.turnTaskId,
      },
    ]).map((entry) => ({...entry, ref: entry.ref.ref}))
  );
  const outputs = new Map<string, unknown>(
    messages.flatMap((message, messageIndex) =>
      message.parts.flatMap((part, partIndex) =>
        part.type === "tool-result" ? [[`${messageIndex}:${partIndex}`, part.output] as const] : []
      )
    )
  );
  const callOutputs = new Map<string, unknown>();
  const pairedResults = new Set<string>();
  for (const [result, call] of pairToolParts(refs)) {
    callOutputs.set(call, outputs.get(result));
    pairedResults.add(result);
  }
  return {callOutputs, pairedResults};
};

/**
 * Answer rows whose block document the projection held back for the chat finalizer, which
 * validates and sanitizes it before it stores the text. They still fill a turn's image row.
 */
const heldReplyRows = new WeakSet<GptHistoryPrompt>();

interface ProjectOptions {
  messages: ReadonlyArray<HarnessMessageDocument>;
  model?: string;
  traceIds: ReadonlyMap<string, string>;
  /** The conversation's `uiBlocks` flag, which decides which reply text the finalizer holds. */
  uiBlocks: boolean | undefined;
}

/**
 * The `prompts[]` rows for the text a transcript adds. Boundaries and recorded system
 * prompts are not projected, so a row's index never moves when the model's history is
 * compacted or reset.
 */
const rowsFor = ({messages, model, traceIds, uiBlocks}: ProjectOptions): GptHistoryPrompt[] => {
  const rows: GptHistoryPrompt[] = [];
  const ordered = [...messages].sort((a, b) => a.seq - b.seq);
  // Each call's own result, paired by order and turn: a provider can reuse a call id (D40).
  const {callOutputs: results} = toolPairsOf(ordered);
  for (const [messageIndex, message] of ordered.entries()) {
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
    const isHeld = isHeldReplyText({text: replyText, uiBlocks});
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
    for (const [partIndex, part] of message.parts.entries()) {
      if (part.type === "tool-call") {
        const ask = askMarkerOf({
          callRef: `${messageIndex}:${partIndex}`,
          results,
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
 * Settles the latest pending ask row of `toolCallId`. A provider can reuse a call id (D40), so an
 * earlier row with the same id is never touched: an ask is answered on its own, latest, row.
 */
export const settleLatestAskRow = async ({
  historyId,
  session,
  status,
  toolCallId,
}: {
  historyId: mongoose.Types.ObjectId;
  session?: mongoose.ClientSession;
  status: "answered" | "cancelled";
  toolCallId: string;
}): Promise<void> => {
  const history = await GptHistory.findById(historyId)
    .select({prompts: 1})
    .session(session ?? null)
    .lean();
  const index = (history?.prompts ?? []).findLastIndex(
    (row) => row.type === "tool-call" && row.toolCallId === toolCallId
  );
  if (index < 0) {
    return;
  }
  await GptHistory.updateOne(
    {
      _id: historyId,
      [`prompts.${index}.ask.status`]: "pending",
      [`prompts.${index}.toolCallId`]: toolCallId,
    },
    {$set: {[`prompts.${index}.ask.status`]: status}},
    session ? {session} : {}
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
        .select({"agent.model": 1, uiBlocks: 1})
        .session(session)
        .lean()
    : null;
  const rows = rowsFor({
    messages,
    model: conversation?.agent?.model?.modelId,
    traceIds,
    uiBlocks: conversation?.uiBlocks ?? undefined,
  });
  if (rows.length === 0) {
    return;
  }
  // An ask asked in an earlier commit is answered by a result in this one: settle its row. A
  // result whose call is in this commit was settled with that call's row.
  const {pairedResults} = toolPairsOf(messages);
  for (const [messageIndex, message] of messages.entries()) {
    for (const [partIndex, part] of message.parts.entries()) {
      if (part.type !== "tool-result" || pairedResults.has(`${messageIndex}:${partIndex}`)) {
        continue;
      }
      const isAsk = ASK_KINDS.some((kind) => `ask_${kind}` === part.toolName);
      if (!isAsk) {
        continue;
      }
      const output = part.output as {action?: string} | undefined;
      await settleLatestAskRow({
        historyId: history._id,
        session,
        status: output?.action === "cancel" ? "cancelled" : "answered",
        toolCallId: part.toolCallId,
      });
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
