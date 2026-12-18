import {createHash, createHmac, timingSafeEqual} from "node:crypto";
import {createReadStream} from "node:fs";
import {
  link,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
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

const META_DIR = ".terreno-meta";
const DEFAULT_BASE_PATH = "/storage/local";

export interface LocalDiskStorageAdapterOptions {
  /** Mount path of `LocalStorageApp`. Default `/storage/local`. */
  basePath?: string;
  /** Whether a signed write URL may replace an existing object. Default true. */
  overwrite?: boolean;
  /** Origin that signed URLs point at, e.g. `http://localhost:4000`. */
  publicBaseUrl: string;
  rootDir: string;
  signingSecret: string;
}

interface SidecarMeta {
  contentType?: string;
  metadata?: Record<string, string>;
}

export interface VerifySignedUrlArgs {
  action: "read" | "write";
  contentType?: string;
  expires: string;
  key: string;
  sig: string;
}

// A loop instead of `/\/+$/` keeps trimming linear on long runs of slashes.
const trimTrailingSlashes = (value: string): string => {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") {
    end -= 1;
  }
  return value.slice(0, end);
};

const isNotFound = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR";
};

/**
 * Stores objects as files under `rootDir` for local development and tests. Signed URLs are
 * served by `LocalStorageApp`. Not for production use.
 */
export class LocalDiskStorageAdapter implements StorageAdapter {
  readonly id = "local";
  readonly basePath: string;
  readonly overwrite: boolean;
  private readonly publicBaseUrl: string;
  private readonly rootDir: string;
  private readonly signingSecret: string;

  constructor(options: LocalDiskStorageAdapterOptions) {
    if (!options.signingSecret) {
      throw new APIError({status: 500, title: "LocalDiskStorageAdapter requires signingSecret"});
    }
    this.basePath = trimTrailingSlashes(options.basePath ?? DEFAULT_BASE_PATH);
    this.overwrite = options.overwrite ?? true;
    this.publicBaseUrl = trimTrailingSlashes(options.publicBaseUrl);
    this.rootDir = path.resolve(options.rootDir);
    this.signingSecret = options.signingSecret;
  }

  private filePath(key: string): string {
    assertValidStorageKey(key);
    // Segments must already be canonical (a trailing slash marks a folder), so two spellings can
    // never name one file and the reserved metadata directory cannot be reached by an alias.
    const segments = (key.endsWith("/") ? key.slice(0, -1) : key).split("/");
    if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
      throw new APIError({status: 400, title: "Invalid storage key"});
    }
    const resolved = path.resolve(this.rootDir, key);
    const metaRoot = path.join(this.rootDir, META_DIR);
    if (resolved === metaRoot || resolved.startsWith(metaRoot + path.sep)) {
      throw new APIError({status: 400, title: "Invalid storage key"});
    }
    if (resolved !== this.rootDir && !resolved.startsWith(this.rootDir + path.sep)) {
      throw new APIError({status: 400, title: "Invalid storage key"});
    }
    return resolved;
  }

  /**
   * Refuses a path when any existing component below rootDir is a symbolic link, so a link
   * planted inside the root can never lead a read, write, list or delete outside it. A component
   * that does not exist yet ends the walk: nothing below it can be a link.
   */
  private async assertNoSymlinks(filePath: string): Promise<void> {
    const relative = path.relative(this.rootDir, filePath);
    let current = this.rootDir;
    for (const segment of relative.split(path.sep).filter(Boolean)) {
      current = path.join(current, segment);
      let isLink: boolean;
      try {
        isLink = (await lstat(current)).isSymbolicLink();
      } catch (error) {
        if (isNotFound(error)) {
          return;
        }
        throw error;
      }
      if (isLink) {
        throw new APIError({status: 400, title: "Invalid storage key"});
      }
    }
  }

  private metaPath(key: string): string {
    // One flat file per key, named by the key's digest: a key such as "a" and a key such as
    // "a.json/x" can never need the same path as both a file and a directory.
    const digest = createHash("sha256").update(key).digest("hex");
    return path.join(this.rootDir, META_DIR, `${digest}.json`);
  }

  private async readMeta(key: string): Promise<SidecarMeta> {
    try {
      await this.assertNoSymlinks(this.metaPath(key));
      return JSON.parse(await readFile(this.metaPath(key), "utf8")) as SidecarMeta;
    } catch {
      return {};
    }
  }

  private sign({
    action,
    contentType,
    expires,
    key,
  }: {
    action: string;
    contentType?: string;
    expires: string;
    key: string;
  }): string {
    return createHmac("sha256", this.signingSecret)
      .update([action, key, expires, contentType ?? ""].join("\n"))
      .digest("hex");
  }

  /** True when `sig` matches and `expires` (unix seconds) has not passed. */
  verifySignedUrl({action, contentType, expires, key, sig}: VerifySignedUrlArgs): boolean {
    const expiresAt = Number(expires);
    if (!Number.isFinite(expiresAt) || DateTime.utc().toSeconds() > expiresAt) {
      return false;
    }
    if (!/^[0-9a-f]{64}$/.test(sig)) {
      return false;
    }
    const expected = this.sign({action, contentType, expires, key});
    return timingSafeEqual(Buffer.from(sig, "hex"), Buffer.from(expected, "hex"));
  }

  private async walk(dir: string, prefix: string, out: StorageObject[]): Promise<void> {
    const entries = await readdir(dir, {withFileTypes: true}).catch(() => []);
    if (entries.length === 0 && prefix !== "") {
      const info = await stat(dir);
      out.push({key: prefix, size: 0, updated: info.mtime.toISOString()});
      return;
    }
    for (const entry of entries) {
      if ((prefix === "" && entry.name === META_DIR) || entry.isSymbolicLink()) {
        continue;
      }
      if (entry.isDirectory()) {
        await this.walk(path.join(dir, entry.name), `${prefix}${entry.name}/`, out);
        continue;
      }
      const key = `${prefix}${entry.name}`;
      const info = await stat(path.join(dir, entry.name));
      const meta = await this.readMeta(key);
      out.push({
        contentType: meta.contentType,
        key,
        size: info.size,
        updated: info.mtime.toISOString(),
      });
    }
  }

  createReadStream({key}: {key: string}): Readable {
    const out = new PassThrough();
    let filePath: string;
    try {
      filePath = this.filePath(key);
    } catch (error) {
      out.destroy(error as Error);
      return out;
    }
    this.assertNoSymlinks(filePath)
      .then(() => {
        const source = createReadStream(filePath);
        source.on("error", (error) => {
          out.destroy(isNotFound(error) ? new StorageNotFoundError(key) : error);
        });
        source.pipe(out);
      })
      .catch((error: Error) => {
        out.destroy(error);
      });
    return out;
  }

  async delete({key}: {key: string}): Promise<void> {
    const filePath = this.filePath(key);
    await this.assertNoSymlinks(filePath);
    if (key.endsWith("/")) {
      // Only an empty marker directory is removed; a missing or non-empty one is left alone.
      await rmdir(filePath).catch((error: unknown) => {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTEMPTY" && code !== "ENOTDIR") {
          throw error;
        }
      });
      return;
    }
    const metaPath = this.metaPath(key);
    await this.assertNoSymlinks(metaPath);
    await rm(filePath, {force: true});
    await rm(metaPath, {force: true});
  }

  /** Removes the empty directories under a folder prefix, deepest first, and the folder itself. */
  async pruneEmptyDirectories({prefix}: {prefix: string}): Promise<void> {
    const root = this.filePath(prefix.endsWith("/") ? prefix : `${prefix}/`);
    await this.assertNoSymlinks(root);
    const prune = async (dir: string): Promise<void> => {
      const entries = await readdir(dir, {withFileTypes: true}).catch(() => []);
      for (const entry of entries) {
        if (entry.isDirectory()) {
          await prune(path.join(dir, entry.name));
        }
      }
      await rmdir(dir).catch(() => undefined);
    };
    await prune(root);
  }

  async get({key}: {key: string}): Promise<Buffer> {
    const filePath = this.filePath(key);
    await this.assertNoSymlinks(filePath);
    try {
      return await readFile(filePath);
    } catch (error) {
      if (isNotFound(error)) {
        throw new StorageNotFoundError(key);
      }
      throw error;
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
    this.filePath(key);
    const expires = String(Math.floor(DateTime.utc().toSeconds()) + expiresInSeconds);
    const sig = this.sign({action, contentType, expires, key});
    const query = new URLSearchParams({action, expires, sig});
    return `${this.objectUrl({key: encodeKey(key)})}?${query.toString()}`;
  }

  async head({key}: {key: string}): Promise<StorageObject | null> {
    const filePath = this.filePath(key);
    if (key.endsWith("/")) {
      return null;
    }
    await this.assertNoSymlinks(filePath);
    try {
      const info = await stat(filePath);
      if (!info.isFile()) {
        return null;
      }
      const meta = await this.readMeta(key);
      return {
        contentType: meta.contentType,
        key,
        size: info.size,
        updated: info.mtime.toISOString(),
      };
    } catch (error) {
      if (isNotFound(error)) {
        return null;
      }
      throw error;
    }
  }

  async list({
    delimiter,
    prefix = "",
  }: {
    delimiter?: string;
    prefix?: string;
  }): Promise<StorageListResult> {
    const all: StorageObject[] = [];
    await this.walk(this.rootDir, "", all);
    const objects: StorageObject[] = [];
    const prefixes = new Set<string>();
    for (const object of all) {
      if (!object.key.startsWith(prefix)) {
        continue;
      }
      const delimiterIndex = delimiter ? object.key.indexOf(delimiter, prefix.length) : -1;
      if (delimiterIndex === -1) {
        objects.push(object);
        continue;
      }
      prefixes.add(object.key.slice(0, delimiterIndex + (delimiter as string).length));
    }
    objects.sort((a, b) => a.key.localeCompare(b.key));
    return {objects, prefixes: [...prefixes].sort()};
  }

  objectUrl({key}: {key: string}): string {
    return `${this.publicBaseUrl}${this.basePath}/${key}`;
  }

  async put(args: {
    body: Buffer;
    contentType?: string;
    key: string;
    metadata?: Record<string, string>;
  }): Promise<void> {
    await this.publish(args, true);
  }

  /** Atomic create-only write for signed PUT: throws EEXIST when the key is already taken. */
  async putCreateOnly(args: {
    body: Buffer;
    contentType?: string;
    key: string;
    metadata?: Record<string, string>;
  }): Promise<void> {
    await this.publish(args, false);
  }

  private async publish(
    {
      body,
      contentType,
      key,
      metadata,
    }: {
      body: Buffer;
      contentType?: string;
      key: string;
      metadata?: Record<string, string>;
    },
    replace: boolean
  ): Promise<void> {
    const filePath = this.filePath(key);
    await this.assertNoSymlinks(filePath);
    if (key.endsWith("/")) {
      await mkdir(filePath, {recursive: true});
      return;
    }
    // The sidecar lives beside the bytes under rootDir, so it gets the same symlink check.
    const metaPath = this.metaPath(key);
    await this.assertNoSymlinks(metaPath);
    await mkdir(path.dirname(filePath), {recursive: true});
    const tempPath = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    await writeFile(tempPath, body);
    const hasMeta = contentType !== undefined || metadata !== undefined;
    const sidecar = JSON.stringify({contentType, metadata} satisfies SidecarMeta);
    if (replace) {
      await this.replaceObject({filePath, hasMeta, metaPath, sidecar, tempPath});
      return;
    }
    // A hard link fails with EEXIST when the key is taken, so of two parallel creates only one
    // publishes; rename would silently replace the winner.
    try {
      await link(tempPath, filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw new StorageExistsError(key);
      }
      throw error;
    } finally {
      await rm(tempPath, {force: true});
    }
    if (!hasMeta) {
      await rm(metaPath, {force: true});
      return;
    }
    try {
      await mkdir(path.dirname(metaPath), {recursive: true});
      await writeFile(metaPath, sidecar);
    } catch (error: unknown) {
      // The create just made this file, so a write that could not record its metadata must not
      // stay visible as a finished upload.
      await rm(filePath, {force: true});
      throw error;
    }
  }

  // The new sidecar is staged and swapped in before the bytes, so a sidecar that cannot be
  // written leaves the previous bytes and metadata untouched.
  private async replaceObject({
    filePath,
    hasMeta,
    metaPath,
    sidecar,
    tempPath,
  }: {
    filePath: string;
    hasMeta: boolean;
    metaPath: string;
    sidecar: string;
    tempPath: string;
  }): Promise<void> {
    const metaTempPath = `${metaPath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    try {
      if (hasMeta) {
        await mkdir(path.dirname(metaPath), {recursive: true});
        await writeFile(metaTempPath, sidecar);
        await rename(metaTempPath, metaPath);
      } else {
        await rm(metaPath, {force: true});
      }
      await rename(tempPath, filePath);
    } finally {
      await rm(tempPath, {force: true});
      await rm(metaTempPath, {force: true});
    }
  }
}

const encodeKey = (key: string): string => key.split("/").map(encodeURIComponent).join("/");
