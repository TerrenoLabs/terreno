/**
 * Isolated test for the native error-tracking SDK binding. It replaces `@sentry/react-native`,
 * whose Flow source Bun cannot parse and which would leak into the other suites.
 */
import {describe, expect, it, mock} from "bun:test";

const fakeSentry = {init: () => {}, isInitialized: () => false};

mock.module("@sentry/react-native", () => fakeSentry);

describe("errorTrackingSdk on native", () => {
  it("exposes the React Native SDK and reports the native platform", async () => {
    const {errorTrackingPlatform, errorTrackingSdk} = await import(
      "../app/errorTrackingSdk.native"
    );
    expect(errorTrackingPlatform).toBe("native");
    expect(errorTrackingSdk?.init).toBe(fakeSentry.init);
  });
});
