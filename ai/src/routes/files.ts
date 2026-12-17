import {APIError, createOpenApiBuilder, defineRoutes, multipart, Permissions} from "@terreno/api";
import type express from "express";
import type mongoose from "mongoose";

import {FileAttachment} from "../models/fileAttachment";
import {mountObservabilityRoutes} from "../observability/routes/observabilityRouteAccess";
import type {FileStorageService} from "../service/fileStorage";
import {assertFileUploadsEnabled} from "../service/fileUploadsGate";
import type {FileRouteOptions} from "../types";
import {hookContextOf} from "./routeContext";

const ALLOWED_MIME_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
  "application/pdf",
  "text/plain",
  "text/csv",
  "application/json",
]);

/** Room for the boundaries and field headers around a file in a multipart body. */
const MULTIPART_OVERHEAD_BYTES = 64 * 1024;

const DEFAULT_MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB

/** The `*gcsKey` wildcard as a key: Express 5 passes it as its path segments. */
const gcsKeyParam = (params: Record<string, string | string[]>): string => {
  const param = params.gcsKey ?? "";
  return Array.isArray(param) ? param.join("/") : param;
};

const requestUserId = (user: unknown): mongoose.Types.ObjectId =>
  (user as {_id?: mongoose.Types.ObjectId} | undefined)?._id as mongoose.Types.ObjectId;

const uploadResultSchema = {
  filename: {type: "string"},
  gcsKey: {
    description: "Storage key; GET or DELETE /files/<gcsKey> reads or removes the file",
    type: "string",
  },
  id: {description: "The FileAttachment id", type: "string"},
  mimeType: {type: "string"},
  size: {description: "Size in bytes", type: "number"},
  url: {type: "string"},
};

/**
 * A storage service, or a function that returns the current one. Pass a function when storage
 * can be configured or cleared at runtime: the routes stay mounted (and documented in OpenAPI)
 * and answer 503 while it returns `undefined`.
 */
export type FileStorageServiceSource = FileStorageService | (() => FileStorageService | undefined);

const resolveFileStorageService = (source: FileStorageServiceSource): FileStorageService => {
  const service = typeof source === "function" ? source() : source;
  if (!service) {
    throw new APIError({status: 503, title: "File storage is not configured"});
  }
  return service;
};

export const addFileRoutes = (
  router: express.Router,
  options: FileRouteOptions & {fileStorageService: FileStorageServiceSource}
): void => {
  const {maxFileSize = DEFAULT_MAX_FILE_SIZE} = options;
  const fileStorageService = (): FileStorageService =>
    resolveFileStorageService(options.fileStorageService);
  // Fails before the upload is buffered when no storage is configured.
  const storageConfigured = async (): Promise<boolean> => {
    fileStorageService();
    return true;
  };

  const table = defineRoutes("/files", {
    "DELETE /*gcsKey": {
      handler: async (ctx) => {
        const storage = fileStorageService();
        const gcsKey = gcsKeyParam(ctx.params);
        const userId = requestUserId(ctx.user);

        const attachment = await FileAttachment.findOneOrNone({deleted: false, gcsKey});
        if (!attachment) {
          throw new APIError({status: 404, title: "File not found"});
        }

        if (attachment.userId.toString() !== userId.toString()) {
          throw new APIError({status: 403, title: "Not authorized to delete this file"});
        }

        await storage.delete(gcsKey);
        return {success: true};
      },
      permissions: [Permissions.IsAuthenticated],
    },
    "GET /*gcsKey": {
      handler: async (ctx) => {
        const storage = fileStorageService();
        const gcsKey = gcsKeyParam(ctx.params);

        // Another user's file is "not found", so keys cannot be probed.
        const attachment = await FileAttachment.findOneOrNone({
          deleted: false,
          gcsKey,
          userId: requestUserId(ctx.user),
        });
        if (!attachment) {
          throw new APIError({status: 404, title: "File not found"});
        }

        const url = await storage.getSignedUrl(gcsKey);
        return {url};
      },
      permissions: [Permissions.IsAuthenticated],
    },
    "POST /upload": {
      // The cap covers the whole form, so the file's own limit is checked in the handler.
      body: multipart({maxBytes: maxFileSize + MULTIPART_OVERHEAD_BYTES}),
      handler: async (ctx) => {
        await assertFileUploadsEnabled(hookContextOf(ctx), options.fileUploadsEnabled);
        const storage = fileStorageService();
        const upload = ctx.files[0];
        const userId = requestUserId(ctx.user);

        if (!upload) {
          throw new APIError({status: 400, title: "No file provided"});
        }
        if (upload.size > maxFileSize) {
          throw new APIError({
            status: 413,
            title: `File is larger than the ${maxFileSize} byte limit`,
          });
        }
        // Form data appends parameters (`text/plain;charset=utf-8`) the allow-list has no use for.
        const mimeType = upload.type.split(";")[0].trim().toLowerCase();
        if (!ALLOWED_MIME_TYPES.has(mimeType)) {
          // 500, as the upload filter answered before; the status is part of the contract.
          throw new APIError({status: 500, title: `File type ${mimeType} is not allowed`});
        }

        const result = await storage.upload({
          buffer: Buffer.from(await upload.file.arrayBuffer()),
          filename: upload.name,
          mimeType,
          userId,
        });

        return result;
      },
      permissions: [Permissions.IsAuthenticated, storageConfigured],
    },
  });
  const openApi = (): ReturnType<typeof createOpenApiBuilder> =>
    createOpenApiBuilder(options.openApiOptions ?? {});
  mountObservabilityRoutes(router, table, [], {
    "DELETE /files/*gcsKey": openApi()
      .withTags(["files"])
      .withSummary("Delete a file")
      .withPathParameter("gcsKey", {type: "string"})
      .withResponse(
        200,
        {
          data: {
            properties: {success: {type: "boolean"}},
            required: ["success"],
            type: "object",
          },
        },
        {required: ["data"]}
      )
      .build(),
    "GET /files/*gcsKey": openApi()
      .withTags(["files"])
      .withSummary("Get file URL")
      .withPathParameter("gcsKey", {type: "string"})
      .withResponse(
        200,
        {
          data: {
            properties: {url: {description: "Signed URL for the file", type: "string"}},
            required: ["url"],
            type: "object",
          },
        },
        {required: ["data"]}
      )
      .build(),
    "POST /files/upload": openApi()
      .withTags(["files"])
      .withSummary("Upload a file")
      .withDescription(
        `Send the file as multipart/form-data in the \`file\` field. Allowed types: ${[
          ...ALLOWED_MIME_TYPES,
        ].join(", ")}. Maximum size: ${maxFileSize} bytes.`
      )
      .withRequestBody(
        {file: {format: "binary", required: true, type: "string"}},
        {mediaType: "multipart/form-data"}
      )
      .withResponse(
        200,
        {
          data: {
            properties: uploadResultSchema,
            required: Object.keys(uploadResultSchema),
            type: "object",
          },
        },
        {required: ["data"]}
      )
      // The upload is not a JSON body, so JSON body validation stays off.
      .withValidation({enabled: false})
      .build(),
  });
};
