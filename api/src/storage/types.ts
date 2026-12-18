import type {Readable} from "node:stream";

export interface StorageObject {
  contentType?: string;
  key: string;
  size: number;
  /** ISO 8601 time of the last write. */
  updated: string;
}

export interface StorageListResult {
  objects: StorageObject[];
  prefixes: string[];
}

export interface StorageAdapter {
  readonly id: string;
  createReadStream(args: {key: string}): Readable;
  delete(args: {key: string}): Promise<void>;
  get(args: {key: string}): Promise<Buffer>;
  getSignedUrl(args: {
    action: "read" | "write";
    contentType?: string;
    expiresInSeconds: number;
    key: string;
  }): Promise<string>;
  head(args: {key: string}): Promise<StorageObject | null>;
  list(args: {delimiter?: string; prefix?: string}): Promise<StorageListResult>;
  /** A stable, unsigned locator for the object. Not necessarily fetchable. */
  objectUrl(args: {key: string}): string;
  put(args: {
    body: Buffer;
    contentType?: string;
    key: string;
    metadata?: Record<string, string>;
  }): Promise<void>;
  /**
   * Optional atomic create-only write: it throws `StorageExistsError` (code `EEXIST`) when the key
   * is already taken, instead of replacing the object. Request links, which accept uploads from
   * outside the app, need it so an upload can never overwrite an owner's file.
   */
  putCreateOnly?(args: {
    body: Buffer;
    contentType?: string;
    key: string;
    metadata?: Record<string, string>;
  }): Promise<void>;
}

export class StorageNotFoundError extends Error {
  constructor(key: string) {
    super(`Storage object not found: ${key}`);
    this.name = "StorageNotFoundError";
  }
}

/** Thrown by a create-only write when the key is already taken; `code` is `EEXIST`. */
export class StorageExistsError extends Error {
  readonly code = "EEXIST";

  constructor(key: string) {
    super(`Storage object already exists: ${key}`);
    this.name = "StorageExistsError";
  }
}
