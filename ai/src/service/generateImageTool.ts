import {randomUUID} from "node:crypto";

import {logger, z} from "@terreno/api";
import {generateText, type LanguageModel, type Tool, tool, zodSchema} from "ai";
import type express from "express";
import type mongoose from "mongoose";

import {FileAttachment} from "../models/fileAttachment";
import type {GptRouteOptions, ImageGenerationOptions} from "../types";
import {GENERATE_IMAGE_TOOL_DESCRIPTION} from "./prompts";
import {findVisibleSkill} from "./skills";

export const GENERATE_IMAGE_TOOL_NAME = "generate_image";

const DEFAULT_MAX_CALLS_PER_TURN = 4;

/** Returned by every image-producing tool once the turn's shared limit is used up. */
export const IMAGE_LIMIT_REACHED_ERROR = "Image limit reached for this turn";

/**
 * The image-producing calls one turn may still make, shared by `generate_image` and the artifact
 * tools. `take` claims one call synchronously, so parallel calls in one step cannot all pass.
 */
export interface TurnImageBudget {
  take: () => boolean;
}

export const createTurnImageBudget = (
  imageGeneration: ImageGenerationOptions | undefined
): TurnImageBudget => {
  const maxCalls = imageGeneration?.maxCallsPerTurn ?? DEFAULT_MAX_CALLS_PER_TURN;
  let callCount = 0;
  return {
    take: () => {
      if (callCount >= maxCalls) {
        return false;
      }
      callCount += 1;
      return true;
    },
  };
};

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
const MAX_PROMPT_LENGTH = 4000;
const MAX_REFERENCES = 4;
const SKILL_REF_PATTERN = /^skill:([a-z0-9-]{1,64})\/(.+)$/;
const ATTACHMENT_REF_PATTERN = /^attachment:(.+)$/;

const IMAGE_ERRORS = {
  generationFailed: "Image generation failed",
  limitReached: IMAGE_LIMIT_REACHED_ERROR,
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

export interface ReferenceImage {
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
}: {
  req: express.Request;
  stylePrompt: ImageGenerationOptions["stylePrompt"];
}): Promise<string> => {
  try {
    const value = typeof stylePrompt === "function" ? await stylePrompt({req}) : stylePrompt;
    return value?.trim() ?? "";
  } catch (error) {
    logger.warn("Image style prompt lookup failed; generating without it", {
      error: error instanceof Error ? error.message : String(error),
    });
    return "";
  }
};

/**
 * One call to an image-output model: the style prompt (if any), the prompt, and reference
 * images in; the first image file out, or undefined when the model returned none. Shared by the
 * `generate_image` tool and artifact generation.
 */
export const generateImageFile = async (
  options: GenerateImageFilesOptions
): Promise<{base64: string; mediaType: string} | undefined> => {
  const {files} = await generateImageFiles(options);
  const file = files.find((candidate) => isImageType(candidate.mediaType));
  return file ? {base64: file.base64, mediaType: file.mediaType} : undefined;
};

export interface GenerateImageFilesOptions {
  model: LanguageModel;
  prompt: string;
  /** Defaults to `IMAGE_OUTPUT_PROVIDER_OPTIONS`. */
  providerOptions?: Parameters<typeof generateText>[0]["providerOptions"];
  referenceImages?: ReferenceImage[];
  req: express.Request;
  stylePrompt: ImageGenerationOptions["stylePrompt"];
}

/**
 * One call to an image-output model, returning every file and the text it produced. Callers that
 * need a particular output (such as SVG) pick from `files` and `text` themselves.
 */
export const generateImageFiles = async ({
  model,
  prompt,
  providerOptions = IMAGE_OUTPUT_PROVIDER_OPTIONS,
  referenceImages = [],
  req,
  stylePrompt,
}: GenerateImageFilesOptions): Promise<{
  files: {base64: string; mediaType: string}[];
  text: string;
}> => {
  const style = await resolveStylePrompt({req, stylePrompt});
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
    providerOptions,
  });
  return {
    files: result.files.map((file) => ({base64: file.base64, mediaType: file.mediaType})),
    text: result.text,
  };
};

/** Stores the image when storage can upload, so the history keeps a key instead of the bytes. */
const saveImage = async ({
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
  const uploaded = await fileStorageService.upload({
    buffer: Buffer.from(base64, "base64"),
    filename: `generated-${randomUUID()}.${extension}`,
    keyPrefix: "generated",
    mimeType,
    userId,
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
 * the host has no image model for this request. Every call counts toward `maxCallsPerTurn`
 * (shared with the artifact tools through `budget`); `onImage` emits and records every image made.
 */
export const createGenerateImageTool = ({
  budget,
  fileStorageService,
  imageGeneration,
  onImage,
  req,
  userId,
}: {
  /** The turn's shared image budget; defaults to one of this tool's own. */
  budget?: TurnImageBudget;
  fileStorageService: FileStorage;
  imageGeneration: ImageGenerationOptions | undefined;
  onImage: (image: ToolGeneratedImage) => void;
  req: express.Request;
  userId: mongoose.Types.ObjectId | undefined;
}): Tool | undefined => {
  if (!imageGeneration || !userId) {
    return undefined;
  }
  const model: LanguageModel | undefined = imageGeneration.model({
    modelId: imageGeneration.modelId,
    req,
  });
  if (!model) {
    return undefined;
  }
  const imageBudget = budget ?? createTurnImageBudget(imageGeneration);

  return tool({
    description: GENERATE_IMAGE_TOOL_DESCRIPTION,
    execute: async ({
      prompt,
      references = [],
    }: GenerateImageInput): Promise<GenerateImageResult> => {
      // Counted before any await, so parallel calls in one step cannot all pass the limit.
      if (!imageBudget.take()) {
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

        const file = await generateImageFile({
          model,
          prompt,
          referenceImages,
          req,
          stylePrompt: imageGeneration.stylePrompt,
        });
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
          error,
        });
        return {error: IMAGE_ERRORS.generationFailed};
      }
    },
    inputSchema: zodSchema(generateImageInputSchema),
  });
};
