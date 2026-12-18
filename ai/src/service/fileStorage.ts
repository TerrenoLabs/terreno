import {Storage, type StorageOptions} from "@google-cloud/storage";
import {
  APIError,
  GcsStorageAdapter,
  type GcsStorageAdapterOptions,
  logger,
  type StorageAdapter,
} from "@terreno/api";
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

const SIGNED_URL_SECONDS = 60 * 60;

export interface FileStorageServiceOptions {
  /** Any storage adapter. Takes precedence over `bucketName`. */
  adapter?: StorageAdapter;
  /** Shorthand for a `GcsStorageAdapter` on this bucket. */
  bucketName?: string;
  /** Options for the Google Cloud Storage client; used with `bucketName`. */
  storageOptions?: StorageOptions;
}

export class FileStorageService {
  private adapter: StorageAdapter;

  constructor({adapter, bucketName, storageOptions}: FileStorageServiceOptions) {
    if (adapter) {
      this.adapter = adapter;
      return;
    }
    if (!bucketName) {
      throw new APIError({status: 500, title: "FileStorageService requires adapter or bucketName"});
    }
    this.adapter = new GcsStorageAdapter({
      bucketName,
      storage: new Storage(storageOptions) as unknown as GcsStorageAdapterOptions["storage"],
    });
  }

  /**
   * Saves bytes under `<keyPrefix>/<userId>/<timestamp>-<filename>` without a `FileAttachment`.
   * Use it for objects whose lifetime another record controls (skill files).
   */
  async storeObject({
    buffer,
    filename,
    keyPrefix = "uploads",
    mimeType,
    userId,
  }: UploadFileParams): Promise<StoreObjectResult> {
    const timestamp = DateTime.now().toMillis();
    const sanitizedFilename = filename.replace(/[^a-zA-Z0-9._-]/g, "_");
    const gcsKey = `${keyPrefix}/${userId.toString()}/${timestamp}-${sanitizedFilename}`;
    await this.adapter.put({
      body: buffer,
      contentType: mimeType,
      key: gcsKey,
      metadata: {userId: userId.toString()},
    });
    return {gcsKey};
  }

  async upload(params: UploadFileParams): Promise<UploadFileResult> {
    const {buffer, filename, mimeType, userId} = params;
    const {gcsKey} = await this.storeObject(params);
    const url = this.adapter.objectUrl({key: gcsKey});

    const attachment = await FileAttachment.create({
      filename,
      gcsKey,
      mimeType,
      size: buffer.length,
      url,
      userId,
    }).catch(async (error: unknown) => {
      // The caller never learns this key, so remove the object here or it is orphaned.
      await this.adapter.delete({key: gcsKey}).catch((deleteError: unknown) => {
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
    return this.adapter.get({key: gcsKey});
  }

  async getSignedUrl(gcsKey: string): Promise<string> {
    return this.adapter.getSignedUrl({
      action: "read",
      expiresInSeconds: SIGNED_URL_SECONDS,
      key: gcsKey,
    });
  }

  async delete(gcsKey: string): Promise<void> {
    await this.adapter.delete({key: gcsKey});

    await FileAttachment.findOneAndUpdate({gcsKey}, {deleted: true});
  }
}
