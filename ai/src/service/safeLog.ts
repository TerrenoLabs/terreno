import {createHash} from "node:crypto";

/**
 * An opaque id for a stored file in logs. A storage key holds the owner's id and the file's name,
 * which can carry personal or clinical text, so logs name the file by a short hash instead.
 */
export const fileLogRef = (gcsKey: string): string =>
  createHash("sha256").update(gcsKey).digest("hex").slice(0, 12);

/**
 * The kind of a failure, without its message: a storage or model provider error can echo a
 * storage key, a filename or the prompt.
 */
export const safeErrorName = (error: unknown): string =>
  error instanceof Error ? error.name : typeof error;
