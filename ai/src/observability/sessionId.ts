import {logger} from "@terreno/api";

const MAX_SESSION_ID_LENGTH = 199;
const PRINTABLE_ASCII = /^[\x20-\x7e]+$/;

/**
 * Returns the trimmed sessionId when it is 1-199 printable ASCII characters, otherwise undefined.
 * A dropped value is never echoed in the warning, so callers cannot leak ids into logs.
 */
export const normalizeSessionId = (value: unknown): string | undefined => {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "string") {
    logger.warn("Dropping sessionId: not a string");
    return undefined;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_SESSION_ID_LENGTH) {
    logger.warn("Dropping sessionId: empty or longer than 199 characters");
    return undefined;
  }
  if (!PRINTABLE_ASCII.test(trimmed)) {
    logger.warn("Dropping sessionId: contains non-printable or non-ASCII characters");
    return undefined;
  }
  return trimmed;
};
