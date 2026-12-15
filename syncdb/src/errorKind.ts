/**
 * What a log line may say about an error: its kind, never its message. A parser's message quotes
 * the text it stopped at, and a server's refusal or validation message can quote a field's value,
 * so either can hold a user's own data (PHI). The dev console logger also ships what the console
 * prints to the backend log.
 */
export const errorKindOf = (error: unknown): string =>
  error instanceof Error ? error.name : typeof error;
