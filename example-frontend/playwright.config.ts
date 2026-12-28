import {execFileSync} from "node:child_process";
import {defineConfig, devices, type Project} from "@playwright/test";
import {MOCK_OIDC_ISSUER} from "./e2e/helpers/mockOidcProvider";

const chromium = {...devices["Desktop Chrome"]};

/**
 * `GATEWAY_FIXTURE=1` (with MCP_OAUTH_ENABLED=true) runs the example backend as the dedicated MCP
 * gateway in front of a loopback fake upstream (e2e/helpers/gatewayFakeUpstream.ts), and selects
 * only the two gateway consent flows. The fake starts and stops with the run and needs no vendor
 * secret. Ordinary runs never set it.
 */
const isGatewayFixtureRun = process.env.GATEWAY_FIXTURE === "1";
/**
 * Asks the OS for a free loopback port. The config loads in the runner and again in every worker,
 * so the choice is stored in the environment, which the workers inherit.
 */
const freeLoopbackPort = (): string =>
  execFileSync(process.execPath, [
    "-e",
    "const s=require('net').createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})",
  ])
    .toString()
    .trim();
if (isGatewayFixtureRun && !process.env.GATEWAY_FIXTURE_PORT) {
  process.env.GATEWAY_FIXTURE_PORT = freeLoopbackPort();
}
const GATEWAY_FIXTURE_PORT = process.env.GATEWAY_FIXTURE_PORT ?? "4317";
const GATEWAY_FIXTURE_BEARER = "fixture-upstream-token";
const GATEWAY_FLOWS = /(gateway|mcpOAuthConsent)\.spec\.ts$/;

/**
 * Cross-site bearer run (the spec files in CROSS_SITE_SPEC_FILES). The web
 * app at localhost:8082 talks to the API at 127.0.0.1:4000, a different site, with
 * `EXPO_PUBLIC_BETTER_AUTH_WEB_BEARER=true`. Those values are baked into the web bundle when
 * Metro starts, so this run gets its own web server and runs only the cross-site specs (other
 * specs named beside them do not run). The backend runs with the OAuth handoff on and the mock
 * OIDC provider (e2e/helpers/mockOidcProvider.ts) registered, and the provider runs as a third
 * web server. Naming a cross-site spec file on the command line turns the run on, as does
 * `E2E_CROSS_SITE_BEARER=true`; the env var also carries the choice to the worker processes,
 * which load this config without the runner's arguments.
 */
const CROSS_SITE_SPEC_FILES = [
  "crossSiteBearer.spec.ts",
  "crossSiteOAuth.spec.ts",
  // Auth-experience specs that need the mock OIDC provider or cookie-less sessions join here.
  "authMethods.spec.ts",
  "crossSiteChallenges.spec.ts",
  "crossSiteLogin.spec.ts",
  "account-linking.spec.ts",
  "account-security.spec.ts",
  "crossSiteMcpOAuthConsent.spec.ts",
];
const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const CROSS_SITE_SPECS = new RegExp(
  `(^|[\\/])(${CROSS_SITE_SPEC_FILES.map(escapeRegExp).join("|")})`
);
if (process.argv.some((arg) => CROSS_SITE_SPECS.test(arg))) {
  process.env.E2E_CROSS_SITE_BEARER = "true";
}
const isCrossSiteBearerRun = process.env.E2E_CROSS_SITE_BEARER === "true";

/**
 * The package smoke (e2e/smoke.spec.ts) drives its own web export and backend through
 * `bun run smoke`, so the main suite never collects it.
 */
const PACKAGE_SMOKE = /e2e\/smoke\.spec\.ts$/;
/**
 * `E2E_ACCOUNT_LINKING=explicit` (or `never`) starts the backend with that
 * `AUTH_ACCOUNT_LINKING` mode, for account-linking.spec.ts's backend-mode cases, which skip
 * themselves unless the backend reports the mode they need. Every other spec assumes the default
 * `verified-email`, so run it alone:
 * `E2E_ACCOUNT_LINKING=explicit bunx playwright test e2e/account-linking.spec.ts`.
 */
const accountLinkingMode = process.env.E2E_ACCOUNT_LINKING;
/**
 * Local runs test a static web export that `e2e/serveLocalWeb.ts` builds and serves on 8082, as
 * CI's e2e jobs do. The Metro dev server server-renders every page and keeps memory for each
 * distinct URL, so a full suite grew it past 8 GB and ran sandboxes out of memory.
 * `E2E_WEB_SERVER=metro` starts (or reuses) `bun run web` instead, for hot reload while debugging
 * one spec.
 */
const isMetroWebServer = process.env.E2E_WEB_SERVER === "metro";
const localWebCommand = isMetroWebServer ? "bun run web" : "bun e2e/serveLocalWeb.ts";
const CROSS_SITE_API_URL = "http://127.0.0.1:4000";

/**
 * In CI every spec file runs in its own job against a dedicated backend and database
 * (see .github/workflows/e2e-ci.yml), so a flat setup → chromium topology is enough
 * and cross-file interference is impossible.
 *
 * Locally all files share one backend, so files run in parallel (one worker per
 * file) and the suites that mutate shared backend state are phased via project
 * dependencies:
 *
 *   setup → app (everything else, parallel)
 *         → consents      (active consent forms gate every user's login)
 *         → provisional-consent (same reason; it must not overlap consents)
 *         → syncdb-*      (one project per file, chained — see below)
 *
 * The syncdb chain is no longer about the client lifecycle: Phase E1 (the generation
 * counter and promise-chain mutex in client.ts) made concurrent syncdb clients safe,
 * and network simulation is per-page (page.route/page.routeWebSocket), so the suites
 * cannot sever each other's connections. What remains is contention for the shared
 * local infrastructure every file talks to: one example-backend process, one mongod,
 * and one web server. syncdb-loadlab generates 2000 todos and runs 10 churn
 * rounds against that stack, so running it beside another syncdb file pushes that
 * file's convergence assertions past their CONVERGE_TIMEOUT budget. Relaxing the
 * chain therefore needs a load-budget change (or a per-file backend, as CI already
 * has) rather than another client fix.
 *
 * Per-suite users (fixtures/testUsers.ts) keep the parallel files from clearing each
 * other's todos. To run a single consents/syncdb file without its dependency phases,
 * pass --no-deps (each file's beforeAll ensures the flag state it needs).
 */

const syncdbFiles = [
  "syncdb-load-delta",
  "syncdb-offline",
  "syncdb-conflicts",
  "syncdb-storage",
  "syncdb-chaos",
  "syncdb-cross-tab",
  "syncdb-loadlab",
];

const localProjects: Project[] = [
  {name: "setup", testMatch: /auth\.setup\.ts/},
  {
    dependencies: ["setup"],
    name: "app",
    testIgnore: [
      /consents\.spec\.ts/,
      /provisionalConsent\.spec\.ts/,
      /consentChanges\.spec\.ts/,
      /adminConsentPublishNotify\.spec\.ts/,
      /syncdb-.*\.spec\.ts/,
      CROSS_SITE_SPECS,
      PACKAGE_SMOKE,
    ],
    use: chromium,
  },
  {
    dependencies: ["app"],
    name: "consents",
    testMatch: /consents\.spec\.ts/,
    use: chromium,
  },
  {
    dependencies: ["consents"],
    name: "provisional-consent",
    testMatch: /provisionalConsent\.spec\.ts/,
    use: chromium,
  },
  // Each of these creates a globally required active consent form, so they run one at a time.
  {
    dependencies: ["provisional-consent"],
    name: "consent-changes",
    testMatch: /consentChanges\.spec\.ts/,
    use: chromium,
  },
  {
    dependencies: ["consent-changes"],
    name: "admin-consent-publish-notify",
    testMatch: /adminConsentPublishNotify\.spec\.ts/,
    use: chromium,
  },
  ...syncdbFiles.map((file, index) => ({
    dependencies: [index === 0 ? "admin-consent-publish-notify" : syncdbFiles[index - 1]],
    name: file,
    testMatch: new RegExp(`${file}\\.spec\\.ts`),
    use: chromium,
  })),
];

const ciProjects: Project[] = [
  {name: "setup", testMatch: /auth\.setup\.ts/},
  {
    dependencies: ["setup"],
    name: "chromium",
    testIgnore: [CROSS_SITE_SPECS, PACKAGE_SMOKE],
    use: chromium,
  },
];

const crossSiteBearerProjects: Project[] = [
  {name: "setup", testMatch: /auth\.setup\.ts/},
  {
    dependencies: ["setup"],
    name: "cross-site-bearer",
    testMatch: CROSS_SITE_SPECS,
    use: chromium,
  },
];

// Only the two gateway specs run, in one project, and none of them may skip.
const gatewayProjects: Project[] = [
  {name: "setup", testMatch: /auth\.setup\.ts/},
  {
    dependencies: ["setup"],
    // The todo-scope tests in mcpOAuthConsent.spec.ts need the default registry, not the gateway.
    grep: /gateway (?:consent with two approvals|enforces separate app and owner policies)/i,
    name: "gateway",
    testMatch: GATEWAY_FLOWS,
    use: chromium,
  },
];

const selectProjects = (): Project[] => {
  if (isGatewayFixtureRun) {
    return gatewayProjects;
  }
  if (isCrossSiteBearerRun) {
    return crossSiteBearerProjects;
  }
  return process.env.CI ? ciProjects : localProjects;
};

export default defineConfig({
  forbidOnly: !!process.env.CI,
  fullyParallel: false,
  projects: selectProjects(),
  reporter: process.env.CI ? [["github"], ["html", {open: "never"}]] : "html",
  retries: process.env.CI ? 2 : 0,
  testDir: "./e2e",
  // Locally 6 files share one backend and web server, so page loads can take far longer
  // than they do on an idle machine — give tests headroom over the 30s default.
  timeout: process.env.CI ? 30_000 : 60_000,
  use: {
    baseURL: "http://localhost:8082",
    navigationTimeout: 60000,
    screenshot: "only-on-failure",
    trace: "on-first-retry",
    video: "on-first-retry",
    // Desktop Chrome's default 720px height parks the first todo row under the
    // tab bar; Playwright then reports the AI/PDF tabs intercepting checkbox clicks.
    viewport: {height: 900, width: 1280},
  },
  webServer: [
    // First: Better Auth reads the provider's discovery document when the backend starts, and
    // Playwright starts these servers in order.
    ...(isGatewayFixtureRun
      ? [
          {
            command: "bun e2e/helpers/gatewayFakeUpstream.ts",
            env: {GATEWAY_FIXTURE_PORT},
            reuseExistingServer: false,
            url: `http://127.0.0.1:${GATEWAY_FIXTURE_PORT}/health`,
          },
        ]
      : []),
    ...(isCrossSiteBearerRun
      ? [
          {
            command: "bun e2e/helpers/mockOidcProvider.ts",
            env: {MOCK_OIDC_SERVE: "true"},
            reuseExistingServer: false,
            url: `${MOCK_OIDC_ISSUER}/.well-known/openid-configuration`,
          },
        ]
      : []),
    {
      // In CI the backend is started explicitly by the workflow before playwright runs.
      // reuseExistingServer: true lets playwright use it instead of starting a second instance.
      command: "bun run --cwd ../example-backend src/index.ts",
      env: {
        AUTH_PROVIDER: "better-auth",
        AUTH_SIGN_UP: "open",
        BETTER_AUTH_SECRET:
          process.env.BETTER_AUTH_SECRET ?? "terreno-example-e2e-better-auth-secret-32",
        BETTER_AUTH_URL: "http://localhost:4000",
        // harness-intake asserts the deterministic demo summarizer, never a real provider.
        CLINIC_DEMO_MODEL: "true",
        MONGO_URI: process.env.MONGO_URI ?? "mongodb://127.0.0.1/terreno-e2e",
        PORT: "4000",
        REFRESH_TOKEN_SECRET: process.env.REFRESH_TOKEN_SECRET ?? "e2e-refresh-secret-dev",
        SESSION_SECRET: process.env.SESSION_SECRET ?? "e2e-session-secret-dev",
        TERRENO_SECURE_DEFAULTS: "enforce",
        TOKEN_ISSUER: process.env.TOKEN_ISSUER ?? "terreno-e2e",
        TOKEN_SECRET: process.env.TOKEN_SECRET ?? "e2e-token-secret-dev",
        ...(accountLinkingMode ? {AUTH_ACCOUNT_LINKING: accountLinkingMode} : {}),
        ...(isGatewayFixtureRun
          ? {
              MCP_GATEWAY_BEARER: GATEWAY_FIXTURE_BEARER,
              MCP_GATEWAY_UPSTREAM: `http://127.0.0.1:${GATEWAY_FIXTURE_PORT}/mcp`,
            }
          : {}),
        // The API's own URL is 127.0.0.1 in the cross-site run, so the OAuth callback (and the
        // state cookie it reads) stays on the site the app starts the sign-in on.
        ...(isCrossSiteBearerRun
          ? {
              BETTER_AUTH_OAUTH_HANDOFF: "true",
              BETTER_AUTH_URL: CROSS_SITE_API_URL,
              // crossSiteMcpOAuthConsent.spec.ts: social sign-in from the consent screen.
              MCP_OAUTH_CONSENT_URL: "http://localhost:8082/oauth/consent",
              MCP_OAUTH_ENABLED: "true",
              MOCK_OIDC_ISSUER,
              PUBLIC_API_URL: CROSS_SITE_API_URL,
            }
          : {
              // mcpOAuthConsent.spec.ts: MCP OAuth with consent on this app's /oauth/consent route.
              MCP_OAUTH_CONSENT_URL: "http://localhost:8082/oauth/consent",
              MCP_OAUTH_ENABLED: "true",
              PUBLIC_API_URL: "http://localhost:4000",
            }),
      },
      // The cross-site run needs the backend's OAuth settings above, so it never reuses one.
      reuseExistingServer: !isCrossSiteBearerRun && !isGatewayFixtureRun,
      // The backend opens the port before initialization and returns 503 until it is ready.
      url: "http://localhost:4000/health",
    },
    {
      command: process.env.CI ? "bun expo start --web --port 8082" : localWebCommand,
      env: isCrossSiteBearerRun
        ? {
            EXPO_PUBLIC_API_URL: CROSS_SITE_API_URL,
            EXPO_PUBLIC_BETTER_AUTH_WEB_BEARER: "true",
          }
        : {},
      // Only the Metro opt-in reuses a server already on 8082. An export is built fresh every run
      // so the suite never tests stale app code, and a server already on 8082 was built for the
      // same-site cookie run, so the cross-site run never reuses one.
      reuseExistingServer: !process.env.CI && !isCrossSiteBearerRun && isMetroWebServer,
      // Expo's own output (busy port, bundling errors) is the only clue when startup times out.
      stdout: "pipe",
      // A cold export or Metro start (fresh worktree, empty transform cache, or other Metro
      // servers on the machine) can take longer than two minutes.
      timeout: 300 * 1000,
      url: "http://localhost:8082",
    },
  ],
  // CI shards run a single file each, so one worker suffices; locally files fan out
  // across workers (fullyParallel stays false, preserving in-file test order). Capped
  // at 6 because each worker's Chromium takes about 0.5 GB and the opt-in Metro dev
  // server cannot survive a dozen simultaneous browsers requesting the bundle.
  // The gateway fixture specs share one issuer policy, so they never run in parallel.
  workers: process.env.CI || isGatewayFixtureRun ? 1 : 6,
});
