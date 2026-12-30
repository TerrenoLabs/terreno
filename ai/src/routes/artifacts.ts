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

import {Artifact} from "../models/artifact";
import {ArtifactVersion} from "../models/artifactVersion";
import {
  type ArtifactAccessUser,
  artifactListFilter,
  hasArtifactRole,
  loadAccessResponses,
  resolveArtifactRole,
  shareArtifact,
} from "../service/artifactAccess";
import {
  generateArtifact,
  generateArtifactBodySchema as generateBodySchema,
  renderTemplateBodySchema as renderBodySchema,
  renderTemplateArtifact,
  reviseArtifact,
  reviseArtifactBodySchema as reviseBodySchema,
} from "../service/artifactGeneration";
import type {FileStorageService} from "../service/fileStorage";
import type {ArtifactsOptions, ImageGenerationOptions} from "../types";
import {
  ARTIFACT_ACCESS_ROLES,
  ARTIFACT_KINDS,
  ARTIFACT_VISIBILITIES,
  type ArtifactAccessResponse,
  type ArtifactDocument,
  type ArtifactResponse,
  type ArtifactRole,
  type ArtifactVersionDocument,
  type ArtifactVersionResponse,
} from "../types/artifacts";
import {type FileStorageServiceSource, resolveFileStorageService} from "./files";

const ARTIFACTS_PATH = "/gpt/artifacts";

export interface ArtifactRouteOptions {
  artifacts: ArtifactsOptions;
  /**
   * A storage service, or a function that returns the current one. With a function the routes
   * stay mounted (and in OpenAPI) and answer 503 `File storage is not configured` while it
   * returns `undefined`.
   */
  fileStorageService: FileStorageServiceSource;
  imageGeneration?: ImageGenerationOptions;
  openApiOptions?: Record<string, unknown>;
}

interface ArtifactUser {
  _id?: mongoose.Types.ObjectId | string;
  id?: string;
}

const shareBodySchema = z
  .object({
    access: z
      .array(
        z
          .object({
            email: z.string().trim().email().max(320).describe("Email of a registered user"),
            role: z.enum(ARTIFACT_ACCESS_ROLES).describe("viewer reads; editor also renames"),
          })
          .strict()
      )
      .max(100)
      .describe("The full access list; replaces the current one. Empty clears it."),
    visibility: z
      .enum(ARTIFACT_VISIBILITIES)
      .optional()
      .describe("workspace: every org member can view; restricted: only listed users"),
  })
  .strict();

/** Fields a plain PATCH may change; access and visibility change only through `share`. */
const UPDATABLE_FIELDS = new Set(["description", "name"]);

const versionResponseSchema = z.object({
  _id: z.string(),
  characterIds: z.array(z.string()).optional().describe("Characters used in this version"),
  displayUrl: z.string().optional().describe("Signed URL, valid for an hour; never stored"),
  mimeType: z.string(),
  model: z.string(),
  prompt: z.string(),
  sourceTemplateId: z.string().optional().describe("The template this version was rendered from"),
  svg: z.string().optional().describe("SVG markup, for SVG versions"),
  version: z.number(),
});

const versionListEntrySchema = versionResponseSchema.extend({
  created: z.string().describe("ISO timestamp"),
  createdBy: z.string().describe("The user whose request produced the version"),
});

const versionListResponseSchema = z.object({data: z.array(versionListEntrySchema)});

const artifactResponseSchema = z.object({
  _id: z.string(),
  access: z.array(
    z.object({email: z.string(), role: z.enum(ARTIFACT_ACCESS_ROLES), userId: z.string()})
  ),
  appearance: z.string().optional().describe("characters: what the character looks like"),
  currentVersion: versionResponseSchema.nullable(),
  description: z.string(),
  kind: z.enum(ARTIFACT_KINDS),
  name: z.string(),
  organizationId: z.string().nullable(),
  ownerId: z.string(),
  sourceTemplateId: z.string().optional().describe("rendered designs: the source template"),
  values: z.record(z.string(), z.string()).optional().describe("rendered designs: the values"),
  variables: z
    .array(
      z.object({
        default: z.string().optional(),
        kind: z.enum(["text", "color", "image", "character"]),
        label: z.string(),
        name: z.string(),
      })
    )
    .optional()
    .describe("templates: the declared variables"),
  visibility: z.enum(["workspace", "restricted"]),
});

const userObjectId = (user: ArtifactUser | undefined): mongoose.Types.ObjectId | undefined => {
  const raw = user?._id ?? user?.id;
  return raw ? new mongoose.Types.ObjectId(String(raw)) : undefined;
};

/** The org of the request's org context, or null for a personal-library request. */
const contextOrganizationId = (): mongoose.Types.ObjectId | null =>
  getOrgContext()?.organization?._id ?? null;

/**
 * Object-level permission: the caller's role on the artifact must be at least `minimum`. Without
 * an object (the method-level check) it allows, so denial is 403, not 405.
 */
const requireArtifactRole =
  (minimum: ArtifactRole): PermissionMethod<unknown> =>
  async (_method, user, artifact) => {
    if (!artifact) {
      return true;
    }
    const role = await resolveArtifactRole({
      artifact: artifact as ArtifactDocument,
      user: user as ArtifactAccessUser | undefined,
    });
    return hasArtifactRole(role, minimum);
  };

/**
 * Most bytes one response downloads to inline as `data:` URLs when signing fails. Signing usually
 * fails for every file at once (missing credentials), so the limit covers the whole response.
 */
const MAX_INLINE_BYTES_PER_RESPONSE = 8 * 1024 * 1024;

/**
 * A `displayUrl` for each version, by version id: signed, or a `data:` URL when signing fails.
 * Fallback files download one at a time in the order given until the response's limit is reached;
 * later versions have no URL. SVG versions already carry their markup, so they are never inlined.
 */
const loadDisplayUrls = async (
  versions: ArtifactVersionDocument[],
  fileStorageService: FileStorageService
): Promise<Map<string, string>> => {
  const urls = new Map<string, string>();
  let signingError: unknown;
  await Promise.all(
    versions.map(async ({_id, gcsKey}) => {
      if (!gcsKey) {
        return;
      }
      try {
        urls.set(String(_id), await fileStorageService.getSignedUrl(gcsKey));
      } catch (error) {
        signingError = error;
      }
    })
  );
  const unsigned = versions.filter(({_id, gcsKey}) => gcsKey && !urls.has(String(_id)));
  if (unsigned.length === 0) {
    return urls;
  }
  let downloadedBytes = 0;
  let inlinedCount = 0;
  for (const {_id, gcsKey, mimeType, svg} of unsigned) {
    if (!gcsKey || svg) {
      continue;
    }
    if (downloadedBytes >= MAX_INLINE_BYTES_PER_RESPONSE) {
      break;
    }
    try {
      const bytes = await fileStorageService.download(gcsKey);
      downloadedBytes += bytes.length;
      if (downloadedBytes <= MAX_INLINE_BYTES_PER_RESPONSE) {
        urls.set(String(_id), `data:${mimeType};base64,${bytes.toString("base64")}`);
        inlinedCount += 1;
      }
    } catch (error) {
      logger.warn("Failed to download an artifact to inline it", {error, versionId: String(_id)});
    }
  }
  logger.warn("Failed to sign artifact URLs; inlined what fits in the response", {
    error: signingError,
    inlinedCount,
    unsignedCount: unsigned.length,
  });
  return urls;
};

const serializeVersion = (
  version: ArtifactVersionDocument,
  displayUrls: Map<string, string>
): ArtifactVersionResponse => {
  const displayUrl = displayUrls.get(String(version._id));
  return {
    _id: String(version._id),
    ...(version.characterIds?.length ? {characterIds: version.characterIds.map(String)} : {}),
    ...(displayUrl ? {displayUrl} : {}),
    mimeType: version.mimeType,
    model: version.aiModel,
    prompt: version.prompt,
    ...(version.sourceTemplateId ? {sourceTemplateId: String(version.sourceTemplateId)} : {}),
    ...(version.svg ? {svg: version.svg} : {}),
    version: version.version,
  };
};

/** Every live version of an artifact, newest first, each with its own signed URL. */
const listVersions = async (
  artifact: ArtifactDocument,
  fileStorageService: FileStorageService
): Promise<z.infer<typeof versionListResponseSchema>> => {
  const versions = await ArtifactVersion.find({artifactId: artifact._id}).sort({version: -1});
  const displayUrls = await loadDisplayUrls(versions, fileStorageService);
  return {
    data: versions.map((version) => ({
      ...serializeVersion(version, displayUrls),
      created: version.created.toISOString(),
      createdBy: String(version.createdBy),
    })),
  };
};

const serializeArtifact = (
  artifact: ArtifactDocument,
  currentVersion: ArtifactVersionResponse | null,
  access: ArtifactAccessResponse[]
): ArtifactResponse => ({
  _id: String(artifact._id),
  access,
  ...(artifact.appearance ? {appearance: artifact.appearance} : {}),
  currentVersion,
  description: artifact.description ?? "",
  kind: artifact.kind,
  name: artifact.name,
  organizationId: artifact.organizationId ? String(artifact.organizationId) : null,
  ownerId: String(artifact.ownerId),
  ...(artifact.sourceTemplateId ? {sourceTemplateId: String(artifact.sourceTemplateId)} : {}),
  ...(artifact.values?.size ? {values: Object.fromEntries(artifact.values)} : {}),
  ...(artifact.kind === "template"
    ? {
        variables: (artifact.variables ?? []).map((variable) => ({
          ...(variable.default !== undefined ? {default: variable.default} : {}),
          kind: variable.kind,
          label: variable.label,
          name: variable.name,
        })),
      }
    : {}),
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
  const accessLists = await loadAccessResponses(artifacts);
  const currentVersions = artifacts.map((artifact) =>
    artifact.currentVersionId ? versionsById.get(String(artifact.currentVersionId)) : undefined
  );
  const displayUrls = await loadDisplayUrls(
    currentVersions.filter((version) => version !== undefined),
    fileStorageService
  );
  return artifacts.map((artifact, index) => {
    const version = currentVersions[index];
    return serializeArtifact(
      artifact,
      version ? serializeVersion(version, displayUrls) : null,
      accessLists[index] ?? []
    );
  });
};

/**
 * Mounts the artifact library at `/gpt/artifacts`: `POST /generate`, `GET /`, `GET /:id`,
 * `PATCH /:id` (name and description), `DELETE /:id` (soft delete), `POST /:id/share`,
 * `POST /:id/revise`, `POST /:id/render` (templates), and `GET /:id/versions`.
 * Every route needs a signed-in user; `resolveArtifactRole` decides what each caller may do.
 */
export const addArtifactRoutes = (router: express.Router, options: ArtifactRouteOptions): void => {
  const {artifacts, imageGeneration, openApiOptions} = options;
  // Resolved per request, so storage configured at runtime is picked up and its absence is a 503.
  const storage = (): FileStorageService => resolveFileStorageService(options.fileStorageService);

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
          "Creates a named artifact of any kind. image: PNG. design: PNG, SVG with format svg, " +
          "or a deterministic render with templateId and values. template: the given svg, or " +
          "SVG drawn by the model. character: a reference image from prompt and appearance. " +
          "Image and design add named characters (characters and @mentions). Model-backed " +
          "calls count toward the caller's hourly generation cap.",
        handler: async ({body, req, user}) => {
          const userId = userObjectId(user as ArtifactUser | undefined);
          if (!userId) {
            throw new APIError({status: 401, title: "Unauthorized"});
          }
          const {artifact, version} = await generateArtifact({
            fileStorageService: storage(),
            imageGeneration,
            input: body as z.infer<typeof generateBodySchema>,
            options: artifacts,
            organizationId: contextOrganizationId(),
            req,
            user: user as ArtifactAccessUser | undefined,
            userId,
          });
          return serializeArtifact(
            artifact,
            serializeVersion(version, await loadDisplayUrls([version], storage())),
            []
          ) as unknown as z.infer<typeof artifactResponseSchema>;
        },
        method: "POST",
        permissions: [Permissions.IsAuthenticated],
        response: artifactResponseSchema,
        status: 201,
        summary: "Generate a named artifact from a prompt",
      },
    },
    instanceActions: {
      render: {
        body: renderBodySchema,
        description:
          "Renders a template with values into a new design artifact in the caller's current " +
          "workspace, with no model call. Character values are character names, resolved on " +
          "the server with the same access rules. Viewers of the template may render it.",
        handler: async ({body, doc, user}) => {
          const userId = userObjectId(user as ArtifactUser | undefined);
          if (!userId) {
            throw new APIError({status: 401, title: "Unauthorized"});
          }
          const {artifact, version} = await renderTemplateArtifact({
            caller: {
              organizationId: contextOrganizationId(),
              user: user as ArtifactAccessUser | undefined,
              userId,
            },
            fileStorageService: storage(),
            input: body as z.infer<typeof renderBodySchema>,
            template: doc as ArtifactDocument,
          });
          return serializeArtifact(
            artifact,
            serializeVersion(version, await loadDisplayUrls([version], storage())),
            []
          ) as unknown as z.infer<typeof artifactResponseSchema>;
        },
        method: "POST",
        permissions: [Permissions.IsAuthenticated, requireArtifactRole("viewer")],
        response: artifactResponseSchema,
        status: 201,
        summary: "Render a template into a new design",
      },
      revise: {
        body: reviseBodySchema,
        description:
          "Adds a version to an artifact of any kind. Images and characters send the current " +
          "image as a reference; SVG designs and templates send the current SVG and store the " +
          "edited SVG once it passes the allow-list. appearance replaces a character's saved " +
          "text along with its picture. The new version becomes current once " +
          "stored. Editors only; counts toward the caller's hourly generation cap.",
        handler: async ({body, doc, req, user}) => {
          const userId = userObjectId(user as ArtifactUser | undefined);
          if (!userId) {
            throw new APIError({status: 401, title: "Unauthorized"});
          }
          const {appearance, prompt} = body as z.infer<typeof reviseBodySchema>;
          const {artifact} = await reviseArtifact({
            appearance,
            artifact: doc as ArtifactDocument,
            fileStorageService: storage(),
            imageGeneration,
            options: artifacts,
            prompt,
            req,
            userId,
          });
          const [serialized] = await serializeArtifacts([artifact], storage());
          return serialized as unknown as z.infer<typeof artifactResponseSchema>;
        },
        method: "POST",
        permissions: [Permissions.IsAuthenticated, requireArtifactRole("editor")],
        response: artifactResponseSchema,
        status: 201,
        summary: "Revise an artifact with a prompt",
      },
      share: {
        body: shareBodySchema,
        description:
          "Replaces the artifact's access list and optionally its visibility. Only the owner or " +
          "an org admin can share. Every email must belong to a registered user (on an org " +
          "artifact, an active member); any failure is one generic 400.",
        handler: async ({body, doc}) => {
          const fileStorageService = storage();
          const input = body as z.infer<typeof shareBodySchema>;
          const artifact = await shareArtifact({
            access: input.access,
            artifact: doc as ArtifactDocument,
            visibility: input.visibility,
          });
          const [serialized] = await serializeArtifacts([artifact], fileStorageService);
          return serialized as unknown as z.infer<typeof artifactResponseSchema>;
        },
        method: "POST",
        permissions: [Permissions.IsAuthenticated, requireArtifactRole("owner")],
        response: artifactResponseSchema,
        summary: "Share an artifact by email",
      },
      versions: {
        description:
          "Every version of the artifact, newest first, each with a one-hour signed displayUrl.",
        handler: async ({doc}) => listVersions(doc as ArtifactDocument, storage()),
        method: "GET",
        permissions: [Permissions.IsAuthenticated, requireArtifactRole("viewer")],
        response: versionListResponseSchema,
        summary: "List an artifact's versions",
        unwrapResponse: true,
      },
    },
    permissions: {
      create: [],
      delete: [Permissions.IsAuthenticated, requireArtifactRole("owner")],
      list: [Permissions.IsAuthenticated],
      read: [Permissions.IsAuthenticated, requireArtifactRole("viewer")],
      update: [Permissions.IsAuthenticated, requireArtifactRole("editor")],
    },
    // Writes check storage first, so a missing bucket is a 503 before anything changes.
    preDelete: (doc) => {
      storage();
      return doc;
    },
    preUpdate: (body) => {
      storage();
      const blocked = Object.keys(body ?? {}).filter((key) => !UPDATABLE_FIELDS.has(key));
      if (blocked.length > 0) {
        throw new APIError({
          detail: "Only name and description can be updated; use share for access and visibility",
          status: 400,
          title: "Field can't be updated",
        });
      }
      return body as ArtifactDocument;
    },
    queryFields: ["kind"],
    queryFilter: (user) => artifactListFilter(user as ArtifactAccessUser | undefined),
    responseHandler: async (value) => {
      if (Array.isArray(value)) {
        return (await serializeArtifacts(value, storage())) as unknown as JSONValue;
      }
      const [artifact] = await serializeArtifacts([value], storage());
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
