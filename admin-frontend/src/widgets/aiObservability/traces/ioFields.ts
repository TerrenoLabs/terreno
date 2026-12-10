/**
 * Turns trace input/output JSON into a field tree the trace detail renders as "key: value" lines.
 * Anything too deep, too large, or not an object or array returns undefined, and the caller falls
 * back to the pretty-printed JSON.
 */

export type IoFieldNode =
  | {kind: "value"; text: string}
  | {entries: IoFieldEntry[]; kind: "object"}
  | {items: IoFieldNode[]; kind: "array"};

export interface IoFieldEntry {
  key: string;
  node: IoFieldNode;
}

/** Deeper nesting than this reads worse as indented fields than as JSON. */
const IO_FIELDS_MAX_DEPTH = 6;
/** More nodes than this would render thousands of rows; JSON stays one text block. */
const IO_FIELDS_MAX_NODES = 400;

class TooComplexError extends Error {}

/** Parses a string that holds a JSON object or array; model I/O often arrives stringified. */
const parseJsonString = (value: string): unknown => {
  const trimmed = value.trim();
  const looksLikeJson =
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"));
  if (!looksLikeJson) {
    return value;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
};

const valueText = (value: unknown): string => {
  if (value === null) {
    return "null";
  }
  if (typeof value === "string") {
    return value === "" ? '""' : value;
  }
  return String(value);
};

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  return typeof value === "object" && value !== null && !Array.isArray(value);
};

const build = (value: unknown, depth: number, budget: {nodes: number}): IoFieldNode => {
  budget.nodes += 1;
  if (budget.nodes > IO_FIELDS_MAX_NODES || depth > IO_FIELDS_MAX_DEPTH) {
    throw new TooComplexError();
  }
  if (Array.isArray(value)) {
    return {items: value.map((item) => build(item, depth + 1, budget)), kind: "array"};
  }
  if (isPlainObject(value)) {
    return {
      entries: Object.entries(value).map(([key, entry]) => ({
        key,
        node: build(entry, depth + 1, budget),
      })),
      kind: "object",
    };
  }
  if (typeof value === "function" || typeof value === "symbol" || typeof value === "bigint") {
    throw new TooComplexError();
  }
  return {kind: "value", text: valueText(value)};
};

/**
 * The field tree for an I/O value, or undefined to show JSON instead. Only an object or array
 * (or a string holding one) renders as fields, and never an empty one.
 */
export const toIoFields = (value: unknown): IoFieldNode | undefined => {
  const parsed = typeof value === "string" ? parseJsonString(value) : value;
  if (Array.isArray(parsed) ? parsed.length === 0 : !isPlainObject(parsed)) {
    return undefined;
  }
  if (isPlainObject(parsed) && Object.keys(parsed).length === 0) {
    return undefined;
  }
  try {
    return build(parsed, 0, {nodes: 0});
  } catch (error) {
    if (error instanceof TooComplexError) {
      return undefined;
    }
    throw error;
  }
};

/**
 * Pretty-printed JSON for the fallback view. A string holding JSON is parsed first, so stringified
 * model I/O too deep or large for fields still prints indented instead of as one long line.
 */
export const ioJsonText = (value: unknown): string => {
  const parsed = typeof value === "string" ? parseJsonString(value) : value;
  if (parsed === undefined) {
    return "";
  }
  if (typeof parsed === "string") {
    return parsed;
  }
  try {
    return JSON.stringify(parsed, null, 2);
  } catch {
    return String(parsed);
  }
};
