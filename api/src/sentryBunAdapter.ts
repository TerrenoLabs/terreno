import * as Sentry from "@sentry/bun";

/**
 * `@sentry/bun` behind a module `sentryRuntime.ts` loads on demand, so the fetch core's static
 * import graph never reaches the Bun SDK.
 */
export const sentryBun = Sentry;
