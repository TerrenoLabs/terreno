import type express from "express";

import {isAPIError} from "../errors";

import type {LocalDiskStorageAdapter} from "./localDiskAdapter";
import {StorageNotFoundError} from "./types";

const DEFAULT_MAX_FILE_SIZE = 10 * 1024 * 1024;
const INLINE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "application/pdf",
]);

export interface LocalStorageAppOptions {
  adapter: LocalDiskStorageAdapter;
  /** Largest accepted PUT body in bytes. Default 10 MB. */
  maxFileSize?: number;
}

const queryString = (value: unknown): string => (typeof value === "string" ? value : "");

/**
 * Serves the signed URLs a `LocalDiskStorageAdapter` hands out. Register `mount` with
 * `TerrenoApp.addMiddleware`: it runs before body parsing, so bodies arrive as raw bytes, and
 * before request logging, so signatures, keys and bodies are never logged.
 */
export class LocalStorageApp {
  private readonly adapter: LocalDiskStorageAdapter;
  private readonly maxFileSize: number;

  constructor(options: LocalStorageAppOptions) {
    this.adapter = options.adapter;
    this.maxFileSize = options.maxFileSize ?? DEFAULT_MAX_FILE_SIZE;
  }

  mount = (req: express.Request, res: express.Response, next: express.NextFunction): void => {
    const prefix = `${this.adapter.basePath}/`;
    if (!req.path.startsWith(prefix)) {
      next();
      return;
    }
    // Every method under the storage path is answered here, before request logging, so the
    // signed query string is never logged.
    if (req.method !== "GET" && req.method !== "PUT") {
      res.status(405).set("Allow", "GET, PUT").json({title: "Method not allowed"});
      return;
    }
    this.handle(req, res).catch(() => {
      if (!res.headersSent) {
        res.status(500).json({title: "Storage error"});
      }
    });
  };

  private async handle(req: express.Request, res: express.Response): Promise<void> {
    const isRead = req.method === "GET";
    const action = isRead ? "read" : "write";
    let key: string;
    try {
      key = decodeURIComponent(req.path.slice(this.adapter.basePath.length + 1));
    } catch {
      res.status(400).json({title: "Invalid storage key"});
      return;
    }
    const contentType = isRead ? "" : (req.headers["content-type"] ?? "");
    const isValid =
      queryString(req.query.action) === action &&
      this.adapter.verifySignedUrl({
        action,
        contentType,
        expires: queryString(req.query.expires),
        key,
        sig: queryString(req.query.sig),
      });
    if (!isValid) {
      res.status(403).json({title: "Invalid storage URL"});
      return;
    }
    if (isRead) {
      await this.read(key, res);
      return;
    }
    await this.write(key, contentType, req, res);
  }

  private async read(key: string, res: express.Response): Promise<void> {
    let head: Awaited<ReturnType<LocalDiskStorageAdapter["head"]>>;
    try {
      head = await this.adapter.head({key});
    } catch {
      res.status(400).json({title: "Invalid storage key"});
      return;
    }
    if (!head) {
      res.status(404).json({title: "Not found"});
      return;
    }
    const type = head.contentType ?? "application/octet-stream";
    const baseType = type.split(";")[0].trim().toLowerCase();
    res.setHeader("Content-Type", type);
    res.setHeader("Content-Length", String(head.size));
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "sandbox");
    res.setHeader("Content-Disposition", INLINE_TYPES.has(baseType) ? "inline" : "attachment");
    const stream = this.adapter.createReadStream({key});
    stream.on("error", (error) => {
      if (!res.headersSent) {
        res.status(error instanceof StorageNotFoundError ? 404 : 500).json({title: "Not found"});
        return;
      }
      res.destroy();
    });
    stream.pipe(res);
  }

  private async write(
    key: string,
    contentType: string,
    req: express.Request,
    res: express.Response
  ): Promise<void> {
    try {
      if (!this.adapter.overwrite && (await this.adapter.head({key}))) {
        res.status(409).json({title: "Object already exists"});
        req.resume();
        return;
      }
    } catch {
      res.status(400).json({title: "Invalid storage key"});
      return;
    }
    const declared = Number(req.headers["content-length"]);
    const rejectTooLarge = (): void => {
      res.status(413).set("Connection", "close").json({title: "File too large"});
      req.resume();
    };
    if (Number.isFinite(declared) && declared > this.maxFileSize) {
      rejectTooLarge();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > this.maxFileSize) {
        rejectTooLarge();
        return;
      }
      chunks.push(chunk as Buffer);
    }
    try {
      const args = {
        body: Buffer.concat(chunks),
        contentType: contentType || undefined,
        key,
      };
      if (this.adapter.overwrite) {
        await this.adapter.put(args);
      } else {
        await this.adapter.putCreateOnly(args);
      }
    } catch (error) {
      if ((error as {code?: string}).code === "EEXIST") {
        res.status(409).json({title: "Object already exists"});
        return;
      }
      // The adapter refuses a key it cannot store safely, such as one through a symlink.
      if (isAPIError(error) && error.status === 400) {
        res.status(400).json({title: "Invalid storage key"});
        return;
      }
      throw error;
    }
    res.status(200).json({data: {}});
  }
}
