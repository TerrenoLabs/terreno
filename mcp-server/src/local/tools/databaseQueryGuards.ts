/** Pure guards for the local `database_query` tool: URI scope, sensitive collections, redaction. */

const REDACTED = "<REDACTED>";

const SENSITIVE_COLLECTION_WORDS = new Set([
  "session",
  "sessions",
  "account",
  "accounts",
  "token",
  "tokens",
  "verification",
  "verifications",
  "apikey",
  "apikeys",
]);

// Compound words that splitWords breaks apart ("apiKeys" -> ["api", "keys"]), matched anywhere
// in the name once case and separators are removed.
const SENSITIVE_SQUASHED_WORDS = ["apikey", "privatekey"];

const squashName = (name: string): string => name.toLowerCase().replace(/[_.\-\s]/g, "");

const SENSITIVE_KEY_WORDS = new Set([
  "password",
  "passwd",
  "hash",
  "salt",
  "secret",
  "token",
  "authorization",
  "credential",
]);

/** Operators refused anywhere in a filter or pipeline. */
const FORBIDDEN_OPERATORS = new Set(["$where", "$function", "$accumulator", "$out", "$merge"]);

const IPV4_LOOPBACK = /^127(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

/** Splits a name into lowercase words on case changes and `_`, `-`, `.`, and whitespace. */
const splitWords = (name: string): string[] => {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[\s_.-]+/)
    .filter(Boolean)
    .map((word) => word.toLowerCase());
};

const isLoopbackHost = (rawHost: string): boolean => {
  let host = rawHost.trim().toLowerCase();
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    if (end === -1) {
      return false;
    }
    host = host.slice(1, end);
  } else {
    const colon = host.lastIndexOf(":");
    if (colon !== -1 && host.indexOf(":") === colon) {
      host = host.slice(0, colon);
    }
  }
  return host === "localhost" || host === "::1" || IPV4_LOOPBACK.test(host);
};

/** True only when every host in a `mongodb://` URI is loopback; `mongodb+srv://` is never loopback. */
export const isLoopbackMongoUri = (uri: string): boolean => {
  const match = /^mongodb:\/\/([^/?#]*)/i.exec(uri.trim());
  if (!match) {
    return false;
  }
  const authority = match[1];
  const hostList = authority.slice(authority.lastIndexOf("@") + 1);
  if (!hostList) {
    return false;
  }
  return hostList.split(",").every(isLoopbackHost);
};

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (value === null || typeof value !== "object") {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

const isSensitiveName = (name: unknown): boolean => {
  if (typeof name !== "string") {
    return false;
  }
  if (splitWords(name).some((w) => SENSITIVE_COLLECTION_WORDS.has(w))) {
    return true;
  }
  const squashed = squashName(name);
  return SENSITIVE_SQUASHED_WORDS.some((word) => squashed.includes(word));
};

const sensitiveInStage = (key: string, value: unknown): string | undefined => {
  if (key === "$lookup" || key === "$graphLookup") {
    const from = isPlainObject(value) ? value.from : undefined;
    const name = isPlainObject(from) ? from.coll : from;
    return isSensitiveName(name) ? (name as string) : undefined;
  }
  if (key === "$unionWith") {
    const name = isPlainObject(value) ? value.coll : value;
    return isSensitiveName(name) ? (name as string) : undefined;
  }
  return undefined;
};

const findSensitiveInPipeline = (value: unknown): string | undefined => {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findSensitiveInPipeline(item);
      if (found) {
        return found;
      }
    }
    return undefined;
  }
  if (!isPlainObject(value)) {
    return undefined;
  }
  for (const [key, child] of Object.entries(value)) {
    const direct = sensitiveInStage(key, child);
    if (direct) {
      return direct;
    }
    const nested = findSensitiveInPipeline(child);
    if (nested) {
      return nested;
    }
  }
  return undefined;
};

/** Returns the first sensitive collection a query touches (target, `$lookup`, `$graphLookup`, `$unionWith`). */
export const findSensitiveCollection = (args: {
  collection: string;
  operation: string;
  pipeline?: unknown[];
}): string | undefined => {
  if (isSensitiveName(args.collection)) {
    return args.collection;
  }
  if (args.operation !== "aggregate") {
    return undefined;
  }
  return findSensitiveInPipeline(args.pipeline ?? []);
};

/** Returns the first denylisted operator found at any depth, or undefined. */
export const findForbiddenOperator = (value: unknown): string | undefined => {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findForbiddenOperator(item);
      if (found) {
        return found;
      }
    }
    return undefined;
  }
  if (value === null || typeof value !== "object") {
    return undefined;
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_OPERATORS.has(key)) {
      return key;
    }
    const nested = findForbiddenOperator(child);
    if (nested) {
      return nested;
    }
  }
  return undefined;
};

const isSensitiveKey = (key: string): boolean => {
  if (splitWords(key).some((w) => SENSITIVE_KEY_WORDS.has(w))) {
    return true;
  }
  const squashed = squashName(key);
  return squashed.endsWith("apikey") || squashed.endsWith("privatekey");
};

const redactValue = (value: unknown, redactStrings: boolean): unknown => {
  if (typeof value === "string") {
    return redactStrings ? REDACTED : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, redactStrings));
  }
  if (!isPlainObject(value)) {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    out[key] = redactValue(child, isSensitiveKey(key));
  }
  return out;
};

/** Replaces string values under credential-like keys with `<REDACTED>` at any depth, without mutating. */
export const redactRows = (rows: unknown[]): unknown[] => {
  return rows.map((row) => redactValue(row, false));
};
