import {APIError} from "../errors";

const MAX_KEY_LENGTH = 1024;

/** Rejects keys that could escape a storage root or confuse a backend. */
export const assertValidStorageKey = (key: string): void => {
  const isInvalid =
    key.length === 0 ||
    key.length > MAX_KEY_LENGTH ||
    key.startsWith("/") ||
    key.includes("\\") ||
    key.includes("\u0000") ||
    key.split("/").includes("..");
  if (isInvalid) {
    throw new APIError({status: 400, title: "Invalid storage key"});
  }
};
