// Provider and storage errors can quote a recipient, a link or a document path, so link code
// logs only the error's class name, never its message.
export const errorNameOf = (error: unknown): string =>
  error instanceof Error ? error.name : "UnknownError";
