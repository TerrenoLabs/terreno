import {describe, it} from "bun:test";
import assert from "node:assert/strict";
import {readdirSync, readFileSync} from "node:fs";
import {join} from "node:path";

import {readMappings} from "../check-circleci-parity/lib";
import {PACKAGE_CI_LCOV_SKIP} from "../check-new-file-coverage";
import {jobCommandBlock} from "../check-package-coverage-ci";
import {E2E_SHARDS as SHARD_DEFINITIONS} from "./e2eAffected/shards";

const repoRoot = join(import.meta.dir, "../..");
const continueConfig = readFileSync(join(repoRoot, ".circleci/continue-config.yml"), "utf8");
const setupConfig = readFileSync(join(repoRoot, ".circleci/config.yml"), "utf8");

const E2E_SHARDS: Record<string, string[]> = {
  "admin-core": [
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
  "admin-table": [
    "admin-table-search-filter",
    "admin-table-bulk-actions",
    "admin-custom-screens",
    "admin-comms-back",
    "harness-approvals",
    "harness-intake",
    "harness-runs",
  ],
  "app-ai": [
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
  "app-shell": ["profile", "realtime", "pdf", "notifications", "socket-flags"],
  "app-todos": ["todos", "todo-windows", "todo-browser"],
  auth: [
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
  syncdb: [
    "syncdb-load-delta",
    "syncdb-offline",
    "syncdb-conflicts",
    "syncdb-storage",
    "syncdb-chaos",
    "syncdb-cross-tab",
  ],
};

const workflowKeys = (source: string): string[] => {
  const start = source.indexOf("\nworkflows:\n");
  assert.ok(start >= 0);
  const body = source.slice(start);
  return [...body.matchAll(/^ {2}([a-z0-9-]+):$/gm)].map((match) => match[1]);
};

const mappingMatches = ({
  mappings,
  parameter,
  path,
}: {
  mappings: ReturnType<typeof readMappings>;
  parameter: string;
  path: string;
}): boolean => {
  return mappings
    .filter((mapping) => mapping.parameter === parameter)
    .some((mapping) => new RegExp(`^(?:${mapping.regex})$`).test(path));
};

describe("CircleCI concurrency", () => {
  it("shares the prepared revision with every Playwright job without another checkout", () => {
    const jobs = continueConfig.slice(continueConfig.indexOf("\njobs:\n"));
    const prepare = jobCommandBlock(jobs, "e2e-prepare");
    assert.ok(prepare);
    assert.match(prepare, /- checkout:\s+method: full/);
    assert.match(prepare, /git archive --output=e2e-source.tar.gz HEAD/);
    assert.match(prepare, /persist_to_workspace:[\s\S]*- e2e-source\.tar\.gz/);

    const restore = jobCommandBlock(continueConfig, "restore_e2e_workspace");
    assert.ok(restore);
    assert.match(
      restore,
      /attach_workspace:[\s\S]*tar -xzf e2e-source\.tar\.gz\s+tar -xzf e2e-dists\.tgz/
    );
    for (const job of ["e2e", "e2e-cross-site", "e2e-gateway", "e2e-load"]) {
      const steps = jobCommandBlock(jobs, job);
      assert.ok(steps);
      assert.doesNotMatch(steps, /- checkout/);
      assert.match(steps, /- restore_e2e_workspace[\s\S]*- install_bun_and_deps/);
    }
  });

  it("does not declare duplicate workflow keys (YAML last-key-wins)", () => {
    const keys = workflowKeys(continueConfig);
    const seen = new Set<string>();
    const duplicates: string[] = [];
    for (const key of keys) {
      if (seen.has(key)) {
        duplicates.push(key);
      }
      seen.add(key);
    }
    assert.deepEqual(duplicates, []);
  });

  it("archives the admin-spa serve plugin with smoke dists", () => {
    const compile = jobCommandBlock(continueConfig, "smoke-compile");
    const smoke = jobCommandBlock(continueConfig, "smoke");
    assert.match(compile, /-not -path '\.\/admin-spa\/dist'/);
    assert.doesNotMatch(compile, /-not -path '\.\/admin-spa\/\*'/);
    assert.match(smoke, /test -f admin-spa\/src\/dist\/index\.js/);
  });

  it("installs bun packages without a CircleCI dependency cache", () => {
    const start = continueConfig.indexOf("  install_bun_and_deps:\n");
    assert.ok(start >= 0);
    const next = continueConfig.indexOf("\n  resolve_preview_pr_number:", start);
    const slice = continueConfig.slice(start, next > start ? next : undefined);
    assert.match(slice, /pkg-manager: bun/);
    assert.match(slice, /with-cache: false/);
    assert.doesNotMatch(continueConfig, /include-branch-in-cache-key/);
    assert.doesNotMatch(continueConfig, /cache-version: v1/);
  });

  it("runs repository policies as a single job", () => {
    const repoPolicies = jobCommandBlock(continueConfig, "repo-policies");
    assert.ok(repoPolicies);
    assert.match(repoPolicies, /bun run check:no-barrel-imports/);
    assert.match(repoPolicies, /bun run analyze:full/);
    assert.doesNotMatch(continueConfig, /\n {6}- no-barrel-imports\n/);
    assert.doesNotMatch(continueConfig, /\n {6}- changelog-fragments\n/);
  });

  it("groups Playwright into shards that cover every PR spec", () => {
    const e2eJob = jobCommandBlock(continueConfig, "e2e");
    assert.ok(e2eJob);
    assert.match(e2eJob, /parameters:\n {6}shard:/);
    assert.match(
      continueConfig,
      new RegExp(
        [
          "shard:",
          " {16}- auth",
          " {16}- app-todos",
          " {16}- app-shell",
          " {16}- app-ai",
          " {16}- admin-core",
          " {16}- admin-table",
          " {16}- syncdb",
          "",
        ].join("\\n")
      )
    );

    const listed = new Set<string>();
    for (const [shard, specs] of Object.entries(E2E_SHARDS)) {
      assert.match(continueConfig, new RegExp(`${shard}\\) specs="[^"]+"`));
      for (const spec of specs) {
        listed.add(spec);
        assert.match(continueConfig, new RegExp(`${shard}\\) specs="[^"]*\\b${spec}\\b`));
      }
    }

    const specFiles = readdirSync(join(repoRoot, "example-frontend/e2e")).filter((name) =>
      name.endsWith(".spec.ts")
    );
    // Shards that do not block a PR (load, cross-site bearer) have no CircleCI PR job.
    const nonBlockingSpecs = new Set(
      SHARD_DEFINITIONS.filter((shard) => !shard.blocksPullRequest).flatMap((shard) => shard.specs)
    );
    const prSpecs = specFiles
      .map((name) => name.replace(/\.spec\.ts$/, ""))
      .filter((name) => !nonBlockingSpecs.has(name));
    assert.deepEqual([...listed].sort(), [...prSpecs].sort());
  });

  it("does not start example-backend CI for ui or syncdb-only changes", () => {
    const mappings = readMappings({repoRoot});
    assert.equal(
      mappingMatches({mappings, parameter: "run-example-backend", path: "ui/src/Box.tsx"}),
      false
    );
    assert.equal(
      mappingMatches({mappings, parameter: "run-example-backend", path: "syncdb/src/index.ts"}),
      false
    );
    assert.equal(
      mappingMatches({
        mappings,
        parameter: "run-example-backend",
        path: "example-backend/src/index.ts",
      }),
      true
    );
  });

  it("does not start new-file-coverage for Playwright specs or generic ts files", () => {
    const mappings = readMappings({repoRoot});
    assert.equal(
      mappingMatches({
        mappings,
        parameter: "run-new-file-coverage",
        path: "example-frontend/e2e/login.spec.ts",
      }),
      false
    );
    assert.equal(
      mappingMatches({mappings, parameter: "run-new-file-coverage", path: "docs/how-to/foo.ts"}),
      false
    );
    assert.equal(
      mappingMatches({mappings, parameter: "run-new-file-coverage", path: "api/src/api.ts"}),
      true
    );
    assert.equal(
      mappingMatches({mappings, parameter: "run-new-file-coverage", path: "jobs/src/index.ts"}),
      true
    );
    assert.doesNotMatch(setupConfig, /\.\*\\\.ts\$ run-new-file-coverage true/);
  });

  it("skips architectural review before checkout when secrets are missing", () => {
    const block = jobCommandBlock(continueConfig, "architectural-pr-review");
    assert.ok(block);
    const skipAt = block.indexOf("Skip when review secrets are missing");
    const checkoutAt = block.indexOf("- checkout");
    assert.notEqual(skipAt, -1);
    assert.notEqual(checkoutAt, -1);
    assert.ok(skipAt < checkoutAt);
  });

  it("folds demo typecheck and admin scripts into the jobs that already install deps", () => {
    const uiCi = jobCommandBlock(continueConfig, "ui-ci");
    assert.ok(uiCi);
    assert.match(uiCi, /demo_lint_and_typecheck/);
    const backend = jobCommandBlock(continueConfig, "example-backend-ci");
    assert.ok(backend);
    assert.match(backend, /bun run script --list/);
    assert.match(continueConfig, /equal: \[false, << pipeline.parameters.run-example-backend >>\]/);
  });

  it("runs repo-policies on Node 22.14 so Knip can load oxc-parser", () => {
    assert.match(continueConfig, /node22_knip:\n {4}docker:\n {6}- image: cimg\/node:22\.14/);
    assert.match(continueConfig, /repo-policies:\n {4}executor: node22_knip/);
  });

  it("does not duplicate repo-policies on config-only kitchen-sink", () => {
    const start = continueConfig.indexOf("  circleci-config:\n");
    assert.ok(start >= 0);
    const next = continueConfig.indexOf("\n  deploy-demo-production:\n", start);
    const slice = continueConfig.slice(start, next > start ? next : undefined);
    assert.doesNotMatch(slice, /\n {6}- repo-policies\n/);
    assert.match(slice, /shard:\n {16}- auth\n/);
  });

  it("starts coverage and Maestro for example-frontend components", () => {
    const mappings = readMappings({repoRoot});
    const component = "example-frontend/components/SyncTodosScreen.tsx";
    assert.equal(
      mappingMatches({mappings, parameter: "run-new-file-coverage", path: component}),
      true
    );
    assert.equal(mappingMatches({mappings, parameter: "run-maestro", path: component}), true);
    assert.equal(mappingMatches({mappings, parameter: "run-e2e", path: component}), true);
  });

  it("reuses package-CI LCOV and splits coverage script tests", () => {
    const coverage = jobCommandBlock(continueConfig, "new-file-coverage");
    assert.ok(coverage);
    assert.doesNotMatch(coverage, /bun run --filter '@terreno\/api' compile/);
    assert.match(coverage, /--skip-packages=/);
    const scripts = jobCommandBlock(continueConfig, "coverage-scripts");
    assert.ok(scripts);
    assert.match(scripts, /scripts\/check-new-file-coverage.test.ts/);
    const apiCi = jobCommandBlock(continueConfig, "api-ci");
    assert.ok(apiCi);
    assert.match(apiCi, /check_new_file_lcov/);
    for (const {packageName, pipelineParameter} of PACKAGE_CI_LCOV_SKIP) {
      assert.match(
        coverage,
        new RegExp(`add_skip "<< pipeline.parameters.${pipelineParameter} >>" ${packageName}`)
      );
    }
  });
});

describe("CircleCI config parameter syntax", () => {
  it("has no unescaped << outside pipeline/parameters references", () => {
    // CircleCI 2.1 treats every `<<` as a parameter tag; a shell here-string fails compile
    // for every continuation pipeline, not just the job that uses it.
    for (const [name, config] of [
      ["config.yml", setupConfig],
      ["continue-config.yml", continueConfig],
    ]) {
      const stray = config
        .split("\n")
        .map((line, index) => ({line, number: index + 1}))
        .filter(({line}) =>
          /(^|[^\\])<</.test(line.replace(/<< *(pipeline|parameters)\.[^>]*>>/g, ""))
        );
      assert.deepEqual(stray, [], `${name} has unescaped <<`);
    }
  });
});

/** Names under the top-level `parameters:` block of a CircleCI config. */
const topLevelParameterNames = (config: string): string[] => {
  const block = config.split(/^parameters:\s*$/m)[1]?.split(/^\S/m)[0] ?? "";
  return [...block.matchAll(/^ {2}([a-z0-9-]+):\s*$/gm)].map((match) => match[1] ?? "");
};

describe("setup → continuation parameters", (): void => {
  it("declares every setup pipeline parameter in the continued config", (): void => {
    // CircleCI forwards trigger parameters into the continuation; an undeclared
    // one errors the pipeline with "Unexpected argument(s)".
    const setupParameters = topLevelParameterNames(setupConfig);
    const continueParameters = new Set(topLevelParameterNames(continueConfig));
    assert.ok(setupParameters.includes("run-preview-cleanup"));
    assert.deepEqual(
      setupParameters.filter((name) => !continueParameters.has(name)),
      []
    );
  });
});
