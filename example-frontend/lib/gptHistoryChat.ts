import {parseBlocks} from "@terreno/blocks";
import type {GPTChatHistory, MessageContentPart} from "@terreno/ui";

import {askFromHistoryPrompt} from "@/lib/gptAsks";
import type {GptHistory} from "@/types/gptHistory";

/** The caption under a reply that is a block document, such as "3 components". */
export const componentCaption = (text: string): string | undefined => {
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

/** A stored conversation as the chat shows it. A reply saved as `interrupted` shows "Stopped". */
export const mapHistoryToChat = (history: GptHistory): GPTChatHistory => ({
  id: historyIdOf(history),
  prompts: history.prompts.map((p) => {
    const ask = askFromHistoryPrompt({pendingAsk: history.pendingAsk, prompt: p});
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
        if (c.type === "artifact" && c.artifactId) {
          // Stored parts carry no signed URL; the card resolves the artifact when opened.
          const {version} = c as {version?: unknown};
          return {
            artifactId: c.artifactId,
            kind: c.kind ?? "artifact",
            ...(c.mimeType ? {mimeType: c.mimeType} : {}),
            name: c.name ?? "Artifact",
            type: "artifact",
            ...(typeof version === "number" ? {version} : {}),
            ...(c.versionId ? {versionId: c.versionId} : {}),
          };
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
  }),
  title: history.title,
  updated: history.updated,
});
