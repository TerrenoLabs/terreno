import {
  APIError,
  defineRoutes,
  isAuditRecorderInstalled,
  type JSONValue,
  logger,
  modelRouter,
  multipart,
  type PermissionMethod,
  Permissions,
  recordAuditEvent,
  type UploadedFile,
  z,
  zodToJsonSchema,
} from "@terreno/api";
import type express from "express";
import mongoose from "mongoose";

import {GptSkill, setSkillFileStorage} from "../models/gptSkill";
import {mountObservabilityRoutes} from "../observability/routes/observabilityRouteAccess";
import {
  type OwnedObjectStorage,
  type OwnedObjectStorageSource,
  resolveOwnedObjectStorage,
} from "../service/fileStorage";
import {parseSkillPackage} from "../service/skillPackage";
import type {GptSkillDocument, GptSkillFile} from "../types/skills";

interface SkillRouteOptions {
  /** Storage for skill package files; pass a getter when GCS can be configured at runtime. */
  fileStorageService?: OwnedObjectStorageSource;
  openApiOptions?: Record<string, unknown>;
}

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

interface SkillUser {
  _id?: mongoose.Types.ObjectId;
  admin?: boolean;
  id?: string;
}

// OpenAPI shape of the skill the upload route creates; matches serializeSkill(skill, "create").
const uploadedSkillSchema = z.object({
  _id: z.string(),
  created: z.string().describe("ISO 8601 creation time"),
  description: z.string(),
  enabled: z.boolean(),
  files: z.array(z.object({filename: z.string(), mimeType: z.string(), size: z.number()})),
  instructions: z.string(),
  name: z.string(),
  scope: z.enum(["user", "global"]),
  updated: z.string().describe("ISO 8601 last update time"),
  userId: z.string().optional().describe("Owner of a user skill; absent for global skills"),
});

const UPDATABLE_FIELDS = ["name", "description", "instructions", "enabled"] as const;

/** User skills belong to their owner; global skills are readable by all and writable by admins. */
const canAccessSkill: PermissionMethod<GptSkillDocument> = (method, user, skill) => {
  if (!skill) {
    return true;
  }
  if (!user?.id) {
    return false;
  }
  if (skill.scope === "global") {
    return method === "read" || Boolean(user.admin);
  }
  return Boolean(skill.userId && String(skill.userId) === String(user.id));
};

// List never carries instructions or storage keys; single-skill responses add instructions.
const serializeSkill = (
  doc: GptSkillDocument,
  method: "list" | "create" | "read" | "update" | "delete"
): Record<string, unknown> => {
  const skill: Record<string, unknown> = {
    _id: String(doc._id),
    created: doc.created,
    description: doc.description,
    enabled: doc.enabled,
    files: (doc.files ?? []).map(({filename, mimeType, size}) => ({filename, mimeType, size})),
    name: doc.name,
    scope: doc.scope,
    updated: doc.updated,
  };
  if (method === "list") {
    return skill;
  }
  skill.instructions = doc.instructions;
  if ((method === "create" || method === "update") && doc.userId) {
    skill.userId = String(doc.userId);
  }
  return skill;
};

const deleteStoredFiles = async (
  storage: OwnedObjectStorage,
  files: GptSkillFile[]
): Promise<void> => {
  for (const file of files) {
    try {
      await storage.delete(file.gcsKey);
    } catch (error) {
      logger.warn(`Failed to delete skill file ${file.gcsKey}: ${String(error)}`);
    }
  }
};

/** Creates a skill from a `SKILL.md` or `.zip` upload; nothing is kept when any step fails. */
const uploadSkill = async ({
  fields,
  fileStorageService,
  files,
  user,
}: {
  fields: {scope?: unknown} | undefined;
  fileStorageService?: OwnedObjectStorageSource;
  files: UploadedFile[];
  user: SkillUser | undefined;
}): Promise<Record<string, unknown>> => {
  const upload = files[0];
  if (!upload) {
    throw new APIError({status: 400, title: "No file provided"});
  }
  const isGlobal = fields?.scope === "global";
  if (isGlobal && !user?.admin) {
    throw new APIError({status: 403, title: "Only admins can create global skills"});
  }

  const parsed = await parseSkillPackage({
    buffer: Buffer.from(await upload.file.arrayBuffer()),
    filename: upload.name,
  });
  const storage = parsed.files.length ? resolveOwnedObjectStorage(fileStorageService) : undefined;
  if (parsed.files.length && !storage) {
    throw new APIError({status: 400, title: "File storage is not configured"});
  }

  const skill = new GptSkill({
    _id: new mongoose.Types.ObjectId(),
    description: parsed.description,
    instructions: parsed.instructions,
    name: parsed.name,
    scope: isGlobal ? "global" : "user",
    ...(isGlobal ? {} : {userId: user?._id}),
  });
  // Name clashes and field errors fail here, before anything reaches storage.
  await skill.validate();

  const stored: GptSkillFile[] = [];
  try {
    for (const file of parsed.files) {
      if (!storage) {
        break;
      }
      // No FileAttachment: the skill owns these objects, so /files can't delete them.
      const result = await storage
        .storeObject({
          buffer: Buffer.from(file.data),
          filename: file.filename,
          keyPrefix: `skills/${skill._id}`,
          mimeType: file.mimeType,
          userId: user?._id as mongoose.Types.ObjectId,
        })
        .catch((error: unknown) => {
          throw new APIError({
            cause: error,
            status: 500,
            title: "Could not store the skill's files",
          });
        });
      stored.push({
        filename: file.filename,
        gcsKey: result.gcsKey,
        mimeType: file.mimeType,
        size: file.data.length,
      });
    }
    skill.files = stored;
    await skill.save();
  } catch (error) {
    if (storage) {
      await deleteStoredFiles(storage, stored);
    }
    throw error;
  }

  if (isAuditRecorderInstalled()) {
    void recordAuditEvent({
      actorId: user?.id ?? (user?._id ? String(user._id) : undefined),
      after: serializeSkill(skill, "create"),
      modelName: GptSkill.modelName,
      operation: "create",
      recordId: String(skill._id),
      recordLabel: skill.name,
      source: "modelRouter",
      verb: "created",
    });
  }
  return serializeSkill(skill, "create");
};

export const addSkillRoutes = (router: express.Router, options?: SkillRouteOptions): void => {
  // Always set, so a host without storage never keeps an earlier registration's service.
  setSkillFileStorage(options?.fileStorageService);

  // Before the CRUD router, whose `/:id` would take `upload`.
  const openApi = options?.openApiOptions?.openApi as
    | {path: (operation: Record<string, unknown>) => express.RequestHandler}
    | undefined;
  mountObservabilityRoutes(
    router,
    defineRoutes("/gpt/skills", {
      "POST /upload": {
        body: multipart({maxBytes: MAX_UPLOAD_BYTES}),
        handler: (ctx) =>
          uploadSkill({
            fields: ctx.body as {scope?: unknown} | undefined,
            fileStorageService: options?.fileStorageService,
            files: ctx.files,
            user: ctx.user as SkillUser | undefined,
          }),
        permissions: [Permissions.IsAuthenticated],
        status: 201,
      },
    }),
    [],
    openApi?.path
      ? {
          "POST /gpt/skills/upload": openApi.path({
            description:
              "Multipart `file` (a SKILL.md or .zip skill package, at most 10 MB) and optional `scope`.",
            operationId: "gptskills_upload",
            requestBody: {
              content: {"multipart/form-data": {schema: {type: "object"}}},
              required: true,
            },
            responses: {
              "201": {
                content: {
                  "application/json": {
                    schema: {
                      properties: {data: zodToJsonSchema(uploadedSkillSchema)},
                      required: ["data"],
                      type: "object",
                    },
                  },
                },
                description: "Successful response",
              },
            },
            summary: "Create a skill from an uploaded SKILL.md or .zip package",
            tags: ["gptskills"],
          }),
        }
      : {}
  );
  router.use(
    "/gpt/skills",
    modelRouter(GptSkill, {
      ...options?.openApiOptions,
      audit: true,
      permissions: {
        create: [Permissions.IsAuthenticated],
        delete: [Permissions.IsAuthenticated, canAccessSkill],
        list: [Permissions.IsAuthenticated],
        read: [Permissions.IsAuthenticated, canAccessSkill],
        update: [Permissions.IsAuthenticated, canAccessSkill],
      },
      preCreate: (body, ctx) => {
        const user = ctx.user as SkillUser | undefined;
        const {description, instructions, name, scope} = body as Partial<GptSkillDocument>;
        if (scope === "global") {
          if (!user?.admin) {
            throw new APIError({status: 403, title: "Only admins can create global skills"});
          }
          return {description, instructions, name, scope: "global"} as GptSkillDocument;
        }
        return {
          description,
          instructions,
          name,
          scope: "user",
          userId: user?._id,
        } as GptSkillDocument;
      },
      preUpdate: (body) => {
        const update: Record<string, unknown> = {};
        for (const field of UPDATABLE_FIELDS) {
          const value = (body as Record<string, unknown>)[field];
          if (value !== undefined) {
            update[field] = value;
          }
        }
        return update as unknown as GptSkillDocument;
      },
      queryFields: ["name", "scope", "enabled"],
      queryFilter: (user?: {id?: string}) => ({
        $or: [{scope: "global"}, {scope: "user", userId: user?.id}],
      }),
      responseHandler: async (value, method) =>
        (Array.isArray(value)
          ? value.map((doc) => serializeSkill(doc, method))
          : serializeSkill(value, method)) as JSONValue,
      sort: "name",
    })
  );
};
