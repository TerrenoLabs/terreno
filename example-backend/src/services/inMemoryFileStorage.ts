import {FileStorageService} from "@terreno/ai";
import {APIError} from "@terreno/api";
import {DateTime} from "luxon";
import mongoose from "mongoose";

type StoreObjectParams = Parameters<FileStorageService["storeObject"]>[0];
type StoreObjectResult = Awaited<ReturnType<FileStorageService["storeObject"]>>;
type UploadFileParams = Parameters<FileStorageService["upload"]>[0];
type UploadFileResult = Awaited<ReturnType<FileStorageService["upload"]>>;

/**
 * Turns on `InMemoryFileStorageService` for the artifact routes when `"true"`. Only the
 * Playwright e2e backend sets it (playwright.config.ts and the CI e2e jobs), so the artifact
 * library answers without a Google Cloud Storage bucket. Never set it in a deployed environment.
 */
export const E2E_IN_MEMORY_FILE_STORAGE_ENV = "E2E_IN_MEMORY_FILE_STORAGE";

interface StoredObject {
  buffer: Buffer;
  mimeType: string;
}

/**
 * A `FileStorageService` that keeps objects in process memory and signs them as `data:` URLs.
 * It is for e2e runs only: bytes vanish on restart and are never shared between processes.
 */
export class InMemoryFileStorageService extends FileStorageService {
  private objects = new Map<string, StoredObject>();

  constructor() {
    // The parent's GCS client is never called: every method that would touch the bucket is overridden.
    super({bucketName: "terreno-e2e-in-memory"});
  }

  override async storeObject({
    buffer,
    filename,
    gcsKey: exactKey,
    keyPrefix = "uploads",
    mimeType,
    userId,
  }: StoreObjectParams): Promise<StoreObjectResult> {
    const sanitizedFilename = filename.replace(/[^a-zA-Z0-9._-]/g, "_");
    const ownerSegment = userId ? `${userId.toString()}/` : "";
    const gcsKey =
      exactKey ?? `${keyPrefix}/${ownerSegment}${DateTime.now().toMillis()}-${sanitizedFilename}`;
    this.objects.set(gcsKey, {buffer, mimeType});
    return {gcsKey};
  }

  override async upload(params: UploadFileParams): Promise<UploadFileResult> {
    const {gcsKey} = await this.storeObject(params);
    return {
      filename: params.filename,
      gcsKey,
      id: new mongoose.Types.ObjectId().toString(),
      mimeType: params.mimeType,
      size: params.buffer.length,
      url: await this.getSignedUrl(gcsKey),
    };
  }

  override async download(gcsKey: string): Promise<Buffer> {
    const stored = this.objects.get(gcsKey);
    if (!stored) {
      throw new APIError({
        detail: `No object stored at ${gcsKey}`,
        status: 404,
        title: "File not found",
      });
    }
    return stored.buffer;
  }

  override async getSignedUrl(gcsKey: string): Promise<string> {
    const stored = this.objects.get(gcsKey);
    if (!stored) {
      throw new APIError({
        detail: `No object stored at ${gcsKey}`,
        status: 404,
        title: "File not found",
      });
    }
    return `data:${stored.mimeType};base64,${stored.buffer.toString("base64")}`;
  }

  override async delete(gcsKey: string): Promise<void> {
    this.objects.delete(gcsKey);
  }
}

let e2eStorage: InMemoryFileStorageService | undefined;

/** The shared in-memory storage when the e2e flag is set, else `undefined`. */
export const e2eInMemoryFileStorage = (): InMemoryFileStorageService | undefined => {
  if (process.env[E2E_IN_MEMORY_FILE_STORAGE_ENV] !== "true") {
    return undefined;
  }
  e2eStorage ??= new InMemoryFileStorageService();
  return e2eStorage;
};
