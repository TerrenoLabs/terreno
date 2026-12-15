import {createHmac, randomBytes, randomUUID} from "node:crypto";

import {APIError, type APIErrorOptions, asyncHandler, isAPIError, logger} from "@terreno/api";
import type express from "express";

/** Keys `fileLogRef` per process, so a logged reference cannot be matched to a guessed key. */
const FILE_REF_KEY = randomBytes(32);

/**
 * An opaque id for a stored file in logs. A storage key holds the owner's id and the file's name,
 * which can carry personal or clinical text, so logs name the file by a keyed hash instead. The
 * same key gives the same reference within one process, so a run of log lines still correlates.
 */
export const fileLogRef = (gcsKey: string): LogToken =>
  createHmac("sha256", FILE_REF_KEY).update(gcsKey).digest("hex").slice(0, 12) as LogToken;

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
  // The AI SDK's own error classes (`ai`, `@ai-sdk/provider`, `@ai-sdk/provider-utils`): each
  // sets a fixed name, so a provider failure logs as, say, `AI_APICallError` or `AI_RetryError`.
  "AI_APICallError",
  "AI_DownloadError",
  "AI_EmptyResponseBodyError",
  "AI_InvalidArgumentError",
  "AI_InvalidDataContentError",
  "AI_InvalidMessageRoleError",
  "AI_InvalidPromptError",
  "AI_InvalidResponseDataError",
  "AI_InvalidStreamPartError",
  "AI_InvalidToolApprovalError",
  "AI_InvalidToolApprovalSignatureError",
  "AI_InvalidToolInputError",
  "AI_JSONParseError",
  "AI_LoadAPIKeyError",
  "AI_LoadSettingError",
  "AI_MessageConversionError",
  "AI_MissingToolResultsError",
  "AI_NoContentGeneratedError",
  "AI_NoImageGeneratedError",
  "AI_NoObjectGeneratedError",
  "AI_NoOutputGeneratedError",
  "AI_NoSpeechGeneratedError",
  "AI_NoSuchModelError",
  "AI_NoSuchProviderError",
  "AI_NoSuchToolError",
  "AI_NoTranscriptGeneratedError",
  "AI_NoVideoGeneratedError",
  "AI_RetryError",
  "AI_TooManyEmbeddingValuesForCallError",
  "AI_ToolCallNotFoundForApprovalError",
  "AI_ToolCallRepairError",
  "AI_ToolChoiceViolationError",
  "AI_TypeValidationError",
  "AI_UIMessageStreamError",
  "AI_UnsupportedFunctionalityError",
  "AI_UnsupportedModelVersionError",
]);

/**
 * The kind of a failure, without its message: a storage or model provider error can echo a
 * storage key, a filename or the prompt.
 */
const safeErrorName = (error: unknown): string => {
  if (!(error instanceof Error)) {
    return typeof error;
  }
  // A provider or host error can set its own name to text, so only built-in and AI SDK kinds
  // pass. An APIError's name comes from its code or a host subclass, so it is logged as its class.
  if (error instanceof APIError) {
    return "APIError";
  }
  return TRUSTED_ERROR_NAMES.has(error.name) ? error.name : "Error";
};

declare const LOG_TOKEN: unique symbol;

/**
 * A string a log line may carry: an id or a code-chosen name (a task, history or tool call id, a
 * tool, model or provider name), made only by `logToken`, which checks its shape at runtime, or
 * by `clientIdToken`, which hashes a client's id unless it is an ObjectId or a UUID.
 */
export type LogToken = string & {readonly [LOG_TOKEN]: true};

declare const CLIENT_ID_TOKEN: unique symbol;

/**
 * A `LogToken` made by `clientIdToken`: an ObjectId, a UUID or a keyed hash, never a chosen text.
 * A log context's tool call id keys take only this (`SafeLogContext`), since a provider's model
 * picks the call id and an id-shaped one can still spell content.
 */
export type ClientIdLogToken = LogToken & {readonly [CLIENT_ID_TOKEN]: true};

/** An id-shaped token: no spaces, no free text, at most 128 characters. */
const LOG_TOKEN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:@/+-]{0,127}$/;

/** What `logToken` logs in place of a value that is not an id-shaped token. */
const NOT_A_LOG_TOKEN = "[not-a-token]" as LogToken;

/**
 * `value` as a loggable token when it is an id-shaped string (or an ObjectId), else the fixed
 * `[not-a-token]`. Only for ids the server, a provider or the code mints: an id a client chose
 * goes through `clientIdToken`. A value a client chose (a field name, a filename, a MIME type,
 * free text) never belongs in a log: log its count or a fixed kind instead.
 */
export const logToken = (
  value: string | {toHexString: () => string} | null | undefined
): LogToken | undefined => {
  if (value === null || value === undefined) {
    return undefined;
  }
  const text = typeof value === "string" ? value : value.toHexString();
  return (LOG_TOKEN_PATTERN.test(text) ? text : NOT_A_LOG_TOKEN) as LogToken;
};

/** Keys `clientIdToken`'s hash per process, so a logged hash cannot be matched to a guessed id. */
const CLIENT_ID_KEY = randomBytes(32);

/** A client id that cannot carry text: a 24-hex ObjectId or a UUID. */
const STRICT_CLIENT_ID_PATTERN =
  /^(?:[0-9a-fA-F]{24}|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/;

/**
 * An id a client chose (a request's `x-request-id` stream id, an ask answer's tool call id, a
 * route's history id, a trace or file id from a body) as a loggable token: itself when it is an
 * ObjectId or a UUID, else `h:` and a keyed hash, since an id-shaped string can still spell a
 * patient's name or a diagnosis. The same id gives the same hash within one process, so a run of
 * log lines still correlates. `logToken` stays for ids the server, a provider or the code mints.
 */
export const clientIdToken = (value: string | null | undefined): ClientIdLogToken | undefined => {
  if (value === null || value === undefined) {
    return undefined;
  }
  if (STRICT_CLIENT_ID_PATTERN.test(value)) {
    return value as ClientIdLogToken;
  }
  return `h:${createHmac("sha256", CLIENT_ID_KEY).update(value).digest("hex").slice(0, 12)}` as ClientIdLogToken;
};

/** Model ids the server configured (agents, fallbacks, an `AIService`), which logs name as is. */
const TRUSTED_MODEL_IDS = new Set<string>();

/**
 * Marks model ids the server itself configured as safe to log by name. The harness calls it for
 * every registered agent's models and `AIService` for its model; nothing a request carries is
 * passed here.
 */
export const trustModelIdsForLogs = (modelIds: Iterable<string | undefined>): void => {
  for (const modelId of modelIds) {
    if (modelId) {
      TRUSTED_MODEL_IDS.add(modelId);
    }
  }
};

/**
 * A model id for a log line. A caller can pick the model (the chat's model picker), and its text
 * reaches the log before or without any provider accepting it, so only an id the server
 * configured (`trustModelIdsForLogs`) is logged as is; any other goes through `clientIdToken`.
 * Every log line that names a model goes through this, never `logToken`.
 */
export const modelLogToken = (modelId: string | null | undefined): LogToken | undefined => {
  if (modelId === null || modelId === undefined) {
    return undefined;
  }
  return TRUSTED_MODEL_IDS.has(modelId) ? logToken(modelId) : clientIdToken(modelId);
};

/** A value a log line may carry: a count, a flag or a checked token, never an object. */
type SafeLogValue = number | boolean | undefined | LogToken;

/**
 * Keys that name an error or a model's or user's content. A log context cannot have them, so an
 * error or a prompt cannot be logged under its own name: a failure goes through `logFailureRef`,
 * which alone writes `errorName` (the allowlisted kind) and `errorRef`.
 * A filename or a URL (or its first characters) can carry personal data or inline bytes: a file
 * is logged as a `fileLogRef`.
 */
type ContentLogKey =
  | "cause"
  | "content"
  | "err"
  | "error"
  | "errorMessage"
  | "errorName"
  | "errorRef"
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

/**
 * Keys that name a tool call id. A model call's provider (or a client answering an ask) picks the
 * id, so it is logged only through `clientIdToken` (`ClientIdLogToken`), never `logToken`.
 */
type CallIdLogKey = "callId" | `${string}CallId`;

/**
 * A log context as written: its keys are literal (an object with computed keys, such as one built
 * from a client's field names, has an index signature and is refused), none is a content key, and
 * each value is a count, a flag, a `logToken` or a string literal from the code. A plain `string`
 * value does not type-check, so a client's text cannot reach a log as a value either.
 */
export type SafeLogContext<C> = string extends keyof C
  ? never
  : {
      [K in keyof C]: K extends ContentLogKey
        ? never
        : K extends CallIdLogKey
          ? [C[K]] extends [ClientIdLogToken | undefined]
            ? C[K]
            : never
          : [C[K]] extends [string | SafeLogValue]
            ? string extends C[K]
              ? never
              : C[K]
            : never;
    };

const logAt =
  (level: "debug" | "error" | "info" | "warn") =>
  <C extends object = Record<never, never>>(
    message: string,
    context?: C & SafeLogContext<C>
  ): void => {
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

/** The AI SDK's warning kinds, as fixed log text; any other kind logs as `other`. */
const AI_SDK_WARNING_KINDS = {
  compatibility: "compatibility",
  other: "other",
  unsupported: "unsupported",
  "unsupported-setting": "unsupported-setting",
  "unsupported-tool": "unsupported-tool",
} as const;

/**
 * Logs the AI SDK's provider warnings by kind and count. The SDK's default writes each warning's
 * text (a provider's message, which can quote the request) and the model id to `console.warn`,
 * outside `aiLog`; this logs neither.
 */
const logAiSdkWarnings = ({
  model,
  warnings,
}: {
  model?: string;
  provider?: string;
  warnings: ReadonlyArray<{type?: string}>;
}): void => {
  for (const warning of warnings) {
    const kind =
      AI_SDK_WARNING_KINDS[(warning.type ?? "other") as keyof typeof AI_SDK_WARNING_KINDS] ??
      AI_SDK_WARNING_KINDS.other;
    aiLog.warn("AI SDK provider warning", {kind, model: modelLogToken(model)});
  }
};

/**
 * Routes the AI SDK's warning logging through `logAiSdkWarnings` for every model call this
 * process makes, unless the host already chose a handler (`AI_SDK_LOG_WARNINGS`). Installed when
 * this module loads, since every `@terreno/ai` path that calls a model logs through it.
 */
const sdkGlobals = globalThis as {AI_SDK_LOG_WARNINGS?: unknown};
if (sdkGlobals.AI_SDK_LOG_WARNINGS === undefined) {
  sdkGlobals.AI_SDK_LOG_WARNINGS = logAiSdkWarnings;
}

/**
 * Logs a failure whose text may carry provider or storage diagnostics (an object name, a
 * filename, a quoted request): the log gets `message`, the error's kind and a new opaque
 * `errorRef`, never the error's text. Returns the ref, for the client or a span to carry.
 */
export const logFailureRef = <C extends object = Record<never, never>>({
  context,
  error,
  level = "error",
  message,
}: {
  /** Non-content ids for the log line, such as a history id or a `fileLogRef`. */
  context?: C & SafeLogContext<C>;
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

/**
 * A string literal type. A `string` (text built at run time: a template that interpolates a
 * client's id, a filename, a host's or a provider's text) is refused at compile time (D84, D85).
 */
export type FixedText<T extends string> = IsFixedText<T> extends true ? T : never;

/**
 * Whether `T` is a finite set of literals. `string` and a template type with a `string` hole
 * (`Skill ${string} exists`) are open: a record keyed by one is an index signature, which `{}`
 * satisfies; a record keyed by finite literals has required keys, which `{}` lacks.
 */
type IsFixedText<T extends string> = [T] extends [never]
  ? false
  : Record<never, never> extends Record<T, 1>
    ? false
    : true;

/** The details `publicDetail` marked: fixed sentences and codes this package wrote. */
const PUBLIC_DETAILS = new Set<string>();

/**
 * `detail` marked as fixed text this package wrote, which `publicChatFailure` passes to the
 * framework's log, error tracking and the client. Only a string whose type is a literal
 * type-checks (D84). No other detail reaches the framework, whatever its shape (D85).
 */
export const publicDetail = <D extends string>(detail: FixedText<D>): D => {
  PUBLIC_DETAILS.add(detail);
  return detail;
};

/** Titles and codes of error kinds this package or the framework fixed (`publicErrorKinds`). */
const PUBLIC_TITLES = new Set<string>();
const PUBLIC_CODES = new Set<string>();

/** An error kind whose title and code are literal types. */
type FixedKinds<M> = {
  [K in keyof M]: M[K] extends {code: infer C extends string; title: infer T extends string}
    ? IsFixedText<C | T> extends true
      ? M[K]
      : never
    : M[K] extends {title: infer T extends string}
      ? IsFixedText<T> extends true
        ? M[K]
        : never
      : never;
};

/**
 * Marks a map of error kinds (`{code, title}` written as literals) as fixed text, so an error of
 * one of these kinds keeps its title and code at `publicChatFailure` even when it was not built by
 * `chatError` (a harness error class, a framework error). Returns `kinds`.
 */
export const publicErrorKinds = <const M extends Record<string, {code?: string; title: string}>>(
  kinds: M & FixedKinds<M>
): M => {
  for (const kind of Object.values(kinds as Record<string, {code?: string; title: string}>)) {
    PUBLIC_TITLES.add(kind.title);
    if (kind.code) {
      PUBLIC_CODES.add(kind.code);
    }
  }
  return kinds;
};

/**
 * `@terreno/api`'s own fixed error kinds the history routes raise before a chat step runs (the
 * loader's 404, a write's validation failure). Their details quote the request and never pass.
 */
publicErrorKinds({
  actionAccessDenied: {code: "action-access-denied", title: "Access denied"},
  actionBodyValidationFailed: {code: "action-body-validation-failed", title: "Validation failed"},
  actionQueryValidationFailed: {
    code: "action-query-validation-failed",
    title: "Validation failed",
  },
  arrayItemNotFound: {code: "array-item-not-found", title: "Array item not found"},
  arrayOperationFieldNotArray: {
    code: "array-operation-field-not-array",
    title: "Array operation field is not an array",
  },
  arrayUpdateNotAllowed: {code: "array-update-not-allowed", title: "Access denied"},
  cursorWithPage: {
    code: "cursor-with-page",
    title: "page cannot be combined with cursor pagination",
  },
  deleteConflict: {code: "delete-conflict", title: "Delete conflict"},
  documentNotFound: {code: "document-not-found", title: "Document not found"},
  invalidArrayOperation: {code: "invalid-array-operation", title: "Invalid array operation"},
  invalidCursor: {code: "invalid-cursor", title: "Invalid cursor"},
  invalidDateQueryParameter: {
    code: "invalid-date-query-parameter",
    title: "Invalid date query parameter",
  },
  invalidPage: {code: "invalid-page", title: "Invalid page"},
  invalidSort: {code: "invalid-sort", title: "Invalid sort"},
  invalidTotalMode: {code: "invalid-total-mode", title: "Invalid totalMode"},
  malformedArrayOperationBody: {
    code: "malformed-array-operation-body",
    title: "Malformed array operation body",
  },
  putNotSupported: {code: "put-not-supported", title: "PUT is not supported."},
  queryParamNotAllowed: {code: "query-param-not-allowed", title: "Query parameter not allowed"},
  sortFieldNotAllowed: {code: "sort-field-not-allowed", title: "Sort field not allowed"},
  updateNotAllowed: {code: "update-not-allowed", title: "Update not allowed"},
  validationFailed: {title: "Validation failed"},
});

/** `@terreno/api`'s fixed details for an action's rejected body or query, which quote nothing. */
publicDetail("The request body did not match the action's schema");
publicDetail("The query parameters did not match the action's schema");

/** The errors `chatError` built: their title and code are literals this package wrote. */
const AUTHORED_ERRORS = new WeakSet<APIError>();

/** `APIError`'s options with a literal title and code. */
export type ChatErrorOptions<T extends string, C extends string> = Omit<
  APIErrorOptions,
  "code" | "title"
> & {
  code?: FixedText<C>;
  title: FixedText<T>;
};

/**
 * Builds an `APIError` in `@terreno/ai` (lint bans `new APIError` anywhere else in the package):
 * its title and code are literal types, so `publicChatFailure` knows by provenance, not by shape,
 * that they are this package's fixed text and passes them on. Its detail still passes only when
 * `publicDetail` marked it (D85).
 */
export const chatError = <T extends string, C extends string = never>(
  options: ChatErrorOptions<T, C>
): APIError => {
  const error = new APIError(options as APIErrorOptions);
  AUTHORED_ERRORS.add(error);
  return error;
};

/**
 * An `APIError` this module builds from its own callers' fixed text (a route's fallback title, an
 * upload's), marked as `chatError` marks one, so passing it on again keeps it as it is.
 */
const authoredError = (options: APIErrorOptions): APIError => {
  const error = new APIError(options);
  AUTHORED_ERRORS.add(error);
  return error;
};

/**
 * The `meta.errorRef` of an error this package built, whose refs only `logFailureRef` mints; any
 * other error's `errorRef` is the host's text, which never passes as a ref (R24 codex R1).
 */
export const authoredErrorRefOf = (error: APIError): string | undefined =>
  AUTHORED_ERRORS.has(error) && typeof error.meta?.errorRef === "string"
    ? error.meta.errorRef
    : undefined;

/** The fixed error a `/gpt/prompt` request sends for a failure that is not an `APIError`. */
export const PROMPT_FAILED_ERROR = publicDetail("prompt-failed");

/** The fixed title an error whose own title is not fixed text answers with, by status. */
const STATUS_TITLES: Readonly<Record<number, string>> = {
  400: "Bad request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not found",
  405: "Method not allowed",
  409: "Conflict",
  410: "Gone",
  413: "Payload too large",
  415: "Unsupported media type",
  422: "Unprocessable entity",
  429: "Too many requests",
  502: "Bad gateway",
  503: "Service unavailable",
  504: "Gateway timeout",
};

/** `status`'s fixed title, or `fallback` for a status with none. */
const statusTitleOf = (status: number, fallback: string): string =>
  STATUS_TITLES[status] ?? (status < 500 ? "The request was refused" : fallback);

/**
 * The text of `error` that may leave this package, by provenance, never by its shape (D85): its
 * title and code when this package built it (`chatError`) or they are a fixed kind's
 * (`publicErrorKinds`), else the status's fixed title (`fallbackTitle` for a 5xx with none) and no
 * code; its detail only when `publicDetail` marked it. A host's or the framework's text in any
 * of them can quote the request.
 */
export const publicTextOf = (
  error: APIError,
  fallbackTitle = "The request failed"
): {code?: string; detail?: string; title: string} => {
  const isAuthored = AUTHORED_ERRORS.has(error);
  const code =
    error.code !== undefined && (isAuthored || PUBLIC_CODES.has(error.code))
      ? error.code
      : undefined;
  const detail =
    typeof error.detail === "string" && PUBLIC_DETAILS.has(error.detail) ? error.detail : undefined;
  const title =
    isAuthored || PUBLIC_TITLES.has(error.title)
      ? error.title
      : statusTitleOf(error.status, fallbackTitle);
  return {code, detail, title};
};

/**
 * The error a chat-owned step (a route, an action, a history hook, the headless turn) hands to
 * `@terreno/api`, whose error middleware and sync executor log an error's title and detail and
 * its cause's stack and send the error, its meta included, to error tracking. What passes is
 * decided by provenance, never by the text's shape (D85): a title and a code only when this
 * package built the error (`chatError`) or they are a fixed kind's (`publicErrorKinds`), else the
 * status's fixed title and no code; a detail only when `publicDetail` marked it; `meta.fields`
 * always; never a cause or any other meta. An `APIError` that already has only those passes as
 * is; any other is rebuilt and logged here by an opaque ref, which it carries. An error with
 * `meta.fields` always leaves with `disableExternalErrorTracking`, since field messages can quote
 * the client's own values: the client still receives them, error tracking never does. Any other
 * failure (a provider's or Mongo's, which can quote the chat) becomes a fixed 500.
 */
export const publicChatFailure = <
  C extends object = Record<never, never>,
  T extends string = never,
  D extends string = never,
>({
  context,
  detail: givenDetail,
  error,
  message,
  title: givenTitle,
}: {
  context?: C & SafeLogContext<C>;
  /** The fixed code a failure that is not an `APIError` answers with: a literal type. */
  detail?: FixedText<D>;
  error: unknown;
  message: string;
  /** The fixed title a failure that is not an `APIError` answers with: a literal type. */
  title?: FixedText<T>;
}): APIError =>
  publicFailureOf({
    context,
    detail: givenDetail ?? PROMPT_FAILED_ERROR,
    error,
    message,
    title: givenTitle ?? "The chat request failed",
  });

/**
 * `publicChatFailure` once its title and detail are known to be this file's or a caller's
 * literal text: the typed entry points above and below check that, so this one takes strings.
 */
const publicFailureOf = <C extends object>({
  context,
  detail,
  error,
  message,
  title,
}: {
  context?: C & SafeLogContext<C>;
  detail: string;
  error: unknown;
  message: string;
  title: string;
}): APIError => {
  if (!isAPIError(error)) {
    const errorRef = logFailureRef({context, error, message});
    return authoredError({detail, meta: {errorRef}, status: 500, title});
  }
  const {code, detail: fixedDetail, title: fixedTitle} = publicTextOf(error, title);
  const fields = error.meta?.fields;
  const priorRef = authoredErrorRefOf(error);
  const metaKeys = Object.keys(error.meta ?? {}).filter(
    (key) => key !== "fields" && !(key === "errorRef" && priorRef !== undefined)
  );
  const isPublic =
    error.cause === undefined &&
    code === error.code &&
    fixedTitle === error.title &&
    fixedDetail === error.detail &&
    metaKeys.length === 0;
  // Field messages can quote what the client sent (a filename, an answer, a button id), so an
  // error that carries them reaches the client only, never error tracking (D84).
  const isUntracked = fields === undefined || error.disableExternalErrorTracking === true;
  // Only an error this package built passes as it is: any other's name and stack are the host's,
  // whatever its title, code and meta say (R24 codex R1).
  if (isPublic && isUntracked && AUTHORED_ERRORS.has(error)) {
    return error;
  }
  // A rebuilt error keeps only fixed text, so it counts as built here.
  const rebuilt = authoredError;
  const isTrackingOff = error.disableExternalErrorTracking === true || fields !== undefined;
  if (isPublic) {
    return rebuilt({
      ...(code ? {code} : {}),
      ...(fixedDetail ? {detail: fixedDetail} : {}),
      ...(isTrackingOff ? {disableExternalErrorTracking: true} : {}),
      meta: {
        ...(fields === undefined ? {} : {fields}),
        ...(priorRef === undefined ? {} : {errorRef: priorRef}),
      },
      status: error.status,
      title: fixedTitle,
    });
  }
  const errorRef =
    priorRef ??
    logFailureRef({
      context,
      error,
      level: error.status < 500 ? "warn" : "error",
      message,
    });
  return rebuilt({
    ...(code ? {code} : {}),
    ...(fixedDetail ? {detail: fixedDetail} : {}),
    ...(isTrackingOff ? {disableExternalErrorTracking: true} : {}),
    meta: {...(fields === undefined ? {} : {fields}), errorRef},
    status: error.status,
    title: fixedTitle,
  });
};

/** The fixed code a route failure that is not an `APIError` answers with. */
const REQUEST_FAILED_ERROR = publicDetail("request-failed");

/**
 * `asyncHandler` for every route in `@terreno/ai` (lint bans `@terreno/api`'s own here): whatever
 * the handler throws, including a database read before it answers, reaches the framework's error
 * middleware and error tracking only as `publicChatFailure` makes it, with no cause and no failure
 * text, logged here by an opaque ref.
 */
export const safeHandler = <T extends string = never, D extends string = never>(
  handler: Parameters<typeof asyncHandler>[0],
  {
    detail,
    message = "A route failed",
    title,
  }: {detail?: FixedText<D>; message?: string; title?: FixedText<T>} = {}
): ReturnType<typeof asyncHandler> =>
  asyncHandler(async (req: express.Request, res: express.Response, next: express.NextFunction) => {
    try {
      return await handler(req, res, next);
    } catch (error: unknown) {
      throw publicFailureOf({
        detail: detail ?? REQUEST_FAILED_ERROR,
        error,
        message,
        title: title ?? "The request failed",
      });
    }
  });

/**
 * `callback` with whatever it throws or rejects with handed on as `publicChatFailure` makes it,
 * whether it answers at once or with a promise. For a callback `@terreno/api` calls outside any
 * route of this package, such as a modelRouter hook a sync push runs.
 */
export const withPublicFailures =
  <A extends unknown[], R>(
    callback: (...args: A) => R,
    message = "A chat callback failed"
  ): ((...args: A) => R) =>
  (...args: A): R => {
    const handOn = (error: unknown): never => {
      throw publicChatFailure({
        detail: REQUEST_FAILED_ERROR,
        error,
        message,
        title: "The request failed",
      });
    };
    let result: R;
    try {
      result = callback(...args);
    } catch (error: unknown) {
      return handOn(error);
    }
    return (result instanceof Promise ? result.catch(handOn) : result) as R;
  };

/** The fixed error a resumed stream sends for a failure it cannot describe safely. */
export const RESUME_FAILED_ERROR = publicDetail("resume-failed");

/** The fixed detail a failed upload to file storage answers with. */
const UPLOAD_FAILED_ERROR = publicDetail("upload-failed");

/**
 * Runs one upload to file storage: every upload (a prompt's attachment, an ask's files answer, a
 * tool's file, a generated image, `/files/upload`) goes through this (D43). A storage error can
 * name the bucket, the object or the file, so a failure is logged by `errorRef` and answers a
 * 502 with fixed text and that ref in `meta`, and keeps no `cause` for an error handler to print.
 */
export const uploadToStorage = async <
  T,
  C extends object = Record<never, never>,
  L extends string = never,
>({
  context,
  status = 502,
  title: givenTitle,
  upload,
}: {
  /** Non-content ids for the log line. */
  context?: C & SafeLogContext<C>;
  status?: number;
  /** The fixed title a failed upload answers with: a literal type. */
  title?: FixedText<L>;
  upload: () => Promise<T>;
}): Promise<T> => {
  const title: string = givenTitle ?? "Attachment upload failed";
  try {
    return await upload();
  } catch (error: unknown) {
    const errorRef = logFailureRef({context, error, message: "File upload failed"});
    throw authoredError({
      detail: UPLOAD_FAILED_ERROR,
      meta: {errorRef},
      status,
      title,
    });
  }
};

/**
 * A `modelRouter` action handler for `@terreno/ai` (an action has no `asyncHandler` of its own):
 * whatever it throws reaches the framework only as `publicChatFailure` makes it.
 */
export const safeAction =
  <A extends unknown[], R>(
    handler: (...args: A) => Promise<R> | R,
    message = "A route action failed"
  ): ((...args: A) => Promise<R>) =>
  async (...args: A): Promise<R> => {
    try {
      return await handler(...args);
    } catch (error: unknown) {
      throw publicChatFailure({
        detail: REQUEST_FAILED_ERROR,
        error,
        message,
        title: "The request failed",
      });
    }
  };
