import {Storage, type StorageOptions} from "@google-cloud/storage";
import {logger} from "@terreno/api";
import {DateTime} from "luxon";

import {FileAttachment} from "../models/fileAttachment";

export interface UploadFileParams {
  buffer: Buffer;
  filename: string;
  /** First segment(s) of the storage key; defaults to `uploads`. */
  keyPrefix?: string;
  mimeType: string;
  userId: import("mongoose").Types.ObjectId;
}

/** `storeObject` params: `userId` is optional so system writes (built-in skills) need no owner. */
export interface StoreObjectParams extends Omit<UploadFileParams, "userId"> {
  /** `Content-Disposition` for the object, such as `attachment` for SVG that must never render inline. */
  contentDisposition?: string;
  /** Exact storage key; overrides `keyPrefix`. */
  gcsKey?: string;
  /** Owner recorded in the key and object metadata; omitted for system-owned objects. */
  userId?: import("mongoose").Types.ObjectId;
}

export interface StoreObjectResult {
  gcsKey: string;
}

/**
 * Stores and deletes objects that another record owns, such as a skill's files. They get no
 * `FileAttachment`, so the `/files` routes never list, read, or delete them.
 */
export type OwnedObjectStorage = Pick<FileStorageService, "delete" | "storeObject">;

/** An `OwnedObjectStorage`, or a function returning the current one when storage changes at runtime. */
export type OwnedObjectStorageSource = OwnedObjectStorage | (() => OwnedObjectStorage | undefined);

export const resolveOwnedObjectStorage = (
  source: OwnedObjectStorageSource | undefined
): OwnedObjectStorage | undefined => (typeof source === "function" ? source() : source);

export interface UploadFileResult {
  filename: string;
  gcsKey: string;
  /** The `FileAttachment` id, sent as `fileId` in an answer to a `files` ask. */
  id: string;
  mimeType: string;
  size: number;
  url: string;
}

export class FileStorageService {
  private storage: Storage;
  private bucketName: string;

  constructor({bucketName, storageOptions}: {bucketName: string; storageOptions?: StorageOptions}) {
    this.storage = new Storage(storageOptions);
    this.bucketName = bucketName;
  }

  private get bucket() {
    return this.storage.bucket(this.bucketName);
  }

  /**
   * Saves bytes under `<keyPrefix>/<userId>/<timestamp>-<filename>` (or
   * `<keyPrefix>/<timestamp>-<filename>` without a `userId`) without a `FileAttachment`.
   * Use it for objects whose lifetime another record controls (skill files). Pass `gcsKey` to
   * store under an exact key instead (artifact versions use `artifacts/<id>/v<n>.<ext>`).
   */
  async storeObject({
    buffer,
    contentDisposition,
    filename,
    gcsKey: exactKey,
    keyPrefix = "uploads",
    mimeType,
    userId,
  }: StoreObjectParams): Promise<StoreObjectResult> {
    const timestamp = DateTime.now().toMillis();
    const sanitizedFilename = filename.replace(/[^a-zA-Z0-9._-]/g, "_");
    const ownerSegment = userId ? `${userId.toString()}/` : "";
    const gcsKey = exactKey ?? `${keyPrefix}/${ownerSegment}${timestamp}-${sanitizedFilename}`;
    const metadata = {
      ...(contentDisposition ? {contentDisposition} : {}),
      ...(userId ? {userId: userId.toString()} : {}),
    };
    await this.bucket.file(gcsKey).save(buffer, {
      contentType: mimeType,
      ...(Object.keys(metadata).length > 0 ? {metadata} : {}),
    });
    return {gcsKey};
  }

  async upload(params: UploadFileParams): Promise<UploadFileResult> {
    const {buffer, filename, mimeType, userId} = params;
    const {gcsKey} = await this.storeObject(params);
    const file = this.bucket.file(gcsKey);
    const url = `https://storage.googleapis.com/${this.bucketName}/${gcsKey}`;

    const attachment = await FileAttachment.create({
      filename,
      gcsKey,
      mimeType,
      size: buffer.length,
      url,
      userId,
    }).catch(async (error: unknown) => {
      // The caller never learns this key, so remove the object here or it is orphaned.
      await file.delete({ignoreNotFound: true}).catch((deleteError: unknown) => {
        logger.warn("Failed to delete stored object after attachment create failed", {
          error: deleteError instanceof Error ? deleteError.message : String(deleteError),
          gcsKey,
        });
      });
      throw error;
    });

    return {filename, gcsKey, id: attachment._id.toString(), mimeType, size: buffer.length, url};
  }

  /** The bytes of an upload, so a `files` ask answer can reach the model. */
  async download(gcsKey: string): Promise<Buffer> {
    const [contents] = await this.bucket.file(gcsKey).download();
    return contents;
  }

  async getSignedUrl(gcsKey: string): Promise<string> {
    const file = this.bucket.file(gcsKey);
    const [url] = await file.getSignedUrl({
      action: "read",
      expires: DateTime.now().plus({hours: 1}).toMillis(),
      version: "v4",
    });
    return url;
  }

  async delete(gcsKey: string): Promise<void> {
    const file = this.bucket.file(gcsKey);
    await file.delete({ignoreNotFound: true});

    await FileAttachment.findOneAndUpdate({gcsKey}, {deleted: true});
  }
}
