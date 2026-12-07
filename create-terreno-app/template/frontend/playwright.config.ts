import {defineConfig, devices} from "@playwright/test";

// The stack is already running: `terreno dev` starts the backend and the web app, and seeds
// test@example.com. Point the spec at it with E2E_BASE_URL when the web app is elsewhere.
export default defineConfig({
  fullyParallel: false,
  reporter: "list",
  retries: 0,
  testDir: "./e2e",
  timeout: 60_000,
  use: {
    ...devices["Desktop Chrome"],
    baseURL: process.env.E2E_BASE_URL ?? "http://localhost:8082",
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
  },
  workers: 1,
});
