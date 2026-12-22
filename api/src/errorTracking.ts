import type {BunOptions} from "@sentry/bun";

import {SENTRY_V10_DATA_COLLECTION} from "./sentryV10DataCollection";

const REDACTED = "[Filtered]";

const MAX_REDACTION_DEPTH = 12;

// Header names that are credentials by definition, plus any field named like a credential.
const SENSITIVE_KEY =
  /^(authorization|proxy-authorization|cookies?|set-cookie|ott|handoff)$|token|secret|password|api[-_]?key|jwt|credential/i;

export interface ErrorTrackingOptions {
  /** DSN. Defaults to `SENTRY_DSN`. A blank value leaves error tracking off. */
  dsn?: string;
  /** Defaults to `SENTRY_ENVIRONMENT`, then `ERROR_TRACKING_ENVIRONMENT`, then `NODE_ENV`. */
  environment?: string;
  /** Defaults to `SENTRY_RELEASE`, then `RELEASE`. */
  release?: string;
  /**
   * Extra `@sentry/bun` init options, for example `defaultIntegrations: false` on Vercel. They
   * override the defaults below, except the options set by the other fields and the `beforeSend*`
   * hooks, which always redact errors, transactions, spans and logs.
   */
  sentryOptions?: Omit<
    BunOptions,
    | "beforeSend"
    | "beforeSendLog"
    | "beforeSendSpan"
    | "beforeSendTransaction"
    | "dsn"
    | "environment"
    | "release"
  >;
}

// The same names as a URL or query-string parameter, in any string value:
// `?resetToken=abc` becomes `?resetToken=[Filtered]`.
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
  // Fail closed: anything nested deeper than the cap is dropped rather than sent unchecked.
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
    Object.entries(value).map(([key, entry]) => {
      if (SENSITIVE_KEY.test(key)) {
        return [key, REDACTED];
      }
      return [key, redactValue(entry, depth + 1)];
    })
  );
};

/**
 * Returns a copy of a Sentry event, log or span with credentials removed: the `Authorization`,
 * `Cookie` and `Set-Cookie` headers, any field whose name contains `token`, `secret`, `password`,
 * `api-key`, `jwt` or `credential`, and the same names as parameters inside any string. Anything
 * nested deeper than 12 levels is dropped.
 */
export const redactSensitiveEvent = <T extends object>(event: T): T => {
  const redacted = redactValue(event, 0) as T & {modules?: unknown};
  // Package names such as `jsonwebtoken` are not credentials.
  if ("modules" in event) {
    redacted.modules = (event as {modules?: unknown}).modules;
  }
  return redacted;
};

const firstNonBlank = (...values: (string | undefined)[]): string | undefined =>
  values.map((value) => value?.trim()).find((value) => value);

/**
 * Starts `@sentry/bun` for an app that reports to Sentry or any Sentry-protocol server such as
 * GlitchTip. Opt in: call it once before the app is built. Returns `false` and does nothing when
 * there is no DSN, so it is safe to call in every environment.
 *
 * Defaults: no default PII (`@sentry/bun` v11 replaced `sendDefaultPii` with `dataCollection`; the
 * shared `SENTRY_V10_DATA_COLLECTION` collects no user info, cookies or bodies), no tracing, and a `beforeSend` that redacts credentials. Pass
 * `sentryOptions` to add integrations or change a default.
 */
export const initErrorTracking = (options: ErrorTrackingOptions = {}): boolean => {
  const env = process.env;
  const dsn = firstNonBlank(options.dsn, env.SENTRY_DSN);
  if (!dsn) {
    return false;
  }

  // Initialization must stay synchronous so integrations patch the app before it loads.
  const {init} = require("@sentry/bun") as typeof import("@sentry/bun");
  init({
    dataCollection: SENTRY_V10_DATA_COLLECTION,
    tracesSampleRate: 0,
    ...options.sentryOptions,
    beforeSend: (event) => redactSensitiveEvent(event),
    beforeSendLog: (log) => redactSensitiveEvent(log),
    beforeSendSpan: (span) => redactSensitiveEvent(span),
    beforeSendTransaction: (event) => redactSensitiveEvent(event),
    dsn,
    environment: firstNonBlank(
      options.environment,
      env.SENTRY_ENVIRONMENT,
      env.ERROR_TRACKING_ENVIRONMENT,
      env.NODE_ENV
    ),
    release: firstNonBlank(options.release, env.SENTRY_RELEASE, env.RELEASE),
  });
  return true;
};
