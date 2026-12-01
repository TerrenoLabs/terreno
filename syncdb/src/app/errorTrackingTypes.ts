/** The slice of the Sentry API the error-tracking helper calls. `@sentry/react` and `@sentry/react-native` both satisfy it. */
export interface ErrorTrackingSdk {
  captureException(error: unknown): unknown;
  init(options: Record<string, unknown>): unknown;
  isInitialized?(): boolean;
  withScope(
    callback: (scope: {
      setContext(name: string, context: Record<string, unknown> | null): unknown;
    }) => void
  ): unknown;
}
