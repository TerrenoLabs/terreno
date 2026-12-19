/**
 * Environment the example backend runs with under Playwright. Shared by `playwright.config.ts`
 * and by specs that start a backend process of their own (the signing restart case), so every
 * backend in a run is configured the same way.
 */
export const backendBaseEnv = (): Record<string, string> => ({
  AUTH_PROVIDER: "better-auth",
  BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET ?? "terreno-example-e2e-better-auth-secret-32",
  BETTER_AUTH_URL: "http://localhost:4000",
  // harness-intake asserts the deterministic demo summarizer, never a real provider.
  CLINIC_DEMO_MODEL: "true",
  MONGO_URI: process.env.MONGO_URI ?? "mongodb://127.0.0.1/terreno-e2e",
  PORT: "4000",
  REFRESH_TOKEN_SECRET: process.env.REFRESH_TOKEN_SECRET ?? "e2e-refresh-secret-dev",
  SESSION_SECRET: process.env.SESSION_SECRET ?? "e2e-session-secret-dev",
  TOKEN_ISSUER: process.env.TOKEN_ISSUER ?? "terreno-e2e",
  TOKEN_SECRET: process.env.TOKEN_SECRET ?? "e2e-token-secret-dev",
  // The signing specs read mail and switch drain mode through test-only routes, which the
  // backend mounts only when asked.
  ...(process.env.SIGNING_ENABLED === "true" ? {SIGNING_TEST_ROUTES: "true"} : {}),
});
