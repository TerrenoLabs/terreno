import {APIError} from "../errors";

const MAX_KEY_LENGTH = 1024;

// C0 controls and DEL. A newline would also blur the fields of a signed URL's HMAC message.
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it rejects
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

/**
 * Rejects keys that could escape a storage root or confuse a backend. Segments must be
 * canonical, so two spellings never name one object on any adapter; a single trailing slash
 * marks a folder.
 */
export const assertValidStorageKey = (key: string): void => {
  const segments = (key.endsWith("/") ? key.slice(0, -1) : key).split("/");
  const isInvalid =
    key.length === 0 ||
    key.length > MAX_KEY_LENGTH ||
    key.startsWith("/") ||
    key.includes("\\") ||
    CONTROL_CHARACTERS.test(key) ||
    segments.some((segment) => segment === "" || segment === "." || segment === "..");
  if (isInvalid) {
    throw new APIError({status: 400, title: "Invalid storage key"});
  }
};
