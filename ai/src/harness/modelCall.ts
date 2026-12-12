import {APICallError, type LanguageModel} from "ai";
import {contentFreeError} from "../observability/spanContent";
import {type LogToken, logFailureRef, logToken, modelLogToken} from "../service/safeLog";
import type {
  HarnessModelRef,
  HarnessModelResolver,
  HarnessModelResolverContext,
  HarnessRetryPolicy,
} from "../types/harness";
import {HARNESS_MODEL_RETRY_DEFAULTS} from "../types/harness";
import {retryDelayMs} from "./retryBackoff";

/**
 * What a sensitive call's request log, trace and turn keep of a failure: a provider's error
 * message can quote the input it rejected, so only this stable text is stored.
 */
const SENSITIVE_ERROR_PLACEHOLDER = contentFreeError("[sensitive] The model call failed");

/** What a sensitive turn stores when the model answered but not with the requested structure. */
export const SENSITIVE_STRUCTURED_OUTPUT_PLACEHOLDER = contentFreeError(
  "[sensitive] The model's answer did not match the requested structure"
);

/** One try of one model, as recorded on the LLM span. */
export interface ModelCallAttempt {
  attempt: number;
  error?: string;
  modelId: string;
  provider: string;
  /** Whether the failure allowed another try. */
  retryable?: boolean;
  statusCode?: number;
}

export interface ModelCallResult<T> {
  attempts: ModelCallAttempt[];
  /** The model that answered. */
  model: HarnessModelRef;
  result: T;
}

/** Every model (primary, then fallbacks) failed, or a failure was not retryable. */
export class HarnessModelCallError extends Error {
  readonly attempts: ModelCallAttempt[];

  constructor(message: string, attempts: ModelCallAttempt[], cause: unknown) {
    super(message, {cause});
    this.name = "HarnessModelCallError";
    this.attempts = attempts;
  }
}

/** Socket-level failures worth another try; providers wrap most of these in APICallError. */
const NETWORK_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EAI_AGAIN",
  "ENOTFOUND",
  "EPIPE",
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
]);

const errorCode = (error: unknown): string | undefined => {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  const code = (error as {code?: unknown}).code;
  if (typeof code === "string") {
    return code;
  }
  return errorCode((error as {cause?: unknown}).cause);
};

const isNetworkError = (error: unknown): boolean => {
  const code = errorCode(error);
  if (code && NETWORK_ERROR_CODES.has(code)) {
    return true;
  }
  // fetch() reports a dropped connection as `TypeError: fetch failed`.
  return error instanceof TypeError && /fetch failed|network/i.test(error.message);
};

/**
 * Whether a model call failure may succeed on another try: HTTP 429 and 5xx, and network
 * failures. Every other HTTP status (400, 401, 404, ...) and any non-HTTP error fails at
 * once, because repeating the same request cannot fix it.
 */
export const isRetryableModelError = (error: unknown): boolean => {
  if (APICallError.isInstance(error)) {
    if (error.statusCode !== undefined) {
      return error.statusCode === 429 || error.statusCode >= 500;
    }
    // No status: the request never got a response (the SDK marks these retryable).
    return error.isRetryable;
  }
  return isNetworkError(error);
};

const OVERFLOW_MARKERS = [
  "prompt is too long",
  "context_length_exceeded",
  "exceeds the maximum number of tokens",
];

/** Whether a provider rejected the request because it exceeds the model's context window. */
export const isContextOverflowError = (error: unknown): boolean => {
  if (!APICallError.isInstance(error) || error.statusCode !== 400) {
    return false;
  }
  const text = `${error.message} ${error.responseBody ?? ""}`;
  return OVERFLOW_MARKERS.some((marker) => text.includes(marker));
};

const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** What replaces a per-request key wherever an error's text is recorded. */
const REDACTED_API_KEY = "[redacted api key]";

/**
 * `text` with every occurrence of `secret` replaced, so a provider or resolver error that echoes
 * the caller's key never reaches a task result, a span or a log.
 */
export const redactSecret = (text: string, secret: string | undefined): string =>
  secret ? text.split(secret).join(REDACTED_API_KEY) : text;

const statusCodeOf = (error: unknown): number | undefined =>
  APICallError.isInstance(error) ? error.statusCode : undefined;

/** Resolve after `ms`, or reject with the signal's reason as soon as it aborts. */
const abortableDelay = (ms: number, signal?: AbortSignal): Promise<void> => {
  if (signal?.aborted) {
    return Promise.reject(signal.reason);
  }
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, {once: true});
  });
};

const label = (ref: HarnessModelRef): string => `${ref.provider}/${ref.modelId}`;

/**
 * Call `call` with the primary model, retrying 429 / 5xx / network failures with
 * exponential backoff and equal jitter (`retry`, default 3 tries per model), then each
 * fallback model in order with the same budget. A non-retryable failure, or an aborted
 * `signal`, throws at once. Throws `HarnessModelCallError` (with every attempt) when no
 * model answered.
 */
export const callModelWithFallback = async <T>({
  call,
  context,
  models,
  random,
  resolveModel,
  retry,
  signal,
}: {
  call: (model: LanguageModel) => Promise<T>;
  /** Passed to `resolveModel` with each reference. */
  context?: HarnessModelResolverContext;
  /** Primary first, then fallbacks. */
  models: ReadonlyArray<HarnessModelRef>;
  random?: () => number;
  resolveModel: HarnessModelResolver;
  retry?: HarnessRetryPolicy;
  signal?: AbortSignal;
}): Promise<ModelCallResult<T>> => {
  const policy = {
    backoffMs: retry?.backoffMs ?? HARNESS_MODEL_RETRY_DEFAULTS.backoffMs,
    maxAttempts: retry?.maxAttempts ?? HARNESS_MODEL_RETRY_DEFAULTS.maxAttempts,
    maxBackoffMs: retry?.maxBackoffMs ?? HARNESS_MODEL_RETRY_DEFAULTS.maxBackoffMs,
  };
  const attempts: ModelCallAttempt[] = [];
  let lastError: unknown;
  // The key a resolver receives can come back in its error text, or in the provider's.
  const describe = (error: unknown): string => redactSecret(describeError(error), context?.apiKey);

  for (const ref of models) {
    let model: LanguageModel;
    try {
      model = resolveModel(ref, context);
    } catch (error: unknown) {
      // A model the resolver cannot build will not appear on retry.
      attempts.push({
        attempt: 1,
        error: describe(error),
        modelId: ref.modelId,
        provider: ref.provider,
        retryable: false,
      });
      throw new HarnessModelCallError(
        `Model ${label(ref)} could not be resolved: ${describe(error)}`,
        attempts,
        error
      );
    }
    for (let attempt = 1; attempt <= policy.maxAttempts; attempt++) {
      if (signal?.aborted) {
        throw signal.reason;
      }
      try {
        const result = await call(model);
        attempts.push({attempt, modelId: ref.modelId, provider: ref.provider});
        return {attempts, model: ref, result};
      } catch (error: unknown) {
        if (signal?.aborted) {
          throw signal.reason ?? error;
        }
        lastError = error;
        const retryable = isRetryableModelError(error);
        attempts.push({
          attempt,
          error: describe(error),
          modelId: ref.modelId,
          provider: ref.provider,
          retryable,
          statusCode: statusCodeOf(error),
        });
        if (!retryable) {
          throw new HarnessModelCallError(
            `Model ${label(ref)} failed with a non-retryable error: ${describe(error)}`,
            attempts,
            error
          );
        }
        if (attempt < policy.maxAttempts) {
          await abortableDelay(retryDelayMs({failedAttempts: attempt, policy, random}), signal);
        }
      }
    }
  }
  throw new HarnessModelCallError(
    `Model call failed after ${attempts.length} attempts across ${models.map(label).join(", ")}: ${describe(lastError)}`,
    attempts,
    lastError
  );
};

/** Attempt records without the provider's error text, which can quote the request. */
export const withoutAttemptErrors = (attempts: ModelCallAttempt[]): ModelCallAttempt[] =>
  attempts.map(({error: _error, ...rest}) => rest);

/** What a sensitive call keeps of a failure: the placeholder, and a ref its log line carries. */
/**
 * Every `streamText` call's `onError` (D31). The AI SDK's default writes the provider's error,
 * text and all, to `console.error` before the caller sees it. Each caller reads the error from
 * the stream it consumes and redacts or records it there, so the callback does nothing.
 */
export const streamErrorReadByCaller = (): void => {};

export interface RedactedModelFailure {
  /** Attempts without their provider text. */
  attempts: ModelCallAttempt[];
  /** The fixed placeholder: `SENSITIVE_ERROR_PLACEHOLDER` unless the caller names another. */
  error: string;
  /** Opaque id that ties the stored failure to its log line. */
  errorRef: string;
}

/**
 * The one choke point for a failed model call of a sensitive chat (main request, fallback, block
 * repair, title, compaction, legacy stream): it logs only the failure's shape (error name, status,
 * model, attempt count) under a new opaque `errorRef`, and returns what every store, stream and
 * span may keep instead of the provider's text.
 */
export const redactModelFailure = ({
  attempts = [],
  cause,
  context = {},
  label,
  placeholder,
}: {
  attempts?: ModelCallAttempt[];
  cause: unknown;
  /** Non-content ids for the log line, such as the task or history id. */
  context?: {
    aiModel?: LogToken;
    compactionTaskId?: LogToken;
    conversationId?: LogToken;
    historyId?: LogToken;
    requestType?: LogToken;
    turnTaskId?: LogToken;
  };
  /** What failed, for the log line: "turn", "compaction", "block repair", ... */
  label: string;
  /** The fixed text stored in place of the failure; the model-call placeholder by default. */
  placeholder?: string;
}): RedactedModelFailure => {
  const inner = cause instanceof HarnessModelCallError ? cause.cause : cause;
  const last = attempts.at(-1);
  // The error's own name is provider text, so only the safe kind and a ref reach the log.
  const errorRef = logFailureRef({
    context: {
      attempts: attempts.length,
      modelId: modelLogToken(last?.modelId),
      provider: logToken(last?.provider),
      statusCode: last?.statusCode,
      ...context,
    },
    error: inner,
    message: `A sensitive ${label} model call failed`,
  });
  return {
    attempts: withoutAttemptErrors(attempts),
    error: placeholder ?? SENSITIVE_ERROR_PLACEHOLDER,
    errorRef,
  };
};
