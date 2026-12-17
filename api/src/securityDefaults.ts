/** An unset or unrecognized deployment environment must not enable development access. */
export const isLocalEnvironment = (): boolean =>
  process.env.NODE_ENV === "development" || process.env.NODE_ENV === "test";
