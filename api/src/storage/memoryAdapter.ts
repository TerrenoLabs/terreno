import {Readable} from "node:stream";

import {DateTime} from "luxon";

import {assertValidStorageKey} from "./keys";
import {
  type StorageAdapter,
  StorageExistsError,
  type StorageListResult,
  StorageNotFoundError,
  type StorageObject,
} from "./types";

interface StoredEntry {
  body: Buffer;
  contentType?: string;
  metadata?: Record<string, string>;
  updated: string;
}

/** In-process adapter for tests and local experiments. Nothing is persisted. */
export class MemoryStorageAdapter implements StorageAdapter {
  readonly id = "memory";

  private readonly entries = new Map<string, StoredEntry>();

  private toObject(key: string, entry: StoredEntry): StorageObject {
    return {
      contentType: entry.contentType,
      key,
      size: entry.body.length,
      updated: entry.updated,
    };
  }

  createReadStream({key}: {key: string}): Readable {
    assertValidStorageKey(key);
    const entry = this.entries.get(key);
    if (!entry) {
      return new Readable({
        read() {
          this.destroy(new StorageNotFoundError(key));
        },
      });
    }
    return Readable.from([entry.body]);
  }

  async delete({key}: {key: string}): Promise<void> {
    assertValidStorageKey(key);
    this.entries.delete(key);
  }

  async get({key}: {key: string}): Promise<Buffer> {
    assertValidStorageKey(key);
    const entry = this.entries.get(key);
    if (!entry) {
      throw new StorageNotFoundError(key);
    }
    return Buffer.from(entry.body);
  }

  async getSignedUrl({
    action,
    expiresInSeconds,
    key,
  }: {
    action: "read" | "write";
    contentType?: string;
    expiresInSeconds: number;
    key: string;
  }): Promise<string> {
    assertValidStorageKey(key);
    return `${this.objectUrl({key})}?action=${action}&expiresIn=${expiresInSeconds}`;
  }

  async head({key}: {key: string}): Promise<StorageObject | null> {
    assertValidStorageKey(key);
    const entry = this.entries.get(key);
    return entry ? this.toObject(key, entry) : null;
  }

  async list({
    delimiter,
    prefix = "",
  }: {
    delimiter?: string;
    prefix?: string;
  }): Promise<StorageListResult> {
    const objects: StorageObject[] = [];
    const prefixes = new Set<string>();
    for (const [key, entry] of this.entries) {
      if (!key.startsWith(prefix)) {
        continue;
      }
      const delimiterIndex = delimiter ? key.indexOf(delimiter, prefix.length) : -1;
      if (delimiterIndex === -1) {
        objects.push(this.toObject(key, entry));
        continue;
      }
      prefixes.add(key.slice(0, delimiterIndex + (delimiter as string).length));
    }
    objects.sort((a, b) => a.key.localeCompare(b.key));
    return {objects, prefixes: [...prefixes].sort()};
  }

  objectUrl({key}: {key: string}): string {
    return `memory://${key}`;
  }

  async put({
    body,
    contentType,
    key,
    metadata,
  }: {
    body: Buffer;
    contentType?: string;
    key: string;
    metadata?: Record<string, string>;
  }): Promise<void> {
    assertValidStorageKey(key);
    this.entries.set(key, {
      body: Buffer.from(body),
      contentType,
      metadata,
      updated: DateTime.utc().toISO() as string,
    });
  }

  /** Create-only write: throws `StorageExistsError` when the key is taken. */
  async putCreateOnly(args: {
    body: Buffer;
    contentType?: string;
    key: string;
    metadata?: Record<string, string>;
  }): Promise<void> {
    assertValidStorageKey(args.key);
    if (this.entries.has(args.key)) {
      throw new StorageExistsError(args.key);
    }
    await this.put(args);
  }
}
