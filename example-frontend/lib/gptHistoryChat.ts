import {parseBlocks} from "@terreno/blocks";
import type {GptConversationView} from "@terreno/syncdb/react";
import type {GPTChatHistory, GPTChatMessage, MessageContentPart} from "@terreno/ui";

import {askFromHistoryPrompt} from "@/lib/gptAsks";
import type {GptHistory} from "@/types/gptHistory";

/** The caption under a reply that is a block document, such as "3 components". */
const componentCaption = (text: string): string | undefined => {
  const parsed = parseBlocks(text);
  if (!parsed.ok) {
    return undefined;
  }
  const value = parsed.value;
  if (
    typeof value !== "object" ||
    value === null ||
    !("blocks" in value) ||
    !Array.isArray(value.blocks)
  ) {
    return undefined;
  }
  const count = value.blocks.length;
  return count === 1 ? "1 component" : `${count} components`;
};

/** The synced row's id: the entity key, which is the ObjectId `_id` as a hex string. */
export const historyIdOf = (history: GptHistory): string => history._id;

type HistoryPrompt = GptHistory["prompts"][number];
type AskResponse = NonNullable<NonNullable<GPTChatMessage["ask"]>["response"]>;

/**
 * One stored or live transcript row as the chat shows it. `rows` is the whole transcript, so an
 * answered ask finds the result row that holds the user's answer when the ask row has none.
 */
const mapPromptToChat = ({
  pendingAsk,
  prompt: p,
  rows,
}: {
  pendingAsk?: GptHistory["pendingAsk"];
  prompt: HistoryPrompt;
  rows: HistoryPrompt[];
}): GPTChatMessage => {
  const rawAsk = askFromHistoryPrompt({pendingAsk, prompt: p});
  const answer =
    rawAsk && rawAsk.status === "answered" && !rawAsk.response
      ? (rows.find((row) => row.type === "tool-result" && row.toolCallId === p.toolCallId)
          ?.result as AskResponse | undefined)
      : undefined;
  const ask = rawAsk && answer ? {...rawAsk, response: answer} : rawAsk;
  const blockNote = p.type === "assistant" ? componentCaption(p.text ?? "") : undefined;
  return {
    ...(ask ? {ask} : {}),
    ...(blockNote ? {blockNote} : {}),
    content: p.text ?? "",
    contentParts: p.content?.map((c): MessageContentPart => {
      if (c.type === "text") {
        return {text: c.text ?? "", type: "text"};
      }
      if (c.type === "image") {
        return {mimeType: c.mimeType, type: "image", url: c.url ?? ""};
      }
      return {filename: c.filename, mimeType: c.mimeType ?? "", type: "file", url: c.url ?? ""};
    }),
    ...(p.type === "assistant" && p.status === "interrupted" ? {isInterrupted: true} : {}),
    rating: p.rating,
    role: p.type,
    // Kept on the message so passive signals (copy) reach the reply's trace.
    ...(p.traceId ? {traceId: p.traceId} : {}),
    ...(p.toolCallId && p.type === "tool-call"
      ? {toolCall: {args: p.args ?? {}, toolCallId: p.toolCallId, toolName: p.toolName ?? ""}}
      : {}),
    ...(p.toolCallId && p.type === "tool-result"
      ? {toolResult: {result: p.result, toolCallId: p.toolCallId, toolName: p.toolName ?? ""}}
      : {}),
  };
};

/** A stored conversation as the chat shows it. A reply saved as `interrupted` shows "Stopped". */
export const mapHistoryToChat = (history: GptHistory): GPTChatHistory => ({
  id: historyIdOf(history),
  prompts: history.prompts.map((prompt) =>
    mapPromptToChat({pendingAsk: history.pendingAsk, prompt, rows: history.prompts})
  ),
  title: history.title,
  updated: history.updated,
});

/**
 * The transcript of a live chat: the view's saved rows, then the reply in flight so a streaming
 * reply shows as it arrives. Its tool rows that arrived before any text come first, then its
 * text and attachments, then the tool rows that arrived after text, as the legacy chat showed.
 */
export const mapViewToChat = (view: GptConversationView): GPTChatMessage[] => {
  const pendingAsk = view.pendingAsk as unknown as GptHistory["pendingAsk"];
  const saved = view.messages as unknown as HistoryPrompt[];
  const rows: HistoryPrompt[] = [...saved];
  const streaming = view.streaming;
  // A call or result the saved rows already hold (a resumed reply replays them) shows once.
  const known = new Set(saved.map((row) => `${row.type}:${String(row.toolCallId ?? "")}`));
  const rowsAfterText: HistoryPrompt[] = [];
  for (const call of streaming?.toolCalls ?? []) {
    // A result-only call (a resumed approval) has its call row saved earlier, or none to show.
    if (!call.isResultOnly && !known.has(`tool-call:${call.toolCallId}`)) {
      (call.isCallAfterText ? rowsAfterText : rows).push({
        args: (call.args ?? {}) as Record<string, unknown>,
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        type: "tool-call",
      } as HistoryPrompt);
    }
    if (call.result !== undefined && !known.has(`tool-result:${call.toolCallId}`)) {
      (call.isResultAfterText ? rowsAfterText : rows).push({
        result: call.result,
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        type: "tool-result",
      } as HistoryPrompt);
    }
  }
  if (streaming && (streaming.text || (streaming.parts?.length ?? 0) > 0)) {
    rows.push({
      content: streaming.parts as HistoryPrompt["content"],
      status: "streaming",
      text: streaming.text,
      type: "assistant",
    } as HistoryPrompt);
  }
  rows.push(...rowsAfterText);
  return rows.map((prompt) => mapPromptToChat({pendingAsk, prompt, rows}));
};

/**
 * Whether the chat's last reply is still being written. A reopened chat reattaches to its stream
 * (the hook streams) before it knows a turn runs; its saved reply stays settled, with its copy
 * and rating controls, unless the view shows a turn in flight.
 */
export const isReplyLive = ({
  isStreaming,
  view,
}: {
  isStreaming: boolean;
  view: Pick<GptConversationView, "status"> | undefined;
}): boolean => isStreaming && view?.status === "busy";
