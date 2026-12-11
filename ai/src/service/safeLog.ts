import {createHmac, randomBytes, randomUUID} from "node:crypto";

import {logger} from "@terreno/api";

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

/**
 * Logs a failure whose text may carry provider or storage diagnostics (an object name, a
 * filename, a quoted request): the log gets `message`, the error's kind and a new opaque
 * `errorRef`, never the error's text. Returns the ref, for the client or a span to carry.
 */
export const logFailureRef = ({
  context = {},
  error,
  level = "error",
  message,
}: {
  /** Non-content ids for the log line, such as a history id or a `fileLogRef`. */
  context?: Record<string, string | number | undefined>;
  error: unknown;
  level?: "error" | "warn";
  message: string;
}): string => {
  const errorRef = randomUUID();
  logger[level](message, {...context, errorName: safeErrorName(error), errorRef});
  return errorRef;
};

/**
 * A signed URL for `gcsKey`, or `stored` when signing fails: the failure is logged by a ref,
 * since a storage error can name the bucket, the object or the file. Every stream, view and
 * history read signs through this, so no signing failure ends a stream or reaches a client.
 */
export const signedUrlOrStored = async ({
  gcsKey,
  getSignedUrl,
  stored,
}: {
  gcsKey: string;
  getSignedUrl: (gcsKey: string) => Promise<string>;
  stored: string;
}): Promise<string> => {
  try {
    return await getSignedUrl(gcsKey);
  } catch (error: unknown) {
    logFailureRef({
      context: {fileRef: fileLogRef(gcsKey)},
      error,
      level: "warn",
      message: "Could not sign stored attachment URL",
    });
    return stored;
  }
};

/** The fixed error a `/gpt/prompt` request sends for a failure that is not an `APIError`. */
export const PROMPT_FAILED_ERROR = "prompt-failed";

/** The fixed error a resumed stream sends for a failure it cannot describe safely. */
export const RESUME_FAILED_ERROR = "resume-failed";
