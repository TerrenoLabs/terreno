import {useCallback, useEffect, useRef, useState} from "react";
import {baseUrl as defaultBaseUrl} from "../config/baseUrl";
import {errorKindOf} from "../errorKind";
import {generateObjectId} from "../mutations/entityIds";
import type {AuthProvider, AuthSnapshot} from "../types";
import {gptConversationTestHooks} from "./gptConversationTestHooks";
import {readSseEvents, type SseEvent} from "./sseReader";

const VIEW_HEADER = "x-terreno-chat-view";
const REQUEST_ID_HEADER = "x-request-id";
const MAX_RECONNECTS = 5;
const BACKOFF_SECONDS = [1, 2, 4, 4, 4];

/** How long a retry waits after `attempt` failed tries. */
const backoffMs = (attempt: number): number =>
  (BACKOFF_SECONDS[attempt] ?? 4) * 1000 * gptConversationTestHooks.backoffScale;
/** How long one try of a send waits for the server's response before it is sent again. */
const SEND_TIMEOUT_MS = 30_000;
/**
 * The slowest upload a try still waits for. A body with inline attachments (base64 data URLs) adds
 * its upload time at this rate to the timeout, so a slow link is not taken for a stalled one.
 */
const SLOW_UPLOAD_BYTES_PER_SECOND = 16_000;

const noop = (): void => {};

export interface GptConversationMessage {
  [key: string]: unknown;
  status?: string;
  text?: string;
  type: string;
}

export interface GptConversationToolCall {
  args?: unknown;
  /** True for a result whose call an earlier turn streamed; the transcript gets no call row. */
  isResultOnly?: boolean;
  result?: unknown;
  toolCallId: string;
  toolName: string;
}

/** An `{image}` or `{file}` frame of the reply in flight, as a server `{view}` carries it. */
export type GptConversationViewMedia =
  | {image: {mimeType?: string; url: string}}
  | {file: {filename?: string; mimeType?: string; url: string}};

/**
 * A file a tool of the chat's finished turn sent that the transcript does not hold (a file kept in
 * pieces, or one whose pieces expired), as an idle server `{view}` carries it beside the call that
 * sent it, also for a client that joins after the turn ended. An expired file has `expired: true`
 * and an empty `url`.
 */
export interface GptConversationDownload {
  file: {expired?: boolean; filename?: string; id?: string; mimeType?: string; url: string};
  toolCallId: string;
  /**
   * Which of the turn's calls with `toolCallId` sent the file, from 1 in call order (as
   * `askOccurrenceAt` counts), so a turn that reused a call id still names one result. Missing
   * from a server that predates it.
   */
  toolCallOccurrence?: number;
  /**
   * The turn that sent the file, as its reply rows' `streamId` names it: the turn the stream
   * followed when an idle view first carried the download. The hook sets it; a server view does
   * not. Missing when the stream named no turn, or for a download a busy view first showed.
   */
  streamId?: string;
}

/** The chat a screen renders; mirrors the server's `{view}` frame. */
export interface GptConversationView {
  /**
   * The finished turn's files the transcript cannot hold, by the tool call that sent each. A
   * screen shows each on that call's result row; the next idle view replaces them.
   */
  downloads?: GptConversationDownload[];
  historyId?: string;
  messages: GptConversationMessage[];
  /** `turnTaskId` names the turn that asked; an answer sends it back (D55). */
  pendingAsk?: {[key: string]: unknown; toolCallId: string; turnTaskId?: string};
  queued?: number;
  /**
   * How many leading `messages` the server has confirmed it saved: set from a server `{view}`, a
   * saved history, `reset`'s seed and a legacy `{done}`. Rows the hook lays out itself (a reply an
   * `{error}` or Send now finished, an answered ask's result) sit past it until the server
   * confirms them, so a screen offers ratings only below it. Unset means every message is saved.
   */
  savedCount?: number;
  status?: "idle" | "busy";
  /**
   * The reply in flight. Read it through `streamingRows`, which gives its rows in the order the
   * chat shows them.
   */
  streaming?: {
    /** A server view's images and files; the hook turns them into `parts` when it takes a view. */
    media?: GptConversationViewMedia[];
    /** Image and file parts of the reply's open text segment. */
    parts?: Array<Record<string, unknown>>;
    /**
     * The reply's rows before its open text segment, in the order their frames arrived: text a
     * tool frame closed, tool calls and tool results.
     */
    rows?: GptConversationMessage[];
    /**
     * The saved reply row a legacy resume continues, and its index in `messages`. Finishing the
     * reply writes it back at that index, so message indexes keep matching the stored rows.
     */
    seed?: {index: number; row: GptConversationMessage};
    /** The open text segment: the reply's text since its last tool frame. */
    text: string;
    /** A server view's tool calls; the hook turns them into `rows` when it takes a view. */
    toolCalls: GptConversationToolCall[];
  };
}

/**
 * One ask, as the server names it: the chat, the turn that asked, the model's call id, and which
 * call with that id in the asking turn it is (1 for the first). A provider can reuse a call id in
 * a later step or turn, so the call id alone never names an ask. Two identities match when every
 * field both of them name is equal.
 */
export interface GptConversationAskIdentity {
  historyId?: string;
  occurrence?: number;
  toolCallId: string;
  turnTaskId?: string;
}

/**
 * An answer to one ask. Its identity is fixed when the ask's card rendered; an answer whose
 * identity is not the open chat's pending ask (another chat, a later ask that reused the call id,
 * or an ask no longer pending) is refused before anything is sent.
 */
export interface GptConversationAskResponse extends GptConversationAskIdentity {
  action: string;
  content?: unknown;
  reason?: string;
}

export interface UseGptConversationOptions {
  /**
   * The signed-in account's provider. Pass a stable object (the one given to `createSyncDb`, or a
   * memoized one): a new object is a new provider, and until its account is checked the hook
   * returns no view, error or streaming state.
   */
  authProvider?: AuthProvider;
  baseUrl?: string;
  /** Extra JSON fields merged into every `/gpt/prompt` body, such as `model`. */
  body?: Record<string, unknown>;
  /** Extra headers on every request, such as `x-ai-api-key`. */
  headers?: Record<string, string>;
  historyId?: string;
  /**
   * How long one try of a send (or of an answer) waits for the server's response headers, and then
   * for the frame that names the send (`{started}`, `{queued}` or a legacy `{resumed}`), before it
   * counts as lost and goes out again under its request id. A body with inline attachments adds
   * its upload time. Defaults to 30 s.
   */
  sendTimeoutMs?: number;
  /**
   * The open chat's saved version, such as its synced history row's `updated`. A turn another
   * client (another tab or device) sends changes it; when it changes while this hook is idle on
   * the chat, the hook reads the chat's stream again (`reconnect()`), so that turn shows here
   * without reopening the chat. A change during a stream waits for the stream to end.
   */
  followVersion?: number | string;
  /**
   * What the open chat's synced row saved, read with `followVersion`: its message count and its
   * pending ask. With it, a version change re-reads the chat only when the row holds something the
   * view lacks (more messages, or a pending ask the view does not show), so the saves of a turn
   * this hook already showed never read the chat again. A change that keeps the message count and
   * the pending ask (a rename, or a cleared ask whose answer row is not saved yet) does not re-read
   * the chat; the next change that adds rows does.
   */
  followSaved?: GptConversationFollowSaved;
}

/** The saved state of the open chat's synced row, which `followSaved` compares with the view. */
export interface GptConversationFollowSaved {
  messageCount: number;
  pendingAsk?: {toolCallId: string; turnTaskId?: string};
}

/** A failed request, with the HTTP status and parsed JSON body the server answered with. */
export class GptConversationError extends Error {
  readonly body?: unknown;
  readonly status?: number;

  constructor({body, message, status}: {body?: unknown; message: string; status?: number}) {
    super(message);
    this.name = "GptConversationError";
    this.body = body;
    this.status = status;
  }
}

export interface GptConversationSendInput {
  attachments?: Array<Record<string, unknown>>;
  /** From `bindSend()` when the user pressed send; without it the send is bound now. */
  binding?: GptConversationSendBinding;
  interrupt?: boolean;
  /**
   * Called at once with the chat the send belongs to (the id a new chat minted for it), so a
   * screen links the chat it was typed in to this id before the chat shows.
   */
  onChat?: (historyId: string) => void;
  prompt: string;
}

export interface GptConversationDetachedSendInput {
  attachments?: Array<Record<string, unknown>>;
  /** From `bindSend()` when the user pressed send; without it the send is bound now. */
  binding?: GptConversationSendBinding;
  historyId?: string;
  prompt: string;
}

export interface UseGptConversationResult {
  abort: (options?: {scope?: "all" | "foreground"}) => Promise<void>;
  answerAsk: (response: GptConversationAskResponse) => Promise<void>;
  /**
   * Fixes a send's model, key, request id and account now, when the user presses send, for a send
   * that goes out later (after its attachments are read). Pass the result to one `send` or
   * `sendDetached`. Once the account the hook holds changed, that send rejects with a
   * `GptConversationError` and shows nothing; it never goes out under an account that signed in
   * after.
   */
  bindSend: () => GptConversationSendBinding;
  error: Error | undefined;
  /**
   * Whether `identity` is the open chat's pending ask, the check `answerAsk` makes. A screen calls
   * it before it changes any state for an answer, so an answer to an ask no longer pending (a
   * `files` answer prepared while the user switched chats) changes nothing.
   */
  isPendingAsk: (identity: GptConversationAskIdentity) => boolean;
  isStreaming: boolean;
  reconnect: () => Promise<void>;
  /**
   * Drops the view and any stream, and points the hook at another chat (or a new one).
   * `initial` seeds the view with the saved rows of a chat the screen already holds.
   */
  reset: (
    historyId?: string,
    initial?: {messages: GptConversationMessage[]; pendingAsk?: GptConversationView["pendingAsk"]}
  ) => void;
  send: (input: GptConversationSendInput) => Promise<void>;
  /**
   * Sends a prompt to a chat other than the one on screen, such as the chat the user typed it in
   * before switching. Retries a send cut before any response under the same request id, rejects
   * with a `GptConversationError` when the server refuses it, and leaves the view alone. Without
   * `historyId` it starts a new chat.
   */
  sendDetached: (input: GptConversationDetachedSendInput) => Promise<void>;
  view: GptConversationView | undefined;
}

class NoRetryError extends GptConversationError {}

/**
 * A send refused because the account it was made under is not, or may not be, the one signed in
 * now. Its chat belongs to that account, so the hook never shows it: only its caller hears of it.
 */
class SessionChangedError extends NoRetryError {}

// Failures of a send let go off screen that the hook also shows as `error`, because the user is
// back on that send's chat.
const shownInChat = new WeakSet<object>();

/**
 * Whether a send's rejection is already on screen as the hook's `error`: the send was let go
 * (the user left its chat), failed later, and the user is back on its chat. A screen that also
 * reports failed sends of chats the user left skips these, so the failure shows once.
 */
export const isShownInChat = (failure: unknown): boolean =>
  typeof failure === "object" && failure !== null && shownInChat.has(failure);

/**
 * What a send was made with, fixed when the user sent it: its extra body fields (such as the
 * model) and headers (such as the provider key). Every retry of the send reuses them, so a
 * setting changed afterwards applies to the next send only.
 */
interface Submission {
  body?: Record<string, unknown>;
  headers?: Record<string, string>;
  /**
   * The `x-request-id` the send and every retry of it carry. The server echoes it in the
   * `{started}` frame of the turn it started, which is the only proof the send was delivered.
   */
  requestId: string;
  /**
   * The account epoch the send was made in (see `accountEpochRef`), stamped synchronously. Once
   * the account the hook holds state for changes, the send shows nothing and never goes out, and
   * each request of it goes out only while the signed-in account is still the one the hook holds.
   */
  accountEpoch: number;
  /**
   * The newest account lookup the auth observer had started when the send was made. The send's
   * account is what that lookup (or a later one) adopts: each request of it waits until then.
   */
  observation: number;
  /**
   * How many auth changes the observer had seen when the send was made. A send made while no
   * account was known is the account a later lookup adopts when no auth change came between.
   */
  authChanges: number;
  /**
   * Set when the send was made while the hook knew no account (none adopted yet, or a new
   * provider's first lookup failed): the lookup the send started then, whose answer is the
   * account the send was made under.
   */
  ownLookup?: AccountLookup;
}

/** What `bindSend` fixed for one send: its settings, request id, account epoch and lookup. */
export type GptConversationSendBinding = Readonly<Submission>;

/**
 * The token a request goes out with and the user it signs in as, read together: from the
 * provider's `getAuthSnapshot`, else as token, user, then token again, which must match.
 * Undefined when the provider cannot tell (a failed read, or the token changed meanwhile).
 */
const readAuthSnapshot = async (provider: AuthProvider): Promise<AuthSnapshot | undefined> => {
  try {
    if (provider.getAuthSnapshot) {
      return await provider.getAuthSnapshot();
    }
    const token = await provider.getToken();
    const userId = await provider.getUserId();
    return (await provider.getToken()) === token ? {token, userId} : undefined;
  } catch {
    return undefined;
  }
};

/** An account lookup's answer: undefined when the provider could not tell who is signed in. */
type AccountLookup = Promise<{id: string | null} | undefined>;

/**
 * Asks `provider` who is signed in. A provider's snapshot rejects when it cannot tell (a failed
 * session read), where `getUserId` may answer a cached or null user: that is no answer. With no
 * provider there is no account.
 */
const lookUpAccount = (provider: AuthProvider | undefined): AccountLookup => {
  if (!provider) {
    return Promise.resolve({id: null});
  }
  if (provider.getAuthSnapshot) {
    return provider.getAuthSnapshot().then(
      (snapshot) => ({id: snapshot.userId}),
      () => undefined
    );
  }
  return provider.getUserId().then(
    (id) => ({id}),
    () => undefined
  );
};

/** What a send's own account lookup answers when it did not answer within `sendTimeoutMs`. */
const LOOKUP_TIMED_OUT = Symbol("lookup timed out");

/** The send was dropped because another user signed in before it could go out again. */
const sessionChangedError = (): SessionChangedError =>
  new SessionChangedError({message: "The signed-in account changed before the message was sent"});

/** Stops a send, so a change of signed-in user can stop it at once. */
interface BoundSend {
  abort: () => void;
}

/** The run that follows the chat on screen, as the next run or a chat switch lets it go. */
interface ActiveRun {
  /** The chat its send posts to. */
  chatId?: string;
  /**
   * Lets the run go: it stops reading and never touches the view again. A send of it the server
   * has not confirmed is still delivered under its request id, or fails, and holds its chat until
   * then.
   */
  release: () => void;
}

/** A promise with its resolve, for a gate opened from elsewhere. */
interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

const deferred = (): Deferred => {
  let resolve: () => void = noop;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return {promise, resolve};
};

/**
 * The answer the legacy engine gives a send whose request claim another request took over (D86):
 * an `{error}` frame on a stream that already opened, or a 409 with this title before it did. That
 * request answers the send, under the send's request id, so the send was delivered.
 */
const SEND_SUPERSEDED = "send-superseded";

/** Whether a refused response's body or an `{error}` frame says another request answers the send. */
const isSupersededAnswer = ({body, message}: {body?: unknown; message?: string}): boolean =>
  message === SEND_SUPERSEDED ||
  (typeof body === "object" &&
    body !== null &&
    (body as {title?: unknown}).title === SEND_SUPERSEDED);

/**
 * The error a refused request carries: its status, and the title and body the server sent. A body
 * that stalls past `timeoutMs` is cancelled, and the status text stands.
 */
const failureOf = async (
  response: Response,
  timeoutMs: number = SEND_TIMEOUT_MS
): Promise<{body: unknown; message: string; status: number}> => {
  let message = `Request failed (${response.status})`;
  let body: unknown;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      void response.body?.cancel().catch(noop);
      reject(new Error("The error body did not arrive in time"));
    }, timeoutMs);
  });
  try {
    body = await Promise.race([response.json(), expiry]);
    message = (body as {title?: string}).title ?? message;
  } catch {
    // keep the status text
  } finally {
    clearTimeout(timer);
  }
  return {body, message, status: response.status};
};

const emptyView = (historyId?: string): GptConversationView => ({
  historyId,
  messages: [],
  queued: 0,
  savedCount: 0,
  status: "idle",
});

type Streaming = NonNullable<GptConversationView["streaming"]>;

const emptyStreaming = (): Streaming => ({text: "", toolCalls: []});

/** The key of a tool row's call id and kind; a turn can hold several rows with one key (D40). */
const toolRowKey = (row: GptConversationMessage): string =>
  `${row.type}:${String(row.toolCallId ?? "")}`;

/**
 * The indexes of the calls in `rows` that have no result yet. A result answers the latest call
 * with its id that has none, as the server's view reducer pairs them (`openCallIndex`, D40): a
 * provider can reuse a call id in a later step of the same turn, so the id alone never names a
 * call.
 */
const openCallIndexes = (rows: GptConversationMessage[]): Set<number> => {
  const open = new Set<number>();
  rows.forEach((row, index) => {
    if (row.toolCallId === undefined) {
      return;
    }
    if (row.type === "tool-call") {
      open.add(index);
      return;
    }
    if (row.type !== "tool-result") {
      return;
    }
    const call = [...open].reverse().find((at) => rows[at]?.toolCallId === row.toolCallId);
    if (call !== undefined) {
      open.delete(call);
    }
  });
  return open;
};

/**
 * `rows` without the first rows of each key that `held` already has, matched by occurrence: the
 * k-th row with a key is the k-th one `held` has, so a later row that reuses a call id stays.
 */
const withoutHeld = (
  rows: GptConversationMessage[],
  held: GptConversationMessage[]
): GptConversationMessage[] => {
  const remaining = new Map<string, number>();
  for (const row of held) {
    if (row.toolCallId !== undefined) {
      remaining.set(toolRowKey(row), (remaining.get(toolRowKey(row)) ?? 0) + 1);
    }
  }
  return rows.filter((row) => {
    if (row.toolCallId === undefined) {
      return true;
    }
    const count = remaining.get(toolRowKey(row)) ?? 0;
    if (count === 0) {
      return true;
    }
    remaining.set(toolRowKey(row), count - 1);
    return false;
  });
};

/**
 * The transcript rows of the turn in flight: those after the latest user message, or after the
 * result of the latest ask the user answered (an answer starts a turn with no user message).
 * Providers may use a tool call id again, in a later turn or a later step of the same turn, so
 * the id alone never names a row: rows pair and dedupe by occurrence within the turn. `closedRows`
 * (which `finalizeStreaming` and `streamingRows` read) drops the k-th streamed row of a key only
 * when the turn's saved rows hold k of them (`withoutHeld`); `isReplayedToolRow`
 * (`applyReplyFrame`) takes a call still waiting on its result as a replay (a numbered frame
 * the run already applied never reaches it), and a result as answering the latest open call
 * (`openCallIndexes`), which is also how a stopped reply cancels its calls (`storedReplyRows`).
 * Lookups by id (`applyAskResolvedFrame`, `withAskMarker`, `restoreAsk`) take the latest call
 * with that id. The run's `seenItems` (`isNewReplyItem`) counts each key's frames per response.
 */
const turnRows = (messages: GptConversationMessage[]): GptConversationMessage[] => {
  const start = lastIndexWhere(messages, (message, index) => {
    if (message.type === "user") {
      return true;
    }
    if (message.type !== "tool-result") {
      return false;
    }
    const call = messages
      .slice(0, index)
      .reverse()
      .find((row) => row.type === "tool-call" && row.toolCallId === message.toolCallId);
    const ask = call?.ask as {status?: string} | undefined;
    return ask !== undefined && ask.status !== "pending";
  });
  return messages.slice(start + 1);
};

/** A server view's tool calls as transcript rows: each call, then its result once it has one. */
const toolCallRows = (calls: GptConversationToolCall[]): GptConversationMessage[] =>
  calls.flatMap((call) => [
    ...(call.isResultOnly
      ? []
      : [
          {
            args: call.args,
            toolCallId: call.toolCallId,
            toolName: call.toolName,
            type: "tool-call",
          },
        ]),
    ...(call.result === undefined
      ? []
      : [
          {
            result: call.result,
            toolCallId: call.toolCallId,
            toolName: call.toolName,
            type: "tool-result",
          },
        ]),
  ]);

/** The content part an `{image}` or `{file}` frame (or a view's media item) shows. */
const mediaPart = (item: Record<string, unknown>): Record<string, unknown> | undefined => {
  const media = (item.image ?? item.file) as
    | {expired?: boolean; filename?: string; id?: string; mimeType?: string; url: string}
    | undefined;
  if (!media || typeof media !== "object") {
    return undefined;
  }
  const isImage = item.image !== undefined || media.mimeType?.startsWith("image/") === true;
  return {
    // A kept file whose bytes expired shows as an expired download.
    ...(media.expired === true ? {expired: true} : {}),
    filename: media.filename,
    // A kept file's id, the same on every replay, so a replay never shows it twice.
    ...(typeof media.id === "string" ? {id: media.id} : {}),
    mimeType: media.mimeType,
    type: isImage ? "image" : "file",
    url: media.url,
  };
};

/** The open text segment as an assistant row, or undefined when it holds nothing to show. */
const openSegmentRow = (
  streaming: Streaming,
  status: string
): GptConversationMessage | undefined => {
  const hasParts = (streaming.parts?.length ?? 0) > 0;
  if (!streaming.text && !hasParts) {
    return undefined;
  }
  return {
    ...(hasParts ? {content: streaming.parts} : {}),
    status,
    text: streaming.text,
    type: "assistant",
  };
};

/** The reply's closed rows the transcript does not hold yet (a resumed reply replays them). */
const closedRows = (view: GptConversationView): GptConversationMessage[] => {
  const streaming = view.streaming;
  if (!streaming) {
    return [];
  }
  return withoutHeld(
    [...toolCallRows(streaming.toolCalls), ...(streaming.rows ?? [])],
    turnRows(view.messages)
  );
};

/**
 * The rows of the reply in flight in the order the chat shows them, as the legacy chat did: each
 * text segment, tool call and tool result in the order its frame arrived, then the open text
 * segment. A server view carries no such order, so its tool rows come before its text. Rows the
 * transcript already holds are left out. Finishing the reply turns them into the stored layout
 * (see `finalizeStreaming`).
 */
export const streamingRows = (view: GptConversationView): GptConversationMessage[] => {
  if (!view.streaming) {
    return [];
  }
  const open = openSegmentRow(view.streaming, "streaming");
  return open ? [...closedRows(view), open] : closedRows(view);
};

/** How a reply ended, which decides the rows the legacy engine stores for it. */
type ReplyEnd = "complete" | "error" | "interrupted";

/** The result the legacy engine stores for a tool call a stopped turn left without one. */
const INTERRUPTED_TOOL_RESULT = {cancelled: true, reason: "interrupted"};

/** Whether the server stores this part on the reply row: only images the model generated are. */
const isStoredPart = (part: Record<string, unknown>): boolean =>
  part.type === "image" && part.filename === undefined;

/** A row's content parts, or none. */
const partsOf = (row: GptConversationMessage | undefined): Array<Record<string, unknown>> =>
  Array.isArray(row?.content) ? (row.content as Array<Record<string, unknown>>) : [];

/** The row with `parts` added to its content, leaving out any it already shows by url. */
const withParts = (
  row: GptConversationMessage,
  parts: Array<Record<string, unknown>>
): GptConversationMessage => {
  const shown = new Set(partsOf(row).map((part) => part.url));
  const added = parts.filter((part) => !shown.has(part.url));
  return added.length === 0 ? row : {...row, content: [...partsOf(row), ...added]};
};

/**
 * The tool rows of a reply the server stores no reply row for, holding the files a tool streamed
 * (the server keeps them nowhere): each file goes on the tool result that followed it, as the
 * legacy engine sends a tool's `{file}` just before its `{toolResult}`, and a file with no result
 * after it goes on the last tool row. The rows keep their stored indexes, so ratings still name
 * the rows the server saved, and the files stay downloadable until the chat is opened again.
 */
const withToolFiles = (
  closed: GptConversationMessage[],
  openParts: Array<Record<string, unknown>>
): GptConversationMessage[] => {
  const rows: GptConversationMessage[] = [];
  let held: Array<Record<string, unknown>> = [];
  for (const row of closed) {
    if (row.type === "assistant") {
      held = [...held, ...partsOf(row).filter((part) => !isStoredPart(part))];
      continue;
    }
    if (row.type === "tool-result" && held.length > 0) {
      rows.push(withParts(row, held));
      held = [];
      continue;
    }
    rows.push(row);
  }
  held = [...held, ...openParts.filter((part) => !isStoredPart(part))];
  const last = rows.length - 1;
  if (held.length === 0 || last < 0) {
    return rows;
  }
  return rows.map((row, index) => (index === last ? withParts(row, held) : row));
};

/**
 * The saved rows of a chat with the files the view showed on the same rows and the server does
 * not store (a tool's downloads), so reading the saved chat after a legacy turn keeps them. A
 * row keeps them only when the saved row at its index is the same row: same kind and call id,
 * and for a reply (which has no call id) the same text, so another reply the server saved at
 * that index never takes this one's download.
 */
const withUnsavedFiles = (
  prev: GptConversationView | undefined,
  saved: GptConversationView
): GptConversationView => {
  if (!prev || prev.historyId !== saved.historyId) {
    return saved;
  }
  let isChanged = false;
  const messages = saved.messages.map((row, index) => {
    const shown = prev.messages[index];
    if (
      !shown ||
      row.type === "user" ||
      shown.type !== row.type ||
      shown.toolCallId !== row.toolCallId ||
      (row.type === "assistant" && (shown.text ?? "") !== (row.text ?? ""))
    ) {
      return row;
    }
    const files = partsOf(shown).filter((part) => !isStoredPart(part) && part.type !== "text");
    const next = files.length > 0 ? withParts(row, files) : row;
    isChanged = isChanged || next !== row;
    return next;
  });
  return isChanged ? {...saved, messages} : saved;
};

/**
 * The rows the legacy engine (`chatTurn`) stores for a reply, in its order, so message indexes
 * match the stored `prompts` rows that ratings name:
 *
 * | End | Stored rows |
 * | --- | --- |
 * | `complete` | the tool rows as they ran, then the reply when it has text or a generated image |
 * | `error` | the reply (kept in its place) when it has text or a generated image, then the tool rows |
 * | `interrupted` | the tool rows, a cancelled result for each call left without one, then the reply, even empty |
 *
 * An ask (`applyAskFrame`) follows the `complete` rows. An error before any output stores no
 * reply row, and an answer's turn that fails that way puts its ask back (`restoreAsk`).
 */
/** Whether the server stores a reply row for this reply: it has text or a generated image. */
const hasStoredReply = (reply: GptConversationMessage): boolean =>
  Boolean(reply.text) || partsOf(reply).some(isStoredPart);

const storedReplyRows = ({
  end,
  reply,
  toolRows,
}: {
  end: ReplyEnd;
  reply: GptConversationMessage;
  toolRows: GptConversationMessage[];
}): GptConversationMessage[] => {
  if (end === "interrupted") {
    const open = openCallIndexes(toolRows);
    const cancelled = toolRows
      .filter((_row, index) => open.has(index))
      .map((call) => ({
        result: INTERRUPTED_TOOL_RESULT,
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        type: "tool-result",
      }));
    return [...toolRows, ...cancelled, reply];
  }
  if (!hasStoredReply(reply)) {
    return toolRows;
  }
  return end === "error" ? [reply, ...toolRows] : [...toolRows, reply];
};

/**
 * Finishes the reply in flight into the rows the server stores for it (`storedReplyRows`). The
 * text segments that show apart while the reply streams (`streamingRows`) are joined into one
 * reply row with all of their files and images, as the legacy engine joins every step's text.
 */
const finalizeStreaming = (view: GptConversationView, end: ReplyEnd): GptConversationView => {
  const {streaming, ...rest} = view;
  if (!streaming) {
    return {...rest, status: "idle"};
  }
  const closed = closedRows(view);
  const open = openSegmentRow(streaming, end);
  const segments = [...closed.filter((row) => row.type === "assistant"), ...(open ? [open] : [])];
  let toolRows = closed.filter((row) => row.type !== "assistant");
  const text = segments.map((row) => String(row.text ?? "")).join("");
  const parts = segments.flatMap((row) =>
    Array.isArray(row.content) ? (row.content as Array<Record<string, unknown>>) : []
  );
  const content = parts.length > 0 ? {content: parts} : {};
  const seed = streaming.seed;
  // A resumed reply keeps its saved row's place and its other fields (stream id, rating, trace).
  const reply: GptConversationMessage = seed
    ? {
        ...seed.row,
        ...content,
        status: seed.row.status === "interrupted" ? "interrupted" : end,
        text: text || seed.row.text,
      }
    : {...content, status: end, text, type: "assistant"};
  if (end !== "interrupted" && !hasStoredReply(reply)) {
    toolRows = withToolFiles(closed, open ? partsOf(open) : []);
  }
  const rows = storedReplyRows({end, reply, toolRows});
  const at = seed ? seed.index : view.messages.length;
  return withLocalEditAt(
    {
      ...rest,
      messages: [...view.messages.slice(0, at), ...rows, ...view.messages.slice(at)],
      status: "idle",
    },
    at
  );
};

/**
 * The view after a local edit changed its rows from `index` on: the rows there are no longer
 * known to be the saved rows at those indexes, so the saved watermark drops to `index`.
 */
const withLocalEditAt = (view: GptConversationView, index: number): GptConversationView =>
  view.savedCount === undefined || view.savedCount <= index ? view : {...view, savedCount: index};

/** The index of the last message that matches, or -1. */
const lastIndexWhere = (
  messages: GptConversationMessage[],
  matches: (message: GptConversationMessage, index: number) => boolean
): number => {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message && matches(message, index)) {
      return index;
    }
  }
  return -1;
};

/** The index of the latest user message, or -1. */
const lastUserIndex = (messages: GptConversationMessage[]): number =>
  lastIndexWhere(messages, (message) => message.type === "user");

/**
 * The reply's text is about to be replaced by the whole reply (a `replace` frame, or a legacy
 * resume that streams it from its start), so the text segments tool frames closed are dropped:
 * their text is in the whole reply. Their files and images stay, on the open segment.
 */
const withoutClosedText = (streaming: Streaming): Streaming => {
  const rows = streaming.rows ?? [];
  if (!rows.some((row) => row.type === "assistant")) {
    return streaming;
  }
  const parts = rows.flatMap((row) =>
    row.type === "assistant" && Array.isArray(row.content)
      ? (row.content as Array<Record<string, unknown>>)
      : []
  );
  const kept = [...parts, ...(streaming.parts ?? [])];
  return {
    ...streaming,
    rows: rows.filter((row) => row.type !== "assistant"),
    ...(kept.length > 0 ? {parts: kept} : {}),
  };
};

/**
 * A legacy resume streams the saved reply again from its start. Takes that reply's row out of
 * the transcript into the reply in flight, so it is shown once and finished in place.
 */
const adoptSavedReply = (view: GptConversationView, streamId?: string): GptConversationView => {
  const folded = view.streaming ? {...view, streaming: withoutClosedText(view.streaming)} : view;
  if (folded.streaming?.seed) {
    return folded;
  }
  const lastUser = lastUserIndex(folded.messages);
  const index = folded.messages.findIndex(
    (message, i) =>
      i > lastUser &&
      message.type === "assistant" &&
      (streamId !== undefined && message.streamId !== undefined
        ? message.streamId === streamId
        : message.status === "streaming")
  );
  const row = folded.messages[index];
  if (!row) {
    return folded;
  }
  const streaming = folded.streaming ?? emptyStreaming();
  return {
    ...withLocalEditAt(folded, index),
    messages: [...folded.messages.slice(0, index), ...folded.messages.slice(index + 1)],
    status: "busy",
    streaming: {...streaming, seed: {index, row}, text: streaming.text || (row.text ?? "")},
  };
};

/**
 * A legacy resume sends the reply's saved images again once it finishes, so the images the
 * dropped stream showed are let go rather than shown twice. Files a tool streamed are not sent
 * again, so they stay; only `{image}` frames make parts with no filename.
 */
const withoutLiveImages = (view: GptConversationView): GptConversationView => {
  const parts = view.streaming?.parts;
  if (!view.streaming || !parts?.length) {
    return view;
  }
  const kept = parts.filter((part) => part.type !== "image" || part.filename !== undefined);
  return {...view, streaming: {...view.streaming, parts: kept}};
};

/**
 * Whether two transcripts end their user messages at the same row, with the same text: a send
 * takes a saved chat as its reply only while its own prompt is still the chat's latest, so
 * another tab's later turn never shows as this send's reply.
 */
const isSameLatestUser = (
  shown: GptConversationMessage[],
  saved: GptConversationMessage[]
): boolean => {
  const index = lastUserIndex(shown);
  return index === lastUserIndex(saved) && shown[index]?.text === saved[index]?.text;
};

/**
 * Whether a saved chat shows that the legacy engine saved this send's prompt and then failed its
 * turn before the first part: the chat runs on the legacy engine (it names no durable
 * `conversationId`), and its last row is the user message the view shows last, at the same row
 * with the same text, with no reply row after it. That engine released the send's request and
 * saved no reply row naming it, so posting the send again would run the prompt a second time. A
 * reply row in flight or saved means a repeat joins it, and a prompt not saved yet was never run.
 */
const isSavedAsFailedLegacySend = ({
  body,
  shown,
}: {
  body: unknown;
  shown: GptConversationMessage[];
}): boolean => {
  const envelope = body as {data?: unknown} | null;
  const history = (
    envelope && typeof envelope === "object" && "data" in envelope ? envelope.data : body
  ) as {conversationId?: unknown; prompts?: unknown} | null;
  if (!history || history.conversationId || !Array.isArray(history.prompts)) {
    return false;
  }
  const prompts = history.prompts as GptConversationMessage[];
  const lastUser = lastUserIndex(prompts);
  return lastUser >= 0 && lastUser === prompts.length - 1 && isSameLatestUser(shown, prompts);
};

/** The saved rows of a history as the view shows them, from `GET /gpt/histories/:id`. */
const savedView = ({
  body,
  historyId,
  streamId,
}: {
  body: unknown;
  historyId: string;
  /** When known, the reply must be this stream's, not another turn's. */
  streamId?: string;
}): GptConversationView | undefined => {
  const envelope = body as {data?: unknown} | null;
  const history = (
    envelope && typeof envelope === "object" && "data" in envelope ? envelope.data : body
  ) as {pendingAsk?: GptConversationView["pendingAsk"]; prompts?: unknown} | null;
  if (!history || !Array.isArray(history.prompts)) {
    return undefined;
  }
  const messages = history.prompts as GptConversationMessage[];
  const lastUser = lastUserIndex(messages);
  if (lastUser === -1 || lastUser === messages.length - 1) {
    return undefined;
  }
  if (
    streamId !== undefined &&
    !messages.some((row, index) => index > lastUser && row.streamId === streamId)
  ) {
    return undefined;
  }
  return {
    historyId,
    messages,
    ...(history.pendingAsk ? {pendingAsk: history.pendingAsk} : {}),
    queued: 0,
    savedCount: messages.length,
    status: "idle",
  };
};

interface AskFrame {
  input?: Record<string, unknown>;
  kind: string;
  origin?: string;
  simple?: Record<string, unknown>;
  toolCallId: string;
  /** The turn that asked; an ask of another turn is not the view's pending ask (D55, D59). */
  turnTaskId?: string;
}

/** Whether a field both identities name is equal; a field one of them leaves out matches. */
const isSameWhereNamed = (a: unknown, b: unknown): boolean =>
  a === undefined || b === undefined || a === b;

/**
 * Whether two asks are the same ask (`GptConversationAskIdentity`): the same call id, and the
 * same chat, asking turn and occurrence wherever both name one. This is the one predicate every
 * match, answer and resolution goes through.
 */
const isSameAsk = (
  a: Partial<GptConversationAskIdentity> | undefined,
  b: Partial<GptConversationAskIdentity> | undefined
): boolean =>
  a !== undefined &&
  b !== undefined &&
  a.toolCallId === b.toolCallId &&
  isSameWhereNamed(a.historyId, b.historyId) &&
  isSameWhereNamed(a.turnTaskId, b.turnTaskId) &&
  isSameWhereNamed(a.occurrence, b.occurrence);

/**
 * Which call with its id the tool-call row at `index` is within its turn (1 for the first). The
 * turn starts after the latest user message or answered ask's result before it (`turnRows`).
 */
export const askOccurrenceAt = (messages: GptConversationMessage[], index: number): number => {
  const row = messages[index];
  if (!row) {
    return 0;
  }
  return turnRows(messages.slice(0, index + 1)).filter(
    (other) => other.type === "tool-call" && other.toolCallId === row.toolCallId
  ).length;
};

/** The identity of the view's pending ask: its chat, asking turn, call id and occurrence. */
const pendingAskIdentity = (
  view: GptConversationView | undefined
): GptConversationAskIdentity | undefined => {
  const pending = view?.pendingAsk;
  if (!view || !pending) {
    return undefined;
  }
  const index = lastIndexWhere(
    view.messages,
    (message) => message.type === "tool-call" && message.toolCallId === pending.toolCallId
  );
  return {
    ...(view.historyId ? {historyId: view.historyId} : {}),
    ...(index >= 0 ? {occurrence: askOccurrenceAt(view.messages, index)} : {}),
    toolCallId: pending.toolCallId,
    ...(typeof pending.turnTaskId === "string" ? {turnTaskId: pending.turnTaskId} : {}),
  };
};

/**
 * A pending ask the server named again, keeping the card and input this client already has for
 * the same call id. The turn that asked comes only from `next`: a provider can reuse a call id in
 * a later turn, and that ask must not inherit the earlier one's turn.
 */
const mergePendingAsk = (
  prior: GptConversationView["pendingAsk"],
  next: NonNullable<GptConversationView["pendingAsk"]>
): NonNullable<GptConversationView["pendingAsk"]> => {
  if (!prior || !isSameAsk(prior, next)) {
    return next;
  }
  const {turnTaskId: _priorTurn, ...kept} = prior;
  return {...kept, ...next};
};

/** The pending ask with the validated input and card an `{ask}` frame carries. */
const pendingAskOf = (
  ask: AskFrame,
  prior?: GptConversationView["pendingAsk"]
): NonNullable<GptConversationView["pendingAsk"]> => ({
  ...(isSameAsk(prior, ask) ? prior : {}),
  input: ask.input ?? {},
  ...(ask.simple ? {simple: ask.simple} : {}),
  toolCallId: ask.toolCallId,
  ...(ask.turnTaskId ? {turnTaskId: ask.turnTaskId} : {}),
});

/** Commits the reply so far, then adds the pending ask as a tool-call row. */
const applyAskFrame = (view: GptConversationView, ask: AskFrame): GptConversationView => {
  const committed = finalizeStreaming(view, "complete");
  return {
    ...committed,
    messages: [
      ...committed.messages,
      {
        args: ask.input ?? {},
        ask: {kind: ask.kind, status: "pending"},
        toolCallId: ask.toolCallId,
        toolName: `ask_${ask.kind}`,
        type: "tool-call",
      },
    ],
    pendingAsk: pendingAskOf(ask),
    status: "busy",
    streaming: emptyStreaming(),
  };
};

/**
 * Marks the pending ask answered or cancelled and adds its result row right after it. Only the
 * pending ask's own row changes: a resolution naming another ask, or arriving when no row waits
 * on it, leaves the transcript alone, so a tool row that reused the call id is never relabelled.
 */
const applyAskResolvedFrame = ({
  action,
  submitted,
  toolCallId,
  turnTaskId,
  view,
}: {
  action: string;
  submitted?: unknown;
  toolCallId: string;
  turnTaskId?: string;
  view: GptConversationView;
}): GptConversationView => {
  if (view.pendingAsk && !isSameAsk(view.pendingAsk, {toolCallId, turnTaskId})) {
    return view;
  }
  const index = lastIndexWhere(
    view.messages,
    (message) =>
      message.type === "tool-call" &&
      message.toolCallId === toolCallId &&
      (message.ask as {status?: string} | undefined)?.status === "pending"
  );
  const row = view.messages[index];
  if (!row) {
    return view;
  }
  const response =
    submitted ??
    (action === "cancel" ? {action: "cancel", reason: "user_sent_message"} : undefined);
  const priorAsk = (row.ask ?? {}) as Record<string, unknown>;
  const toolName = String(row.toolName ?? "");
  const {pendingAsk: _cleared, ...rest} = withLocalEditAt(view, index + 1);
  return {
    ...rest,
    messages: [
      ...view.messages.slice(0, index),
      {
        ...row,
        ask: {
          ...priorAsk,
          ...(response ? {response} : {}),
          status: action === "cancel" ? "cancelled" : "answered",
        },
      },
      {result: response ?? {action}, toolCallId, toolName, type: "tool-result"},
      ...view.messages.slice(index + 1),
    ],
  };
};

/**
 * A `{done}` that names a pending ask the view shows answered: the answer's turn failed before
 * any output, and the server put the ask back (`restorePendingAsk`), dropping the answer's result
 * row and marking the call pending again. The view does the same.
 */
const restoreAsk = (view: GptConversationView, toolCallId: string): GptConversationView => {
  const index = lastIndexWhere(
    view.messages,
    (message) => message.type === "tool-call" && message.toolCallId === toolCallId
  );
  const row = view.messages[index];
  const priorAsk = row?.ask as Record<string, unknown> | undefined;
  if (!row || !priorAsk || priorAsk.status === "pending") {
    return view;
  }
  const {response: _dropped, ...ask} = priorAsk;
  const resultIndex = view.messages.findIndex(
    (message, i) => i > index && message.type === "tool-result" && message.toolCallId === toolCallId
  );
  return {
    ...withLocalEditAt(view, resultIndex === -1 ? view.messages.length : resultIndex),
    messages: view.messages.flatMap((message, i) =>
      i === resultIndex
        ? []
        : i === index
          ? [{...message, ask: {...ask, status: "pending"}}]
          : [message]
    ),
  };
};

/**
 * The server view names a pending ask by id only, and marks only `ask_<kind>` rows, so a host
 * tool that waits for approval has no ask on its row. The `{ask}` frame sent with the view
 * carries the full ask: its validated input and card go on the pending ask, and a row with no
 * marker gets one so the approval controls show.
 */
const withAskMarker = (view: GptConversationView, ask: AskFrame): GptConversationView => {
  // An older turn's ask replayed after a newer turn asked with the same call id is not this
  // view's ask, so it must not supply the card, the input or the row's controls.
  if (!isSameAsk(view.pendingAsk, ask)) {
    return view;
  }
  const row =
    view.messages[
      lastIndexWhere(
        view.messages,
        (message) => message.type === "tool-call" && message.toolCallId === ask.toolCallId
      )
    ];
  if (!row) {
    return applyAskFrame(view, ask);
  }
  return {
    ...view,
    messages: row.ask
      ? view.messages
      : view.messages.map((message) =>
          message === row
            ? {...message, ask: {kind: ask.kind, origin: ask.origin, status: "pending"}}
            : message
        ),
    pendingAsk: pendingAskOf(ask, view.pendingAsk),
  };
};

/** The answer this client sent to one ask, so its `{askResolved}` shows what the user chose. */
interface SubmittedAnswer {
  answer: unknown;
  toolCallId: string;
  /** The turn that asked, when known: a reused call id must not show this answer (D55). */
  turnTaskId?: string;
}

/**
 * A server `{view}` as the hook holds it: its tool calls become rows and its media become parts,
 * as the frames that carried them would have made them, and the pending ask keeps the input and
 * card this client already has for it (the view names it by id only).
 */
/** Whether two downloads name the same file sent by the same call. */
const isSameDownload = (a: GptConversationDownload, b: GptConversationDownload): boolean =>
  a.toolCallId === b.toolCallId &&
  a.toolCallOccurrence === b.toolCallOccurrence &&
  a.file.url === b.file.url &&
  a.file.id === b.file.id;

/**
 * A server view's downloads, each named by the turn that sent it. An idle view's downloads are
 * the turn the stream followed (`streamId`); a view does not say which turn that is, and once a
 * later turn saved its rows the latest turn is not it. A busy view still carries the finished
 * turn's downloads while the next turn runs, so each keeps the turn an earlier view named it by.
 */
const namedDownloads = ({
  downloads,
  previous,
  status,
  streamId,
}: {
  downloads: GptConversationDownload[];
  previous?: GptConversationDownload[];
  status?: GptConversationView["status"];
  streamId?: string;
}): GptConversationDownload[] =>
  downloads.map((download) => {
    if (download.streamId !== undefined) {
      return download;
    }
    const named =
      status === "busy"
        ? previous?.find((earlier) => isSameDownload(earlier, download))?.streamId
        : streamId;
    return named === undefined ? download : {...download, streamId: named};
  });

const adoptServerView = ({
  ask,
  previous,
  streamId,
  wire,
}: {
  ask?: AskFrame;
  previous?: GptConversationView;
  streamId?: string;
  wire: GptConversationView;
}): GptConversationView => {
  const {downloads, streaming: wireStreaming, ...rest} = wire;
  const priorAsk = previous?.pendingAsk;
  const pendingAsk = wire.pendingAsk ? mergePendingAsk(priorAsk, wire.pendingAsk) : undefined;
  let view: GptConversationView = {
    ...rest,
    ...(downloads
      ? {
          downloads: namedDownloads({
            downloads,
            previous: previous?.downloads,
            status: wire.status,
            streamId,
          }),
        }
      : {}),
    ...(pendingAsk ? {pendingAsk} : {}),
    savedCount: rest.messages.length,
  };
  if (wireStreaming) {
    const parts = [
      ...(wireStreaming.parts ?? []),
      ...(wireStreaming.media ?? []).flatMap((item) => {
        const part = mediaPart(item as Record<string, unknown>);
        return part ? [part] : [];
      }),
    ];
    view = {
      ...view,
      streaming: {
        ...(parts.length > 0 ? {parts} : {}),
        rows: [...toolCallRows(wireStreaming.toolCalls ?? []), ...(wireStreaming.rows ?? [])],
        text: wireStreaming.text ?? "",
        toolCalls: [],
      },
    };
  }
  return ask ? withAskMarker(view, ask) : view;
};

/** Whether the reply in flight already shows a file or image at `url`. */
const showsMedia = (streaming: Streaming, media: Record<string, unknown>): boolean =>
  [
    ...(streaming.parts ?? []),
    ...(streaming.rows ?? []).flatMap((row) =>
      Array.isArray(row.content) ? (row.content as Array<Record<string, unknown>>) : []
    ),
  ].some((part) => (media.id === undefined ? part.url === media.url : part.id === media.id));

/** Closes the open text segment into a row, so the next tool row follows it. */
const closeSegment = (streaming: Streaming): Streaming => {
  const row = openSegmentRow(streaming, "complete");
  if (!row) {
    return streaming;
  }
  return {...streaming, parts: undefined, rows: [...(streaming.rows ?? []), row], text: ""};
};

/**
 * Whether a tool frame repeats a row the turn already shows, as the server's view reducer decides
 * it (D40): a call is its open call again (one still waiting on its result), and a result with no
 * open call to answer repeats one, unless the turn holds no row of its id (a resumed approval's
 * result, shown alone). Anything else is a new occurrence, such as a later step's call that reuses
 * the id. A numbered frame the run already applied never gets here (`consume` drops it).
 */
const isReplayedToolRow = (view: GptConversationView, row: GptConversationMessage): boolean => {
  const held = [...turnRows(view.messages), ...closedRows(view)];
  const open = openCallIndexes(held);
  const hasOpenCall = [...open].some((index) => held[index]?.toolCallId === row.toolCallId);
  if (row.type === "tool-call") {
    return hasOpenCall;
  }
  return !hasOpenCall && held.some((other) => other.toolCallId === row.toolCallId);
};

/**
 * Applies a reply frame (text, tool, media, end) to the reply in flight, in arrival order: a
 * tool frame closes the text before it, so text after a tool is a new segment, as the legacy
 * chat showed it. A frame the reply already shows (a replay after a reconnect) changes nothing.
 */
const applyReplyFrame = (
  view: GptConversationView,
  frame: Record<string, unknown>,
  submitted?: SubmittedAnswer
): GptConversationView => {
  const streaming = view.streaming ?? emptyStreaming();
  if (frame.ask && typeof frame.ask === "object") {
    return applyAskFrame(view, frame.ask as AskFrame);
  }
  const resolved = frame.askResolved as
    | {action: string; toolCallId: string; turnTaskId?: string}
    | undefined;
  if (resolved && typeof resolved === "object") {
    // Only the ask this client answered shows its answer; any other resolution is its own.
    const answer = isSameAsk(submitted, resolved) ? submitted?.answer : undefined;
    return applyAskResolvedFrame({...resolved, submitted: answer, view});
  }
  const part = mediaPart(frame);
  if (part) {
    if (showsMedia(streaming, part)) {
      return view;
    }
    return {
      ...view,
      status: "busy",
      streaming: {...streaming, parts: [...(streaming.parts ?? []), part]},
    };
  }
  if (typeof frame.text === "string") {
    if (frame.replace === undefined) {
      return {
        ...view,
        status: "busy",
        streaming: {...streaming, text: streaming.text + frame.text},
      };
    }
    // A replace frame carries the whole reply, the text of every segment.
    return {
      ...view,
      status: "busy",
      streaming: {...withoutClosedText(streaming), text: frame.text},
    };
  }
  const call = frame.toolCall as GptConversationToolCall | undefined;
  const outcome = frame.toolResult as
    | {result?: unknown; toolCallId: string; toolName?: string}
    | undefined;
  const toolRow: GptConversationMessage | undefined =
    call && typeof call === "object"
      ? {args: call.args, toolCallId: call.toolCallId, toolName: call.toolName, type: "tool-call"}
      : outcome && typeof outcome === "object"
        ? {
            // A resumed approval streams a result for a call the paused turn made; it shows alone.
            result: outcome.result,
            toolCallId: outcome.toolCallId,
            toolName: outcome.toolName ?? "",
            type: "tool-result",
          }
        : undefined;
  if (toolRow) {
    if (isReplayedToolRow(view, toolRow)) {
      return view;
    }
    const closed = closeSegment(streaming);
    return {
      ...view,
      status: "busy",
      streaming: {...closed, rows: [...(closed.rows ?? []), toolRow]},
    };
  }
  if (frame.interrupted === true) {
    return finalizeStreaming(view, "interrupted");
  }
  if (frame.done === true) {
    // A legacy `{done}` comes after the turn's rows are saved: the rows laid out for it stand.
    const pendingAsk = frame.pendingAsk as {toolCallId: string; turnTaskId?: string} | undefined;
    const finished = finalizeStreaming(view, "complete");
    const next = {...finished, savedCount: finished.messages.length};
    if (!pendingAsk) {
      return next;
    }
    const restored = restoreAsk(next, pendingAsk.toolCallId);
    return {
      ...restored,
      pendingAsk: {
        ...(isSameAsk(view.pendingAsk, pendingAsk) ? view.pendingAsk : {}),
        ...pendingAsk,
      },
      savedCount: restored.messages.length,
    };
  }
  return view;
};

/**
 * Whether a chat's synced row holds something the view lacks: more messages than the server has
 * confirmed to the view (`savedCount`), or a pending ask the view does not show. Rows the hook
 * finished itself (an `{error}`, Send now, or resumes that ran out) are not confirmed, so a save
 * of as many rows as the view shows still re-reads them.
 */
const isSavedAhead = (
  saved: GptConversationFollowSaved,
  view: GptConversationView | undefined
): boolean => {
  if (!view) {
    return true;
  }
  if (saved.messageCount > (view.savedCount ?? view.messages.length)) {
    return true;
  }
  return saved.pendingAsk !== undefined && !isSameAsk(view.pendingAsk, saved.pendingAsk);
};

/** What a run knew when a frame arrived, taken then so the view update stays pure. */
interface FrameContext {
  historyId?: string;
  /** The latest `{ask}` of the run: the view after it names that ask by id only. */
  lastAsk?: AskFrame;
  /** True once the run took a server view: the server owns the transcript from then on. */
  sawView: boolean;
  /** The turn the run follows, from its latest `{started}` or `{resumed}` frame. */
  streamId?: string;
  submitted?: SubmittedAnswer;
}

/**
 * The one reducer every frame goes through, whether it arrives live, on a late join, or on a
 * reconnect's replay. A server view replaces the transcript; until the next view, live reply
 * frames build the reply in flight the same way a server with no views builds it.
 *
 * | Frame | No view yet (legacy) | After a view |
 * | --- | --- | --- |
 * | `{view}` | taken (`adoptServerView`) | taken (`adoptServerView`) |
 * | `{resumed}` | saved reply adopted, closed text folded | no change |
 * | text, tool, image, file | `applyReplyFrame` | `applyReplyFrame` |
 * | `{ask}` | committed reply, then the ask | marks the row, fills the pending ask |
 * | `{askResolved}`, `{interrupted}` | `applyReplyFrame` | no change (the next view has it) |
 * | `{error}` | reply committed | reply committed |
 * | `{done}` | reply committed | status idle |
 */
const applyFrame = (
  previous: GptConversationView | undefined,
  frame: Record<string, unknown>,
  context: FrameContext
): GptConversationView | undefined => {
  const historyId = typeof frame.historyId === "string" ? frame.historyId : undefined;
  const prev =
    previous && historyId !== undefined && previous.historyId !== historyId
      ? {...previous, historyId}
      : previous;
  if (frame.view && typeof frame.view === "object") {
    return adoptServerView({
      ask: context.lastAsk,
      previous: prev,
      streamId: context.streamId,
      wire: frame.view as GptConversationView,
    });
  }
  if (frame.resumed === true && !context.sawView && prev) {
    // A legacy resume streams the reply from its start: a saved row of that reply is finished
    // in place, and the images it sends again are not shown twice.
    const streamId = typeof frame.streamId === "string" ? frame.streamId : undefined;
    return adoptSavedReply(withoutLiveImages(prev), streamId);
  }
  if (frame.ask && typeof frame.ask === "object" && context.sawView) {
    return prev ? withAskMarker(prev, frame.ask as AskFrame) : prev;
  }
  if (typeof frame.error === "string") {
    // An error frame ends the reply, but the frames after it still apply until `done`. A legacy
    // turn that fails keeps what the client saw as an `error` reply; text after the error is a
    // model error the turn finished anyway, which `{done}` saves as a complete reply after it.
    return prev ? finalizeStreaming(prev, context.sawView ? "complete" : "error") : prev;
  }
  const base = prev ?? emptyView(context.historyId);
  if (!context.sawView) {
    return applyReplyFrame(base, frame, context.submitted);
  }
  if (frame.done === true) {
    return prev ? {...prev, status: "idle"} : prev;
  }
  const isLive =
    typeof frame.text === "string" ||
    frame.toolCall !== undefined ||
    frame.toolResult !== undefined ||
    frame.image !== undefined ||
    frame.file !== undefined;
  return isLive ? applyReplyFrame(base, frame, context.submitted) : prev;
};

/**
 * Where a run is in following its turn's stream. Every transition:
 *
 * | From | Event | To |
 * | --- | --- | --- |
 * | `sendPending` | the first frame of this send's own response, unless it names another send | `confirmed` |
 * | `sendPending` | `{started}` or `{resumed}` naming another send | `sendPending`, sent again |
 * | `sendPending`, `confirmed` | `{error}` | `errorSeen` |
 * | `confirmed`, `errorSeen` | `{done}` | `done` |
 * | `sendPending`, `confirmed`, `errorSeen` | close or transport error before `{done}` | `dropped` |
 * | `dropped` | the next response opens (a resend or a resume) | the phase it dropped from |
 * | any but `done` | the run gives up or is let go | `dropped` |
 * | `done` | any frame, close or transport error | `done` |
 *
 * An HTTP 200 alone confirms nothing: only a frame of the send's own response does, never a
 * resume of the chat's stream, which can show another send's turn (another tab may open even a
 * chat this client just minted and start one there). `dropped` resumes `sendPending` by sending
 * the same request id again, on every chat, and resumes `confirmed` and `errorSeen` from the last
 * event id, by the turn's `streamId`: after an error the restored ask and final view are still
 * coming. A run with no `streamId` resumes nothing: a confirmed send goes out again, and a legacy
 * `errorSeen` ends there (its turn failed before its first part). A run that gives up or is let go stays `dropped`. `reconnect()` has no
 * send to confirm, so it starts `confirmed`.
 */
type TurnPhase = "sendPending" | "confirmed" | "errorSeen" | "done" | "dropped";

type TurnEvent = "confirm" | "error" | "done" | "drop" | "reopen";

/**
 * Takes a `send-superseded` answer: the send is delivered, and the request that took its claim
 * over answers it under the send's request id, which the legacy engine uses as the turn's
 * `streamId`, so a drop resumes that turn and never the chat's latest one.
 */
const followSupersededSend = (state: StreamState): void => {
  state.streamId = state.expectedRequestId;
  if (state.phase === "dropped") {
    state.phase = "confirmed";
    state.droppedFrom = "confirmed";
    return;
  }
  advance(state, "confirm");
};

/** Applies one event to the run's phase; an event a phase does not take leaves it as it is. */
const advance = (state: StreamState, event: TurnEvent): TurnPhase => {
  const {phase} = state;
  if (phase === "done") {
    return phase;
  }
  try {
    return advanceFrom(state, phase, event);
  } finally {
    // The server answered the send (a frame, its saved reply, or an `{error}`): its chat is free.
    if (phase === "sendPending" && state.phase !== "sendPending" && state.phase !== "dropped") {
      state.onAnswered?.();
    }
  }
};

const advanceFrom = (
  state: StreamState,
  phase: Exclude<TurnPhase, "done">,
  event: TurnEvent
): TurnPhase => {
  if (event === "drop") {
    if (phase !== "dropped") {
      state.droppedFrom = phase;
      state.phase = "dropped";
    }
  } else if (event === "reopen") {
    if (phase === "dropped") {
      state.phase = state.droppedFrom ?? "sendPending";
    }
  } else if (event === "confirm") {
    if (phase === "sendPending") {
      state.phase = "confirmed";
    }
  } else if (event === "error") {
    if (phase === "sendPending" || phase === "confirmed") {
      state.phase = "errorSeen";
      state.hasFailed = true;
    }
  } else if (phase === "confirmed" || phase === "errorSeen") {
    state.phase = "done";
  }
  return state.phase;
};

/** What one run has read so far, across the responses it resumes. */
interface StreamState {
  /**
   * True when the latest response sent no frame that answers the send within the send's timeout,
   * and was stopped so the send goes out again.
   */
  acceptTimedOut?: boolean;
  /** Runs once the server first answers the send: it leaves `sendPending` for good. */
  onAnswered?: () => void;
  /** The phase a `dropped` run resumes. */
  droppedFrom?: Exclude<TurnPhase, "done" | "dropped">;
  /** True once the run reached `errorSeen`; it stays set after `done`. */
  hasFailed?: boolean;
  /**
   * The send's refusal before the server accepted it: an `{error}` marked `refused: true`, or an
   * unmarked, unnumbered `{error}` that answered the send's own response before any frame
   * confirmed it (the legacy engine, which marks none). A `{done}` after an unmarked one on the
   * same response shows a turn that ran and failed instead (the legacy engine saves such a
   * prompt), and clears it; a marked refusal stands.
   */
  refusedWith?: Error;
  /** True when `refusedWith` came from an `{error}` marked `refused: true`. */
  isMarkedRefusal?: boolean;
  /**
   * True once an `{error}` of the run said `refused` either way. Only the durable engine marks
   * it, and that engine joins a repeat of an accepted request to the turn that request started.
   */
  isDurableAnswer?: boolean;
  /** True while the response being read is this send's own, not a resume of the history. */
  isOwnResponse: boolean;
  phase: TurnPhase;
  /** The request id a `{started}` frame must echo for this run's send to count as delivered. */
  expectedRequestId?: string;
  /**
   * True once the latest response's `{started}` frame named another send: the response is not
   * this send's, so nothing more of it is shown and the send goes out again.
   */
  isForeignResponse?: boolean;
  /** The latest event position the run applied, from its frames' ids (`seq` or `seq.k`). */
  cursor?: [number, number];
  lastAsk?: AskFrame;
  lastEventId?: string;
  /** True when the latest response added something the run had not shown yet. */
  progressed: boolean;
  sawView: boolean;
  /** Ids of tool calls, results and media the run has shown, so a replay is not progress. */
  seenItems: Set<string>;
  /** Set by a legacy resume opener: the next text frame holds the whole reply so far. */
  replaceNextText?: boolean;
  /** True once the latest response sent any reply text. */
  responseHadText: boolean;
  /** The reply the run follows, from the server's `{started}` or `{resumed}` frame. */
  streamId?: string;
  textLength: number;
}

/**
 * Whether the run's send waits on the `{done}` that would show its unmarked, unnumbered `{error}`
 * was a turn that ran and failed rather than a refusal (`classifyEarlyError`).
 */
const isAwaitingDone = (state: StreamState): boolean =>
  state.refusedWith !== undefined && state.isMarkedRefusal !== true && state.phase === "errorSeen";

/**
 * Whether the run's send stands refused: a refusal no `{done}` cleared. A `{done}` clears only an
 * unmarked one; a refusal marked `refused: true` stands even when a `{done}` follows it.
 */
const isRefusalStanding = (state: StreamState): state is StreamState & {refusedWith: Error} =>
  state.refusedWith !== undefined && (state.phase !== "done" || state.isMarkedRefusal === true);

/** What an early `{error}` says about a send (`classifyEarlyError`). */
type EarlyErrorVerdict = "refused" | "accepted" | "refusedUnlessDone";

/**
 * What an `{error}` answering a send's own response before any frame confirmed it says about the
 * send: the one classifier every reader of a send's response uses, on screen, let go and
 * delivered off screen (D82).
 *
 * - `refused`: the server refused the send before accepting it (`refused: true`).
 * - `accepted`: the server accepted the send and its turn then failed (`refused: false`, or an
 *   unmarked error with an event id, a recorded turn event).
 * - `refusedUnlessDone`: an unmarked error with no event id (the legacy engine). A `{done}` on the
 *   same response shows a turn that ran and failed (the legacy engine saves it); the server
 *   ending the body without one is a refusal; a connection that fails first decides nothing.
 */
const classifyEarlyError = (frame: Record<string, unknown>, event: SseEvent): EarlyErrorVerdict => {
  if (typeof frame.refused === "boolean") {
    return frame.refused ? "refused" : "accepted";
  }
  return event.id === undefined ? "refusedUnlessDone" : "accepted";
};

/**
 * Whether a tool, media, or ask frame adds an item this run has not shown. Each key is counted per
 * response, so the k-th frame of a key in a response is the item that k-th frame stood for in an
 * earlier response: a replay of it is not new, and a later step that reuses a call id is.
 */
const isNewReplyItem = (
  frame: Record<string, unknown>,
  state: StreamState,
  responseCounts: Map<string, number>
): boolean => {
  const call = frame.toolCall as {toolCallId?: string} | undefined;
  const outcome = frame.toolResult as {toolCallId?: string} | undefined;
  const media = (frame.image ?? frame.file) as {id?: string; url?: string} | undefined;
  const ask = frame.ask as {toolCallId?: string; turnTaskId?: string} | undefined;
  const resolved = frame.askResolved as {toolCallId?: string} | undefined;
  const key = call
    ? `call:${call.toolCallId}`
    : outcome
      ? `result:${outcome.toolCallId}`
      : media
        ? `media:${media.id ?? media.url}`
        : ask
          ? `ask:${ask.toolCallId}:${ask.turnTaskId ?? ""}`
          : resolved
            ? `resolved:${resolved.toolCallId}`
            : undefined;
  if (key === undefined) {
    return true;
  }
  const occurrence = (responseCounts.get(key) ?? 0) + 1;
  responseCounts.set(key, occurrence);
  const item = `${key}#${occurrence}`;
  if (state.seenItems.has(item)) {
    return false;
  }
  state.seenItems.add(item);
  return true;
};

/** A `Last-Event-ID` as `[seq, index]` (`seq`, or `seq.k` for an event's frame k), if it is one. */
const eventPosition = (id: string | undefined): [number, number] | undefined => {
  const match = id === undefined ? null : /^(\d+)(?:\.(\d+))?$/.exec(id);
  if (!match) {
    return undefined;
  }
  return [Number(match[1]), match[2] === undefined ? 0 : Number(match[2])];
};

const compareEventPositions = (a: [number, number], b: [number, number]): number =>
  a[0] === b[0] ? a[1] - b[1] : a[0] - b[0];

/**
 * A response that sent its headers but not the frame that names its send (`{started}`,
 * `{queued}` or a legacy `{resumed}`) within the send's timeout. The try is stopped and the send
 * goes out again under its request id, or fails with this error after the last try.
 */
class AcceptTimeoutError extends GptConversationError {
  constructor() {
    super({message: "The server did not start the message in time"});
    this.name = "AcceptTimeoutError";
  }
}

/**
 * Reads a `/gpt/prompt` response up to its `{started}` frame, then stops. Returns whether that
 * frame echoes `requestId`, the proof the server accepted this send. A `{queued}` frame echoing it
 * (the prompt waits behind the running turn) and a legacy `{resumed}` frame whose stream id is
 * `requestId` prove it too. Rejects with the message of an `{error}` frame that comes first, and
 * with `AcceptTimeoutError` when no such frame arrives within `timeoutMs`. A legacy unmarked error
 * followed by a cut or stall instead of `{done}` counts as delivered (`true`): that engine would
 * run a repeat of the failed turn again.
 */
const isStartedFor = async (
  response: Response,
  requestId: string,
  signal: AbortSignal,
  timeoutMs: number
): Promise<boolean> => {
  if (!response.body) {
    return false;
  }
  const controller = new AbortController();
  // A change of signed-in user stops the read too.
  const stop = (): void => controller.abort();
  signal.addEventListener("abort", stop, {once: true});
  let isMatch = false;
  let isDecided = false;
  let isExpired = false;
  // A body that stalls before the frame naming its send must not hold the chat's later sends.
  const timer = setTimeout(() => {
    isExpired = true;
    controller.abort();
  }, timeoutMs);
  let failure: string | undefined;
  // An error that refuses the send unless a `{done}` follows it (`classifyEarlyError`).
  let refusedUnlessDone: string | undefined;
  const reading = readSseEvents({
    body: response.body,
    onEvent: (event) => {
      // The rest of a chunk still arrives after the abort; the first answer stands.
      if (isDecided) {
        return;
      }
      let parsed: Record<string, unknown> | undefined;
      try {
        parsed = JSON.parse(event.data) as Record<string, unknown>;
      } catch {
        return;
      }
      if (refusedUnlessDone !== undefined) {
        // The failed turn ended: the server accepted the send.
        if (parsed?.done === true) {
          isDecided = true;
          isMatch = true;
          controller.abort();
        }
        return;
      }
      if (typeof parsed?.error === "string") {
        const verdict = classifyEarlyError(parsed, event);
        if (verdict === "refusedUnlessDone") {
          refusedUnlessDone = parsed.error;
          return;
        }
        isDecided = true;
        if (verdict === "accepted") {
          isMatch = true;
        } else {
          failure = parsed.error;
        }
        controller.abort();
        return;
      }
      // A legacy server answers a repeat of a delivered send with its saved reply, opened by a
      // `{resumed}` frame whose stream id is the send's request id.
      const isLegacyRepeat = parsed?.resumed === true && typeof parsed.streamId === "string";
      // A durable server acknowledges a prompt it queued behind the running turn with
      // `{queued}`: the prompt is accepted, as `{started}` would show.
      if (parsed?.started !== true && parsed?.queued !== true && !isLegacyRepeat) {
        return;
      }
      isDecided = true;
      isMatch = isLegacyRepeat ? parsed.streamId === requestId : parsed.requestId === requestId;
      controller.abort();
    },
    signal: controller.signal,
  });
  let isCut = false;
  try {
    await reading;
  } catch (readError) {
    // A read that fails after the first answer changes nothing; before it, the caller retries.
    if (!isDecided && refusedUnlessDone === undefined) {
      throw readError;
    }
    isCut = true;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  }
  if (signal.aborted && !isDecided) {
    throw new NoRetryError({message: "The message was stopped before the server started it"});
  }
  if (!isDecided && refusedUnlessDone !== undefined) {
    if (isExpired || isCut) {
      // Cut or stalled between the legacy engine's error and the `{done}` that would show its
      // failed turn: the answer is unknown, and that engine runs a repeat of a turn that failed
      // before its first part again, so the send counts as delivered and is not posted again.
      return true;
    }
    // The server ended the body after the error, with no `{done}`: it refused the send.
    failure = refusedUnlessDone;
  }
  if (isExpired && !isDecided) {
    throw new AcceptTimeoutError();
  }
  if (failure !== undefined) {
    throw new GptConversationError({message: failure});
  }
  return isMatch;
};

const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, {once: true});
  });

/** A request a send makes; each call sends the same body under the same request id. */
type SendRequest = (signal: AbortSignal, onIssued: () => void) => Promise<Response>;

/**
 * A send's request with the time one try may take, both to its response headers and from them to
 * the frame that names the send. A body with inline attachments adds its upload time to it.
 */
type TimedSendRequest = SendRequest & {timeoutMs: number};

/** The error of a try that got no response in time; the send goes out again, or fails with it. */
const sendTimedOutError = (): GptConversationError =>
  new GptConversationError({message: "The server did not answer the message in time"});

/**
 * Bounds each try of `request`: one with no response within `timeoutMs` is aborted and rejects
 * with `sendTimedOutError`, so a stalled connection never holds its chat's later sends. Once the
 * try settles, `signal` no longer reaches it: whoever reads the response stops its body, so its
 * stream may run as long as the reply does and leaves no listener on `signal` behind.
 */
const withTimeout =
  (request: SendRequest, timeoutMs: number): SendRequest =>
  (signal, onIssued) => {
    const controller = new AbortController();
    const forward = (): void => controller.abort();
    if (signal.aborted) {
      controller.abort();
    } else {
      signal.addEventListener("abort", forward, {once: true});
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let isExpired = false;
    const sending = request(controller.signal, onIssued);
    const expiry = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        isExpired = true;
        controller.abort();
        signal.removeEventListener("abort", forward);
        reject(sendTimedOutError());
      }, timeoutMs);
    });
    // A response that arrives after the try gave up is never read.
    void sending.then((late) => {
      if (isExpired) {
        void late.body?.cancel().catch(noop);
      }
    }, noop);
    return Promise.race([sending, expiry]).finally(() => {
      clearTimeout(timer);
      signal.removeEventListener("abort", forward);
    });
  };

/**
 * Delivers a send without showing its reply: retries it under its request id until the server's
 * `{started}` frame names it (or a legacy `{resumed}` frame does). A try lost before any
 * response, a 5xx, or a body that fails before its first frame goes out again, up to
 * `MAX_RECONNECTS` tries; a refusal or an `{error}` frame is final. `first` is a response a try
 * already got.
 */
const deliverSend = async ({
  first,
  request,
  requestId,
  signal,
}: {
  first?: Response;
  request: TimedSendRequest;
  requestId: string;
  signal: AbortSignal;
}): Promise<void> => {
  let pending = first;
  for (let attempt = 0; ; attempt += 1) {
    let response: Response;
    if (pending) {
      response = pending;
      pending = undefined;
    } else {
      try {
        response = await request(signal, noop);
      } catch (sendError) {
        // Cut before any response: send it again; the request id keeps it to one prompt.
        if (attempt + 1 >= MAX_RECONNECTS || sendError instanceof NoRetryError) {
          throw sendError;
        }
        await sleep(backoffMs(attempt), signal);
        continue;
      }
    }
    if (!response.ok) {
      if (response.status >= 500 && attempt + 1 < MAX_RECONNECTS) {
        // A server error is a drop too: send it again under the same request id.
        void response.body?.cancel().catch(noop);
        await sleep(backoffMs(attempt), signal);
        continue;
      }
      const failure = await failureOf(response, request.timeoutMs);
      if (isSupersededAnswer(failure)) {
        // Another request answers the send under its request id: it was delivered.
        return;
      }
      throw new GptConversationError(failure);
    }
    // The server owns the turn once its `{started}` frame names this send. Any other answer is
    // not this send's: send it again.
    let isStarted: boolean;
    try {
      isStarted = await isStartedFor(response, requestId, signal, request.timeoutMs);
    } catch (readError) {
      if (readError instanceof GptConversationError && isSupersededAnswer(readError)) {
        return;
      }
      // An `{error}` frame is the server's answer. A body that fails or stalls before its first
      // frame is a drop like a lost request: send it again under the same request id.
      const isRefusal =
        readError instanceof GptConversationError && !(readError instanceof AcceptTimeoutError);
      if (isRefusal || signal.aborted || attempt + 1 >= MAX_RECONNECTS) {
        throw readError;
      }
      console.debug("Chat response failed before its first frame; retrying");
      await sleep(backoffMs(attempt), signal);
      continue;
    }
    if (isStarted) {
      return;
    }
    if (attempt + 1 >= MAX_RECONNECTS) {
      throw new GptConversationError({message: "The server did not start the message"});
    }
    await sleep(backoffMs(attempt), signal);
  }
};

/**
 * One durable GPT chat over `/gpt/prompt` and `/gpt/histories/:id/stream`.
 * Opts into `{view}` frames; with a server that sends none (legacy engine) the
 * view is built from `text`, tool, and `done` frames. A dropped stream resumes
 * with `Last-Event-ID` (backoff 1, 2, 4 s; at most 5 tries).
 */
export const useGptConversation = (
  options: UseGptConversationOptions = {}
): UseGptConversationResult => {
  const {authProvider, historyId} = options;
  const baseUrl = options.baseUrl ?? defaultBaseUrl;
  const sendTimeoutMs = options.sendTimeoutMs ?? SEND_TIMEOUT_MS;
  const [view, setView] = useState<GptConversationView | undefined>(undefined);
  const viewRef = useRef(view);
  viewRef.current = view;
  const [isStreaming, setIsStreaming] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);
  const historyIdRef = useRef<string | undefined>(historyId);
  const authProviderRef = useRef(authProvider);
  authProviderRef.current = authProvider;
  // The chat the screen names now, so a change of signed-in user follows it rather than a chat
  // this hook minted or followed for the previous user.
  const historyIdPropRef = useRef<string | undefined>(historyId);
  historyIdPropRef.current = historyId;
  // The run following the chat on screen, until another run or a chat switch lets it go.
  const activeRunRef = useRef<ActiveRun | undefined>(undefined);
  const runRef = useRef(0);
  // Changes whenever the open chat or the signed-in account does, so work started for one chat
  // (an abort) never writes to the next one.
  const chatEpochRef = useRef(0);
  // Changes only when the account the hook holds state for does (another account, signed out, or
  // no auth provider). Every send is stamped with it synchronously, and a send, its run's writes
  // to the view and its requests stop once it moved: one value that every account check reads.
  const accountEpochRef = useRef(0);
  // False once the screen unmounted: a send still being delivered then reports nothing to it.
  const isMountedRef = useRef(true);
  // Aborted when the screen unmounts: every read of a response this hook made stops then.
  const unmountedRef = useRef(new AbortController());
  // Read when a send starts, so a changed key or model applies to the next send.
  const extraRef = useRef({body: options.body, headers: options.headers});
  extraRef.current = {body: options.body, headers: options.headers};
  // The answer this client sent, so that ask's `{askResolved}` can show what the user chose.
  const submittedRef = useRef<SubmittedAnswer | undefined>(undefined);
  // Sends still going out or retrying, each bound to the user who sent it.
  const boundSendsRef = useRef<Set<BoundSend>>(new Set());
  // Per chat, the sends to it the server has not yet confirmed (from the screen, let go, or
  // detached), so the next send to that chat is posted after them and the server receives them in
  // order. This queue alone orders a chat's sends.
  const chatIssuedRef = useRef<Map<string, Promise<void>>>(new Map());

  /**
   * Queues a send to `historyId` behind the one before it. `held` settles once the server
   * confirmed the send or it failed for good; returns what the send waits on before it posts.
   */
  const queueOnChat = useCallback(
    (historyId: string | undefined, held: Promise<void>): Promise<void> | undefined => {
      if (!historyId) {
        return undefined;
      }
      const queue = chatIssuedRef.current;
      const previous = queue.get(historyId);
      // The next send waits for this one and, through it, for every send before it.
      const tail = previous ? Promise.all([previous, held]).then(noop) : held;
      queue.set(historyId, tail);
      void tail.then(() => {
        if (queue.get(historyId) === tail) {
          queue.delete(historyId);
        }
      });
      return previous;
    },
    []
  );

  /**
   * Drops everything the hook holds for the account that signed out: its transcript, its stream
   * (late frames of it are ignored, as the run is no longer current), its saved-chat loads and its
   * chat's send queue. The hook then follows the chat the screen names now.
   */
  const clearForIdentityChange = useCallback((): void => {
    // Every send still going out was made for the previous account.
    for (const bound of boundSendsRef.current) {
      bound.abort();
    }
    boundSendsRef.current.clear();
    const previous = activeRunRef.current;
    activeRunRef.current = undefined;
    previous?.release();
    runRef.current += 1;
    chatEpochRef.current += 1;
    accountEpochRef.current += 1;
    chatIssuedRef.current.clear();
    historyIdRef.current = historyIdPropRef.current;
    submittedRef.current = undefined;
    setView(undefined);
    setError(undefined);
    setIsStreaming(false);
  }, []);

  // The auth provider whose account the held state was last checked against. Until a new
  // provider's account is known, the hook shows none of what it holds, so another account's chat
  // never renders under it, not even for the moment the check takes.
  const [checkedProvider, setCheckedProvider] = useState<AuthProvider | undefined>(authProvider);
  // The account lookups the observer started, and the latest one that answered: an older lookup
  // that answers after a later one adopts nothing. A send waits until the lookup current when it
  // was made answered (`awaitObservation`).
  const observationRef = useRef(0);
  const settledObservationRef = useRef(0);
  // The lookup the account the hook knows now came from, with the auth changes seen when it
  // started; undefined while no account is known. Every adoption sets it, a failed first lookup
  // of a new provider included, so it never outlives the account it vouches for.
  const adoptedRef = useRef<{changes: number; observation: number} | undefined>(undefined);
  const observationWaitersRef = useRef<Set<() => void>>(new Set());
  // Auth changes the observer has seen (`onAuthChange` calls and new providers): a lookup a send
  // asks for itself is not one.
  const authChangesRef = useRef(0);
  // Starts a lookup that is not an auth change, for a send made while no account is known.
  // Undefined while the observer is not mounted.
  const requestLookupRef = useRef<(() => {lookup: AccountLookup; observation: number}) | undefined>(
    undefined
  );
  // True once the observer ran for a provider: a later run is a change of provider.
  const hasObservedRef = useRef(false);

  // The user whose state the hook holds; undefined until first known. It outlives one auth
  // provider: a screen that passes another provider is checked against the account before it.
  const knownUserIdRef = useRef<string | null | undefined>(undefined);

  /**
   * The one place the hook learns which account is signed in: when the account it held state for
   * changed, drops that state, stops that account's sends and moves the account epoch. Called only
   * by the auth observer, with its newest lookup.
   */
  const adoptAccount = useCallback(
    (userId: string | null | undefined): void => {
      const previousUserId = knownUserIdRef.current;
      knownUserIdRef.current = userId;
      if (previousUserId !== undefined && previousUserId !== userId) {
        clearForIdentityChange();
      }
    },
    [clearForIdentityChange]
  );

  // The hook's state belongs to the signed-in user: when that user changes, through an auth
  // change, a new auth provider or the provider's removal, the previous user's transcript, stream
  // and send queue are dropped, and their sends, including one waiting to retry, are stopped.
  useEffect(() => {
    let isActive = true;
    // With no auth provider there is no account: the identity is null, and a previous account's
    // state is dropped the same way as on a sign-out. A lookup that answers after a later one was
    // adopted says nothing about who is signed in now, so it adopts nothing.
    // True once a lookup of this provider answered.
    let isProviderChecked = false;
    const observe = (isChange: boolean): {lookup: AccountLookup; observation: number} => {
      if (isChange) {
        authChangesRef.current += 1;
      }
      const changes = authChangesRef.current;
      observationRef.current += 1;
      const observation = observationRef.current;
      const lookup = lookUpAccount(authProvider);
      void lookup.then((answer) => {
        if (!isActive || observation <= settledObservationRef.current) {
          return;
        }
        settledObservationRef.current = observation;
        if (answer !== undefined) {
          isProviderChecked = true;
          adoptedRef.current = {changes, observation};
          adoptAccount(answer.id);
          setCheckedProvider(() => authProvider);
        } else if (!isProviderChecked) {
          // This provider's first lookup failed: whose account it signs in as is not known, so
          // a previous provider's account's state is dropped, and no account is adopted. A send
          // then asks for a lookup of its own. A lookup that fails once this provider's account
          // is known says nothing about who is signed in: the account stays, and a request still
          // asks the provider before it goes out.
          isProviderChecked = true;
          adoptedRef.current = undefined;
          adoptAccount(undefined);
          setCheckedProvider(() => authProvider);
        }
        for (const wake of [...observationWaitersRef.current]) {
          wake();
        }
      });
      return {lookup, observation};
    };
    observe(hasObservedRef.current);
    hasObservedRef.current = true;
    requestLookupRef.current = () => observe(false);
    const unsubscribe = authProvider?.onAuthChange(() => {
      observe(true);
    });
    return () => {
      isActive = false;
      requestLookupRef.current = undefined;
      unsubscribe?.();
    };
  }, [adoptAccount, authProvider]);

  /**
   * Waits, at most `sendTimeoutMs`, until the account lookup current when a send was made (or a
   * later one) answered, so the account the send goes out under is known. A lookup that never
   * answers refuses the send.
   */
  const awaitObservation = useCallback(
    async (observation: number): Promise<void> => {
      if (settledObservationRef.current >= observation) {
        return;
      }
      const waiters = observationWaitersRef.current;
      await new Promise<void>((resolve, reject) => {
        const finish = (): void => {
          clearTimeout(timer);
          waiters.delete(wake);
        };
        const wake = (): void => {
          if (settledObservationRef.current >= observation) {
            finish();
            resolve();
          }
        };
        const timer = setTimeout(() => {
          finish();
          reject(new NoRetryError({message: "Could not confirm the signed-in account"}));
        }, sendTimeoutMs);
        waiters.add(wake);
      });
    },
    [sendTimeoutMs]
  );

  /** Fixes the settings a send goes out with, for it and every retry of it. */
  const freezeSubmission = useCallback((): Submission => {
    // With no account known (none adopted yet, or the provider's first lookup failed), the send's
    // account is what a lookup started now names: a later lookup may already read another
    // account's session. The observer's first lookup starts after the first render, so a send
    // made before it waits for that one and asks the provider itself.
    let observation = Math.max(observationRef.current, 1);
    let ownLookup: AccountLookup | undefined;
    if (knownUserIdRef.current === undefined) {
      const requested = requestLookupRef.current?.();
      observation = requested?.observation ?? observation;
      ownLookup = requested?.lookup ?? lookUpAccount(authProviderRef.current);
    }
    return {
      accountEpoch: accountEpochRef.current,
      authChanges: authChangesRef.current,
      body: extraRef.current.body ? {...extraRef.current.body} : undefined,
      headers: extraRef.current.headers ? {...extraRef.current.headers} : undefined,
      observation,
      ...(ownLookup ? {ownLookup} : {}),
      requestId: generateObjectId(),
    };
  }, []);

  /**
   * Refuses a send whose account is not the one the hook holds, or not known to be the one it was
   * made under. Waits, bounded by `sendTimeoutMs`, for the lookup current when the send was made
   * (with no account known then, the lookup the send started).
   */
  const checkSendAccount = useCallback(
    async (submission: Submission): Promise<void> => {
      await awaitObservation(submission.observation);
      if (submission.accountEpoch !== accountEpochRef.current) {
        throw sessionChangedError();
      }
      const knownUserId = knownUserIdRef.current;
      if (knownUserId === undefined) {
        // No lookup named an account since the send was made: a later one could name another
        // account's session, so none can vouch for this send.
        throw new NoRetryError({message: "Could not confirm the signed-in account"});
      }
      // Made while the account was known: a change of account since moved the epoch.
      if (!submission.ownLookup) {
        return;
      }
      // Made while no account was known. The account known now came from a lookup started with
      // or after the send's own, with no auth change between: it is the send's account.
      // Otherwise the send's own lookup must have named it.
      const adopted = adoptedRef.current;
      if (
        adopted !== undefined &&
        adopted.observation >= submission.observation &&
        adopted.changes === submission.authChanges
      ) {
        return;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const answer = await Promise.race([
        submission.ownLookup,
        new Promise<typeof LOOKUP_TIMED_OUT>((resolve) => {
          timer = setTimeout(() => resolve(LOOKUP_TIMED_OUT), sendTimeoutMs);
        }),
      ]).finally(() => clearTimeout(timer));
      if (answer === LOOKUP_TIMED_OUT) {
        // A slow session read says nothing about the account: another try may confirm it.
        throw new GptConversationError({message: "Could not confirm the signed-in account"});
      }
      if (answer === undefined) {
        // The send's own session read failed: it named no account, and every retry reads the
        // same answer.
        throw new NoRetryError({message: "Could not confirm the signed-in account"});
      }
      if (answer.id !== knownUserId) {
        throw sessionChangedError();
      }
    },
    [awaitObservation, sendTimeoutMs]
  );

  const buildHeaders = useCallback(
    async (
      extra: Record<string, string> = {},
      submission?: Submission
    ): Promise<Record<string, string>> => {
      const headers: Record<string, string> = {
        [VIEW_HEADER]: "1",
        ...(submission ? submission.headers : extraRef.current.headers),
        ...extra,
      };
      if (submission) {
        await checkSendAccount(submission);
      }
      // The provider the screen passes now, even to a request made before it swapped providers:
      // asked again until the same provider answered.
      let provider: AuthProvider | undefined;
      let token: string | null | undefined;
      do {
        provider = authProviderRef.current;
        if (submission && provider) {
          // The token and its user from one read: a send goes out only with a token of the
          // account the hook holds state for, even when the provider has not reported a change.
          const snapshot = await readAuthSnapshot(provider);
          const knownUserId = knownUserIdRef.current;
          if (snapshot === undefined || knownUserId === undefined) {
            // Another try may confirm it.
            throw new GptConversationError({message: "Could not confirm the signed-in account"});
          }
          if (snapshot.userId !== knownUserId) {
            throw sessionChangedError();
          }
          token = snapshot.token;
        } else {
          token = await provider?.getToken();
        }
      } while (provider !== authProviderRef.current);
      if (submission && submission.accountEpoch !== accountEpochRef.current) {
        throw sessionChangedError();
      }
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }
      return headers;
    },
    [checkSendAccount]
  );

  /**
   * Lets the run before this one go, the one place a chat switch, Send now, a second send, an
   * answer, `reconnect()` and unmount let a run go. The run never touches the view again, but a
   * send of it the server has not confirmed is still delivered under its request id (or fails),
   * and keeps holding its chat's later sends until then.
   */
  const releasePrevious = useCallback((): void => {
    const previous = activeRunRef.current;
    activeRunRef.current = undefined;
    previous?.release();
  }, []);

  // Close every response this screen reads and stop reconnecting when it unmounts; a send not yet
  // confirmed is still delivered, off screen.
  useEffect(() => {
    isMountedRef.current = true;
    const unmounted = new AbortController();
    unmountedRef.current = unmounted;
    return () => {
      isMountedRef.current = false;
      unmounted.abort();
      releasePrevious();
    };
  }, [releasePrevious]);

  /**
   * Reads one response to its end; the run's phase says whether `done` arrived. While the run's send is not
   * yet answered, a response that sends no frame answering it within `acceptTimeoutMs` is stopped
   * (`state.acceptTimedOut`), so a body that stalls after its headers never holds the chat.
   */
  const consume = useCallback(
    async (
      response: Response,
      signal: AbortSignal,
      state: StreamState,
      isCurrent: () => boolean,
      acceptTimeoutMs: number
    ): Promise<void> => {
      // A `{done}` frame ends this response, whatever phase it leaves the run in.
      let isDone = false;
      state.acceptTimedOut = false;
      if (!response.body || signal.aborted) {
        return;
      }
      // Stops reading this response alone, when it turns out to answer another send.
      const responseController = new AbortController();
      const stopResponse = (): void => responseController.abort();
      // True once this response sent any frame.
      let hasFrame = false;
      // One deadline per response: a send not yet answered needs the frame that answers it, and
      // any other read needs its first frame. A body that stalls after its headers is a drop.
      const isAwaitingFirstFrame = (): boolean => state.phase === "sendPending" || !hasFrame;
      const acceptTimer = setTimeout(() => {
        if (isAwaitingFirstFrame()) {
          state.acceptTimedOut = true;
          stopResponse();
        }
      }, acceptTimeoutMs);
      // A send's own response still tells whether the server has the send after the run is let
      // go, so it is read until the frame that answers the send (and, after an error that refuses
      // it unless a `{done}` follows, until that `{done}` or the body's end); any other response
      // stops at once.
      const isConfirming = (): boolean =>
        state.isOwnResponse && (state.phase === "sendPending" || isAwaitingDone(state));
      // A let-go read waiting for the `{done}` that decides an error gets the same deadline as
      // the frame that answers a send: a body that stalls before it leaves the answer unknown.
      let doneTimer: ReturnType<typeof setTimeout> | undefined;
      const armDoneDeadline = (): void => {
        if (doneTimer === undefined && isAwaitingDone(state)) {
          doneTimer = setTimeout(() => {
            state.acceptTimedOut = true;
            stopResponse();
          }, acceptTimeoutMs);
        }
      };
      const onAbort = (): void => {
        if (!isConfirming()) {
          stopResponse();
          return;
        }
        armDoneDeadline();
      };
      signal.addEventListener("abort", onAbort, {once: true});
      // The screen is gone: no read goes on for it, on screen or let go. A read still waiting for
      // its send's answer ends as a stalled one does, so a send not yet confirmed is delivered
      // again under its request id, off screen.
      const unmounted = unmountedRef.current.signal;
      const onUnmount = (): void => {
        if (isConfirming()) {
          state.acceptTimedOut = true;
        }
        stopResponse();
      };
      // A read never starts after unmount: the run's signal is aborted by then.
      unmounted.addEventListener("abort", onUnmount, {once: true});
      // How many frames of each tool, media and ask key this response sent, so a later step that
      // reuses a call id is a new item and only a replay of one this run showed is not.
      const responseCounts = new Map<string, number>();
      try {
        const applyEvent = (event: SseEvent): void => {
          if (state.isForeignResponse) {
            return;
          }
          // A run the screen let go (another chat, Send now) must not touch its chat or view: it
          // reads its send's own response only until that response answered the send.
          const isLetGo = !isCurrent();
          if (isLetGo && !isConfirming()) {
            stopResponse();
            return;
          }
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(event.data) as Record<string, unknown>;
          } catch {
            return;
          }
          if (!parsed || typeof parsed !== "object") {
            return;
          }
          let frame = parsed;
          // A numbered frame at or before the run's cursor is a replay: the run already applied
          // it, so it changes nothing, moves no cursor and is no progress. `{done}` still ends the
          // response (a server resends it under the client's own cursor when the client had the
          // whole turn), and the frames that name a send still answer it.
          const position = eventPosition(event.id);
          const isAhead =
            position !== undefined &&
            (state.cursor === undefined || compareEventPositions(position, state.cursor) > 0);
          const isControl =
            frame.done === true ||
            frame.started === true ||
            frame.queued === true ||
            frame.resumed === true;
          if (position !== undefined && !isAhead && !isControl) {
            return;
          }
          // A new event: a numbered frame past the cursor, or an id the server numbers otherwise.
          const isNewEventId =
            isAhead ||
            (position === undefined && event.id !== undefined && event.id !== state.lastEventId);
          if (isAhead) {
            state.cursor = position;
            state.lastEventId = event.id;
          } else if (position === undefined && event.id !== undefined) {
            state.lastEventId = event.id;
          }
          // A legacy server answers a repeat of a delivered send with `{resumed}` naming the
          // send's request id; one naming another stream is not this send's answer.
          const isForeignResume =
            frame.resumed === true &&
            typeof frame.streamId === "string" &&
            state.isOwnResponse &&
            state.phase === "sendPending" &&
            frame.streamId !== state.expectedRequestId;
          if (
            state.expectedRequestId !== undefined &&
            (((frame.started === true || frame.queued === true) &&
              frame.requestId !== state.expectedRequestId) ||
              isForeignResume)
          ) {
            state.isForeignResponse = true;
            stopResponse();
            return;
          }
          if (
            state.isOwnResponse &&
            state.expectedRequestId !== undefined &&
            isSupersededAnswer({message: frame.error as string | undefined})
          ) {
            // Another request took this send's claim over and answers it: the send was delivered,
            // and its turn is the one under its request id, never the chat's latest (D86).
            followSupersededSend(state);
            stopResponse();
            return;
          }
          // An `{error}` on the send's own response before any frame confirmed it may be the
          // server refusing the send before accepting it (`classifyEarlyError`).
          const verdict =
            typeof frame.error === "string" && state.isOwnResponse && state.phase === "sendPending"
              ? classifyEarlyError(frame, event)
              : undefined;
          const isRefusal = verdict === "refused" || verdict === "refusedUnlessDone";
          // Any other frame on this send's own response shows the server has the send.
          if (state.isOwnResponse && !isRefusal) {
            advance(state, "confirm");
          }
          if (typeof frame.refused === "boolean") {
            state.isDurableAnswer = true;
          }
          /** Applies an `{error}` or `{done}` to the run's phase and refusal, on screen or not. */
          const applyAnswer = (): GptConversationError | undefined => {
            if (typeof frame.error === "string") {
              const failed = new GptConversationError({message: frame.error});
              if (isRefusal) {
                state.refusedWith = failed;
                state.isMarkedRefusal = verdict === "refused";
              }
              advance(state, "error");
              return failed;
            }
            if (frame.done === true) {
              isDone = true;
              if (!state.isMarkedRefusal) {
                state.refusedWith = undefined;
              }
              advance(state, "done");
            }
            return undefined;
          };
          if (isLetGo) {
            applyAnswer();
            if (!isConfirming()) {
              stopResponse();
            }
            armDoneDeadline();
            return;
          }
          if (isNewEventId) {
            state.progressed = true;
          }
          if (
            (frame.started === true || frame.resumed === true) &&
            typeof frame.streamId === "string"
          ) {
            state.streamId = frame.streamId;
          }
          if (frame.resumed === true && !state.sawView) {
            // A legacy resume streams the reply from its start: the next text replaces the
            // reply so far.
            state.replaceNextText = true;
          }
          if (typeof frame.text === "string") {
            const isReplace = frame.replace !== undefined || state.replaceNextText === true;
            state.replaceNextText = false;
            if (isReplace && frame.replace === undefined) {
              frame = {...frame, replace: true};
            }
            const textLength = (frame.text as string).length;
            if (textLength > 0) {
              state.responseHadText = true;
            }
            const nextLength = isReplace ? textLength : state.textLength + textLength;
            // A resume that only repeats the reply so far made no progress.
            if (nextLength > state.textLength) {
              state.progressed = true;
            }
            state.textLength = nextLength;
          }
          const isReplyFrame =
            frame.toolCall !== undefined ||
            frame.toolResult !== undefined ||
            frame.image !== undefined ||
            frame.file !== undefined ||
            frame.ask !== undefined ||
            frame.askResolved !== undefined ||
            frame.interrupted === true ||
            typeof frame.error === "string";
          if (isReplyFrame && !isRefusal) {
            const isNewItem = isNewReplyItem(frame, state, responseCounts);
            if (!isNewEventId) {
              state.progressed = isNewItem || state.progressed;
            }
          }
          if (frame.ask !== undefined || frame.interrupted === true) {
            state.textLength = 0;
          }
          if (typeof frame.historyId === "string") {
            historyIdRef.current = frame.historyId;
          }
          if (frame.view && typeof frame.view === "object") {
            state.sawView = true;
            const next = frame.view as GptConversationView;
            if (next.historyId) {
              historyIdRef.current = next.historyId;
            }
            state.textLength = next.streaming?.text.length ?? 0;
          } else if (frame.ask && typeof frame.ask === "object") {
            // The view that follows names the ask by id only; keep the full ask for it.
            state.lastAsk = frame.ask as AskFrame;
          } else if (typeof frame.error === "string" || frame.done === true) {
            // An error frame ends the reply, but the frames after it still apply until `done`: a
            // failed answer puts its ask back and sends the final view, so a drop resumes.
            const failed = applyAnswer();
            if (failed) {
              setError(failed);
            }
          }
          // Taken now: the update runs later, and must not read state the next frame changes.
          const applied = frame;
          const context: FrameContext = {
            historyId: historyIdRef.current,
            lastAsk: state.lastAsk,
            sawView: state.sawView,
            streamId: state.streamId,
            submitted: submittedRef.current,
          };
          setView((prev) => applyFrame(prev, applied, context));
        };
        await readSseEvents({
          body: response.body,
          onEvent: (event) => {
            // The reply ended: frames or a transport error after it do not reopen it.
            if (isDone) {
              return;
            }
            hasFrame = true;
            applyEvent(event);
            if (!isAwaitingFirstFrame()) {
              clearTimeout(acceptTimer);
            }
            if (isDone) {
              stopResponse();
            }
          },
          signal: responseController.signal,
        });
      } finally {
        clearTimeout(acceptTimer);
        clearTimeout(doneTimer);
        signal.removeEventListener("abort", onAbort);
        unmounted.removeEventListener("abort", onUnmount);
      }
    },
    []
  );

  /** The saved chat's body from `GET /gpt/histories/:id`, or undefined when it cannot be read. */
  const loadSavedChat = useCallback(
    async ({
      historyId,
      signal,
      submission,
    }: {
      historyId: string;
      signal: AbortSignal;
      submission?: Submission;
    }): Promise<unknown> => {
      // The load is bounded as a whole, headers and body, so a stalled one never holds the run.
      const controller = new AbortController();
      const stop = (): void => controller.abort();
      signal.addEventListener("abort", stop, {once: true});
      const timer = setTimeout(stop, sendTimeoutMs);
      try {
        const loading = (async (): Promise<unknown> => {
          const response = await fetch(`${baseUrl}/gpt/histories/${historyId}`, {
            headers: await buildHeaders({}, submission),
            method: "GET",
            signal: controller.signal,
          });
          return response.ok ? response.json() : undefined;
        })();
        // An auth lookup that stalls is not reached by the abort; the race ends the wait anyway.
        let onStop: () => void = noop;
        const stopped = new Promise<undefined>((resolve) => {
          onStop = (): void => resolve(undefined);
          controller.signal.addEventListener("abort", onStop, {once: true});
        });
        void loading.catch(noop);
        const body = await Promise.race([loading, stopped]).finally(() => {
          controller.signal.removeEventListener("abort", onStop);
        });
        return controller.signal.aborted ? undefined : body;
      } catch (loadError) {
        console.debug("Could not load the saved chat", errorKindOf(loadError));
        return undefined;
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
      }
    },
    [baseUrl, buildHeaders, sendTimeoutMs]
  );

  /**
   * Shows the saved reply of a history whose stream ended without one, such as a first send
   * whose response was lost after the server already answered it. A send's view takes it only
   * while the send's turn is still the chat's latest.
   */
  const showSavedReply = useCallback(
    async ({
      historyId,
      isCurrent = () => true,
      signal,
      streamId,
      submission,
    }: {
      historyId: string;
      /** False once a newer run or a chat switch let the caller go: the view is then left alone. */
      isCurrent?: () => boolean;
      signal: AbortSignal;
      streamId?: string;
      submission?: Submission;
    }): Promise<void> => {
      const body = await loadSavedChat({historyId, signal, submission});
      if (body === undefined) {
        return;
      }
      const saved = savedView({body, historyId, streamId});
      if (!saved || !isCurrent()) {
        return;
      }
      // The saved pending ask names the same ask the frames carried; it keeps their card.
      setView((prev) => {
        // A send's saved chat is taken only while its own turn is the chat's latest: the latest
        // user message is the one the view shows last. Past it, another tab may have sent a
        // prompt whose turn the saved rows would show as this send's reply.
        if (submission && !isSameLatestUser(prev?.messages ?? [], saved.messages)) {
          return prev;
        }
        const kept = withUnsavedFiles(prev, saved);
        return saved.pendingAsk
          ? {...kept, pendingAsk: mergePendingAsk(prev?.pendingAsk, saved.pendingAsk)}
          : kept;
      });
    },
    [loadSavedChat]
  );

  /**
   * Runs a request, then resumes the history stream until `done`. `start` must be safe to call
   * again: a send repeats its POST with the same `x-request-id`, which the server deduplicates.
   */
  const run = useCallback(
    async ({
      chatId,
      start,
      startedWithPost,
      submission,
    }: {
      /** The chat a send posts to, so it follows a detached send to that chat still going out. */
      chatId?: string;
      start: TimedSendRequest;
      startedWithPost: boolean;
      /** The settings of the send this run carries; its resumes use them too. */
      submission?: Submission;
    }): Promise<void> => {
      releasePrevious();
      // Stops what the run reads and shows. Its send's requests go out under `delivery`, which
      // only a change of signed-in user stops, so letting the run go never drops its send.
      const controller = new AbortController();
      const delivery = new AbortController();
      const requestSignal = startedWithPost ? delivery.signal : controller.signal;
      let isReleased = false;
      const state: StreamState = {
        expectedRequestId: startedWithPost ? submission?.requestId : undefined,
        isOwnResponse: startedWithPost,
        // A send is pending until a frame shows the server has it; a reconnect sends nothing.
        phase: startedWithPost ? "sendPending" : "confirmed",
        progressed: false,
        responseHadText: false,
        sawView: false,
        seenItems: new Set(),
        textLength: 0,
      };
      /** Whether the server has not yet confirmed this run's send with a frame. */
      const isUnconfirmed = (): boolean =>
        startedWithPost &&
        (state.phase === "sendPending" ||
          (state.phase === "dropped" && state.droppedFrom === "sendPending"));
      // Holds the chat's later sends from now until the server's first frame confirms this send
      // or it fails for good, whether the run stays on screen, is let go, or hands the send off.
      // An OK response alone does not release it: its body can still fail before that frame, and
      // then the send goes out again.
      const held = deferred();
      const releaseChat = held.resolve;
      if (startedWithPost) {
        state.onAnswered = releaseChat;
      } else {
        releaseChat();
      }
      activeRunRef.current = {
        chatId,
        release: () => {
          isReleased = true;
          controller.abort();
        },
      };
      const bound = submission
        ? {
            abort: () => {
              controller.abort();
              delivery.abort();
            },
          }
        : undefined;
      if (bound) {
        boundSendsRef.current.add(bound);
      }
      const runId = ++runRef.current;
      // The run writes to the view only while the account it was made for is still the hook's.
      const accountEpoch = submission?.accountEpoch ?? accountEpochRef.current;
      const isOwnAccount = (): boolean => accountEpochRef.current === accountEpoch;
      const isCurrent = (): boolean =>
        runRef.current === runId && isOwnAccount() && !controller.signal.aborted;
      // Responses that stand in for a lost request; they carry nothing to hand on.
      const placeholders = new WeakSet<Response>();
      // The saved chat is read once, before the first repeat of a send no frame confirmed.
      let isSavedChatChecked = false;
      const placeholder = (): Response => {
        const stand = new Response("", {status: 200});
        placeholders.add(stand);
        return stand;
      };
      setError(undefined);
      setIsStreaming(true);
      let attempts = 0;
      // True once a response of the stream was read, so a later 404 is a lost turn, not an idle chat.
      let hasReadStream = false;
      // The next attempt sends the request again instead of resuming the history stream. A send
      // not yet confirmed always does (`isUnconfirmed`); this marks a confirmed one that must.
      let shouldResend = false;
      // The response being read resumes the history stream (it is not the request's own).
      let isResumeResponse = false;
      // Set when the run is let go before the server confirmed its send: the send is delivered
      // after the run ends, starting from `handOffFrom`, the send's response not yet read.
      let isHandingOff = false;
      let handOffFrom: Response | undefined;
      let failure: Error | undefined;
      /**
       * A let-go send whose read was cut or stalled between an error that refuses it unless a
       * `{done}` follows and that `{done}`: the server's answer is not known. Such an error has no
       * `refused` field, so it is the legacy engine's, and that engine runs a repeat of a turn that
       * failed before its first part again (no saved reply names the request id). The send counts
       * as delivered and is not posted again, as `deliverSend` treats it and as the on-screen run
       * resumes the chat's stream rather than sending again. A durable send's unknown answer
       * never reaches here: its errors state `refused`.
       */
      const forgetUnknownAnswer = (): void => {
        if (isAwaitingDone(state)) {
          state.refusedWith = undefined;
        }
      };
      /**
       * Hands the response in hand to the delivery when it is the send's own, else drops it. A
       * refusal is handed on too: the delivery reports it and never posts the send again.
       */
      const letGo = (response: Response): void => {
        if (startedWithPost && !isResumeResponse && !placeholders.has(response)) {
          handOffFrom = response;
          return;
        }
        void response.body?.cancel().catch(noop);
      };
      await (async (): Promise<void> => {
        try {
          let response: Response;
          // A send follows the sends to its chat the server has not confirmed yet, so the server
          // receives them in the order the user sent them. Only its own chat's sends hold it.
          const previousOnChat = startedWithPost ? queueOnChat(chatId, held.promise) : undefined;
          const starting = (async (): Promise<Response> => {
            await previousOnChat;
            return start(requestSignal, noop);
          })();
          try {
            response = await starting;
          } catch (startError) {
            if (!isCurrent()) {
              return;
            }
            if (!historyIdRef.current || startError instanceof NoRetryError) {
              throw startError;
            }
            // A send goes out again under its request id, which alone can prove delivery; a
            // reconnect sends nothing, so its read is tried again within the same budget.
            console.debug(
              "Chat request failed before a response; retrying",
              errorKindOf(startError)
            );
            response = placeholder();
          }
          // A newer run or a chat switch let this one go while its request was going out.
          if (!isCurrent()) {
            letGo(response);
            return;
          }
          if (historyIdRef.current && response.status >= 500) {
            // A server error before any frame is a drop like a lost request: a send goes out
            // again under the same request id, and a reconnect reads the stream again.
            console.debug("Chat request got a server error before any frame; retrying");
            void response.body?.cancel().catch(noop);
            response = placeholder();
          }
          for (;;) {
            if (!isCurrent()) {
              letGo(response);
              return;
            }
            if (!response.ok) {
              if (response.status === 404 && !startedWithPost && !hasReadStream) {
                // Nothing is in flight to resume, even when an earlier try of the read was lost.
                return;
              }
              const failure = await failureOf(response, start.timeoutMs);
              if (
                startedWithPost &&
                state.expectedRequestId !== undefined &&
                response.status === 409 &&
                isSupersededAnswer(failure)
              ) {
                // Another request answers the send (D86): follow its turn by the request id.
                followSupersededSend(state);
                response = placeholder();
                continue;
              }
              if (response.status < 500) {
                throw new NoRetryError(failure);
              }
              throw new GptConversationError(failure);
            }
            if (!placeholders.has(response)) {
              hasReadStream = true;
            }
            state.progressed = false;
            state.responseHadText = false;
            state.isForeignResponse = false;
            state.isOwnResponse = startedWithPost && !isResumeResponse;
            advance(state, "reopen");
            // False when the connection failed mid-read rather than the server ending the body.
            let isCleanEnd = true;
            try {
              await consume(response, controller.signal, state, isCurrent, start.timeoutMs);
            } catch (readError) {
              // A connection that errors mid-stream (offline, reset) is a drop like a clean close
              // before `done`; after `done` it changes nothing.
              isCleanEnd = false;
              if (!isCurrent()) {
                forgetUnknownAnswer();
                return;
              }
              if (state.phase !== "done") {
                console.debug("Chat stream read failed; resuming", errorKindOf(readError));
              }
            }
            if (!isUnconfirmed()) {
              // A frame confirmed the send: a later send to its chat may go out.
              releaseChat();
            }
            if (!isCurrent()) {
              if (state.acceptTimedOut) {
                forgetUnknownAnswer();
              }
              return;
            }
            if (isRefusalStanding(state) && (state.isMarkedRefusal === true || isCleanEnd)) {
              // The server refused the send before accepting it: there is no turn to resume, and
              // the send never goes out again. A marked refusal stands however the body ended; an
              // unmarked one (`refusedUnlessDone`) only when the server ended the body, since a
              // connection that failed after it may have cut a failed turn's `{done}`.
              return;
            }
            if (state.isForeignResponse) {
              // The server answered with another send's turn: this send was not delivered.
              console.debug("Chat response named another request; sending again");
              shouldResend = true;
            }
            if (state.acceptTimedOut) {
              console.debug("Chat response stalled before the frame naming its send; retrying");
            }
            if (
              startedWithPost &&
              !state.isForeignResponse &&
              state.phase === "errorSeen" &&
              state.streamId === undefined &&
              state.isDurableAnswer !== true
            ) {
              // A legacy `{error}` before any frame named the send's turn: the turn failed before
              // its first part, so there is no turn of this send to resume, and the chat's stream
              // with no turn named would follow its latest turn, which may be another one. The
              // legacy engine would run a repeat of such a turn again, so the send is not posted
              // again either: it counts as delivered (a cut that may have dropped the `{done}`
              // after an unmarked error included, as off screen), and it settles from its own
              // frames: the error stays shown, and an answered ask stays pending on screen, as the
              // legacy engine puts back the ask of an answer whose turn failed before any output.
              // The saved chat is not read: past the latest user row it may hold another turn,
              // and the engine writes the ask back only after it sent the error.
              forgetUnknownAnswer();
              return;
            }
            if (
              state.phase === "done" &&
              isResumeResponse &&
              !state.sawView &&
              !state.responseHadText &&
              !state.hasFailed
            ) {
              // A legacy resume of a reply that finished during the backoff streams no text: show
              // the saved reply instead of the part this run had read.
              const id = historyIdRef.current;
              if (id) {
                await showSavedReply({
                  historyId: id,
                  isCurrent,
                  signal: controller.signal,
                  streamId: state.streamId,
                  submission,
                });
              }
              return;
            }
            if (state.phase === "done") {
              const id = historyIdRef.current;
              if (!state.sawView && id) {
                // A legacy turn ended: its saved rows are the final transcript, so every row,
                // index and status is the server's. Until then, or if the read fails, the view
                // keeps the rows `storedReplyRows` laid out from the frames.
                await showSavedReply({
                  historyId: id,
                  isCurrent,
                  signal: controller.signal,
                  submission,
                });
              }
              return;
            }
            advance(state, "drop");
            if (state.progressed) {
              attempts = 0;
            }
            // The history stream may show an earlier reply or another tab's turn, so a send
            // confirmed by a response that named no turn goes out again under the same request id
            // too, on every chat (a new chat's first send can be queued behind, or followed by,
            // another turn): the server joins a repeat of a request to the turn that request
            // started. Only the durable engine (which marks its errors) gets here after an error;
            // a legacy one with no turn named settled above. A send resumes the history stream
            // only by its turn's `streamId`.
            if (startedWithPost && state.streamId === undefined) {
              shouldResend = true;
            }
            // The stream dropped before `done`: resume it.
            for (;;) {
              if (attempts >= MAX_RECONNECTS) {
                // A send whose last try stalled before the frame naming it fails as a timeout.
                throw state.acceptTimedOut && state.droppedFrom === "sendPending"
                  ? new AcceptTimeoutError()
                  : new Error("Lost connection to the chat stream");
              }
              await sleep(backoffMs(attempts), controller.signal);
              attempts += 1;
              if (!isCurrent()) {
                return;
              }
              const id = historyIdRef.current;
              if (!id) {
                throw new NoRetryError({message: "Lost connection to the chat stream"});
              }
              // A send not yet confirmed goes out again under its request id, on every chat: only
              // a frame of that request's own response confirms it. The chat's stream, even a
              // chat this client just minted, can show another send's turn.
              const isResend: boolean = shouldResend || isUnconfirmed();
              if (isUnconfirmed() && !isSavedChatChecked) {
                isSavedChatChecked = true;
                // No frame of the send's own response arrived, which also happens when the legacy
                // engine failed the turn before its first part: a repeat would run it again, so
                // the saved chat is read first (D82).
                const savedChat = await loadSavedChat({
                  historyId: id,
                  signal: controller.signal,
                  submission,
                });
                if (!isCurrent()) {
                  return;
                }
                if (
                  savedChat !== undefined &&
                  isSavedAsFailedLegacySend({
                    body: savedChat,
                    shown: viewRef.current?.messages ?? [],
                  })
                ) {
                  // Delivered, and its turn failed: the send resolves with that shown in its chat.
                  state.phase = "done";
                  releaseChat();
                  setError(
                    new GptConversationError({message: "The reply failed before it started"})
                  );
                  return;
                }
              }
              try {
                if (isResend) {
                  shouldResend = false;
                  isResumeResponse = false;
                  // Only a frame of its response confirms it; a 200 alone does not.
                  response = await start(requestSignal, noop);
                } else {
                  isResumeResponse = true;
                  const extra: Record<string, string> = {};
                  if (state.lastEventId !== undefined) {
                    extra["Last-Event-ID"] = state.lastEventId;
                  }
                  // Follow the reply this run started, not whichever turn is latest.
                  const query = state.streamId
                    ? `?streamId=${encodeURIComponent(state.streamId)}`
                    : "";
                  // A resume that stalls before its headers (or its auth headers) is a drop too:
                  // it is tried again.
                  response = await withTimeout(
                    async (signal) =>
                      fetch(`${baseUrl}/gpt/histories/${id}/stream${query}`, {
                        headers: await buildHeaders(extra, submission),
                        method: "GET",
                        signal,
                      }),
                    sendTimeoutMs
                  )(controller.signal, noop);
                }
                if (response.status >= 500 && attempts < MAX_RECONNECTS) {
                  // A server restarting behind its load balancer: back off and try the same
                  // request again, within the reconnect budget.
                  console.debug("Chat request got a server error; retrying", response.status);
                  void response.body?.cancel().catch(noop);
                  shouldResend = isResend;
                  continue;
                }
                break;
              } catch (fetchError) {
                if (!isCurrent()) {
                  return;
                }
                // A resend lost on its way is still unconfirmed: the next try sends it again.
                shouldResend = isResend;
                if (attempts >= MAX_RECONNECTS || fetchError instanceof NoRetryError) {
                  throw fetchError;
                }
              }
            }
          }
        } catch (caught) {
          failure = caught instanceof Error ? caught : new Error(String(caught));
          // A send refused for its account shows nothing: its chat belongs to that account, so
          // only its caller hears of it. Any other failure shows in its chat while it is open.
          if (isCurrent() && !(failure instanceof SessionChangedError)) {
            if (submission && isUnconfirmed()) {
              shownInChat.add(failure);
            }
            setError(failure);
          }
        } finally {
          isHandingOff =
            isReleased &&
            submission !== undefined &&
            isUnconfirmed() &&
            !delivery.signal.aborted &&
            !(failure instanceof NoRetryError);
          if (!isHandingOff) {
            releaseChat();
            if (bound) {
              boundSendsRef.current.delete(bound);
            }
          }
          advance(state, "drop");
          if (runRef.current === runId && isOwnAccount()) {
            setIsStreaming(false);
            setView((prev) =>
              prev?.streaming && state.phase !== "done" ? {...prev, status: "idle"} : prev
            );
          }
        }
      })();
      /** A let-go send that failed for good: its chat shows it when open; `send` rejects. */
      const reportLost = (lostError: unknown): Error => {
        const lost = lostError instanceof Error ? lostError : new Error(String(lostError));
        if (isMountedRef.current && isOwnAccount() && historyIdRef.current === chatId) {
          shownInChat.add(lost);
          setError(lost);
        }
        return lost;
      };
      // The server refused the send before accepting it: the send rejects, whether its chat still
      // shows the refusal or the user left that chat since.
      if (submission && isRefusalStanding(state)) {
        if (isCurrent()) {
          shownInChat.add(state.refusedWith);
          throw state.refusedWith;
        }
        throw reportLost(state.refusedWith);
      }
      // The account changed before the server confirmed the send, which then stopped. Its chat
      // belonged to that account, so only its caller hears of it.
      if (submission && !isOwnAccount() && isUnconfirmed()) {
        throw sessionChangedError();
      }
      // A send that failed for good before the server confirmed it never reached the server:
      // its caller hears of it, whether its chat showed it or the user had left that chat.
      if (submission && failure !== undefined && !isHandingOff && isUnconfirmed()) {
        if (failure instanceof SessionChangedError || shownInChat.has(failure)) {
          throw failure;
        }
        throw reportLost(failure);
      }
      if (!isHandingOff || !submission) {
        return;
      }
      // Let go before the server confirmed it: deliver the send under its request id, off screen.
      // It still holds its chat, so the chat's next send waits for it.
      try {
        await deliverSend({
          first: handOffFrom,
          request: start,
          requestId: submission.requestId,
          signal: delivery.signal,
        });
      } catch (deliveryError) {
        // A change of signed-in user stopped it; that send is dropped on purpose, and only its
        // caller hears of it.
        if (delivery.signal.aborted || deliveryError instanceof SessionChangedError) {
          throw deliveryError instanceof SessionChangedError
            ? deliveryError
            : sessionChangedError();
        }
        throw reportLost(deliveryError);
      } finally {
        releaseChat();
        if (bound) {
          boundSendsRef.current.delete(bound);
        }
      }
    },
    [
      baseUrl,
      buildHeaders,
      consume,
      loadSavedChat,
      queueOnChat,
      releasePrevious,
      sendTimeoutMs,
      showSavedReply,
    ]
  );

  /**
   * A POST to `/gpt/prompt`; each call sends the same body and settings under the same request id.
   */
  const postPrompt = useCallback(
    (body: Record<string, unknown>, submission: Submission): TimedSendRequest => {
      const payload = JSON.stringify({...submission.body, ...body});
      const timeoutMs =
        sendTimeoutMs + Math.ceil((payload.length / SLOW_UPLOAD_BYTES_PER_SECOND) * 1000);
      const timed = withTimeout(
        async (signal: AbortSignal, onIssued: () => void): Promise<Response> => {
          const headers = await buildHeaders(
            {"Content-Type": "application/json", [REQUEST_ID_HEADER]: submission.requestId},
            submission
          );
          const sent = fetch(`${baseUrl}/gpt/prompt`, {
            body: payload,
            headers,
            method: "POST",
            signal,
          });
          onIssued();
          return sent;
        },
        timeoutMs
      );
      // The wait for the send's account has its own bound (`awaitObservation`), outside the try's,
      // so a lookup that never answers refuses the send instead of reading as a lost try.
      const request = async (signal: AbortSignal, onIssued: () => void): Promise<Response> => {
        await awaitObservation(submission.observation);
        return timed(signal, onIssued);
      };
      return Object.assign(request, {timeoutMs});
    },
    [awaitObservation, baseUrl, buildHeaders, sendTimeoutMs]
  );

  /**
   * Delivers a send to `chatId` off screen from the place it took in that chat's queue, so the
   * server receives the prompts of a chat the user left in the order sent.
   */
  const sendDetached = useCallback(
    async ({
      attachments,
      binding,
      historyId: target,
      prompt,
    }: GptConversationDetachedSendInput): Promise<void> => {
      if (binding && binding.accountEpoch !== accountEpochRef.current) {
        throw sessionChangedError();
      }
      const submission = binding ?? freezeSubmission();
      const chatId = target ?? generateObjectId();
      // Its place in the chat's queue is taken now, when it was made.
      const held = deferred();
      const previous = queueOnChat(chatId, held.promise);
      // Not tied to this chat's stream: a chat switch or Send now here does not cancel it. A
      // change of signed-in user does.
      const controller = new AbortController();
      const bound = {abort: () => controller.abort()};
      boundSendsRef.current.add(bound);
      try {
        const request = postPrompt(
          {historyId: chatId, prompt, ...(attachments ? {attachments} : {})},
          submission
        );
        // Posted only after the server confirmed the send before it to the same chat (or that
        // one failed for good).
        await previous;
        await deliverSend({
          request,
          requestId: submission.requestId,
          signal: controller.signal,
        });
      } finally {
        held.resolve();
        boundSendsRef.current.delete(bound);
      }
    },
    [freezeSubmission, postPrompt, queueOnChat]
  );

  const send = useCallback(
    async ({
      attachments,
      binding,
      interrupt,
      onChat,
      prompt,
    }: GptConversationSendInput): Promise<void> => {
      // A send bound under an account the hook no longer holds shows nothing and never goes out.
      // Its chat belonged to that account, so only the caller hears of it.
      if (binding && binding.accountEpoch !== accountEpochRef.current) {
        throw sessionChangedError();
      }
      // Fixed now, when the user sent it: its settings, request id and account epoch.
      const submission = binding ?? freezeSubmission();
      // The send belongs to the chat open now. A new chat mints its id now, so the screen learns
      // it at once (`onChat`), and a send cut before any frame goes out again to the same chat.
      if (!historyIdRef.current) {
        historyIdRef.current = generateObjectId();
      }
      const chatId = historyIdRef.current;
      onChat?.(chatId);
      // A prompt cancels any ask still pending; that ask shows the cancel, not an older answer.
      submittedRef.current = undefined;
      const body: Record<string, unknown> = {historyId: chatId, prompt};
      if (attachments) {
        body.attachments = attachments;
      }
      if (interrupt) {
        body.interrupt = true;
      }
      // Show the user's message at once; a view frame replaces it with the server's copy. Send
      // now keeps the reply it stops, marked interrupted, so "Stopped" shows before the server's.
      setView((prev) => {
        const base =
          interrupt && prev?.status === "busy"
            ? finalizeStreaming(
                {...prev, streaming: prev.streaming ?? {text: "", toolCalls: []}},
                "interrupted"
              )
            : (prev ?? emptyView(chatId));
        return {
          ...base,
          messages: [
            ...base.messages,
            {text: prompt, type: "user", ...(attachments?.length ? {content: attachments} : {})},
          ],
          status: "busy",
          streaming: {text: "", toolCalls: []},
        };
      });
      await run({
        chatId,
        start: postPrompt(body, submission),
        startedWithPost: true,
        submission,
      });
    },
    [freezeSubmission, postPrompt, run]
  );

  const isPendingAsk = useCallback((identity: GptConversationAskIdentity): boolean => {
    const pending = pendingAskIdentity(viewRef.current);
    const isOpenChat =
      identity.historyId === undefined || identity.historyId === historyIdRef.current;
    return isOpenChat && isSameAsk(pending, identity);
  }, []);

  const answerAsk = useCallback(
    async (response: GptConversationAskResponse): Promise<void> => {
      const {historyId, occurrence, toolCallId, turnTaskId: namedTurn, ...answer} = response;
      // The answer must still be for the ask on screen: the open chat's pending ask, by its whole
      // identity. Checked before anything changes, so a stale answer neither reaches the server
      // nor shows as this chat's error.
      if (!isPendingAsk({historyId, occurrence, toolCallId, turnTaskId: namedTurn})) {
        throw new GptConversationError({
          message: "That question is no longer waiting for an answer",
        });
      }
      // The answer names the turn that asked the ask the user saw.
      const turnTaskId = namedTurn ?? pendingAskIdentity(viewRef.current)?.turnTaskId;
      submittedRef.current = {answer, toolCallId, ...(turnTaskId ? {turnTaskId} : {})};
      const askResponse = {...answer, toolCallId, ...(turnTaskId ? {turnTaskId} : {})};
      const submission = freezeSubmission();
      await run({
        chatId: historyIdRef.current,
        start: postPrompt({askResponse, historyId: historyIdRef.current}, submission),
        startedWithPost: true,
        submission,
      });
    },
    [freezeSubmission, isPendingAsk, postPrompt, run]
  );

  const reconnect = useCallback(async (): Promise<void> => {
    const id = historyIdRef.current;
    if (!id) {
      return;
    }
    // Bounded like a send's try, so a stalled auth lookup or connection never holds a later send
    // that waits for this request to go out.
    const start = withTimeout(async (signal, onIssued) => {
      const headers = await buildHeaders();
      const sent = fetch(`${baseUrl}/gpt/histories/${id}/stream`, {
        headers,
        method: "GET",
        signal,
      });
      onIssued();
      return sent;
    }, sendTimeoutMs);
    await run({
      start: Object.assign(start, {timeoutMs: sendTimeoutMs}),
      startedWithPost: false,
    });
  }, [baseUrl, buildHeaders, run, sendTimeoutMs]);

  // Follow the turns another client runs in the open chat. The resume stream ends with the turn
  // it follows, so an idle chat hears of a later turn only through `followVersion`. The version
  // is tracked with the chat it belongs to: the first version seen for a chat is where it was
  // opened, and a change while streaming waits until idle.
  const followedRef = useRef<{historyId?: string; version?: number | string}>({});
  const followVersion = options.followVersion;
  const followVersionRef = useRef(followVersion);
  followVersionRef.current = followVersion;
  const followSavedRef = useRef(options.followSaved);
  followSavedRef.current = options.followSaved;

  const reset = useCallback<UseGptConversationResult["reset"]>(
    (nextHistoryId, initial) => {
      releasePrevious();
      runRef.current += 1;
      chatEpochRef.current += 1;
      // The chat opened now is followed from the version the screen names now. A screen that has
      // not switched its `historyId` yet still names the previous chat's version: the chat's own
      // version then reads as a change and costs one extra read, never a missed turn.
      followedRef.current = {historyId: nextHistoryId, version: followVersionRef.current};
      historyIdRef.current = nextHistoryId;
      submittedRef.current = undefined;
      setView(
        initial
          ? {
              historyId: nextHistoryId,
              messages: initial.messages,
              ...(initial.pendingAsk ? {pendingAsk: initial.pendingAsk} : {}),
              queued: 0,
              savedCount: initial.messages.length,
              status: "idle",
            }
          : undefined
      );
      setError(undefined);
      setIsStreaming(false);
    },
    [releasePrevious]
  );

  // Follow the history id the caller passes in. Another chat than the one this hook follows is a
  // switch: the stream of the chat left behind is let go, so its late frames cannot point a send
  // back at it. The id this hook minted or the server named for the open chat is not a switch.
  useEffect(() => {
    if (historyId !== historyIdRef.current) {
      reset(historyId);
    }
  }, [historyId, reset]);

  // A version change re-reads the chat; `historyId` reruns it on a switch, so a chat opened at the
  // same version as the last one starts from its own version.
  useEffect(() => {
    if (followVersion === undefined) {
      return;
    }
    const followed = followedRef.current;
    const openId = historyIdRef.current;
    if (followed.historyId !== openId || followed.version === undefined) {
      followedRef.current = {historyId: openId, version: followVersion};
      return;
    }
    if (followed.version === followVersion || isStreaming) {
      return;
    }
    followedRef.current = {historyId: openId, version: followVersion};
    const saved = followSavedRef.current;
    if (saved && !isSavedAhead(saved, viewRef.current)) {
      // The row saved only what the view shows, such as this hook's own turn.
      return;
    }
    // A failed re-read shows as the hook's error, like any reconnect.
    reconnect().catch(noop);
  }, [followVersion, historyId, isStreaming, reconnect]);

  const abort = useCallback(
    async ({scope}: {scope?: "all" | "foreground"} = {}): Promise<void> => {
      const id = historyIdRef.current;
      if (!id) {
        return;
      }
      // The stop goes out only under the account that pressed it, and its outcome shows only
      // while that chat is still open for that account.
      const epoch = chatEpochRef.current;
      const submission = freezeSubmission();
      const showError = (failure: Error): void => {
        if (isMountedRef.current && chatEpochRef.current === epoch) {
          setError(failure);
        }
      };
      try {
        const response = await fetch(`${baseUrl}/gpt/histories/${id}/abort`, {
          body: JSON.stringify(scope ? {scope} : {}),
          headers: await buildHeaders({"Content-Type": "application/json"}, submission),
          method: "POST",
        });
        if (!response.ok) {
          void response.body?.cancel().catch(noop);
          showError(new Error(`Abort failed (${response.status})`));
        }
      } catch (caught) {
        showError(caught instanceof Error ? caught : new Error(String(caught)));
      }
    },
    [baseUrl, buildHeaders, freezeSubmission]
  );

  const isAccountChecked = checkedProvider === authProvider;
  return {
    abort,
    answerAsk,
    bindSend: freezeSubmission,
    error: isAccountChecked ? error : undefined,
    isPendingAsk,
    isStreaming: isAccountChecked && isStreaming,
    reconnect,
    reset,
    send,
    sendDetached,
    view: isAccountChecked ? view : undefined,
  };
};
