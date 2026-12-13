import {createHmac, randomBytes, randomUUID} from "node:crypto";

import {APIError, asyncHandler, isAPIError, logger} from "@terreno/api";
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

/** The fixed error a `/gpt/prompt` request sends for a failure that is not an `APIError`. */
export const PROMPT_FAILED_ERROR = "prompt-failed";

/**
 * A fixed code: lowercase words joined by `-` or `_` (`prompt-failed`), or uppercase words joined
 * by `_` (`UNKNOWN_BUTTON`). Only a detail or
 * a code of this shape reaches the framework, since anything else can be text a host, a client
 * or a provider chose.
 */
const FIXED_CODE_PATTERN = /^(?:[a-z][a-z0-9]*(?:[-_][a-z0-9]+)*|[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*)$/;

/** `text` when it is a fixed code, else undefined. */
const fixedCodeOf = (text: unknown): string | undefined =>
  typeof text === "string" && FIXED_CODE_PATTERN.test(text) ? text : undefined;

/** The details `publicDetail` marked: fixed sentences this package wrote. */
const PUBLIC_DETAILS = new Set<string>();

/**
 * `detail` marked as fixed text this package wrote, which `publicChatFailure` passes to the
 * framework's log, error tracking and the client. Only a string whose type is a literal
 * type-checks: a template that interpolates a string (a client's id, a filename, a host's text)
 * is a `string` and is refused at compile time (D84). Any other detail reaches the framework only
 * when it is a fixed code.
 */
export const publicDetail = <D extends string>(detail: string extends D ? never : D): D => {
  PUBLIC_DETAILS.add(detail);
  return detail;
};

/** `text` when it is a fixed code or a detail `publicDetail` marked, else undefined. */
const publicDetailOf = (text: unknown): string | undefined =>
  typeof text === "string" && PUBLIC_DETAILS.has(text) ? text : fixedCodeOf(text);

/**
 * The error a chat-owned step (a route, an action, a history hook, the headless turn) hands to
 * `@terreno/api`, whose error middleware and sync executor log an error's title and detail and
 * its cause's stack and send the error, its meta included, to error tracking. Whoever built an
 * `APIError` (this package, a host callback), only its status, its title, its `meta.fields`, and
 * its code when it is a fixed code (`prompt-failed`) and its detail when it is one or a sentence
 * `publicDetail` marked pass: never a cause, never a detail with other text, never any other meta. An `APIError` that already has only those passes
 * as is; any other is rebuilt and logged here by an opaque ref, which it carries. An error with
 * `meta.fields` always leaves with `disableExternalErrorTracking`, since field messages can quote
 * the client's own values: the client still receives them, error tracking never does. Any other
 * failure (a provider's or Mongo's, which can quote the chat) becomes a fixed 500.
 */
export const publicChatFailure = <C extends object = Record<never, never>>({
  context,
  detail = PROMPT_FAILED_ERROR,
  error,
  message,
  title = "The chat request failed",
}: {
  context?: C & SafeLogContext<C>;
  /** The fixed code a failure that is not an `APIError` answers with. */
  detail?: string;
  error: unknown;
  message: string;
  /** The fixed title a failure that is not an `APIError` answers with. */
  title?: string;
}): APIError => {
  if (!isAPIError(error)) {
    const errorRef = logFailureRef({context, error, message});
    return new APIError({detail, meta: {errorRef}, status: 500, title});
  }
  const code = fixedCodeOf(error.code);
  const fixedDetail = publicDetailOf(error.detail);
  const fields = error.meta?.fields;
  const priorRef = typeof error.meta?.errorRef === "string" ? error.meta.errorRef : undefined;
  const metaKeys = Object.keys(error.meta ?? {}).filter(
    (key) => key !== "fields" && !(key === "errorRef" && priorRef !== undefined)
  );
  const isPublic =
    error.cause === undefined &&
    code === error.code &&
    fixedDetail === error.detail &&
    metaKeys.length === 0;
  // Field messages can quote what the client sent (a filename, an answer, a button id), so an
  // error that carries them reaches the client only, never error tracking (D84).
  const isUntracked = fields === undefined || error.disableExternalErrorTracking === true;
  if (isPublic && isUntracked) {
    return error;
  }
  if (isPublic) {
    return new APIError({
      ...(code ? {code} : {}),
      ...(fixedDetail ? {detail: fixedDetail} : {}),
      disableExternalErrorTracking: true,
      meta: error.meta,
      status: error.status,
      title: error.title,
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
  return new APIError({
    ...(code ? {code} : {}),
    ...(fixedDetail ? {detail: fixedDetail} : {}),
    ...(error.disableExternalErrorTracking || fields !== undefined
      ? {disableExternalErrorTracking: true}
      : {}),
    meta: {...(fields === undefined ? {} : {fields}), errorRef},
    status: error.status,
    title: error.title,
  });
};

/** The fixed code a route failure that is not an `APIError` answers with. */
const REQUEST_FAILED_ERROR = "request-failed";

/**
 * `asyncHandler` for every route in `@terreno/ai` (lint bans `@terreno/api`'s own here): whatever
 * the handler throws, including a database read before it answers, reaches the framework's error
 * middleware and error tracking only as `publicChatFailure` makes it, with no cause and no failure
 * text, logged here by an opaque ref.
 */
export const safeHandler = (
  handler: Parameters<typeof asyncHandler>[0],
  {
    detail = REQUEST_FAILED_ERROR,
    message = "A route failed",
    title = "The request failed",
  }: {detail?: string; message?: string; title?: string} = {}
): ReturnType<typeof asyncHandler> =>
  asyncHandler(async (req: express.Request, res: express.Response, next: express.NextFunction) => {
    try {
      return await handler(req, res, next);
    } catch (error: unknown) {
      throw publicChatFailure({detail, error, message, title});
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
export const RESUME_FAILED_ERROR = "resume-failed";

/** The fixed detail a failed upload to file storage answers with. */
const UPLOAD_FAILED_ERROR = "upload-failed";

/**
 * Runs one upload to file storage: every upload (a prompt's attachment, an ask's files answer, a
 * tool's file, a generated image, `/files/upload`) goes through this (D43). A storage error can
 * name the bucket, the object or the file, so a failure is logged by `errorRef` and answers a
 * 502 with fixed text and that ref in `meta`, and keeps no `cause` for an error handler to print.
 */
export const uploadToStorage = async <T, C extends object = Record<never, never>>({
  context,
  status = 502,
  title = "Attachment upload failed",
  upload,
}: {
  /** Non-content ids for the log line. */
  context?: C & SafeLogContext<C>;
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
