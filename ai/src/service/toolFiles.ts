import {parseAskDataUrl} from "@terreno/blocks";
import mongoose from "mongoose";

import {
  dropAttachmentPieces,
  isKeptInPieces,
  keepAttachmentInPieces,
  withoutPiecesReferences,
} from "../harness/attachmentPieces";
import {registerHarnessConversation} from "../harness/models/harnessConversation";
import type {GptRouteOptions} from "../types";
import {decodeDataUrl} from "./askFiles";
import {redactCredentialInData} from "./keyedModel";
import {aiLog, uploadToStorage} from "./safeLog";

/**
 * A host tool may return `{fileData, filename?, mimeType?}`: a file for the user to download. The
 * legacy engine sends it as a `{file}` frame before the tool's `{toolResult}` and strips `fileData`
 * from the result it sends and stores. The durable engine records the file beside the result
 * under this key (uploaded when storage can, so the transcript holds a key rather than the bytes),
 * and every reader of the result (the model, the frames, the history) sees it without the file.
 */
const STORED_FILE_KEY = "storedFile";

const DEFAULT_FILENAME = "document";
const DEFAULT_MIME_TYPE = "application/octet-stream";

/** A file a tool returned, as the durable engine records it beside the tool's result. */
export interface StoredToolFile {
  filename: string;
  /** Set when the file was uploaded: the stream signs a URL for it before sending. */
  gcsKey?: string;
  mimeType: string;
  url: string;
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** The file a durable tool result carries, if any. */
export const storedFileOf = (result: unknown): StoredToolFile | undefined => {
  const file = asRecord(asRecord(result)?.[STORED_FILE_KEY]);
  if (
    typeof file?.url !== "string" ||
    typeof file.mimeType !== "string" ||
    typeof file.filename !== "string"
  ) {
    return undefined;
  }
  return {
    filename: file.filename,
    ...(typeof file.gcsKey === "string" ? {gcsKey: file.gcsKey} : {}),
    mimeType: file.mimeType,
    url: file.url,
  };
};

/** A tool result as the model, the stream and the history see it: without its file. */
export const withoutStoredFile = (result: unknown): unknown => {
  const record = asRecord(result);
  if (!record || !(STORED_FILE_KEY in record)) {
    return result;
  }
  const {[STORED_FILE_KEY]: _stored, ...visible} = record;
  return visible;
};

/**
 * Whether a history delete has closed (or finished deleting) `conversationId`. Raw, so the model's
 * soft-delete filter cannot hide a tombstoned conversation. A conversation that does not exist is
 * not closed: nothing can read a file kept for it, and its pieces expire.
 */
export const isConversationClosed = async (
  conversationId: mongoose.Types.ObjectId | string
): Promise<boolean> =>
  (await registerHarnessConversation().collection.countDocuments(
    {
      _id: new mongoose.Types.ObjectId(String(conversationId)),
      $or: [{closed: true}, {deleted: true}],
    },
    {limit: 1}
  )) > 0;

/**
 * Moves a tool result's `fileData` beside the result. A `data:` file is uploaded when storage can
 * and the chat has an owner; otherwise its bytes are kept in bounded pieces
 * (`keepAttachmentInPieces`) and the result names them, so a file of any size commits with the
 * tool's result, and `signFrames` streams it as the `data:` URL the legacy engine sends. A link is
 * kept as returned. Any other result is returned unchanged, except that a pieces name anywhere in
 * a result is removed (`withoutPiecesReferences`): only this function names pieces.
 *
 * A chat a delete has closed gets no file: a tool that ignored the delete's abort and finished
 * after it must not leave bytes the delete already dropped (D86). The check runs before an upload
 * or pieces write, and again after the pieces are written, since a delete closes the chat before
 * it drops its pieces: pieces written after that drop are always seen closed and dropped here.
 */
export const storeToolFileData = async ({
  apiKey,
  conversationId,
  fileStorageService,
  result,
  userId,
}: {
  /**
   * The turn's per-request key the tool held: a `data:` file whose bytes hold it is dropped, as
   * the harness redacts it from the rest of the result, since bytes cannot be redacted, and it is
   * redacted from the file's name and type before they are uploaded or kept (D86).
   */
  apiKey?: string;
  /** The conversation the tool ran in, which owns any pieces kept for the file. */
  conversationId: mongoose.Types.ObjectId | string;
  fileStorageService: GptRouteOptions["fileStorageService"];
  result: unknown;
  userId: mongoose.Types.ObjectId | undefined;
}): Promise<unknown> => {
  const record = asRecord(result);
  if (typeof record?.fileData !== "string") {
    return withoutPiecesReferences(result);
  }
  const {fileData, ...rest} = record;
  // A pieces name is the server's own reference: a tool that returns one gets no file, and none
  // stays in what it returned.
  const visible = withoutPiecesReferences(rest) as Record<string, unknown>;
  if (isKeptInPieces(fileData) || (await isConversationClosed(conversationId))) {
    return visible;
  }
  // The name and type reach storage's object metadata and the pieces before the harness redacts
  // the result, so the key is redacted from them here (D86).
  const filename = redactCredentialInData(
    typeof visible.filename === "string" ? visible.filename : DEFAULT_FILENAME,
    apiKey
  );
  // A tool that names no type keeps the one its `data:` URL carries, as the legacy engine streams it.
  const mimeType = redactCredentialInData(
    typeof visible.mimeType === "string"
      ? visible.mimeType
      : (parseAskDataUrl(fileData)?.mediaType ?? DEFAULT_MIME_TYPE),
    apiKey
  );
  const bytes = fileData.startsWith("data:") ? decodeDataUrl(fileData) : undefined;
  if (apiKey && bytes && Buffer.from(bytes).includes(apiKey)) {
    aiLog.warn("Dropping a tool's file that holds the turn's API key");
    return visible;
  }
  if (bytes && userId && fileStorageService && "upload" in fileStorageService) {
    const uploaded = await uploadToStorage({
      upload: () =>
        fileStorageService.upload({
          buffer: Buffer.from(bytes),
          filename,
          keyPrefix: "generated",
          mimeType,
          userId,
        }),
    });
    return {
      ...visible,
      [STORED_FILE_KEY]: {filename, gcsKey: uploaded.gcsKey, mimeType, url: uploaded.url},
    };
  }
  if (bytes) {
    const kept = await keepAttachmentInPieces({
      bytes,
      conversationId,
      filename,
      mediaType: mimeType,
    });
    if (await isConversationClosed(conversationId)) {
      await dropAttachmentPieces({parts: [kept]});
      return visible;
    }
    return {...visible, [STORED_FILE_KEY]: {filename, mimeType, url: kept.url}};
  }
  return {...visible, [STORED_FILE_KEY]: {filename, mimeType, url: fileData}};
};
