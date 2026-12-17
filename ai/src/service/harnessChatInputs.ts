import type {AskFileRef, AskResponse} from "@terreno/blocks";
import type {JSONValue} from "ai";
import type mongoose from "mongoose";

import {
  dropAttachmentPieces,
  keepAttachmentInPieces,
  loadAttachmentPieces,
} from "../harness/attachmentPieces";
import {FileAttachment} from "../models/fileAttachment";
import type {GptRouteOptions} from "../types";
import {
  GPT_CHAT_AGENT_NAME,
  type HarnessFilePart,
  type HarnessModelInputLoader,
  type HarnessToolResultPart,
} from "../types/harness";
import {askFilesModelOutput, decodeDataUrl, loadUpload, type ResolvedAskFile} from "./askFiles";
import {askToolName} from "./asks";
import {ownedUploadKeys, replyImagesOf} from "./chatTurn";
import {
  IMAGE_OUTPUT_PROVIDER_OPTIONS,
  isImageOutputModel,
  saveImage,
  storedImageOf,
  withoutStoredImage,
} from "./generateImageTool";
import {unloadedAskUploadsNote} from "./prompts";
import {aiLog, chatError, fileLogRef, logFailureRef, uploadToStorage} from "./safeLog";
import {isConversationClosed, storedFileOf, withoutStoredFile} from "./toolFiles";

type FileStorage = NonNullable<GptRouteOptions["fileStorageService"]>;

/** The bytes of a kept answer file: its pieces, or (kept by an earlier version) a data URL. */
const keptFileBytes = async ({
  conversationId,
  part,
}: {
  conversationId: mongoose.Types.ObjectId;
  part: HarnessFilePart | undefined;
}): Promise<Uint8Array | undefined> =>
  (await loadAttachmentPieces({conversationId, part})) ?? decodeDataUrl(part?.data ?? "");

/** The id of the upload `upload` made, read back from its record when the service returns none. */
const uploadIdOf = async ({
  gcsKey,
  id,
}: {
  gcsKey: string;
  id?: string;
}): Promise<string | undefined> => {
  if (id) {
    return id;
  }
  const attachment = await FileAttachment.findOneOrNone({deleted: false, gcsKey});
  return attachment ? String(attachment._id) : undefined;
};

/**
 * Gives each file of an accepted `files` answer a reference that outlives this process. With
 * storage that can upload, and uploads on for the request, a file sent as a data URL is uploaded
 * and named by its `fileId`.
 * Otherwise its bytes are kept in `HarnessAttachmentPiece` pieces, named beside the tool result
 * (never in it, so nothing projects or replays them), where only the answering turn's loader
 * reads them.
 *
 * A chat a delete has closed gets none of the files: the answer is refused as the closed chat's
 * submit would refuse it, before any upload or pieces write. The check runs again after the
 * pieces are written, since a delete closes the chat before it drops its pieces, so pieces
 * written after that drop are always seen closed and dropped here (D86).
 */
export const storeAnswerFiles = async ({
  canUpload,
  conversationId,
  files,
  fileStorageService,
  userId,
}: {
  /** False when the host turned uploads off for this request: no file goes to storage. */
  canUpload: boolean;
  /** The conversation the answer is for, which owns any pieces kept for it. */
  conversationId: mongoose.Types.ObjectId;
  files: ResolvedAskFile[];
  fileStorageService: GptRouteOptions["fileStorageService"];
  userId: mongoose.Types.ObjectId | undefined;
}): Promise<{attachments: HarnessFilePart[]; files: ResolvedAskFile[]}> => {
  const attachments: HarnessFilePart[] = [];
  const stored: ResolvedAskFile[] = [];
  const closedChatError = (): Error => chatError({status: 404, title: "Conversation not found"});
  for (const file of files) {
    if (file.fileId !== undefined) {
      stored.push(file);
      continue;
    }
    if (await isConversationClosed(conversationId)) {
      await dropAttachmentPieces({parts: attachments});
      throw closedChatError();
    }
    if (canUpload && fileStorageService && "upload" in fileStorageService && userId) {
      const uploaded = await uploadToStorage({
        upload: () =>
          fileStorageService.upload({
            buffer: Buffer.from(file.bytes),
            filename: file.filename,
            mimeType: file.mimeType,
            userId,
          }),
      });
      const fileId = await uploadIdOf(uploaded as {gcsKey: string; id?: string});
      if (fileId) {
        stored.push({...file, fileId});
        continue;
      }
    }
    attachments.push(
      await keepAttachmentInPieces({
        bytes: file.bytes,
        conversationId,
        filename: file.filename,
        mediaType: file.mimeType,
      })
    );
    stored.push(file);
  }
  if (attachments.length > 0 && (await isConversationClosed(conversationId))) {
    await dropAttachmentPieces({parts: attachments});
    throw closedChatError();
  }
  return {attachments, files: stored};
};

/** A stored attachment's source for one request: a fresh signed URL, else its bytes. */
const loadStoredFile = async ({
  fileStorageService,
  gcsKey,
  ownerId,
}: {
  fileStorageService: FileStorage | undefined;
  gcsKey: string;
  ownerId: mongoose.Types.ObjectId | undefined;
}): Promise<string | Uint8Array | undefined> => {
  if (!fileStorageService) {
    return undefined;
  }
  if (!(await ownedUploadKeys([gcsKey], ownerId)).has(gcsKey)) {
    aiLog.warn("Not loading a stored attachment the conversation owner did not upload", {
      fileRef: fileLogRef(gcsKey),
    });
    return undefined;
  }
  try {
    if ("getSignedUrl" in fileStorageService) {
      return await fileStorageService.getSignedUrl(gcsKey);
    }
    return new Uint8Array(await fileStorageService.download(gcsKey));
  } catch (error: unknown) {
    logFailureRef({
      context: {fileRef: fileLogRef(gcsKey)},
      error,
      level: "warn",
      message: "Could not load a stored attachment for the model",
    });
    return undefined;
  }
};

/** The model output of an accepted `files` answer recorded by the running turn, with its bytes. */
const loadAnsweredFiles = async ({
  conversationId,
  fileStorageService,
  ownerId,
  part,
}: {
  conversationId: mongoose.Types.ObjectId;
  fileStorageService: FileStorage | undefined;
  ownerId: mongoose.Types.ObjectId | undefined;
  part: HarnessToolResultPart;
}): ReturnType<NonNullable<HarnessModelInputLoader["loadToolResult"]>> => {
  const output = part.output as AskResponse | undefined;
  if (part.isError || part.toolName !== askToolName("files") || output?.action !== "accept") {
    return undefined;
  }
  const refs = (output.content as {files?: AskFileRef[]} | undefined)?.files ?? [];
  const kept = [...(part.attachments ?? [])];
  const loaded: ResolvedAskFile[] = [];
  const missing: AskFileRef[] = [];
  for (const ref of refs) {
    const bytes =
      ref.fileId !== undefined
        ? await loadUpload({fileId: ref.fileId, fileStorageService, userId: ownerId})
        : await keptFileBytes({conversationId, part: kept.shift()});
    if (bytes) {
      loaded.push({
        bytes,
        filename: ref.filename,
        mimeType: ref.mimeType,
        ...(ref.fileId === undefined ? {} : {fileId: ref.fileId}),
      });
    } else {
      missing.push(ref);
    }
  }
  const {value} = askFilesModelOutput(loaded);
  return {
    type: "content",
    value:
      missing.length > 0
        ? [...value, {text: unloadedAskUploadsNote(missing), type: "text"}]
        : value,
  };
};

/**
 * Loads what a chat turn's model request needs but the transcript only references: a stored
 * attachment by `gcsKey` (checked against the conversation's owner), and the files of a `files`
 * answer the running turn recorded. It runs on whichever instance runs the turn. A chat request
 * to an image-output model asks for image output, as on the in-request engine.
 */
export const createChatModelInputLoader = (options: GptRouteOptions): HarnessModelInputLoader => ({
  loadFile: async ({conversation, part}) =>
    part.gcsKey
      ? loadStoredFile({
          fileStorageService: options.fileStorageService,
          gcsKey: part.gcsKey,
          ownerId: conversation.userId,
        })
      : undefined,
  loadToolResult: async ({conversation, part}) =>
    loadAnsweredFiles({
      conversationId: conversation._id,
      fileStorageService: options.fileStorageService,
      ownerId: conversation.userId,
      part,
    }),
  providerOptions: ({conversation, modelId}) =>
    conversation.agent?.name === GPT_CHAT_AGENT_NAME && isImageOutputModel(modelId)
      ? IMAGE_OUTPUT_PROVIDER_OPTIONS
      : undefined,
  // An image result is sent by its id even when generate_image is no longer offered, so the
  // stored image (a data URL when nothing could store it) never reaches the model.
  storedToolResult: ({part}) =>
    storedImageOf(part.output) || storedFileOf(part.output)
      ? {
          type: "json",
          value: (withoutStoredFile(withoutStoredImage(part.output)) ?? null) as JSONValue,
        }
      : undefined,
  // Images a chat model returns inline are kept as the legacy engine picks them, uploaded under
  // generated/ when storage can, so the transcript holds a key rather than the bytes.
  storeOutputFiles: async ({conversation, files}) => {
    if (conversation.agent?.name !== GPT_CHAT_AGENT_NAME) {
      return undefined;
    }
    const images = replyImagesOf(
      files.map(({base64, mediaType, providerMetadata}) => ({
        file: {base64, mediaType},
        providerMetadata,
      }))
    );
    const ownerId = conversation.userId;
    return Promise.all(
      images.map(async ({base64, mediaType}): Promise<HarnessFilePart> => {
        const saved = ownerId
          ? await saveImage({
              base64,
              fileStorageService: options.fileStorageService,
              mimeType: mediaType,
              userId: ownerId,
            })
          : {mimeType: mediaType, url: `data:${mediaType};base64,${base64}`};
        return {
          ...("gcsKey" in saved && saved.gcsKey ? {gcsKey: saved.gcsKey} : {}),
          mediaType,
          type: "file",
          url: saved.url,
        };
      })
    );
  },
});
