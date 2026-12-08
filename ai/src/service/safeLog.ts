import {createHmac, randomBytes} from "node:crypto";

/** Keys `fileLogRef` per process, so a logged reference cannot be matched to a guessed key. */
const FILE_REF_KEY = randomBytes(32);

/**
 * An opaque id for a stored file in logs. A storage key holds the owner's id and the file's name,
 * which can carry personal or clinical text, so logs name the file by a keyed hash instead. The
 * same key gives the same reference within one process, so a run of log lines still correlates.
 */
export const fileLogRef = (gcsKey: string): string =>
  createHmac("sha256", FILE_REF_KEY).update(gcsKey).digest("hex").slice(0, 12);

/**
 * The kind of a failure, without its message: a storage or model provider error can echo a
 * storage key, a filename or the prompt.
 */
export const safeErrorName = (error: unknown): string =>
  error instanceof Error ? error.name : typeof error;
