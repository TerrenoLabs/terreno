import {APIError, logger} from "@terreno/api";
import type express from "express";
import {DateTime} from "luxon";
import mongoose from "mongoose";

import {
  ARTIFACT_NAME_COLLATION,
  ARTIFACT_NAME_TAKEN,
  Artifact,
  artifactScopeKey,
} from "../models/artifact";
import {ArtifactVersion} from "../models/artifactVersion";
import type {ArtifactsOptions, ImageGenerationOptions} from "../types";
import type {ArtifactDocument, ArtifactKind, ArtifactVersionDocument} from "../types/artifacts";
import type {OwnedObjectStorage} from "./fileStorage";
import {generateImageFile} from "./generateImageTool";

export const DEFAULT_MAX_GENERATIONS_PER_HOUR = 60;

/** Kinds `generate` draws as a PNG with the image model; the rest arrive with T6. */
const IMAGE_MODEL_KINDS: ArtifactKind[] = ["image", "design"];

const ARTIFACT_ERRORS = {
  generationFailed: "Image generation failed",
  limitReached: "Generation limit reached, try again later",
  noImage: "The image model returned no image",
  notConfigured: "Image generation is not configured",
  storeFailed: "Could not store the artifact",
  unsupportedKind: "This kind cannot be generated yet",
};

export interface GenerateArtifactInput {
  description?: string;
  kind: ArtifactKind;
  name: string;
  prompt: string;
}

const extensionFor = (mimeType: string): string =>
  mimeType.split("/")[1]?.replace(/[^a-z0-9]/g, "") || "png";

/** Throws 429 when the user already made `max` versions in the last hour. */
const assertUnderHourlyCap = async ({
  max,
  userId,
}: {
  max: number;
  userId: mongoose.Types.ObjectId;
}): Promise<void> => {
  const since = DateTime.now().minus({hours: 1}).toJSDate();
  const count = await ArtifactVersion.countDocuments({created: {$gte: since}, createdBy: userId});
  if (count >= max) {
    throw new APIError({status: 429, title: ARTIFACT_ERRORS.limitReached});
  }
};

/** Throws 409 when a live artifact in the same scope and kind has the name, ignoring case. */
const assertNameFree = async ({
  kind,
  name,
  scopeKey,
}: {
  kind: ArtifactKind;
  name: string;
  scopeKey: string;
}): Promise<void> => {
  const existing = await Artifact.exists({deleted: false, kind, name, scopeKey}).collation(
    ARTIFACT_NAME_COLLATION
  );
  if (existing) {
    throw new APIError({status: 409, title: ARTIFACT_NAME_TAKEN});
  }
};

/** Removes an artifact whose first version never landed, so its name is free again. */
const discardArtifact = async (artifact: ArtifactDocument): Promise<void> => {
  try {
    await Artifact.deleteOne({_id: artifact._id});
  } catch (error) {
    logger.error("Failed to remove an artifact after its generation failed", {
      artifactId: String(artifact._id),
      error,
    });
  }
};

/**
 * Creates a named artifact and its first version from a prompt. Order: kind, hourly cap, name,
 * then the Artifact (reserving the name), the paid model call, storage, and the version. Any
 * failure after the Artifact is saved removes it again.
 */
export const generateArtifact = async ({
  fileStorageService,
  imageGeneration,
  input,
  options,
  organizationId,
  req,
  userId,
}: {
  fileStorageService: OwnedObjectStorage;
  imageGeneration: ImageGenerationOptions | undefined;
  input: GenerateArtifactInput;
  options: ArtifactsOptions;
  organizationId: mongoose.Types.ObjectId | null;
  req: express.Request;
  userId: mongoose.Types.ObjectId;
}): Promise<{artifact: ArtifactDocument; version: ArtifactVersionDocument}> => {
  if (!IMAGE_MODEL_KINDS.includes(input.kind)) {
    throw new APIError({status: 400, title: ARTIFACT_ERRORS.unsupportedKind});
  }
  if (!imageGeneration) {
    throw new APIError({status: 503, title: ARTIFACT_ERRORS.notConfigured});
  }
  const model = imageGeneration.model({modelId: imageGeneration.modelId, req});
  if (!model) {
    throw new APIError({status: 503, title: ARTIFACT_ERRORS.notConfigured});
  }

  await assertUnderHourlyCap({
    max: options.maxGenerationsPerHour ?? DEFAULT_MAX_GENERATIONS_PER_HOUR,
    userId,
  });
  await assertNameFree({
    kind: input.kind,
    name: input.name.trim(),
    scopeKey: artifactScopeKey({organizationId, ownerId: userId}),
  });

  const artifact = new Artifact({
    _id: new mongoose.Types.ObjectId(),
    description: input.description,
    kind: input.kind,
    name: input.name,
    organizationId,
    ownerId: userId,
    // Org artifacts are visible to the workspace by default (Q7); personal ones stay private.
    visibility: organizationId ? "workspace" : "restricted",
  });
  await artifact.save();

  let file: {base64: string; mediaType: string} | undefined;
  try {
    file = await generateImageFile({
      model,
      prompt: input.prompt,
      req,
      stylePrompt: imageGeneration.stylePrompt,
    });
  } catch (error) {
    await discardArtifact(artifact);
    throw new APIError({cause: error, status: 502, title: ARTIFACT_ERRORS.generationFailed});
  }
  if (!file) {
    await discardArtifact(artifact);
    throw new APIError({status: 502, title: ARTIFACT_ERRORS.noImage});
  }

  const versionNumber = 1;
  const gcsKey = `artifacts/${artifact._id}/v${versionNumber}.${extensionFor(file.mediaType)}`;
  try {
    await fileStorageService.storeObject({
      buffer: Buffer.from(file.base64, "base64"),
      filename: `v${versionNumber}.${extensionFor(file.mediaType)}`,
      gcsKey,
      mimeType: file.mediaType,
      userId,
    });
  } catch (error) {
    await discardArtifact(artifact);
    throw new APIError({cause: error, status: 500, title: ARTIFACT_ERRORS.storeFailed});
  }

  try {
    const version = await ArtifactVersion.create({
      aiModel: imageGeneration.modelId,
      artifactId: artifact._id,
      createdBy: userId,
      gcsKey,
      mimeType: file.mediaType,
      prompt: input.prompt,
      version: versionNumber,
    });
    artifact.currentVersionId = version._id;
    await artifact.save();
    logger.info("Generated artifact", {
      artifactId: String(artifact._id),
      kind: artifact.kind,
      model: imageGeneration.modelId,
    });
    return {artifact, version};
  } catch (error) {
    await discardArtifact(artifact);
    await fileStorageService.delete(gcsKey).catch((deleteError: unknown) => {
      logger.warn(`Failed to delete artifact file ${gcsKey}: ${String(deleteError)}`);
    });
    throw error;
  }
};
