import {APIError, logger, type StorageAdapter, type StorageObject} from "@terreno/api";

// Provider and storage errors can quote a recipient, a link or a document path, so link code
// logs only the error's class name, never its message.
export const errorNameOf = (error: unknown): string =>
  error instanceof Error ? error.name : "UnknownError";

/**
 * Reads object metadata, and turns a provider failure into a generic 500 whose log line and
 * error report carry only the error's class, because the raw error can quote a file path.
 */
export const headOrFail = async ({
  key,
  store,
}: {
  key: string;
  store: StorageAdapter;
}): Promise<StorageObject | null> => {
  try {
    return await store.head({key});
  } catch (error: unknown) {
    logger.error("Document storage lookup failed", {errorName: errorNameOf(error)});
    throw new APIError({
      disableExternalErrorTracking: true,
      status: 500,
      title: "Failed to access file",
    });
  }
};
