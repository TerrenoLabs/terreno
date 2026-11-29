import type {Route} from "@playwright/test";
import {expect, test} from "./fixtures/test";

/**
 * Web error tracking: the DSN comes from the runtime config Pier serves at `/pier-config.js`
 * (`window.__PIER_CONFIG__`), so one build reports to whichever server the environment names.
 * The test stands in for that config and for the receiver. Every request to the DSN's host is
 * answered here, so no real error-tracking server is involved.
 */

const STUB_DSN = "http://e2epublickey@sentry-stub.invalid/42";
const ENVELOPE_ROUTE = "**/sentry-stub.invalid/api/42/envelope/**";
const THROWN_MESSAGE = "terreno-e2e-error-tracking";

test.describe("error tracking", () => {
  test("a thrown error reaches the receiver named by the runtime config, credentials filtered", async ({
    consoleGuard,
    page,
  }) => {
    consoleGuard.allow(THROWN_MESSAGE);
    const envelopes: string[] = [];
    await page.route(ENVELOPE_ROUTE, async (route: Route) => {
      if (route.request().method() === "POST") {
        envelopes.push(route.request().postData() ?? "");
      }
      await route.fulfill({
        body: JSON.stringify({id: "stub"}),
        contentType: "application/json",
        headers: {"access-control-allow-origin": "*"},
        status: 200,
      });
    });
    await page.addInitScript((dsn: string) => {
      (window as unknown as {__PIER_CONFIG__: unknown}).__PIER_CONFIG__ = {
        env: "e2e",
        public: {EXPO_PUBLIC_SENTRY_DSN: dsn},
      };
    }, STUB_DSN);

    await page.goto("/login");
    await page.getByTestId("login-screen").waitFor({state: "visible"});

    await page.evaluate((message: string) => {
      setTimeout(() => {
        throw new Error(`${message} /reset?resetToken=leaky-token-value`);
      }, 0);
    }, THROWN_MESSAGE);

    await expect
      .poll(() => envelopes.some((body) => body.includes(THROWN_MESSAGE)), {timeout: 15_000})
      .toBe(true);

    const sent = envelopes.filter((body) => body.includes(THROWN_MESSAGE)).join("\n");
    expect(sent).toContain('"environment":"e2e"');
    expect(sent).not.toContain("leaky-token-value");
    expect(sent).toContain("resetToken=[Filtered]");
  });
});
