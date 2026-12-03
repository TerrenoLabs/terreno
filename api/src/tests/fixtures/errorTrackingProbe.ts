/**
 * Child-process probe for `errorTracking.test.ts`. It runs with the real `@sentry/bun` (the
 * package test preload replaces that module in-process), reads its inputs from env, and prints one
 * JSON line to stdout.
 *
 * PROBE_MODE=options  prints what the SDK client was initialized with.
 * PROBE_MODE=capture  sends one event carrying sensitive request data, then flushes.
 * PROBE_MODE=log      writes one `logger.info` line, then flushes.
 */
import * as Sentry from "@sentry/bun";
import {initErrorTracking} from "../../errorTracking";
import {logger} from "../../logger";

const run = async (): Promise<void> => {
  const initialized = initErrorTracking(JSON.parse(process.env.PROBE_OPTIONS ?? "{}"));
  const mode = process.env.PROBE_MODE ?? "options";

  if (mode === "capture") {
    Sentry.captureEvent({
      extra: {note: "kept", sessionToken: "extra-token-value"},
      message: "probe event",
      request: {
        cookies: {session: "cookie-session-value"},
        data: {
          name: "kept",
          nested: {clientSecret: "body-secret-value"},
          password: "body-pw-value",
        },
        headers: {
          Authorization: "Bearer header-auth-value",
          Cookie: "session=header-cookie-value",
          "Set-Cookie": "session=header-set-cookie-value",
          "User-Agent": "probe-agent",
          "X-Api-Token": "header-token-value",
        },
        method: "POST",
        query_string: "page=2&resetToken=query-token-value",
        url: "http://localhost/reset?password=url-pw-value&ok=1",
      },
    });
  }
  if (mode === "log") {
    logger.info("probe log line");
    // Assembled at runtime: the SDK attaches source lines to events, so a literal would leak by itself.
    Sentry.logger.info("probe sdk log", {apiToken: ["log", "attr", "token", "value"].join("-")});
    // An event proves the receiver is reachable, so "no log items" cannot pass on silence.
    Sentry.captureMessage("probe log mode");
  }
  await Sentry.flush(5000);

  const client = Sentry.getClient();
  const options = client?.getOptions();
  const dataCollection = client?.getDataCollectionOptions();
  process.stdout.write(
    `${JSON.stringify({
      collectsCookies: dataCollection?.cookies,
      collectsUserInfo: dataCollection?.userInfo,
      environment: options?.environment,
      initialized,
      isInitialized: Sentry.isInitialized(),
      release: options?.release,
      tracesSampleRate: options?.tracesSampleRate,
    })}\n`
  );
};

run().catch((error) => {
  process.stderr.write(`probe failed: ${String(error)}\n`);
  process.exit(1);
});
