import {isAPIError} from "../errors";

/**
 * What a sync log line may say about a mutation. A mutation's id, a hook's error and a write's
 * failure are the client's or a host's text, which can quote a document's fields (personal or
 * clinical data), so the sync path logs only an error's built-in kind and an id-shaped token.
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

/** An error's kind without its text: a built-in name, `APIError` with its status, or `Error`. */
export const syncErrorKind = (error: unknown): string => {
  if (isAPIError(error)) {
    return `APIError:${error.status}`;
  }
  if (!(error instanceof Error)) {
    return typeof error;
  }
  return BUILT_IN_ERROR_KINDS.has(error.name) ? error.name : "Error";
};

const ID_SHAPE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

/** `value` when it is an id-shaped token (a client's mutation id is any string), else a fixed text. */
export const syncLogId = (value: unknown): string =>
  typeof value === "string" && ID_SHAPE.test(value) ? value : "[not-an-id]";
