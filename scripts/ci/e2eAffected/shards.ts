/**
 * Playwright shard definitions for the e2e affected gate.
 *
 * `specs` must mirror the shard grouping in `.circleci/continue-config.yml`
 * (`run_example_frontend_e2e`). `routes` lists the Expo Router screens a shard
 * drives on top of `SHARED_ROOTS`; `shards.test.ts` fails when a spec navigates
 * to a route that its shard does not declare.
 */
export interface ShardDefinition {
  /** False for shards that never gate a pull request (nightly load lab, local-only runs). */
  blocksPullRequest: boolean;
  name: string;
  /** Screens the shard exercises, relative to the repository root. */
  routes: string[];
  /** Spec base names under `example-frontend/e2e`. */
  specs: string[];
}

const APP = "example-frontend/app";

/**
 * Entry points every shard depends on: the root layout, the post-login landing
 * screen, app-wide state, the backend, and shared Playwright helpers.
 */
const SHARED_ROOTS = [
  `${APP}/_layout.tsx`,
  `${APP}/+html.tsx`,
  `${APP}/+not-found.tsx`,
  `${APP}/(tabs)/_layout.tsx`,
  `${APP}/(tabs)/index.tsx`,
  "example-frontend/components/**",
  "example-frontend/constants/**",
  "example-frontend/hooks/**",
  "example-frontend/lib/**",
  "example-frontend/store/**",
  "example-frontend/types/**",
  "example-frontend/utils/**",
  "example-frontend/e2e/auth.setup.ts",
  "example-frontend/e2e/fixtures/**",
  "example-frontend/e2e/helpers/**",
  "example-backend/src/**",
];

export const E2E_SHARDS: ShardDefinition[] = [
  {
    blocksPullRequest: true,
    name: "auth",
    routes: [
      `${APP}/login.tsx`,
      `${APP}/signup.tsx`,
      `${APP}/forgotPassword.tsx`,
      `${APP}/resetPassword.tsx`,
      `${APP}/verifyEmail.tsx`,
      `${APP}/(tabs)/documents.tsx`,
      // login-form checks the password forms on the profile and security screens too.
      `${APP}/(tabs)/profile.tsx`,
      `${APP}/settings/security.tsx`,
      `${APP}/consent-sign/**`,
      `${APP}/admin/consent-responses/**`,
    ],
    specs: [
      "login",
      "login-form",
      "signup",
      "consents",
      "provisionalConsent",
      "forgot-password",
      "reset-password",
      "verify-email",
      "two-factor",
      "error-tracking",
    ],
  },
  {
    blocksPullRequest: true,
    name: "app-todos",
    routes: [`${APP}/todo-windows/**`, `${APP}/todo-browser/**`],
    specs: ["todos", "todo-windows", "todo-browser"],
  },
  {
    blocksPullRequest: true,
    name: "app-shell",
    routes: [
      `${APP}/(tabs)/profile.tsx`,
      `${APP}/(tabs)/documents.tsx`,
      `${APP}/notifications.tsx`,
      `${APP}/settings/**`,
    ],
    specs: ["profile", "realtime", "pdf", "notifications", "socket-flags"],
  },
  {
    blocksPullRequest: true,
    name: "app-ai",
    routes: [
      `${APP}/(tabs)/ai.tsx`,
      `${APP}/(tabs)/studio.tsx`,
      `${APP}/settings/mcp/**`,
      `${APP}/settings/skills.tsx`,
      `${APP}/oauth/**`,
    ],
    specs: [
      "ai-chat",
      "ai-feedback",
      "mcp-tokens",
      "mcpOAuthConsent",
      "ai-image-generation",
      "gpt-skills",
      "ai-artifacts",
      "ai-artifacts-share",
      "ai-artifacts-template",
      "ai-artifacts-characters",
      "ai-artifacts-workspace",
      "ai-artifacts-refresh",
    ],
  },
  {
    blocksPullRequest: true,
    name: "admin-core",
    routes: [`${APP}/admin/**`, `${APP}/(tabs)/profile.tsx`, `${APP}/settings/skills.tsx`],
    specs: [
      "admin",
      "admin-home",
      "admin-form",
      "admin-todo-crud",
      "admin-title-update-depth",
      "org-admin-security",
      "admin-user-security",
      "admin-ai-configuration",
      "admin-ai-sessions",
    ],
  },
  {
    blocksPullRequest: true,
    name: "admin-table",
    routes: [`${APP}/admin/**`],
    specs: [
      "admin-table-search-filter",
      "admin-table-bulk-actions",
      "admin-custom-screens",
      "admin-comms-back",
      "harness-approvals",
      "harness-intake",
      "harness-runs",
    ],
  },
  {
    blocksPullRequest: true,
    name: "syncdb",
    routes: [`${APP}/syncdb-debug.tsx`, `${APP}/(tabs)/profile.tsx`, `${APP}/login.tsx`],
    specs: [
      "syncdb-load-delta",
      "syncdb-offline",
      "syncdb-conflicts",
      "syncdb-storage",
      "syncdb-chaos",
      "syncdb-cross-tab",
    ],
  },
  {
    // Needs its own web build (cross-site API URL, bearer flag), backend (OAuth handoff, mock
    // OIDC provider) and mock provider server, so CircleCI's shared cookie-mode export cannot
    // run it. CircleCI's non-required `e2e-cross-site` job runs it (and the explicit-linking
    // pass); locally: `cd example-frontend && E2E_CROSS_SITE_BEARER=true bunx playwright test`.
    blocksPullRequest: false,
    name: "cross-site-bearer",
    routes: [
      `${APP}/login.tsx`,
      `${APP}/signup.tsx`,
      `${APP}/(tabs)/profile.tsx`,
      `${APP}/(tabs)/ai.tsx`,
      `${APP}/settings/security.tsx`,
      `${APP}/oauth/consent.tsx`,
    ],
    specs: [
      "crossSiteBearer",
      "crossSiteOAuth",
      "authMethods",
      "crossSiteChallenges",
      "crossSiteLogin",
      "account-linking",
      "account-security",
      "crossSiteMcpOAuthConsent",
    ],
  },
  {
    // Runs only with GATEWAY_FIXTURE=1 (a loopback fake upstream and the example backend in
    // gateway mode). CircleCI's non-required `e2e-gateway` job runs it with mcpOAuthConsent;
    // locally: `cd example-frontend && GATEWAY_FIXTURE=1 MCP_OAUTH_ENABLED=true bunx playwright test`.
    blocksPullRequest: false,
    name: "gateway",
    routes: [`${APP}/oauth/consent.tsx`, `${APP}/admin/**`],
    specs: ["gateway"],
  },
  {
    // The package smoke: CircleCI's `smoke` job runs it through `bun run --cwd example-frontend
    // smoke`, which builds its own web export and backend, so no e2e shard job runs it.
    blocksPullRequest: false,
    name: "smoke",
    routes: [`${APP}/login.tsx`],
    specs: ["smoke"],
  },
  {
    blocksPullRequest: false,
    name: "load",
    routes: [`${APP}/syncdb-debug.tsx`],
    specs: ["syncdb-loadlab"],
  },
];

export const pullRequestShards = (): ShardDefinition[] =>
  E2E_SHARDS.filter((shard) => shard.blocksPullRequest);

export const specPathsForShard = ({shard}: {shard: ShardDefinition}): string[] =>
  shard.specs.map((spec) => `example-frontend/e2e/${spec}.spec.ts`);

/** Root patterns (files, or directory globs ending in `/**`) for one shard. */
export const rootPatternsForShard = ({shard}: {shard: ShardDefinition}): string[] => [
  ...SHARED_ROOTS,
  ...shard.routes,
  ...specPathsForShard({shard}),
];
