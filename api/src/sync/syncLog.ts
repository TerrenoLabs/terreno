import {createHmac, randomBytes, randomUUID} from "node:crypto";

import {isAPIError} from "../errors";

/**
 * What a sync log line may say about a mutation. A mutation's id, a hook's error and a write's
 * failure are the client's or a host's text, which can quote a document's fields (personal or
 * clinical data), so the sync path logs only an error's built-in kind, its numeric code and an
 * allowlisted code name, and a client's id only when it is an ObjectId or a UUID (else a hash).
 */

const BUILT_IN_ERROR_KINDS: ReadonlySet<string> = new Set([
  "AbortError",
  "AggregateError",
  "CastError",
  "DocumentNotFoundError",
  "Error",
  "MongoServerError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "TimeoutError",
  "TypeError",
  "ValidationError",
  "VersionError",
]);

/**
 * MongoDB code names a sync failure log may carry. A server's `codeName` is a fixed name, but an
 * error a host builds can set any text there, so only these known names are logged.
 * `TransientTransactionError` is an error label, not a code name, so it is not here.
 */
const LOGGED_MONGO_CODE_NAMES: ReadonlySet<string> = new Set([
  "DocumentValidationFailure",
  "DuplicateKey",
  "ExceededTimeLimit",
  "HostUnreachable",
  "InterruptedAtShutdown",
  "InterruptedDueToReplStateChange",
  "LockTimeout",
  "MaxTimeMSExpired",
  "NetworkTimeout",
  "NoSuchTransaction",
  "NotPrimaryNoSecondaryOk",
  "NotPrimaryOrSecondary",
  "NotWritablePrimary",
  "PrimarySteppedDown",
  "ShutdownInProgress",
  "WriteConcernFailed",
  "WriteConflict",
]);

/** An error's kind without its text: a built-in name, `APIError` with its status, or `Error`. */
const syncErrorKind = (error: unknown): string => {
  if (isAPIError(error)) {
    return `APIError:${error.status}`;
  }
  if (!(error instanceof Error)) {
    return typeof error;
  }
  return BUILT_IN_ERROR_KINDS.has(error.name) ? error.name : "Error";
};

/** The non-content facts a sync log line carries about a failure. */
export interface SyncErrorLogFields {
  /** A Mongo error's numeric code (112 for a write conflict, 11000 for a duplicate key). */
  code?: number;
  /** The Mongo code name, only when it is one of `LOGGED_MONGO_CODE_NAMES`. */
  codeName?: string;
  errorKind: string;
}

/**
 * A failure's log fields: its kind, and for an error with a numeric `code` (a Mongo server error,
 * or the one an `APIError` wraps as its cause) that code and an allowlisted code name. A step-down
 * or a write conflict is then visible in the log without the error's text.
 */
export const syncErrorFields = (error: unknown): SyncErrorLogFields => {
  const errorKind = syncErrorKind(error);
  const source = isAPIError(error) ? error.cause : error;
  if (!(source instanceof Error)) {
    return {errorKind};
  }
  const {code, codeName} = source as {code?: unknown; codeName?: unknown};
  if (typeof code !== "number") {
    return {errorKind};
  }
  if (typeof codeName === "string" && LOGGED_MONGO_CODE_NAMES.has(codeName)) {
    return {code, codeName, errorKind};
  }
  return {code, errorKind};
};

/**
 * An unexpected failure's log fields plus a new opaque `errorRef`, so the lines one failure writes
 * can be found together without the error's text.
 */
export const syncUnexpectedErrorFields = (
  error: unknown
): SyncErrorLogFields & {errorRef: string} => ({...syncErrorFields(error), errorRef: randomUUID()});

/** A nack message naming the log ref of its failure, so a client's report finds the log line. */
export const withErrorRef = (message: string, errorRef: string): string =>
  `${message} (ref ${errorRef})`;

/** Keys `syncLogId`'s hash per process, so a logged hash cannot be matched to a guessed id. */
const CLIENT_ID_KEY = randomBytes(32);

/** A client id that cannot carry text: a 24-hex ObjectId or a UUID. */
const STRICT_ID_SHAPE =
  /^(?:[0-9a-fA-F]{24}|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/;

/**
 * A client-chosen id (a mutation id, an entity id) for a log line: itself when it is an ObjectId or
 * a UUID, else `h:` and a keyed hash, since an id-shaped string can still spell a patient's name.
 * The same id gives the same hash within one process, so a run of log lines still correlates.
 */
export const syncLogId = (value: unknown): string => {
  if (typeof value !== "string") {
    return "[not-an-id]";
  }
  if (STRICT_ID_SHAPE.test(value)) {
    return value;
  }
  return `h:${createHmac("sha256", CLIENT_ID_KEY).update(value).digest("hex").slice(0, 12)}`;
};
