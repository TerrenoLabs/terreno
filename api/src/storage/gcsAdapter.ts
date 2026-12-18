import {PassThrough, type Readable} from "node:stream";
import {DateTime} from "luxon";
import {APIError} from "../errors";

import {assertValidStorageKey} from "./keys";
import {
  type StorageAdapter,
  StorageExistsError,
  type StorageListResult,
  StorageNotFoundError,
  type StorageObject,
} from "./types";

const INSTALL_HINT =
  "GcsStorageAdapter requires optional peer dependency @google-cloud/storage. Install it with: bun add @google-cloud/storage";

interface GcsFileLike {
  createReadStream: () => Readable;
  delete: (options?: {ignoreNotFound?: boolean}) => Promise<unknown>;
  download: () => Promise<[Buffer]>;
  getMetadata: () => Promise<[Record<string, unknown>]>;
  getSignedUrl: (config: Record<string, unknown>) => Promise<[string]>;
  name: string;
  save: (data: Buffer, options?: Record<string, unknown>) => Promise<void>;
}

interface GcsBucketLike {
  file: (name: string) => GcsFileLike;
  getFiles: (
    query: Record<string, unknown>
  ) => Promise<[Array<GcsFileLike & {metadata?: Record<string, unknown>}>, unknown, unknown]>;
}

export interface GcsStorageClient {
  bucket: (name: string) => GcsBucketLike;
}

export interface GcsStorageAdapterOptions {
  bucketName: string;
  /** Loads the `@google-cloud/storage` module. Overridable for tests. */
  loadModule?: () => {Storage: new (options?: Record<string, unknown>) => GcsStorageClient};
  /** A ready client. When set, the optional peer is never loaded. */
  storage?: GcsStorageClient;
  storageOptions?: Record<string, unknown>;
}

const isNotFound = (error: unknown): boolean => {
  const err = error as {code?: unknown; errors?: Array<{reason?: string}>} | null;
  return err?.code === 404 || err?.errors?.some((item) => item.reason === "notFound") === true;
};

const toStorageObject = (key: string, metadata: Record<string, unknown>): StorageObject => ({
  contentType: typeof metadata.contentType === "string" ? metadata.contentType : undefined,
  key,
  size: Number(metadata.size ?? 0),
  updated:
    typeof metadata.updated === "string" && DateTime.fromISO(metadata.updated).isValid
      ? metadata.updated
      : DateTime.utc().toISO(),
});

/** Google Cloud Storage adapter. `@google-cloud/storage` is an optional peer dependency. */
export class GcsStorageAdapter implements StorageAdapter {
  readonly id = "gcs";

  private readonly bucketName: string;
  private readonly storage: GcsStorageClient;

  constructor({bucketName, loadModule, storage, storageOptions}: GcsStorageAdapterOptions) {
    this.bucketName = bucketName;
    if (storage) {
      this.storage = storage;
      return;
    }
    try {
      const load =
        loadModule ??
        ((): ReturnType<NonNullable<GcsStorageAdapterOptions["loadModule"]>> =>
          require("@google-cloud/storage"));
      const {Storage} = load();
      this.storage = new Storage(storageOptions);
    } catch (error) {
      throw new APIError({cause: error, status: 500, title: INSTALL_HINT});
    }
  }

  private bucket(): GcsBucketLike {
    return this.storage.bucket(this.bucketName);
  }

  private file(key: string): GcsFileLike {
    assertValidStorageKey(key);
    return this.bucket().file(key);
  }

  createReadStream({key}: {key: string}): Readable {
    const out = new PassThrough();
    const source = this.file(key).createReadStream();
    source.on("error", (error) => {
      out.destroy(isNotFound(error) ? new StorageNotFoundError(key) : error);
    });
    source.pipe(out);
    return out;
  }

  async delete({key}: {key: string}): Promise<void> {
    await this.file(key).delete({ignoreNotFound: true});
  }

  async get({key}: {key: string}): Promise<Buffer> {
    try {
      const [contents] = await this.file(key).download();
      return contents;
    } catch (error) {
      throw isNotFound(error) ? new StorageNotFoundError(key) : error;
    }
  }

  async getSignedUrl({
    action,
    contentType,
    expiresInSeconds,
    key,
  }: {
    action: "read" | "write";
    contentType?: string;
    expiresInSeconds: number;
    key: string;
  }): Promise<string> {
    const config: Record<string, unknown> = {
      action,
      expires: DateTime.now().plus({seconds: expiresInSeconds}).toMillis(),
      version: "v4",
    };
    if (action === "write" && contentType) {
      config.contentType = contentType;
    }
    const [url] = await this.file(key).getSignedUrl(config);
    return url;
  }

  async head({key}: {key: string}): Promise<StorageObject | null> {
    try {
      const [metadata] = await this.file(key).getMetadata();
      return toStorageObject(key, metadata);
    } catch (error) {
      if (isNotFound(error)) {
        return null;
      }
      throw error;
    }
  }

  async list({
    delimiter,
    prefix,
  }: {
    delimiter?: string;
    prefix?: string;
  }): Promise<StorageListResult> {
    try {
      // autoPaginate must be off: only then does the client return each page's apiResponse, the
      // one place a delimiter listing reports its folder prefixes.
      let query: Record<string, unknown> | null = {autoPaginate: false};
      if (prefix) {
        query.prefix = prefix;
      }
      if (delimiter) {
        query.delimiter = delimiter;
      }
      const objects: StorageObject[] = [];
      const prefixes = new Set<string>();
      while (query) {
        const [files, nextQuery, apiResponse] = (await this.bucket().getFiles(query)) as [
          Array<{metadata?: Record<string, unknown>; name: string}>,
          Record<string, unknown> | null | undefined,
          {prefixes?: string[]} | null | undefined,
        ];
        for (const file of files) {
          // A folder marker is an empty object whose name ends in the delimiter.
          if (!(delimiter && file.name.endsWith(delimiter))) {
            objects.push(toStorageObject(file.name, file.metadata ?? {}));
          }
        }
        for (const folder of apiResponse?.prefixes ?? []) {
          prefixes.add(folder);
        }
        query = nextQuery ?? null;
      }
      return {objects, prefixes: [...prefixes]};
    } catch (error) {
      throw isNotFound(error) ? new StorageNotFoundError(prefix ?? "") : error;
    }
  }

  objectUrl({key}: {key: string}): string {
    return `https://storage.googleapis.com/${this.bucketName}/${key}`;
  }

  async put(args: {
    body: Buffer;
    contentType?: string;
    key: string;
    metadata?: Record<string, string>;
  }): Promise<void> {
    await this.file(args.key).save(args.body, this.saveOptions(args));
  }

  /** Create-only write (`ifGenerationMatch: 0`): throws `StorageExistsError` when the key is taken. */
  async putCreateOnly(args: {
    body: Buffer;
    contentType?: string;
    key: string;
    metadata?: Record<string, string>;
  }): Promise<void> {
    try {
      await this.file(args.key).save(args.body, {
        ...this.saveOptions(args),
        preconditionOpts: {ifGenerationMatch: 0},
      });
    } catch (error) {
      if ((error as {code?: number}).code === 412) {
        throw new StorageExistsError(args.key);
      }
      throw error;
    }
  }

  private saveOptions({
    contentType,
    metadata,
  }: {
    contentType?: string;
    metadata?: Record<string, string>;
  }): Record<string, unknown> {
    const options: Record<string, unknown> = {resumable: false};
    if (contentType) {
      options.contentType = contentType;
    }
    if (metadata) {
      options.metadata = {metadata};
    }
    return options;
  }
}
