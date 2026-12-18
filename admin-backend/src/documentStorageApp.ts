import {pipeline} from "node:stream/promises";
import {Storage} from "@google-cloud/storage";
import {
  type AdminContribution,
  APIError,
  asyncHandler,
  authenticateMiddleware,
  createRouteRateLimitMiddleware,
  GcsStorageAdapter,
  type GcsStorageClient,
  logger,
  type RouteRateLimitOptions,
  type StorageAdapter,
  StorageNotFoundError,
  type TerrenoApp,
  type TerrenoPlugin,
} from "@terreno/api";
import type express from "express";
import {DateTime} from "luxon";
import multer from "multer";
import {createDocumentLinkRouter} from "./documentLinks/documentLinkRouter";
import {type AccessRateLimit, noStore} from "./documentLinks/linkAccessActions";
import {contentDisposition, receiveLinkedFile, streamLinkedFile} from "./documentLinks/linkBytes";
import type {LinkMail, LinkTemplates} from "./documentLinks/linkEmails";
import {revokeLinksForStorage} from "./documentLinks/linkRevoke";
import {errorNameOf, headOrFail} from "./documentLinks/logSafe";
import {checkUploadBytes, hasByteCheck, MISMATCH_TITLE} from "./fileSniff";
import {assertFileUploadsEnabled, type FileUploadsEnabled} from "./fileUploadsGate";
import {heifRefusal, isHeifMimeType, refuseHeif, storableUploadBytes} from "./imageMetadata";

export interface DocumentSharingOptions {
  /** Name shown in link emails. Defaults to "Terreno". */
  appName?: string;
  /** Public origin of the web app. Share links are `${appBaseUrl}/share/<token>`. */
  appBaseUrl: string;
  /** When it answers `false`, creating a link is refused with 403. Recipient routes are unaffected. */
  canShare?: (req: express.Request) => boolean | Promise<boolean>;
  /** HMAC key for verification codes. */
  codeSecret: string;
  /** Delivers link emails and verification codes. */
  sendMail: (mail: LinkMail) => Promise<void>;
  /** Per-IP budget shared by the recipient routes. Defaults to 30 calls per 15 minutes. */
  accessRateLimit?: AccessRateLimit;
  /** Replaces the default plain-text emails. */
  templates?: LinkTemplates;
  /**
   * Largest file, in bytes, accepted through a request link. Defaults to `maxFileSize`.
   * Oversized uploads answer 413. The recipient's verify response reports it as `maxFileSize`.
   */
  maxUploadFileSize?: number;
}

export interface DocumentStorageOptions {
  /**
   * Where files live. When set, `bucketName` and `GCS_BUCKET` are ignored. When omitted, a
   * Google Cloud Storage adapter is built from `bucketName` or `GCS_BUCKET`.
   */
  adapter?: StorageAdapter;
  /** GCS bucket used when no `adapter` is given. Falls back to `GCS_BUCKET`. */
  bucketName?: string;
  folderPrefix?: string;
  basePath?: string;
  allowedMimeTypes?: string[];
  /** Largest owner upload in bytes. Defaults to 25 MB. Oversized uploads answer 413. */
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
  /**
   * Turns on share links: `/document-links/*` and `POST basePath/links/download`. Needs
   * `AuditApp`, because creating and downloading through a link are audited fail-closed.
   */
  sharing?: DocumentSharingOptions;
}

export interface DocumentFile {
  name: string;
  fullPath: string;
  size: number;
  contentType: string | undefined;
  updated: string;
  isFolder: boolean;
}

export interface DocumentListResponse {
  files: DocumentFile[];
  folders: string[];
  prefix: string;
  /**
   * Present when sharing is on: files whose `fullPath` starts with it can be shared or put
   * behind a link. Empty for users confined to their own folder; `users/<id>/` for admins, who
   * browse the whole prefix but may only share their own files.
   */
  shareablePrefix?: string;
}

// Express 5 wildcard route params (e.g. `*filepath`) come through as string[]
// when the URL has one or more path segments. Older signatures (and manual
// calls) may still provide a string. Normalize both shapes to a single
// forward-slash separated path.
const normalizePathParam = (value: unknown): string => {
  if (Array.isArray(value)) {
    return value.filter((segment): segment is string => typeof segment === "string").join("/");
  }
  if (typeof value === "string") {
    return value;
  }
  return "";
};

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

const DEFAULT_MAX_FILE_SIZE = 25 * 1024 * 1024; // 25MB

const isAdmin = (req: express.Request): boolean => {
  const user = req.user as {admin?: boolean} | undefined;
  return user?.admin === true;
};

const userIdOf = (req: express.Request): string | undefined => {
  const user = req.user as {_id?: unknown; id?: string} | undefined;
  return user?.id ?? (user?._id != null ? String(user._id) : undefined);
};

// Storage prefixes are directories. A value without a trailing slash would glue the next
// segment on (`pr-5users/` instead of `pr-5/users/`).
const withTrailingSlash = (folderPrefix: string | undefined): string => {
  const base = folderPrefix ?? "";
  if (base.length === 0 || base.endsWith("/")) {
    return base;
  }
  return `${base}/`;
};

interface DirectoryPruner {
  pruneEmptyDirectories: (args: {prefix: string}) => Promise<void>;
}

export class DocumentStorageApp implements TerrenoPlugin {
  private options: DocumentStorageOptions;
  private defaultAdapter: {adapter: StorageAdapter; bucketName: string} | undefined;

  constructor(options: DocumentStorageOptions = {}) {
    if (options.sharing && (!options.sharing.appBaseUrl || !options.sharing.codeSecret)) {
      throw new APIError({
        status: 500,
        title: "DocumentStorageApp sharing requires appBaseUrl and codeSecret",
      });
    }
    this.options = options;
  }

  adminContribution(): AdminContribution {
    return {
      customScreens: [{displayName: "Documents", icon: "folder", name: "documents"}],
    };
  }

  private get store(): StorageAdapter {
    if (this.options.adapter) {
      return this.options.adapter;
    }
    const bucketName = this.options.bucketName || process.env.GCS_BUCKET;
    if (!bucketName) {
      throw new APIError({
        detail: "Configure storage settings before accessing files.",
        disableExternalErrorTracking: true,
        status: 503,
        title: "Storage not configured",
      });
    }
    // The fallback bucket is read on every request, so the cached adapter follows it.
    if (this.defaultAdapter?.bucketName !== bucketName) {
      this.defaultAdapter = {
        adapter: new GcsStorageAdapter({
          bucketName,
          // The adapter's client shape is a structural subset of the real client.
          storage: new Storage() as unknown as GcsStorageClient,
        }),
        bucketName,
      };
    }
    return this.defaultAdapter.adapter;
  }

  // Keys come from request paths, so refuse the ones an adapter would reject.
  private keyFor(req: express.Request, relative: string): string {
    const key = `${this.prefixFor(req)}${relative}`;
    if (key.length === 0 || key.startsWith("/") || key.split("/").includes("..")) {
      throw new APIError({status: 400, title: "Invalid file path"});
    }
    return key;
  }

  // Admins see the whole configured prefix; other users only their own folder.
  private prefixFor(req: express.Request): string {
    const base = withTrailingSlash(this.options.folderPrefix);
    if (isAdmin(req)) {
      return base;
    }
    const userId = userIdOf(req);
    if (!userId) {
      throw new APIError({status: 401, title: "Authentication required"});
    }
    return `${base}users/${userId}/`;
  }

  // The part of a listed `fullPath` that may be shared: an admin's own folder, or everything a
  // non-admin can see (which is already only their own folder).
  private shareablePrefixFor(req: express.Request): string {
    const userId = userIdOf(req);
    return isAdmin(req) && userId ? `users/${userId}/` : "";
  }

  private get allowedMimeTypes(): Set<string> {
    if (this.options.allowedMimeTypes) {
      return new Set(this.options.allowedMimeTypes);
    }
    return DEFAULT_ALLOWED_MIME_TYPES;
  }

  register(app: express.Application, openApi?: unknown, terrenoApp?: TerrenoApp): void {
    const basePath = this.options.basePath ?? "/documents";
    const maxFileSize = this.options.maxFileSize ?? DEFAULT_MAX_FILE_SIZE;

    const allowedMimeTypes = this.allowedMimeTypes;

    const linkMaxFileSize = this.options.sharing?.maxUploadFileSize ?? maxFileSize;

    // HEIC is refused even when allowed, because its metadata cannot be removed before storing.
    const fileFilter: multer.Options["fileFilter"] = (_req, file, cb) => {
      if (isHeifMimeType(file.mimetype)) {
        cb(heifRefusal());
        return;
      }
      if (allowedMimeTypes.has(file.mimetype)) {
        cb(null, true);
        return;
      }
      cb(
        new APIError({
          detail: `File type ${file.mimetype} is not allowed`,
          disableExternalErrorTracking: true,
          status: 400,
          title: "File type not allowed",
        })
      );
    };

    // Multer reports its own limit error, which this answers as 413.
    type UploadParser = (req: express.Request, res: express.Response) => Promise<void>;
    const uploadParser = (fileSize: number): UploadParser => {
      const upload = multer({fileFilter, limits: {fileSize}, storage: multer.memoryStorage()});
      return (req: express.Request, res: express.Response): Promise<void> =>
        new Promise((resolve, reject) => {
          upload.single("file")(req, res, (error: unknown) => {
            if (error && (error as {code?: string}).code === "LIMIT_FILE_SIZE") {
              reject(
                new APIError({
                  disableExternalErrorTracking: true,
                  status: 413,
                  title: "File too large",
                })
              );
              return;
            }
            if (error) {
              reject(error);
              return;
            }
            resolve();
          });
        });
    };
    const parseOwnerUpload = uploadParser(maxFileSize);
    const parseLinkUpload = uploadParser(linkMaxFileSize);

    const isOpenToUsers = this.options.access === "authenticated";
    const accessGuard = [
      authenticateMiddleware(),
      (req: express.Request, _res: express.Response, next: express.NextFunction) => {
        if (!isOpenToUsers && !isAdmin(req)) {
          throw new APIError({status: 403, title: "Admin access required"});
        }
        next();
      },
    ];
    const uploadRateLimit: express.RequestHandler[] = this.options.uploadRateLimit
      ? [
          createRouteRateLimitMiddleware({
            ...this.options.uploadRateLimit,
            name: `documents-upload:${basePath}`,
          }) as express.RequestHandler,
        ]
      : [];

    const {sharing} = this.options;
    if (sharing) {
      // The adapter is resolved per request, so a missing bucket still fails lazily.
      const documentStorage = this;
      const linkRegistration = createDocumentLinkRouter({
        access: {
          appName: sharing.appName,
          codeSecret: sharing.codeSecret,
          maxUploadFileSize: linkMaxFileSize,
          rateLimit: sharing.accessRateLimit,
          sendMail: sharing.sendMail,
          get store() {
            return documentStorage.store;
          },
          templates: sharing.templates,
        },
        canUseOwnerApis: (user) =>
          isOpenToUsers || (user as {admin?: boolean} | undefined)?.admin === true,
        // Admins browse the whole prefix, so their view names their own folder users/<id>/.
        ownerFolderAliasFor: (req) => {
          const userId = userIdOf(req);
          return isAdmin(req) && userId ? `users/${userId}/` : undefined;
        },
        ownerFolderFor: (req) => {
          const userId = userIdOf(req);
          if (!userId) {
            throw new APIError({status: 401, title: "Authentication required"});
          }
          return `${withTrailingSlash(this.options.folderPrefix)}users/${userId}/`;
        },
        share: {
          appBaseUrl: sharing.appBaseUrl,
          appName: sharing.appName,
          canShare: sharing.canShare,
          sendMail: sharing.sendMail,
          templates: sharing.templates,
        },
      });
      // Built with the app's OpenAPI context so the owner routes reach the spec and the SDK.
      app.use(
        "/document-links",
        linkRegistration._buildWithContext({
          openApi: openApi as Parameters<typeof linkRegistration._buildWithContext>[0]["openApi"],
          routePath: "/document-links",
          terrenoApp,
        })
      );
      // The recipient's session is its own credential, so this route skips the sign-in guard.
      // Its own per-IP budget, ahead of any multipart parsing, so it holds even when app-wide
      // rate limiting is off.
      const transferLimit = createRouteRateLimitMiddleware({
        keyBy: "ip",
        max: sharing.accessRateLimit?.max ?? 30,
        name: `document-link-transfer:${basePath}`,
        windowMs: sharing.accessRateLimit?.windowMs ?? 15 * 60_000,
      }) as express.RequestHandler;
      app.post(
        `${basePath}/links/download`,
        noStore,
        transferLimit,
        asyncHandler(async (req: express.Request, res: express.Response) => {
          await streamLinkedFile({req, res, store: this.store});
        })
      );
      app.post(
        `${basePath}/links/upload`,
        noStore,
        transferLimit,
        ...uploadRateLimit,
        asyncHandler(async (req: express.Request, res: express.Response) => {
          await receiveLinkedFile({
            assertUploadsEnabled: () =>
              assertFileUploadsEnabled(req, this.options.fileUploadsEnabled),
            parseUpload: parseLinkUpload,
            req,
            res,
            store: this.store,
          });
        })
      );
    }

    // GET basePath/ — List files and folders
    app.get(
      `${basePath}/`,
      ...accessGuard,
      asyncHandler(async (req: express.Request, res: express.Response) => {
        const queryPrefix = (req.query.prefix as string) ?? "";
        const rootPrefix = this.prefixFor(req);
        const fullPrefix = `${rootPrefix}${queryPrefix}`;

        let listed: Awaited<ReturnType<StorageAdapter["list"]>>;
        try {
          listed = await this.store.list({delimiter: "/", prefix: fullPrefix});
        } catch (error) {
          if (!(error instanceof StorageNotFoundError)) {
            throw error;
          }
          logger.warn("Document storage does not exist; returning an empty list");
          const empty: DocumentListResponse = {files: [], folders: [], prefix: queryPrefix};
          return res.json(empty);
        }
        const prefixes = listed.prefixes;

        const documentFiles: DocumentFile[] = listed.objects
          .filter((file) => file.key !== fullPrefix)
          .map((file) => ({
            contentType: file.contentType,
            fullPath: file.key.slice(rootPrefix.length),
            isFolder: false,
            name: file.key.split("/").filter(Boolean).pop() ?? file.key,
            size: file.size,
            updated: file.updated,
          }));

        const folders = prefixes.map((p) => {
          const relative = p.slice(rootPrefix.length);
          return relative;
        });

        const response: DocumentListResponse = {
          files: documentFiles,
          folders,
          prefix: queryPrefix,
          ...(this.options.sharing ? {shareablePrefix: this.shareablePrefixFor(req)} : {}),
        };

        return res.json(response);
      })
    );

    // POST basePath/ — Upload a file
    app.post(
      `${basePath}/`,
      ...accessGuard,
      ...uploadRateLimit,
      asyncHandler(async (req: express.Request, res: express.Response) => {
        await parseOwnerUpload(req, res);
        await assertFileUploadsEnabled(req, this.options.fileUploadsEnabled);
        const file = (req as unknown as {file?: Express.Multer.File}).file;
        if (!file) {
          throw new APIError({status: 400, title: "No file provided"});
        }

        refuseHeif({buffer: file.buffer, mimeType: file.mimetype});
        if (hasByteCheck(file.mimetype)) {
          const check = checkUploadBytes({buffer: file.buffer, mimeType: file.mimetype});
          if (!check.ok) {
            throw new APIError({
              detail: check.reason,
              disableExternalErrorTracking: true,
              status: 400,
              title: MISMATCH_TITLE,
            });
          }
        }

        // Photos can carry GPS and device details, so only the cleaned bytes are stored.
        file.buffer = storableUploadBytes({buffer: file.buffer, mimeType: file.mimetype});

        const targetPrefix = (req.body.prefix as string) ?? "";
        const sanitizedFilename = file.originalname.replace(/[^a-zA-Z0-9._-]/g, "_");
        const key = this.keyFor(req, `${targetPrefix}${sanitizedFilename}`);

        // A share must never serve bytes the recipient was not shared, so replacing a shared
        // key revokes its links first.
        if (sharing && (await headOrFail({key, store: this.store}))) {
          await revokeLinksForStorage({key, reason: "fileReplaced", req, userId: userIdOf(req)});
        }
        try {
          await this.store.put({body: file.buffer, contentType: file.mimetype, key});
        } catch (error: unknown) {
          // The raw error can quote the document's path, so only its class is logged or reported.
          logger.error("Document upload failed", {errorName: errorNameOf(error)});
          throw new APIError({
            disableExternalErrorTracking: true,
            status: 500,
            title: "Failed to store file",
          });
        }

        const documentFile: DocumentFile = {
          contentType: file.mimetype,
          fullPath: `${targetPrefix}${sanitizedFilename}`,
          isFolder: false,
          name: sanitizedFilename,
          size: file.buffer.length,
          updated: DateTime.now().toISO(),
        };

        return res.json(documentFile);
      })
    );

    // GET basePath/download/* — Stream file download
    app.get(
      `${basePath}/download/*filepath`,
      ...accessGuard,
      asyncHandler(async (req: express.Request, res: express.Response) => {
        const filePath = normalizePathParam(req.params.filepath);
        if (!filePath) {
          throw new APIError({status: 400, title: "File path is required"});
        }

        const key = this.keyFor(req, filePath);
        const store = this.store;

        let metadata: Awaited<ReturnType<StorageAdapter["head"]>>;
        try {
          metadata = await store.head({key});
        } catch (error) {
          logger.error("Document download metadata failed", {
            errorName: errorNameOf(error),
          });
          throw new APIError({
            status: 500,
            title: "Failed to access file",
          });
        }
        if (!metadata) {
          throw new APIError({
            disableExternalErrorTracking: true,
            status: 404,
            title: "File not found",
          });
        }

        const contentType = metadata.contentType ?? "application/octet-stream";
        const filename = filePath.split("/").filter(Boolean).pop() ?? "download";

        res.setHeader("Content-Type", contentType);
        res.setHeader("Content-Disposition", contentDisposition(filename));
        res.setHeader("X-Content-Type-Options", "nosniff");
        if (metadata.size) {
          res.setHeader("Content-Length", String(metadata.size));
        }

        try {
          await pipeline(store.createReadStream({key}), res);
        } catch (err: unknown) {
          const pipelineErr = err as {code?: number};
          logger.error("Document download stream failed", {
            status: pipelineErr?.code,
          });
          if (!res.headersSent) {
            throw new APIError({
              status: 500,
              title: "Failed to stream file",
            });
          }
        }
      })
    );

    // POST basePath/folder — Create a folder
    app.post(
      `${basePath}/folder`,
      ...accessGuard,
      asyncHandler(async (req: express.Request, res: express.Response) => {
        const {folderName, prefix} = req.body as {folderName?: string; prefix?: string};
        if (!folderName) {
          throw new APIError({status: 400, title: "Folder name is required"});
        }

        const sanitizedName = folderName.replace(/[^a-zA-Z0-9._-]/g, "_");
        const targetPrefix = prefix ?? "";
        const key = this.keyFor(req, `${targetPrefix}${sanitizedName}/`);

        await this.store.put({body: Buffer.alloc(0), contentType: "application/x-directory", key});

        return res.json({folder: `${targetPrefix}${sanitizedName}/`});
      })
    );

    // DELETE basePath/folder/* — Delete a folder and all its contents
    app.delete(
      `${basePath}/folder/*folderpath`,
      ...accessGuard,
      asyncHandler(async (req: express.Request, res: express.Response) => {
        const folderPath = normalizePathParam(req.params.folderpath);
        if (!folderPath) {
          throw new APIError({status: 400, title: "Folder path is required"});
        }

        const folderPrefix = this.keyFor(
          req,
          folderPath.endsWith("/") ? folderPath : `${folderPath}/`
        );
        const store = this.store;
        const {objects} = await store.list({prefix: folderPrefix});
        await Promise.all(objects.map((object) => store.delete({key: object.key})));
        // Backends with real directories (local disk) keep a populated folder's directory after
        // its files go, so they prune the now-empty directories under the prefix.
        await (store as Partial<DirectoryPruner>).pruneEmptyDirectories?.({prefix: folderPrefix});
        if (this.options.sharing) {
          await revokeLinksForStorage({folderPrefix, req, userId: userIdOf(req)});
        }

        return res.json({success: true});
      })
    );

    // DELETE basePath/* — Delete a file
    app.delete(
      `${basePath}/*filepath`,
      ...accessGuard,
      asyncHandler(async (req: express.Request, res: express.Response) => {
        const filePath = normalizePathParam(req.params.filepath);
        if (!filePath) {
          throw new APIError({status: 400, title: "File path is required"});
        }

        const fileKey = this.keyFor(req, filePath);
        await this.store.delete({key: fileKey});
        if (this.options.sharing) {
          await revokeLinksForStorage({key: fileKey, req, userId: userIdOf(req)});
        }

        return res.json({success: true});
      })
    );
  }
}
