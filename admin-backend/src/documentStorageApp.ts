import {Storage} from "@google-cloud/storage";
import {
  type AdminContribution,
  APIError,
  createRouteRateLimitMiddleware,
  defineRoutes,
  file,
  logger,
  multipart,
  Permissions,
  type RouteDef,
  type RouteHandlerContext,
  type RouteRateLimitOptions,
  type RouteSpec,
  type RouteTable,
  reply,
  type TerrenoPlugin,
  toExpress,
} from "@terreno/api";
import type express from "express";
import {DateTime} from "luxon";

import {assertFileUploadsEnabled, type FileUploadsEnabled} from "./fileUploadsGate";

export interface DocumentStorageOptions {
  bucketName: string;
  folderPrefix?: string;
  basePath?: string;
  allowedMimeTypes?: string[];
  maxFileSize?: number;
  signedUrlExpiration?: number;
  /**
   * Who may use the routes. `admin` (default) gives admins the whole bucket. `authenticated`
   * also lets signed-in non-admins in, confined to their own `users/<userId>/` folder
   * under `folderPrefix`. A prefix without a trailing slash gets one.
   */
  access?: "admin" | "authenticated";
  /** Per-key limit on uploads (`POST basePath/`). Keys by client IP unless `keyBy` is set. */
  uploadRateLimit?: Omit<RouteRateLimitOptions, "name">;
  /**
   * When `false` or the function returns `false`, `POST` uploads are rejected.
   * Listing, download, and delete stay available. Omit or pass `true` to leave uploads enabled.
   */
  fileUploadsEnabled?: FileUploadsEnabled;
}

export interface DocumentFile {
  name: string;
  fullPath: string;
  size: number;
  contentType: string | undefined;
  updated: string;
  isFolder: boolean;
}

interface ListedStorageFile {
  metadata: {contentType?: unknown; size?: unknown; updated?: unknown};
  name: string;
}

export interface DocumentListResponse {
  files: DocumentFile[];
  folders: string[];
  prefix: string;
}

const DEFAULT_ALLOWED_MIME_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
  "image/svg+xml",
  "application/pdf",
  "text/plain",
  "text/csv",
  "application/json",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
]);

const DEFAULT_MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB

type CallerUser = RouteHandlerContext<unknown, unknown>["user"];

const isAdmin = (user: CallerUser): boolean => {
  return (user as {admin?: boolean} | undefined)?.admin === true;
};

const userIdOf = (user: CallerUser): string | undefined => {
  const caller = user as {_id?: unknown; id?: string} | undefined;
  return caller?.id ?? (caller?._id != null ? String(caller._id) : undefined);
};

/** Form fields and part boundaries add a little to the file's own size. */
const UPLOAD_OVERHEAD_BYTES = 64 * 1024;

const reply200 = (body: unknown) => reply(200, body);

/** The Express request under `toExpress`; a minimal stand-in under `toFetch`. */
const requestOf = (ctx: RouteHandlerContext<unknown, unknown>): express.Request => {
  return (ctx.raw?.req ?? {
    body: ctx.body,
    headers: ctx.headers,
    params: ctx.params,
    query: ctx.query,
    user: ctx.user,
  }) as unknown as express.Request;
};

// GCS prefixes are directories. A value without a trailing slash would glue the next
// segment on (`pr-5users/` instead of `pr-5/users/`).
// GCS answers a missing bucket with 404 notFound. That is an empty demo, not a broken list.
const isMissingBucket = (error: unknown): boolean => {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const gcsError = error as {code?: number; errors?: {reason?: string}[]};
  if (gcsError.code !== 404) {
    return false;
  }
  return gcsError.errors?.some((item) => item.reason === "notFound") === true;
};

const withTrailingSlash = (folderPrefix: string | undefined): string => {
  const base = folderPrefix ?? "";
  if (base.length === 0 || base.endsWith("/")) {
    return base;
  }
  return `${base}/`;
};

export class DocumentStorageApp implements TerrenoPlugin {
  private options: DocumentStorageOptions;
  private storage: Storage;

  constructor(options: DocumentStorageOptions) {
    this.options = options;
    this.storage = new Storage();
  }

  adminContribution(): AdminContribution {
    return {
      customScreens: [{displayName: "Documents", icon: "folder", name: "documents"}],
    };
  }

  private get bucket() {
    const bucketName = this.options.bucketName || process.env.GCS_BUCKET;
    if (!bucketName) {
      throw new APIError({
        detail: "Configure storage settings before accessing files.",
        disableExternalErrorTracking: true,
        status: 503,
        title: "Storage not configured",
      });
    }
    return this.storage.bucket(bucketName);
  }

  // Admins see the whole configured prefix; other users only their own folder.
  private prefixFor(user: CallerUser): string {
    const base = withTrailingSlash(this.options.folderPrefix);
    if (isAdmin(user)) {
      return base;
    }
    const userId = userIdOf(user);
    if (!userId) {
      throw new APIError({status: 401, title: "Authentication required"});
    }
    return `${base}users/${userId}/`;
  }

  private get allowedMimeTypes(): Set<string> {
    if (this.options.allowedMimeTypes) {
      return new Set(this.options.allowedMimeTypes);
    }
    return DEFAULT_ALLOWED_MIME_TYPES;
  }

  private isOpenToUsers(): boolean {
    return this.options.access === "authenticated";
  }

  private uploadSpec(): RouteSpec {
    const maxFileSize = this.options.maxFileSize ?? DEFAULT_MAX_FILE_SIZE;
    const allowedMimeTypes = this.allowedMimeTypes;
    return {
      // Form fields and boundaries add a little to the file's own size. A request that is not
      // multipart reaches the handler, which answers "No file provided".
      body: multipart({maxBytes: maxFileSize + UPLOAD_OVERHEAD_BYTES, optional: true}),
      handler: async (ctx: RouteHandlerContext<unknown, unknown>) => {
        await assertFileUploadsEnabled(requestOf(ctx), this.options.fileUploadsEnabled);
        const found = ctx.files.find((entry) => entry.field === "file");
        if (!found) {
          throw new APIError({status: 400, title: "No file provided"});
        }
        // A web `File` may carry parameters such as `;charset=utf-8`; the allowlist is by type.
        const upload = {
          file: found.file,
          name: found.name,
          size: found.size,
          type: found.type.split(";")[0].trim().toLowerCase(),
        };
        if (!allowedMimeTypes.has(upload.type)) {
          throw new APIError({
            detail: `File type ${upload.type} is not allowed`,
            disableExternalErrorTracking: true,
            status: 400,
            title: "File type not allowed",
          });
        }
        if (upload.size > maxFileSize) {
          throw new APIError({status: 413, title: "Upload too large"});
        }
        const targetPrefix = (ctx.body as {prefix?: string}).prefix ?? "";
        const sanitizedFilename = upload.name.replace(/[^a-zA-Z0-9._-]/g, "_");
        const gcsPath = `${this.prefixFor(ctx.user)}${targetPrefix}${sanitizedFilename}`;
        const data = Buffer.from(await upload.file.arrayBuffer());
        await this.bucket.file(gcsPath).save(data, {contentType: upload.type});
        const documentFile: DocumentFile = {
          contentType: upload.type,
          fullPath: `${targetPrefix}${sanitizedFilename}`,
          isFolder: false,
          name: sanitizedFilename,
          size: data.length,
          updated: DateTime.now().toISO(),
        };
        return reply200(documentFile);
      },
      permissions: this.permissions(),
    };
  }

  private permissions() {
    return this.isOpenToUsers() ? [Permissions.IsAuthenticated] : [Permissions.IsAdmin];
  }

  /** The documents routes as a fetch-core route table, served by `toFetch` and `toExpress`. */
  fetchRoutes(): RouteTable {
    const basePath = this.options.basePath ?? "/documents";
    const permissions = this.permissions();
    const main = defineRoutes(basePath, {
      "GET /": {
        handler: async (ctx: RouteHandlerContext<unknown, unknown>) => {
          const queryPrefix = (ctx.query as {prefix?: string} | undefined)?.prefix ?? "";
          return reply200(await this.list(ctx.user, queryPrefix));
        },
        permissions,
      },
      "GET /download/*": {
        handler: async (ctx: RouteHandlerContext<unknown, unknown>) => {
          const filePath = ctx.params.wildcard;
          if (!filePath) {
            throw new APIError({status: 400, title: "File path is required"});
          }
          return this.download({filePath, user: ctx.user});
        },
        permissions,
      },
      "POST /": this.uploadSpec(),
      "POST /folder": {
        handler: async (ctx: RouteHandlerContext<unknown, unknown>) => {
          const {folderName, prefix} = (ctx.body ?? {}) as {folderName?: string; prefix?: string};
          if (!folderName) {
            throw new APIError({status: 400, title: "Folder name is required"});
          }
          const sanitizedName = folderName.replace(/[^a-zA-Z0-9._-]/g, "_");
          const targetPrefix = prefix ?? "";
          const gcsPath = `${this.prefixFor(ctx.user)}${targetPrefix}${sanitizedName}/`;
          await this.bucket.file(gcsPath).save(Buffer.alloc(0), {
            contentType: "application/x-directory",
          });
          return reply200({folder: `${targetPrefix}${sanitizedName}/`});
        },
        permissions,
      },
    });
    // Keyed objects get re-sorted by the formatter, so the order that matters is built here: the
    // folder route must come before the `/*` file route or it would never match.
    const deletes = defineRoutes(basePath, {
      "DELETE /folder/*": {
        handler: async (ctx: RouteHandlerContext<unknown, unknown>) => {
          const folderPath = ctx.params.wildcard;
          if (!folderPath) {
            throw new APIError({status: 400, title: "Folder path is required"});
          }
          const [files] = await this.bucket.getFiles({
            prefix: `${this.prefixFor(ctx.user)}${folderPath}`,
          });
          await Promise.all(files.map((f) => f.delete({ignoreNotFound: true})));
          return reply200({success: true});
        },
        permissions,
      },
    });
    const fileDeletes = defineRoutes(basePath, {
      "DELETE /*": {
        handler: async (ctx: RouteHandlerContext<unknown, unknown>) => {
          const filePath = ctx.params.wildcard;
          if (!filePath) {
            throw new APIError({status: 400, title: "File path is required"});
          }
          await this.bucket
            .file(`${this.prefixFor(ctx.user)}${filePath}`)
            .delete({ignoreNotFound: true});
          return reply200({success: true});
        },
        permissions,
      },
    });
    return {routes: [...main.routes, ...deletes.routes, ...fileDeletes.routes]};
  }

  register(app: express.Application): void {
    const basePath = this.options.basePath ?? "/documents";
    const {routes} = this.fetchRoutes();
    const {uploadRateLimit} = this.options;
    if (!uploadRateLimit) {
      app.use(toExpress({routes}, {forwardErrors: true}));
      return;
    }
    // The per-route limit is Express-only (the fetch stack applies the app-level limit), so the
    // upload route gets its own mount with the limiter in front of it.
    const isUpload = (route: RouteDef): boolean =>
      route.method === "POST" && route.path === `${basePath.replace(/\/$/, "")}/`;
    const limiter = createRouteRateLimitMiddleware({
      ...uploadRateLimit,
      name: `documents-upload:${basePath}`,
    }) as express.RequestHandler;
    app.use(toExpress({routes: routes.filter(isUpload)}, {before: [limiter], forwardErrors: true}));
    app.use(toExpress({routes: routes.filter((route) => !isUpload(route))}, {forwardErrors: true}));
  }

  private async list(user: RouteHandlerContext<unknown, unknown>["user"], queryPrefix: string) {
    const rootPrefix = this.prefixFor(user);
    const fullPrefix = `${rootPrefix}${queryPrefix}`;
    let files: ListedStorageFile[];
    let prefixes: string[] = [];
    try {
      const listed = await this.bucket.getFiles({delimiter: "/", prefix: fullPrefix});
      files = listed[0];
      prefixes = (listed[2] as {prefixes?: string[]} | undefined)?.prefixes ?? [];
    } catch (error) {
      if (!isMissingBucket(error)) {
        throw error;
      }
      logger.warn("Document storage bucket does not exist; returning an empty list");
      const empty: DocumentListResponse = {files: [], folders: [], prefix: queryPrefix};
      return empty;
    }
    const documentFiles: DocumentFile[] = files
      .filter((entry) => entry.name !== fullPrefix)
      .map((entry) => ({
        contentType: entry.metadata.contentType as string | undefined,
        fullPath: entry.name.slice(rootPrefix.length),
        isFolder: false,
        name: entry.name.split("/").filter(Boolean).pop() ?? entry.name,
        size: Number(entry.metadata.size ?? 0),
        updated: entry.metadata.updated as string,
      }));
    const response: DocumentListResponse = {
      files: documentFiles,
      folders: prefixes.map((p) => p.slice(rootPrefix.length)),
      prefix: queryPrefix,
    };
    return response;
  }

  private async download({
    filePath,
    user,
  }: {
    filePath: string;
    user: RouteHandlerContext<unknown, unknown>["user"];
  }) {
    const gcsFile = this.bucket.file(`${this.prefixFor(user)}${filePath}`);
    let metadata: Record<string, unknown>;
    try {
      const [meta] = await gcsFile.getMetadata();
      metadata = meta as Record<string, unknown>;
    } catch (err: unknown) {
      const storageErr = err as {code?: number; status?: number};
      if (storageErr?.code === 404) {
        throw new APIError({
          disableExternalErrorTracking: true,
          status: 404,
          title: "File not found",
        });
      }
      logger.error("Document download metadata failed", {
        status: storageErr?.code ?? storageErr?.status,
      });
      throw new APIError({status: 500, title: "Failed to access file"});
    }
    const contentType = (metadata.contentType as string | undefined) ?? "application/octet-stream";
    const filename = filePath.split("/").filter(Boolean).pop() ?? "download";
    const chunks: Buffer[] = [];
    try {
      for await (const chunk of gcsFile.createReadStream()) {
        chunks.push(Buffer.from(chunk));
      }
    } catch (err: unknown) {
      logger.error("Document download stream failed", {status: (err as {code?: number})?.code});
      throw new APIError({status: 500, title: "Failed to stream file"});
    }
    const bytes = Buffer.concat(chunks);
    const headers: Record<string, string> = {
      "content-disposition": `attachment; filename="${filename}"`,
    };
    if (metadata.size) {
      headers["content-length"] = String(metadata.size);
      return file({body: bytes, contentType, filename, headers});
    }
    // With no size in the metadata the response carries no `content-length`, so send it chunked.
    const chunked = async function* (): AsyncGenerator<Uint8Array> {
      yield bytes;
    };
    return file({body: chunked(), contentType, filename, headers});
  }
}
