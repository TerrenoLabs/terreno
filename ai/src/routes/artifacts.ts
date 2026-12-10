import {
  APIError,
  authenticateMiddleware,
  getOrgContext,
  type JSONValue,
  logger,
  modelRouter,
  ORGANIZATION_ID_HEADER,
  orgContextMiddleware,
  type PermissionMethod,
  Permissions,
  z,
} from "@terreno/api";
import type express from "express";
import mongoose from "mongoose";

import {ARTIFACT_NAME_MAX_LENGTH, Artifact} from "../models/artifact";
import {ArtifactVersion} from "../models/artifactVersion";
import {generateArtifact} from "../service/artifactGeneration";
import type {FileStorageService} from "../service/fileStorage";
import type {ArtifactsOptions, ImageGenerationOptions} from "../types";
import {
  ARTIFACT_KINDS,
  type ArtifactDocument,
  type ArtifactResponse,
  type ArtifactVersionDocument,
  type ArtifactVersionResponse,
} from "../types/artifacts";

export const ARTIFACTS_PATH = "/gpt/artifacts";

const MAX_PROMPT_LENGTH = 4000;

export interface ArtifactRouteOptions {
  artifacts: ArtifactsOptions;
  fileStorageService: FileStorageService;
  imageGeneration?: ImageGenerationOptions;
  openApiOptions?: Record<string, unknown>;
}

interface ArtifactUser {
  _id?: mongoose.Types.ObjectId | string;
  id?: string;
}

const generateBodySchema = z
  .object({
    description: z.string().trim().max(2000).optional().describe("What the artifact is for"),
    kind: z
      .enum(ARTIFACT_KINDS)
      .describe("image or design (drawn as PNG); template and character are not generated yet"),
    name: z
      .string()
      .trim()
      .min(1)
      .max(ARTIFACT_NAME_MAX_LENGTH)
      .describe("Unique per workspace (or personal library) and kind, ignoring case"),
    prompt: z.string().min(1).max(MAX_PROMPT_LENGTH).describe("What the artifact should show"),
  })
  .strict();

const versionResponseSchema = z.object({
  _id: z.string(),
  displayUrl: z.string().optional().describe("Signed URL, valid for an hour; never stored"),
  mimeType: z.string(),
  model: z.string(),
  prompt: z.string(),
  version: z.number(),
});

const artifactResponseSchema = z.object({
  _id: z.string(),
  currentVersion: versionResponseSchema.nullable(),
  description: z.string(),
  kind: z.enum(ARTIFACT_KINDS),
  name: z.string(),
  organizationId: z.string().nullable(),
  ownerId: z.string(),
  visibility: z.enum(["workspace", "restricted"]),
});

const userObjectId = (user: ArtifactUser | undefined): mongoose.Types.ObjectId | undefined => {
  const raw = user?._id ?? user?.id;
  return raw ? new mongoose.Types.ObjectId(String(raw)) : undefined;
};

/** The org of the request's org context, or null for a personal-library request. */
const contextOrganizationId = (): mongoose.Types.ObjectId | null =>
  getOrgContext()?.organization?._id ?? null;

/** T1: only the owner reads or deletes an artifact. T2 replaces this with resolveArtifactRole. */
const isArtifactOwner: PermissionMethod<ArtifactDocument> = (_method, user, artifact) => {
  if (!artifact) {
    return true;
  }
  return Boolean(user?.id && String(artifact.ownerId) === String(user.id));
};

const serializeVersion = async (
  version: ArtifactVersionDocument,
  fileStorageService: FileStorageService
): Promise<ArtifactVersionResponse> => {
  let displayUrl: string | undefined;
  if (version.gcsKey) {
    try {
      displayUrl = await fileStorageService.getSignedUrl(version.gcsKey);
    } catch (error) {
      logger.warn("Failed to sign an artifact URL", {
        error,
        versionId: String(version._id),
      });
    }
  }
  return {
    _id: String(version._id),
    ...(displayUrl ? {displayUrl} : {}),
    mimeType: version.mimeType,
    model: version.aiModel,
    prompt: version.prompt,
    version: version.version,
  };
};

const serializeArtifact = (
  artifact: ArtifactDocument,
  currentVersion: ArtifactVersionResponse | null
): ArtifactResponse => ({
  _id: String(artifact._id),
  currentVersion,
  description: artifact.description ?? "",
  kind: artifact.kind,
  name: artifact.name,
  organizationId: artifact.organizationId ? String(artifact.organizationId) : null,
  ownerId: String(artifact.ownerId),
  visibility: artifact.visibility,
});

/** Serializes artifacts with their current versions, loaded in one query and signed per call. */
const serializeArtifacts = async (
  artifacts: ArtifactDocument[],
  fileStorageService: FileStorageService
): Promise<ArtifactResponse[]> => {
  const versionIds = artifacts
    .map((artifact) => artifact.currentVersionId)
    .filter((id): id is mongoose.Types.ObjectId => Boolean(id));
  const versions = versionIds.length ? await ArtifactVersion.find({_id: {$in: versionIds}}) : [];
  const versionsById = new Map(versions.map((version) => [String(version._id), version]));
  return Promise.all(
    artifacts.map(async (artifact) => {
      const version = artifact.currentVersionId
        ? versionsById.get(String(artifact.currentVersionId))
        : undefined;
      return serializeArtifact(
        artifact,
        version ? await serializeVersion(version, fileStorageService) : null
      );
    })
  );
};

/**
 * Mounts the artifact library at `/gpt/artifacts`: `POST /generate`, `GET /`, `GET /:id`, and
 * `DELETE /:id` (soft delete). Every route needs a signed-in user.
 */
export const addArtifactRoutes = (router: express.Router, options: ArtifactRouteOptions): void => {
  const {artifacts, fileStorageService, imageGeneration, openApiOptions} = options;

  // Without organizations the header is dropped, so orgContextMiddleware never looks it up.
  const ignoreOrgHeaderWhenOff: express.RequestHandler = (req, _res, next) => {
    if (!artifacts.organizations) {
      delete req.headers[ORGANIZATION_ID_HEADER];
    }
    next();
  };

  const registration = modelRouter(ARTIFACTS_PATH, Artifact, {
    ...openApiOptions,
    collectionActions: {
      generate: {
        body: generateBodySchema,
        description:
          "Creates a named artifact and draws its first version with the image model. " +
          "Counts toward the caller's hourly generation cap.",
        handler: async ({body, req, user}) => {
          const userId = userObjectId(user as ArtifactUser | undefined);
          if (!userId) {
            throw new APIError({status: 401, title: "Unauthorized"});
          }
          const {artifact, version} = await generateArtifact({
            fileStorageService,
            imageGeneration,
            input: body as z.infer<typeof generateBodySchema>,
            options: artifacts,
            organizationId: contextOrganizationId(),
            req,
            userId,
          });
          return serializeArtifact(
            artifact,
            await serializeVersion(version, fileStorageService)
          ) as unknown as z.infer<typeof artifactResponseSchema>;
        },
        method: "POST",
        permissions: [Permissions.IsAuthenticated],
        response: artifactResponseSchema,
        status: 201,
        summary: "Generate a named artifact from a prompt",
      },
    },
    permissions: {
      create: [],
      delete: [Permissions.IsAuthenticated, isArtifactOwner],
      list: [Permissions.IsAuthenticated],
      read: [Permissions.IsAuthenticated, isArtifactOwner],
      update: [],
    },
    queryFields: ["kind"],
    queryFilter: (user) => ({
      organizationId: contextOrganizationId(),
      ownerId: user?.id,
    }),
    responseHandler: async (value) => {
      if (Array.isArray(value)) {
        return (await serializeArtifacts(value, fileStorageService)) as unknown as JSONValue;
      }
      const [artifact] = await serializeArtifacts([value], fileStorageService);
      return artifact as unknown as JSONValue;
    },
    sort: "-created",
  });

  router.use(
    ARTIFACTS_PATH,
    authenticateMiddleware(),
    ignoreOrgHeaderWhenOff,
    orgContextMiddleware({required: false})
  );
  router.use(registration.path, registration.router);
};
