import {
  type AskFilesResolver,
  type AskSubmission,
  type ChatAsk,
  type GPTChatMessage,
  type GPTChatProps,
  resolveAskFilesAsDataUrls,
  type SelectedFile,
  selectedFileMimeType,
} from "@terreno/ui";

import type {GptHistory} from "@/types/gptHistory";

type AskResponse = AskSubmission["response"];
type AskFieldErrors = NonNullable<GPTChatProps["askErrors"]>[string];
type AskFileRef = Awaited<ReturnType<AskFilesResolver>>[number];
type HistoryPrompt = GptHistory["prompts"][number];

/** The `{ask}` event the server streams when the model asks the user a question. */
interface AskStreamEvent {
  input: Record<string, unknown>;
  kind: ChatAsk["kind"];
  simple?: Record<string, unknown>;
  toolCallId: string;
}

/**
 * The server validates an ask's input and card before storing or streaming them, and `AskCard`
 * checks the input again before it renders controls, so the wire values are used as they are.
 */
const toChatAsk = ({
  input,
  kind,
  simple,
  status,
  toolCallId,
}: Omit<AskStreamEvent, "simple"> & {
  simple?: Record<string, unknown>;
  status: ChatAsk["status"];
}): ChatAsk => ({input, kind, status, toolCallId, ...(simple ? {simple} : {})}) as ChatAsk;

/**
 * The ask a saved history row holds, if any. Only the conversation's `pendingAsk` can still be
 * answered, so a row marked pending that is not the pending ask shows as cancelled. The pending
 * ask's input comes from `pendingAsk`, which the server validated when it paused the turn.
 */
export const askFromHistoryPrompt = ({
  historyId,
  isLatestCall = true,
  occurrence,
  pendingAsk,
  prompt,
}: {
  /** The chat the row belongs to; the pending ask carries it, so its answer names its chat. */
  historyId?: string;
  /**
   * False when a later row reuses this row's call id: the pending ask is that later row's, so
   * this one takes none of its input or card.
   */
  isLatestCall?: boolean;
  /** Which call with this id in its turn the row is (`askOccurrenceAt`); the answer names it. */
  occurrence?: number;
  pendingAsk?: GptHistory["pendingAsk"];
  prompt: HistoryPrompt;
}): ChatAsk | undefined => {
  if (prompt.type !== "tool-call" || !prompt.ask || !prompt.toolCallId) {
    return undefined;
  }
  const isPendingAsk = isLatestCall && pendingAsk?.toolCallId === prompt.toolCallId;
  const status = prompt.ask.status === "pending" && !isPendingAsk ? "cancelled" : prompt.ask.status;
  const ask = toChatAsk({
    input: (isPendingAsk ? pendingAsk?.input : undefined) ?? prompt.args ?? {},
    kind: prompt.ask.kind,
    simple: isPendingAsk ? pendingAsk?.simple : undefined,
    status,
    toolCallId: prompt.toolCallId,
  });
  if (!isPendingAsk) {
    return ask;
  }
  // The pending ask names its chat and asking turn, so its card and answer belong to this ask
  // alone: another chat's ask, or a later turn's that reuses the call id, is a different one.
  const turnTaskId = pendingAsk?.turnTaskId;
  return {
    ...ask,
    ...(historyId ? {historyId} : {}),
    ...(occurrence !== undefined ? {occurrence} : {}),
    ...(turnTaskId ? {turnTaskId} : {}),
  };
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The `fields` of a 400 answer response, shown inline on the ask. */
export const askErrorsFromBody = (body: unknown): AskFieldErrors | undefined => {
  if (!isRecord(body) || !Array.isArray(body.fields) || body.fields.length === 0) {
    return undefined;
  }
  return body.fields as AskFieldErrors;
};

/** The part of a POST /files/upload response that a `files` answer needs. */
interface UploadedAskFile {
  id: string;
  size: number;
}

/**
 * Uploads one picked file to POST /files/upload. Resolves undefined when the server answers 404,
 * which means it has no file storage (no GCS bucket) and so no file routes.
 */
export type AskFileUploader = (file: SelectedFile) => Promise<UploadedAskFile | undefined>;

/** A POST /files/upload response's `data`, or undefined when it has no id or size. */
const uploadedFileFromData = (data: unknown): UploadedAskFile | undefined => {
  if (!isRecord(data) || typeof data.id !== "string" || typeof data.size !== "number") {
    return undefined;
  }
  return {id: data.id, size: data.size};
};

/**
 * The example app's `resolveAskFiles`: it uploads each picked file and answers with `{fileId}`
 * refs, so the conversation stores only ids. When the server has no file routes it sends every
 * file as a data URL instead, and skips the upload attempt from then on.
 */
export const createAskFilesResolver = ({
  toDataUrlRefs = resolveAskFilesAsDataUrls,
  upload,
}: {
  toDataUrlRefs?: AskFilesResolver;
  upload: AskFileUploader;
}): AskFilesResolver => {
  let hasFileRoutes = true;
  return async (files) => {
    if (!hasFileRoutes) {
      return toDataUrlRefs(files);
    }
    const refs: AskFileRef[] = [];
    for (const file of files) {
      const uploaded = await upload(file);
      if (!uploaded) {
        hasFileRoutes = false;
        return toDataUrlRefs(files);
      }
      refs.push({
        fileId: uploaded.id,
        filename: file.name,
        mimeType: selectedFileMimeType(file),
        size: uploaded.size,
      });
    }
    return refs;
  };
};

/** The message of a JSON error response: its `detail`, or its `title` without one. */
export const errorDetailFromBody = (body: unknown): string | undefined => {
  if (!isRecord(body)) {
    return undefined;
  }
  if (typeof body.detail === "string" && body.detail) {
    return body.detail;
  }
  return typeof body.title === "string" && body.title ? body.title : undefined;
};

/**
 * What an upload mutation trigger resolves to: the response's `data` (the request client unwraps
 * it), or the error: an `ApiError` whose `status` is the HTTP status (`0` when the request never
 * got a response) and whose `data` is the server's error body, or `{title}` with the status text
 * when the body was not JSON.
 */
export type AskFileUploadResult = {data: unknown} | {error: unknown};

const NO_UPLOADED_FILE = "The upload returned no file id or size.";

const isNotFound = (error: unknown): boolean => isRecord(error) && error.status === 404;

/**
 * The example app's `AskFileUploader`. `send` posts the file as multipart form data, as the
 * `postFilesUpload` mutation does. A 404 means the server has no file routes; any other error
 * throws with the server's detail, so the ask stays open for another try.
 */
export const createAskFileUploader = ({
  send,
}: {
  send: (file: SelectedFile) => Promise<AskFileUploadResult>;
}): AskFileUploader => {
  return async (file) => {
    const result = await send(file);
    if ("error" in result) {
      const {error} = result;
      if (isNotFound(error)) {
        return undefined;
      }
      const detail = isRecord(error) ? errorDetailFromBody(error.data) : undefined;
      const status = isRecord(error) && error.status ? String(error.status) : "";
      throw new Error(detail ?? `Upload failed (${status || "unknown error"})`);
    }
    const uploaded = uploadedFileFromData(result.data);
    if (!uploaded) {
      throw new Error(NO_UPLOADED_FILE);
    }
    return uploaded;
  };
};
