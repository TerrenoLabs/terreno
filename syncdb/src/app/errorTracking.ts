/**
 * `@terreno/syncdb/errorTracking` — opt-in Sentry/GlitchTip setup for Expo and web apps.
 *
 * `initErrorTracking()` starts `@sentry/react` on web and `@sentry/react-native` on native with
 * privacy-safe defaults. The platform split lives in `./errorTrackingSdk` (Metro picks
 * `errorTrackingSdk.native.ts` on iOS and Android), so a web bundle never imports
 * `@sentry/react-native`. Both SDKs are optional peer dependencies: install the one your app uses.
 *
 * `redactSensitiveEvent` mirrors the one in `@terreno/api` (syncdb cannot depend on the backend
 * package); change them together.
 */
import {type ApiError, isApiError} from "../api/apiError";
import {errorTrackingPlatform, errorTrackingSdk} from "./errorTrackingSdk";
import type {ErrorTrackingSdk} from "./errorTrackingTypes";

export type {ErrorTrackingSdk} from "./errorTrackingTypes";

const REDACTED = "[Filtered]";
const MAX_REDACTION_DEPTH = 12;

const SENSITIVE_KEY =
  /^(authorization|proxy-authorization|cookies?|set-cookie|ott|handoff)$|token|secret|password|api[-_]?key|jwt|credential/i;

// A parameter name is a run of characters that cannot contain a delimiter, so each match starts
// at a delimiter and ends at the next one: scanning is linear, with no nested quantifiers to
// backtrack on hostile input. The name is checked for a credential word separately.
const QUERY_PARAM_START = /(^|[?&;#])([^=&;#?/\s]*)=/g;
// `ott` and `handoff` are the OAuth bearer handoff parameters (`#ott=`, `?handoff=`); they are
// matched whole, because `ott` alone would also hit names such as `bottom`.
const SENSITIVE_PARAM_NAME = /token|secret|password|api[-_]?key|jwt|credential|^(?:ott|handoff)$/i;
const PARAM_VALUE_END = /[&;#\s]/g;

const redactUrlParams = (value: string): string => {
  const pattern = new RegExp(QUERY_PARAM_START);
  let result = "";
  let copied = 0;
  let match = pattern.exec(value);
  while (match !== null) {
    const valueStart = match.index + match[0].length;
    if (SENSITIVE_PARAM_NAME.test(match[2] ?? "")) {
      PARAM_VALUE_END.lastIndex = valueStart;
      const valueEnd = PARAM_VALUE_END.test(value) ? PARAM_VALUE_END.lastIndex - 1 : value.length;
      result += `${value.slice(copied, valueStart)}${REDACTED}`;
      copied = valueEnd;
      pattern.lastIndex = valueEnd;
    }
    match = pattern.exec(value);
  }
  return result + value.slice(copied);
};

const redactValue = (value: unknown, depth: number): unknown => {
  if (typeof value === "string") {
    return redactUrlParams(value);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (depth > MAX_REDACTION_DEPTH) {
    return REDACTED;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, depth + 1));
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key,
      SENSITIVE_KEY.test(key) ? REDACTED : redactValue(entry, depth + 1),
    ])
  );
};

/**
 * Returns a copy of a Sentry event with credentials removed: the `Authorization`, `Cookie` and
 * `Set-Cookie` headers, any field whose name contains `token`, `secret`, `password`, `api-key`,
 * `jwt` or `credential`, and the same names as parameters inside any string (a URL, a breadcrumb
 * route). Anything nested deeper than 12 levels is dropped.
 */
export const redactSensitiveEvent = <T extends object>(event: T): T => {
  const redacted = redactValue(event, 0) as T & {modules?: unknown};
  if ("modules" in event) {
    redacted.modules = (event as {modules?: unknown}).modules;
  }
  return redacted;
};

interface PierConfig {
  env?: string;
  public?: Record<string, unknown>;
}

export interface ErrorTrackingOptions {
  /** Defaults to the runtime config's `EXPO_PUBLIC_SENTRY_DSN` (web only), then the build-time variable. */
  dsn?: string;
  /** Defaults to, on web, the runtime config's `EXPO_PUBLIC_SENTRY_ENVIRONMENT`, then its `env`; then the build-time `EXPO_PUBLIC_SENTRY_ENVIRONMENT`, then `NODE_ENV`. */
  environment?: string;
  /** `"web"` or `"native"`. Defaults to the platform this bundle was built for. */
  platform?: "native" | "web";
  /** Defaults to `EXPO_PUBLIC_SENTRY_RELEASE`, read from the runtime config first on web. */
  release?: string;
  /** A Sentry-compatible SDK. Defaults to `@sentry/react` on web and `@sentry/react-native` on native. */
  sdk?: ErrorTrackingSdk;
  /** Extra SDK init options. The redaction hooks and `dsn`, `environment` and `release` cannot be replaced. */
  sentryOptions?: Record<string, unknown>;
}

const firstNonBlank = (...values: unknown[]): string | undefined => {
  for (const value of values) {
    if (typeof value === "string" && value.trim() !== "") {
      return value.trim();
    }
  }
  return undefined;
};

// Expo inlines `process.env.EXPO_PUBLIC_*` only when the name is written out, so each is read literally.
const buildTimeEnv = {
  dsn: (): string | undefined => process.env.EXPO_PUBLIC_SENTRY_DSN,
  environment: (): string | undefined => process.env.EXPO_PUBLIC_SENTRY_ENVIRONMENT,
  release: (): string | undefined => process.env.EXPO_PUBLIC_SENTRY_RELEASE,
};

/** Pier serves `/pier-config.js` (`window.__PIER_CONFIG__ = {env, public}`) on web only. */
const readPierConfig = (): PierConfig | undefined =>
  (globalThis as {__PIER_CONFIG__?: PierConfig}).__PIER_CONFIG__;

/**
 * Starts error tracking. Opt in: call it once at app start, before the router renders. Returns
 * `true` when the SDK is running (already, or started now) and `false` when there is no DSN or
 * no usable SDK, in which case nothing happens.
 *
 * Web reads the DSN from the runtime config (`/pier-config.js`) first so one build serves every
 * environment, then from `EXPO_PUBLIC_SENTRY_DSN`. Native reads `EXPO_PUBLIC_SENTRY_DSN` only.
 * Defaults: no personal data, no tracing, and credential redaction on every event.
 */
export const initErrorTracking = (options: ErrorTrackingOptions = {}): boolean => {
  const sdk = options.sdk ?? errorTrackingSdk;
  const isWeb = (options.platform ?? errorTrackingPlatform) === "web";
  const pier = isWeb ? readPierConfig() : undefined;
  const runtime = pier?.public ?? {};

  const dsn = firstNonBlank(options.dsn, runtime.EXPO_PUBLIC_SENTRY_DSN, buildTimeEnv.dsn());
  if (!dsn || typeof sdk?.init !== "function") {
    return false;
  }
  if (sdk.isInitialized?.()) {
    return true;
  }

  sdk.init({
    sendDefaultPii: false,
    tracesSampleRate: 0,
    ...options.sentryOptions,
    beforeSend: (event: object, hint?: {originalException?: unknown}) =>
      isApiError(hint?.originalException) && isExternalTrackingDisabled(hint.originalException)
        ? null
        : redactSensitiveEvent(event),
    beforeSendTransaction: (event: object) => redactSensitiveEvent(event),
    dsn,
    // The runtime values come first: Pier promotes one build from staging to production, so a
    // build-time value would tag production events with the staging name.
    environment: firstNonBlank(
      options.environment,
      runtime.EXPO_PUBLIC_SENTRY_ENVIRONMENT,
      pier?.env,
      buildTimeEnv.environment(),
      process.env.NODE_ENV
    ),
    release: firstNonBlank(
      options.release,
      runtime.EXPO_PUBLIC_SENTRY_RELEASE,
      buildTimeEnv.release()
    ),
  });
  return true;
};

/**
 * True when the server marked this error `disableExternalErrorTracking` (top level or under
 * `meta`): an expected failure that must not reach Sentry.
 */
export const isExternalTrackingDisabled = (error: ApiError): boolean => {
  const data = error.data as {
    disableExternalErrorTracking?: unknown;
    meta?: Record<string, unknown>;
  };
  return (
    data.disableExternalErrorTracking === true || data.meta?.disableExternalErrorTracking === true
  );
};

/**
 * Reports an API client error unless the server disabled external tracking for it. Use it from
 * the request client's `onError` after your own filtering. Returns whether it reported.
 * `request` is extra context (such as the endpoint and a redacted summary of the arguments),
 * attached as the `request` context next to the `apiError` one.
 */
export const captureApiError = (
  error: ApiError,
  options: {request?: Record<string, unknown>; sdk?: ErrorTrackingSdk} = {}
): boolean => {
  if (isExternalTrackingDisabled(error)) {
    return false;
  }
  const sdk = options.sdk ?? errorTrackingSdk;
  if (typeof sdk?.withScope !== "function") {
    return false;
  }
  sdk.withScope((scope) => {
    scope.setContext("apiError", {data: error.data, status: error.status});
    if (options.request) {
      scope.setContext("request", options.request);
    }
    sdk.captureException(error);
  });
  return true;
};
