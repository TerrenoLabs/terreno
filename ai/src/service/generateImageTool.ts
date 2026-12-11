import {randomUUID} from "node:crypto";

import {logger, z} from "@terreno/api";
import {generateText, type LanguageModel, type Tool, tool, zodSchema} from "ai";
import type express from "express";
import type mongoose from "mongoose";

import {FileAttachment} from "../models/fileAttachment";
import type {GptRouteOptions, ImageGenerationOptions} from "../types";
import {GENERATE_IMAGE_TOOL_DESCRIPTION} from "./prompts";
import {safeErrorName, uploadToStorage} from "./safeLog";
import {findVisibleSkill} from "./skills";

export const GENERATE_IMAGE_TOOL_NAME = "generate_image";

const DEFAULT_MAX_CALLS_PER_TURN = 4;

/** Gemini image models return only text unless the request asks for image output too. */
export const IMAGE_OUTPUT_PROVIDER_OPTIONS = {
  google: {responseModalities: ["TEXT", "IMAGE"]},
  vertex: {responseModalities: ["TEXT", "IMAGE"]},
};

/**
 * Whether a model id names a Gemini image-output model: an id with `image` in it (such as
 * `gemini-3-pro-image`) or a Nano Banana id (such as `gemini-nano-banana-2.1`). These models
 * take no tools and need `IMAGE_OUTPUT_PROVIDER_OPTIONS` to return images.
 */
export const isImageOutputModel = (modelId: string | undefined): boolean => {
  if (!modelId) {
    return false;
  }
  return modelId.includes("image") || modelId.includes("nano-banana");
};

/**
 * An image a durable `generate_image` call made, kept in its recorded result beside what the model
 * sees: the URL the history stores (a storage URL or a `data:` URL, never a signed one) and the
 * storage key. Streams sign `gcsKey` when they send it; the model and history results never get it.
 */
export interface StoredGeneratedImage {
  gcsKey?: string;
  mimeType: string;
  url: string;
}

const STORED_IMAGE_KEY = "storedImage";

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** The stored image a durable `generate_image` result carries, if any. */
export const storedImageOf = (result: unknown): StoredGeneratedImage | undefined => {
  const image = asRecord(asRecord(result)?.[STORED_IMAGE_KEY]);
  if (typeof image?.url !== "string" || typeof image.mimeType !== "string") {
    return undefined;
  }
  return {
    ...(typeof image.gcsKey === "string" ? {gcsKey: image.gcsKey} : {}),
    mimeType: image.mimeType,
    url: image.url,
  };
};

/** A tool result as the model and the chat see it: without a stored image's URL or bytes. */
export const withoutStoredImage = (result: unknown): unknown => {
  const record = asRecord(result);
  if (!record || !(STORED_IMAGE_KEY in record)) {
    return result;
  }
  const {[STORED_IMAGE_KEY]: _stored, ...visible} = record;
  return visible;
};

/** A result with the image its call made kept beside it, for the durable engine to record. */
export const withStoredImage = (result: unknown, image: StoredGeneratedImage): unknown => ({
  ...asRecord(result),
  [STORED_IMAGE_KEY]: image,
});

const MAX_PROMPT_LENGTH = 4000;
const MAX_REFERENCES = 4;
const SKILL_REF_PATTERN = /^skill:([a-z0-9-]{1,64})\/(.+)$/;
const ATTACHMENT_REF_PATTERN = /^attachment:(.+)$/;

const IMAGE_ERRORS = {
  generationFailed: "Image generation failed",
  limitReached: "Image limit reached for this turn",
  noImage: "The image model returned no image",
  unknownReference: (ref: string): string => `Unknown reference: ${ref}`,
};

/**
 * An image the tool made. `url` is what the history stores; `displayUrl` is what the client is
 * sent now. They differ only for a stored image, whose signed URL must not be saved in history.
 */
interface ToolGeneratedImage {
  displayUrl: string;
  gcsKey?: string;
  mimeType: string;
  url: string;
}

// Validated at runtime, so a malformed call never reaches storage or the paid image model.
const generateImageInputSchema = z
  .object({
    prompt: z.string().min(1).max(MAX_PROMPT_LENGTH).describe("What the image should show"),
    references: z
      .array(z.string())
      .max(MAX_REFERENCES)
      .optional()
      .describe("Reference images: skill:<name>/<filename> or attachment:<key> refs"),
  })
  .strict();

type GenerateImageInput = z.infer<typeof generateImageInputSchema>;

type GenerateImageResult = {images: {id: string; mimeType: string}[]} | {error: string};

interface ReferenceImage {
  bytes: Buffer;
  mimeType: string;
}

type FileStorage = GptRouteOptions["fileStorageService"];

const isImageType = (mimeType: string | undefined): mimeType is string =>
  typeof mimeType === "string" && mimeType.startsWith("image/");

/**
 * The bytes of one reference, read server-side through storage. Only a visible skill's image
 * file or an image the caller uploaded resolves; anything else, a raw URL included, does not.
 */
const resolveReference = async ({
  fileStorageService,
  ref,
  userId,
}: {
  fileStorageService: FileStorage;
  ref: string;
  userId: mongoose.Types.ObjectId;
}): Promise<ReferenceImage | undefined> => {
  if (!fileStorageService) {
    return undefined;
  }
  const skillMatch = SKILL_REF_PATTERN.exec(ref);
  if (skillMatch) {
    const skill = await findVisibleSkill({name: skillMatch[1], userId});
    const file = skill?.files?.find((candidate) => candidate.filename === skillMatch[2]);
    if (!file || !isImageType(file.mimeType)) {
      return undefined;
    }
    return {bytes: await fileStorageService.download(file.gcsKey), mimeType: file.mimeType};
  }
  const attachmentMatch = ATTACHMENT_REF_PATTERN.exec(ref);
  if (attachmentMatch) {
    const attachment = await FileAttachment.findOneOrNone({
      deleted: false,
      gcsKey: attachmentMatch[1],
      userId,
    });
    if (!attachment || !isImageType(attachment.mimeType)) {
      return undefined;
    }
    return {
      bytes: await fileStorageService.download(attachment.gcsKey),
      mimeType: attachment.mimeType,
    };
  }
  return undefined;
};

/** The style prompt for this request; a lookup that throws is logged and treated as empty. */
const resolveStylePrompt = async ({
  req,
  stylePrompt,
  userId,
}: {
  req: express.Request | undefined;
  stylePrompt: ImageGenerationOptions["stylePrompt"];
  userId: mongoose.Types.ObjectId;
}): Promise<string> => {
  try {
    const value =
      typeof stylePrompt === "function" ? await stylePrompt({req, userId}) : stylePrompt;
    return value?.trim() ?? "";
  } catch (error) {
    logger.warn("Image style prompt lookup failed; generating without it", {
      error: error instanceof Error ? error.message : String(error),
    });
    return "";
  }
};

/** Stores the image when storage can upload, so the history keeps a key instead of the bytes. */
export const saveImage = async ({
  base64,
  fileStorageService,
  mimeType,
  userId,
}: {
  base64: string;
  fileStorageService: FileStorage;
  mimeType: string;
  userId: mongoose.Types.ObjectId;
}): Promise<ToolGeneratedImage & {id: string}> => {
  if (!fileStorageService || !("upload" in fileStorageService)) {
    const url = `data:${mimeType};base64,${base64}`;
    return {displayUrl: url, id: randomUUID(), mimeType, url};
  }
  const extension = mimeType.split("/")[1]?.replace(/[^a-z0-9]/g, "") || "png";
  const uploaded = await uploadToStorage({
    upload: () =>
      fileStorageService.upload({
        buffer: Buffer.from(base64, "base64"),
        filename: `generated-${randomUUID()}.${extension}`,
        keyPrefix: "generated",
        mimeType,
        userId,
      }),
  });
  return {
    displayUrl: await fileStorageService.getSignedUrl(uploaded.gcsKey),
    gcsKey: uploaded.gcsKey,
    id: uploaded.id,
    mimeType,
    url: uploaded.url,
  };
};

/**
 * The built-in `generate_image` tool for one turn, or undefined when image generation is off or
 * the host has no image model for this request. Every call counts toward `maxCallsPerTurn`; `onImage` emits and records every image made.
 * `req` is the HTTP request on the in-request engine; a durable turn has none and passes the
 * chat's per-request `apiKey` instead, with `callNumber`, which numbers each call within its turn
 * from what the turn has stored, so the limit holds however often the tool is rebuilt.
 */
export const createGenerateImageTool = ({
  apiKey,
  callNumber,
  fileStorageService,
  imageGeneration,
  onImage,
  req,
  userId,
}: {
  apiKey?: string;
  callNumber?: (toolCallId: string) => Promise<number>;
  fileStorageService: FileStorage;
  imageGeneration: ImageGenerationOptions | undefined;
  onImage: (image: ToolGeneratedImage) => void;
  req?: express.Request;
  userId: mongoose.Types.ObjectId | undefined;
}): Tool | undefined => {
  if (!imageGeneration || !userId) {
    return undefined;
  }
  const model: LanguageModel | undefined = imageGeneration.model({
    ...(apiKey ? {apiKey} : {}),
    modelId: imageGeneration.modelId,
    req,
    userId,
  });
  if (!model) {
    return undefined;
  }
  const maxCalls = imageGeneration.maxCallsPerTurn ?? DEFAULT_MAX_CALLS_PER_TURN;
  let callCount = 0;

  return tool({
    description: GENERATE_IMAGE_TOOL_DESCRIPTION,
    execute: async (
      {prompt, references = []}: GenerateImageInput,
      {toolCallId}
    ): Promise<GenerateImageResult> => {
      // Counted before any other await, so parallel calls in one step cannot all pass the limit.
      callCount += 1;
      const number = callNumber ? await callNumber(toolCallId) : callCount;
      if (number > maxCalls) {
        return {error: IMAGE_ERRORS.limitReached};
      }
      try {
        const referenceImages: ReferenceImage[] = [];
        for (const ref of references) {
          const image = await resolveReference({fileStorageService, ref, userId});
          if (!image) {
            return {error: IMAGE_ERRORS.unknownReference(ref)};
          }
          referenceImages.push(image);
        }

        const style = await resolveStylePrompt({
          req,
          stylePrompt: imageGeneration.stylePrompt,
          userId,
        });
        const result = await generateText({
          messages: [
            {
              content: [
                {text: style ? `${style}\n\n${prompt}` : prompt, type: "text"},
                ...referenceImages.map((image) => ({
                  image: image.bytes,
                  mediaType: image.mimeType,
                  type: "image" as const,
                })),
              ],
              role: "user",
            },
          ],
          model,
          providerOptions: IMAGE_OUTPUT_PROVIDER_OPTIONS,
        });
        const file = result.files.find((candidate) => isImageType(candidate.mediaType));
        if (!file) {
          return {error: IMAGE_ERRORS.noImage};
        }
        const {id, ...image} = await saveImage({
          base64: file.base64,
          fileStorageService,
          mimeType: file.mediaType,
          userId,
        });
        onImage(image);
        return {images: [{id, mimeType: image.mimeType}]};
      } catch (error) {
        logger.error("generate_image failed; returning an error result so the turn can finish", {
          error: safeErrorName(error),
        });
        return {error: IMAGE_ERRORS.generationFailed};
      }
    },
    inputSchema: zodSchema(generateImageInputSchema),
  });
};
