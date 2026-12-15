import {parseBlocks} from "@terreno/blocks";
import {
  askOccurrenceAt,
  type GptConversationDownload,
  type GptConversationMessage,
  type GptConversationView,
  isShownInChat,
  streamingRows,
} from "@terreno/syncdb/react";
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
 * The result row that answers the ask at `index`: the first one after it with its call id. A
 * provider may reuse a call id for a later ask, so the search stops at the next ask that does.
 */
const answerRowOf = ({
  ask,
  index,
  rows,
}: {
  ask: HistoryPrompt;
  index: number;
  rows: HistoryPrompt[];
}): HistoryPrompt | undefined => {
  for (const row of rows.slice(index + 1)) {
    if (row.toolCallId !== ask.toolCallId) {
      continue;
    }
    if (row.type === "tool-call") {
      return undefined;
    }
    if (row.type === "tool-result") {
      return row;
    }
  }
  return undefined;
};

/**
 * One stored or live transcript row as the chat shows it. `rows` is the whole transcript, so an
 * answered ask finds the result row that holds the user's answer when the ask row has none.
 */
const mapPromptToChat = ({
  historyId,
  index,
  pendingAsk,
  prompt: p,
  rows,
}: {
  historyId?: string;
  index: number;
  pendingAsk?: GptHistory["pendingAsk"];
  prompt: HistoryPrompt;
  rows: HistoryPrompt[];
}): GPTChatMessage => {
  const isLatestCall = !rows
    .slice(index + 1)
    .some((row) => row.type === "tool-call" && row.toolCallId === p.toolCallId);
  const rawAsk = askFromHistoryPrompt({
    historyId,
    isLatestCall,
    occurrence: askOccurrenceAt(rows as unknown as GptConversationMessage[], index),
    pendingAsk,
    prompt: p,
  });
  const answer =
    rawAsk && rawAsk.status === "answered" && !rawAsk.response
      ? (answerRowOf({ask: p, index, rows})?.result as AskResponse | undefined)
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
      return {
        ...("expired" in c && c.expired === true ? {expired: true} : {}),
        filename: c.filename,
        mimeType: c.mimeType ?? "",
        type: "file",
        url: c.url ?? "",
      };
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
  prompts: history.prompts.map((prompt, index) =>
    mapPromptToChat({
      historyId: historyIdOf(history),
      index,
      pendingAsk: history.pendingAsk,
      prompt,
      rows: history.prompts,
    })
  ),
  title: history.title,
  updated: history.updated,
});

/** Whether `part` already shows `file`: the same kept file id, else the same link. */
const isSameFile = (
  part: Record<string, unknown>,
  file: GptConversationDownload["file"]
): boolean => (file.id !== undefined ? part.id === file.id : part.url === file.url);

/**
 * Whether `messages[index]` starts a turn's rows: a user message, or an answered ask's result (the
 * answer runs as a turn of its own), the boundary `useGptConversation` counts ask occurrences by.
 */
const isTurnBoundary = (messages: GptConversationMessage[], index: number): boolean => {
  const row = messages[index];
  if (row?.type === "user") {
    return true;
  }
  if (row?.type !== "tool-result") {
    return false;
  }
  const call = messages
    .slice(0, index)
    .findLast((earlier) => earlier.type === "tool-call" && earlier.toolCallId === row.toolCallId);
  const ask = call?.ask as {status?: string} | undefined;
  return ask !== undefined && ask.status !== "pending";
};

/** The index of the last turn boundary before `before`, or -1. */
const lastBoundaryBefore = (messages: GptConversationMessage[], before: number): number => {
  for (let index = before - 1; index >= 0; index -= 1) {
    if (isTurnBoundary(messages, index)) {
      return index;
    }
  }
  return -1;
};

/** The call ids of the reply in flight: its tool calls and results, as frames or as rows. */
const replyInFlightCallIds = (view: GptConversationView): Set<string> =>
  new Set(
    [...(view.streaming?.toolCalls ?? []), ...(view.streaming?.rows ?? [])].flatMap((item) =>
      typeof item.toolCallId === "string" ? [item.toolCallId] : []
    )
  );

/**
 * Whether every row after `boundary` belongs to the reply in flight: a call or result the reply
 * in flight shows, or its reply row, whose text a busy view leaves out. A row of any other kind
 * (a finished reply's text, a call the running turn has not made) shows the boundary is the
 * finished turn's, not the running turn's.
 */
const isRunningTurnBoundary = (
  messages: GptConversationMessage[],
  boundary: number,
  callIds: Set<string>
): boolean =>
  messages.slice(boundary + 1).every((row) => {
    if (row.type === "tool-call" || row.type === "tool-result") {
      return typeof row.toolCallId === "string" && callIds.has(row.toolCallId);
    }
    return row.type === "assistant" && !row.text;
  });

/**
 * Where the rows of the turn the view's downloads came from start and end. On an idle view that
 * turn is the last one, after the last boundary (a user message or an answered ask's result).
 * While a later turn runs, the view still carries the finished turn's downloads: that turn ends at
 * the running turn's boundary and starts after the one before it. A running turn whose boundary
 * is not saved yet (rows after the last boundary that the reply in flight does not show) leaves
 * the range empty, so a download is left out rather than put on another turn's rows.
 */
const finishedTurnRange = (
  messages: GptConversationMessage[],
  view: GptConversationView
): {end: number; start: number} => {
  const last = lastBoundaryBefore(messages, messages.length);
  if (view.status !== "busy") {
    return {end: messages.length, start: last + 1};
  }
  if (last < 0 || !isRunningTurnBoundary(messages, last, replyInFlightCallIds(view))) {
    return {end: 0, start: 0};
  }
  return {end: last, start: lastBoundaryBefore(messages, last) + 1};
};

/**
 * Where the rows of turn `streamId` start and end: from the boundary before its first reply row
 * (an assistant row whose `streamId` names the turn) to the next boundary after its last one. A
 * turn with no reply row saved yet (it paused at an ask after its file tool ran, or failed before
 * any text) is the finished turn `finished` names, unless a reply row there names another turn;
 * then the range is empty, so the download is left out rather than put on another turn's rows.
 */
const namedTurnRange = (
  messages: GptConversationMessage[],
  streamId: string,
  finished: {end: number; start: number}
): {end: number; start: number} => {
  const isTurnRow = (row: GptConversationMessage): boolean =>
    row.type === "assistant" && row.streamId === streamId;
  const first = messages.findIndex(isTurnRow);
  if (first < 0) {
    const isOtherTurn = messages
      .slice(finished.start, finished.end)
      .some((row) => row.type === "assistant" && typeof row.streamId === "string");
    return isOtherTurn ? {end: 0, start: 0} : finished;
  }
  const last = messages.findLastIndex(isTurnRow);
  let end = last + 1;
  while (end < messages.length && !isTurnBoundary(messages, end)) {
    end += 1;
  }
  return {end, start: lastBoundaryBefore(messages, first) + 1};
};

/**
 * The index of the result row a download belongs to within `[start, end)`, counting call
 * occurrences as the server's view does (`reduceGptChatView` in `@terreno/ai`): only a `tool-call`
 * row adds an occurrence, counted from 1 in call order, and a call row while a call with the id
 * waits on its result is that call again. A result answers the open call with the id. A result
 * with no open call (its call came in an earlier turn) adds none: the server names a file it sent
 * by the calls with the id so far, at least 1, so that result stands in for that occurrence only
 * when the occurrence's own call has no result. With no occurrence named, the
 * latest result with the id. A call with no result has none.
 */
const resultIndexOf = ({
  end,
  messages,
  start,
  toolCallId,
  toolCallOccurrence,
}: {
  end: number;
  messages: GptConversationMessage[];
  start: number;
  toolCallId: string;
  toolCallOccurrence?: number;
}): number | undefined => {
  const resultByOccurrence = new Map<number, number>();
  const resultOnlyByOccurrence = new Map<number, number>();
  let occurrence = 0;
  let isCallOpen = false;
  let latest: number | undefined;
  for (let index = start; index < end; index += 1) {
    const row = messages[index];
    if (row?.toolCallId !== toolCallId) {
      continue;
    }
    if (row.type === "tool-call") {
      // A call row while a call with the id waits on its result is that call again.
      if (!isCallOpen) {
        occurrence += 1;
      }
      isCallOpen = true;
      continue;
    }
    if (row.type !== "tool-result") {
      continue;
    }
    latest = index;
    if (isCallOpen) {
      isCallOpen = false;
      resultByOccurrence.set(occurrence, index);
      continue;
    }
    const named = Math.max(1, occurrence);
    if (!resultOnlyByOccurrence.has(named)) {
      resultOnlyByOccurrence.set(named, index);
    }
  }
  if (toolCallOccurrence === undefined) {
    return latest;
  }
  return (
    resultByOccurrence.get(toolCallOccurrence) ?? resultOnlyByOccurrence.get(toolCallOccurrence)
  );
};

/**
 * The saved rows with each finished turn's download on the result row of the call that sent it
 * (the result of the turn's `toolCallOccurrence`-th call with that id, or the latest result with
 * that id when the server names no occurrence), so a file the transcript cannot hold stays
 * downloadable once the reply settles and for a client that opens the finished chat. No row is
 * added or moved, so rating indexes still name the saved rows. A download whose call has no
 * result row in its turn is left out.
 */
const withDownloads = (view: GptConversationView): GptConversationMessage[] => {
  const {downloads, messages} = view;
  if (!downloads?.length) {
    return messages;
  }
  const rows = [...messages];
  const finished = finishedTurnRange(messages, view);
  for (const {file, streamId, toolCallId, toolCallOccurrence} of downloads) {
    // A download the hook named by its turn goes on that turn's rows: a resumed earlier turn's
    // file is not the latest turn's, which can reuse the call id and occurrence.
    const {end, start} =
      streamId === undefined ? finished : namedTurnRange(messages, streamId, finished);
    const index = resultIndexOf({end, messages: rows, start, toolCallId, toolCallOccurrence});
    const row = index === undefined ? undefined : rows[index];
    if (index === undefined || !row) {
      continue;
    }
    const content = Array.isArray(row.content)
      ? (row.content as Array<Record<string, unknown>>)
      : [];
    if (content.some((part) => isSameFile(part, file))) {
      continue;
    }
    const part = {
      ...(file.expired === true ? {expired: true} : {}),
      filename: file.filename,
      ...(file.id !== undefined ? {id: file.id} : {}),
      mimeType: file.mimeType,
      type: "file",
      url: file.url,
    };
    rows[index] = {...row, content: [...content, part]};
  }
  return rows;
};

/**
 * The transcript of a live chat: the view's saved rows, then the reply in flight so a streaming
 * reply shows as it arrives. The reply's rows come from `streamingRows`, in the order its frames
 * arrived, the order the hook saves them in when the reply finishes. Rows the server has not
 * confirmed (the reply in flight, or a reply the hook finished itself after an `{error}` or Send
 * now, until a view or the saved chat confirms it) show no rating: `savedCount` marks them.
 */
export const mapViewToChat = (view: GptConversationView): GPTChatMessage[] => {
  const pendingAsk = view.pendingAsk as unknown as GptHistory["pendingAsk"];
  const rows = [...withDownloads(view), ...streamingRows(view)] as unknown as HistoryPrompt[];
  // Rows past the saved watermark (and the reply in flight) are not saved yet.
  const savedCount = view.savedCount ?? view.messages.length;
  return rows.map((prompt, index) => {
    const message = mapPromptToChat({historyId: view.historyId, index, pendingAsk, prompt, rows});
    return index < savedCount ? message : {...message, isUnsaved: true};
  });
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

/** The longest part of a prompt quoted in a failure notice. */
const QUOTED_PROMPT_LENGTH = 60;

/**
 * What the screen says when a prompt never reached a chat the user had already left, so they
 * know which message to send again there.
 */
export const leftChatSendFailure = (prompt: string): string => {
  const trimmed = prompt.trim();
  const quoted =
    trimmed.length > QUOTED_PROMPT_LENGTH
      ? `${trimmed.slice(0, QUOTED_PROMPT_LENGTH).trimEnd()}…`
      : trimmed;
  return `Your message "${quoted}" did not reach the chat you sent it in. Open that chat and send it again.`;
};

/**
 * The notice the screen shows for a send or answer that failed after the user left its chat, or
 * undefined when the user never left it or is back on it, where the chat already shows the
 * failure (`isShownInChat`). Each failure shows once.
 */
export const leftChatNotice = ({
  failure,
  hasLeftChat,
  notice,
}: {
  failure: unknown;
  hasLeftChat: boolean;
  notice: string;
}): string | undefined => (hasLeftChat && !isShownInChat(failure) ? notice : undefined);

/** What the console may say about a failed chat request: its kind and status, never its text. */
export interface ChatFailureSummary {
  name: string;
  status?: number;
}

/**
 * The part of a failed chat request that is safe to log. A failure's message is the server's
 * title and its body can hold field messages that quote a prompt, a file name or a chosen option
 * (PHI), and the dev console logger sends what the console prints to the backend log, so only
 * the error's kind and HTTP status are kept.
 */
export const chatFailureSummary = (failure: unknown): ChatFailureSummary => {
  const name = failure instanceof Error ? failure.name : typeof failure;
  const status = (failure as {status?: unknown} | null | undefined)?.status;
  return typeof status === "number" ? {name, status} : {name};
};
