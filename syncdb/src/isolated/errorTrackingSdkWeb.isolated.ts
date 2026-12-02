/**
 * Isolated test for the web error-tracking SDK binding. It replaces `@sentry/react`, which would
 * otherwise leak into the other suites sharing the process.
 */
import {describe, expect, it, mock} from "bun:test";

const fakeSentry = {init: () => {}, isInitialized: () => false};

mock.module("@sentry/react", () => fakeSentry);

describe("errorTrackingSdk on web", () => {
  it("exposes the browser SDK and reports the web platform", async () => {
    const {errorTrackingPlatform, errorTrackingSdk} = await import("../app/errorTrackingSdk.web");
    expect(errorTrackingPlatform).toBe("web");
    expect(errorTrackingSdk?.init).toBe(fakeSentry.init);
  });
});
