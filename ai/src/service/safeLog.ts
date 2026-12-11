import {createHmac, randomBytes, randomUUID} from "node:crypto";

import {APIError, logger} from "@terreno/api";

/** Keys `fileLogRef` per process, so a logged reference cannot be matched to a guessed key. */
const FILE_REF_KEY = randomBytes(32);

/**
 * An opaque id for a stored file in logs. A storage key holds the owner's id and the file's name,
 * which can carry personal or clinical text, so logs name the file by a keyed hash instead. The
 * same key gives the same reference within one process, so a run of log lines still correlates.
 */
export const fileLogRef = (gcsKey: string): string =>
  createHmac("sha256", FILE_REF_KEY).update(gcsKey).digest("hex").slice(0, 12);

const TRUSTED_ERROR_NAMES: ReadonlySet<string> = new Set([
  "AbortError",
  "AggregateError",
  "Error",
  "EvalError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "TimeoutError",
  "TypeError",
  "URIError",
]);

/**
 * The kind of a failure, without its message: a storage or model provider error can echo a
 * storage key, a filename or the prompt.
 */
const safeErrorName = (error: unknown): string => {
  if (!(error instanceof Error)) {
    return typeof error;
  }
  // A provider or host error can set its own name to text, so only built-in kinds pass. An
  // APIError's name comes from its code or a host subclass, so it is logged as its class.
  if (error instanceof APIError) {
    return "APIError";
  }
  return TRUSTED_ERROR_NAMES.has(error.name) ? error.name : "Error";
};

/** A value a log line may carry: an id, a count, a flag or a fixed kind, never an object. */
type SafeLogValue = string | number | boolean | undefined;

/**
 * Keys that name an error or a model's or user's content. A log context cannot have them, so an
 * error or a prompt cannot be logged under its own name: a failure goes through `logFailureRef`.
 * A filename or a URL (or its first characters) can carry personal data or inline bytes: a file
 * is logged as a `fileLogRef`.
 */
type ContentLogKey =
  | "cause"
  | "content"
  | "err"
  | "error"
  | "errorMessage"
  | "fileName"
  | "filename"
  | "gcsKey"
  | "input"
  | "message"
  | "messages"
  | "output"
  | "prompt"
  | "response"
  | "stack"
  | "system"
  | "systemPrompt"
  | "text"
  | "url"
  | "urlPrefix";

/** Non-content ids for a log line, such as a history id, a count or a `fileLogRef`. */
export type SafeLogContext = {[key: string]: SafeLogValue} & {[K in ContentLogKey]?: never};

const logAt =
  (level: "debug" | "error" | "info" | "warn") =>
  (message: string, context?: SafeLogContext): void => {
    if (context) {
      logger[level](message, context);
    } else {
      logger[level](message);
    }
  };

/**
 * The only logger `@terreno/ai` writes through (lint bans importing `logger` anywhere else in
 * the package): its context takes scalar ids and no error or content key, so an error object, a
 * prompt or a reply does not type-check. A failure is logged with `logFailureRef`, which writes the
 * error's kind and an opaque ref. The message is fixed text: do not interpolate an error into it.
 */
export const aiLog = {
  debug: logAt("debug"),
  error: logAt("error"),
  info: logAt("info"),
  warn: logAt("warn"),
};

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
  context?: SafeLogContext;
  error: unknown;
  level?: "debug" | "error" | "warn";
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

/** The fixed detail a failed upload to file storage answers with. */
const UPLOAD_FAILED_ERROR = "upload-failed";

/**
 * Runs one upload to file storage: every upload (a prompt's attachment, an ask's files answer, a
 * tool's file, a generated image, `/files/upload`) goes through this (D43). A storage error can
 * name the bucket, the object or the file, so a failure is logged by `errorRef` and answers a
 * 502 with fixed text and that ref in `meta`, and keeps no `cause` for an error handler to print.
 */
export const uploadToStorage = async <T>({
  context,
  status = 502,
  title = "Attachment upload failed",
  upload,
}: {
  /** Non-content ids for the log line. */
  context?: SafeLogContext;
  status?: number;
  title?: string;
  upload: () => Promise<T>;
}): Promise<T> => {
  try {
    return await upload();
  } catch (error: unknown) {
    const errorRef = logFailureRef({context, error, message: "File upload failed"});
    throw new APIError({
      detail: UPLOAD_FAILED_ERROR,
      meta: {errorRef},
      status,
      title,
    });
  }
};
