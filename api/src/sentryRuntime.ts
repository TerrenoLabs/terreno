import * as SentryCore from "@sentry/core";
import {lazyRequire} from "./lazyRequire";

/** The slice of the Sentry API the framework calls: `@sentry/core` and `@sentry/bun` both fit. */
export type SentryRuntime = Pick<
  typeof SentryCore,
  "captureException" | "getCurrentScope" | "withScope"
> & {
  logger?: typeof SentryCore.logger;
};

let cached: SentryRuntime | undefined;

/**
 * Sentry for error capture. Bun and Node apps get `@sentry/bun` (the SDK they initialize, loaded
 * on first use); a fetch-only runtime where it cannot load falls back to `@sentry/core`, which
 * records to whichever client the app initialized.
 */
export const getSentry = (): SentryRuntime => {
  if (cached) {
    return cached;
  }
  cached =
    lazyRequire<{sentryBun: SentryRuntime}>("./sentryBunAdapter", () => __dirname)?.sentryBun ??
    SentryCore;
  return cached;
};
