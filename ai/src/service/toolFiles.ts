import {parseAskDataUrl} from "@terreno/blocks";
import type mongoose from "mongoose";

import {
  isKeptInPieces,
  keepAttachmentInPieces,
  withoutPiecesReferences,
} from "../harness/attachmentPieces";
import type {GptRouteOptions} from "../types";
import {decodeDataUrl} from "./askFiles";
import {uploadToStorage} from "./safeLog";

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
 * Moves a tool result's `fileData` beside the result. A `data:` file is uploaded when storage can
 * and the chat has an owner; otherwise its bytes are kept in bounded pieces
 * (`keepAttachmentInPieces`) and the result names them, so a file of any size commits with the
 * tool's result, and `signFrames` streams it as the `data:` URL the legacy engine sends. A link is
 * kept as returned. Any other result is returned unchanged, except that a pieces name anywhere in
 * a result is removed (`withoutPiecesReferences`): only this function names pieces.
 */
export const storeToolFileData = async ({
  conversationId,
  fileStorageService,
  result,
  userId,
}: {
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
  if (isKeptInPieces(fileData)) {
    return visible;
  }
  const filename = typeof visible.filename === "string" ? visible.filename : DEFAULT_FILENAME;
  // A tool that names no type keeps the one its `data:` URL carries, as the legacy engine streams it.
  const mimeType =
    typeof visible.mimeType === "string"
      ? visible.mimeType
      : (parseAskDataUrl(fileData)?.mediaType ?? DEFAULT_MIME_TYPE);
  const bytes = fileData.startsWith("data:") ? decodeDataUrl(fileData) : undefined;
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
    return {...visible, [STORED_FILE_KEY]: {filename, mimeType, url: kept.url}};
  }
  return {...visible, [STORED_FILE_KEY]: {filename, mimeType, url: fileData}};
};
