import type {PlaywrightTestConfig} from "@playwright/test";
import baseConfig from "./playwright.config";

const webServers = Array.isArray(baseConfig.webServer)
  ? baseConfig.webServer
  : baseConfig.webServer
    ? [baseConfig.webServer]
    : [];

/**
 * CircleCI overlay: reuse a pre-started Expo web server and allow 60s per test.
 * Keep this out of playwright.config.ts — that path fans out the GHA e2e matrix.
 */
const circleCiPlaywrightConfig: PlaywrightTestConfig = {
  ...baseConfig,
  reporter: [["list"], ["html", {open: "never"}]],
  timeout: 60_000,
  webServer: webServers.map((server) => {
    // Only the prestarted static web server is reused; the fake upstream and the backend keep
    // the isolation the base config asks for, so a stale listener never stands in for them.
    const isWebServer = server.url === "http://localhost:8082";
    return {
      ...server,
      reuseExistingServer: isWebServer ? true : server.reuseExistingServer,
    };
  }),
};

export default circleCiPlaywrightConfig;
