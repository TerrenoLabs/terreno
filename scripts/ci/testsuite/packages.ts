/**
 * Per-package `bun test` flags and environment for Smarter Testing runs, so the suites in
 * `<package>/.circleci/test-suites.yml` do not restate them. Each entry mirrors the package's
 * `test:ci` script; `packages.test.ts` fails when the two drift apart.
 *
 * Docs: docs/how-to/smarter-testing.md
 */

export interface SuitePackage {
  bunArgs: readonly string[];
  env: Readonly<Record<string, string>>;
}

export const SUITE_PACKAGES: Readonly<Record<string, SuitePackage>> = {
  "admin-backend": {bunArgs: ["--timeout=120000"], env: {}},
  "admin-frontend": {bunArgs: ["--max-concurrency=1"], env: {}},
  ai: {bunArgs: ["--preload", "./src/tests/bunSetup.ts"], env: {}},
  api: {bunArgs: ["--timeout=30000"], env: {}},
  blocks: {bunArgs: [], env: {}},
  comms: {bunArgs: [], env: {}},
  jobs: {bunArgs: [], env: {}},
  "mcp-server": {bunArgs: ["--max-concurrency=1"], env: {}},
  syncdb: {bunArgs: [], env: {}},
  ui: {bunArgs: [], env: {TZ: "America/New_York"}},
};
