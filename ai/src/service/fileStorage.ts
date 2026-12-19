import type {StorageOptions} from "@google-cloud/storage";
import {logger} from "@terreno/api";
import {DateTime} from "luxon";

import {FileAttachment} from "../models/fileAttachment";

const loadStorage = () => import("@google-cloud/storage");
type StorageClient = InstanceType<Awaited<ReturnType<typeof loadStorage>>["Storage"]>;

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

export class FileStorageService {
  private storage?: StorageClient;
  private readonly bucketName: string;
  private readonly storageOptions?: StorageOptions;

  constructor({bucketName, storageOptions}: {bucketName: string; storageOptions?: StorageOptions}) {
    this.storageOptions = storageOptions;
    this.bucketName = bucketName;
  }

  private async getBucket() {
    if (!this.storage) {
      const {Storage} = await loadStorage();
      this.storage ??= new Storage(this.storageOptions);
    }
    return this.storage.bucket(this.bucketName);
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
    await (await this.getBucket()).file(gcsKey).save(buffer, {
      contentType: mimeType,
      metadata: {userId: userId.toString()},
    });
    return {gcsKey};
  }

  async upload(params: UploadFileParams): Promise<UploadFileResult> {
    const {buffer, filename, mimeType, userId} = params;
    const {gcsKey} = await this.storeObject(params);
    const file = (await this.getBucket()).file(gcsKey);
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
    const bucket = await this.getBucket();
    const [contents] = await bucket.file(gcsKey).download();
    return contents;
  }

  async getSignedUrl(gcsKey: string): Promise<string> {
    const file = (await this.getBucket()).file(gcsKey);
    const [url] = await file.getSignedUrl({
      action: "read",
      expires: DateTime.now().plus({hours: 1}).toMillis(),
      version: "v4",
    });
    return url;
  }

  async delete(gcsKey: string): Promise<void> {
    const file = (await this.getBucket()).file(gcsKey);
    await file.delete({ignoreNotFound: true});

    await FileAttachment.findOneAndUpdate({gcsKey}, {deleted: true});
  }
}
