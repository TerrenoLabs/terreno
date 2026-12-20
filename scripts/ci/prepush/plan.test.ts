import {describe, expect, it} from "bun:test";
import {readFileSync} from "node:fs";
import {dirname, join} from "node:path";

import {readMappings} from "../../check-circleci-parity/lib";
import {affectedParameters, planPrepush, unplannedParameters} from "./plan";
import {parseArguments} from "./run";

const REPO_ROOT = join(dirname(new URL(import.meta.url).pathname), "..", "..", "..");
const MAPPINGS = readMappings({repoRoot: REPO_ROOT});
const BASE = "abc123";

const stepNames = (changedFiles: string[]): string[] =>
  planPrepush({baseSha: BASE, changedFiles, mappings: MAPPINGS}).steps.map((step) => step.name);

describe("affectedParameters", () => {
  it("anchors regexes like the path-filtering orb", () => {
    const mappings = [{parameter: "run-api", regex: "api/.*"}];
    expect(affectedParameters({changedFiles: ["api/src/a.ts"], mappings})).toEqual(["run-api"]);
    expect(affectedParameters({changedFiles: ["docs/api/x.md"], mappings})).toEqual([]);
  });
});

describe("planPrepush", () => {
  it("always compiles, then lints and typechecks first", () => {
    expect(stepNames(["README.md"]).slice(0, 2)).toEqual([
      "compile (all packages)",
      "lint + typecheck (all packages)",
    ]);
  });

  it("runs repo policies when a repository skill changes (release-announcement regression)", () => {
    const names = stepNames([".rulesync/skills/release/SKILL.md"]);
    expect(names).toContain("repo-policies: barrels, explicit-any, source rules");
  });

  it("checks the regression suites when a suite file changes", () => {
    const names = stepNames(["docs/regression/auth.md"]);
    expect(names).toContain("repo-policies: regression suites");
    expect(stepNames(["scripts/regression/checkSuites.ts"])).toContain(
      "repo-policies: regression suites"
    );
  });

  it("checks the user guide when a guide page or its checker changes", () => {
    expect(stepNames(["docs/user-guide/todos/create-a-todo.md"])).toContain(
      "repo-policies: user guide"
    );
    expect(stepNames(["scripts/userGuide/checkUserGuide.ts"])).toContain(
      "repo-policies: user guide"
    );
  });

  it("runs the website unit tests when a website file changes", () => {
    expect(stepNames(["website/src/demoEmbedUrl.ts"])).toContain(
      "repo-policies: website unit tests"
    );
  });

  it("runs the docs-code check when a doc, rule, manifest or package source changes", () => {
    const step = "docs-code-check: doc imports name real exports";
    for (const path of [
      "docs/how-to/create-a-model.md",
      ".rulesync/rules/00-root.md",
      "scripts/check-docs-code/lib.ts",
      "api/package.json",
      "ui/src/Button.tsx",
    ]) {
      expect(stepNames([path]), path).toContain(step);
    }
    expect(stepNames(["example-backend/Dockerfile"])).not.toContain(step);
  });

  it("checks the generated package lists when a manifest, doc, or the generator changes", () => {
    const step = "docs-code-check: package lists match workspace manifests";
    for (const path of [
      "package.json",
      "api/package.json",
      "README.md",
      "scripts/package-list/lib.ts",
    ]) {
      expect(stepNames([path]), path).toContain(step);
    }
    expect(stepNames(["example-backend/Dockerfile"])).not.toContain(step);
  });

  it("runs create-terreno-app tests when a page with compiled doc snippets may change", () => {
    const step = "create-terreno-app-ci: test:coverage";
    for (const path of [
      "docs/how-to/create-a-model.md",
      "docs/tutorials/build-a-todo-app.md",
      "docs/reference/syncdb.md",
      "api/README.md",
    ]) {
      expect(stepNames([path]), path).toContain(step);
    }
    expect(stepNames(["docs/explanation/local-first-data.md"])).not.toContain(step);
  });

  it("does not run the full repo-policies job for a docs-only change", () => {
    expect(stepNames(["docs/how-to/create-a-model.md"])).not.toContain(
      "repo-policies: barrels, explicit-any, source rules"
    );
  });

  it("runs example-backend tests when api changes (OpenAPI snapshot regression)", () => {
    const names = stepNames(["api/src/api.ts"]);
    expect(names).toContain("api-ci: test:coverage");
    expect(names).toContain("example-backend-ci: tests");
    expect(names).toContain("docs-deploy: typedoc API reference builds");
  });

  it("runs ui coverage, types, and the LCOV gate for ui source (dashboard regression)", () => {
    const names = stepNames(["ui/src/DashboardGrid.tsx"]);
    expect(names).toContain("ui-ci: types");
    expect(names).toContain("ui-ci: test:coverage");
    expect(names).toContain("ui-ci: new-file LCOV gate");
    expect(names).toContain("new-file-coverage: remaining packages");
  });

  it("skips packages already gated by their own LCOV in the remaining-coverage step", () => {
    const plan = planPrepush({baseSha: BASE, changedFiles: ["ui/src/Box.tsx"], mappings: MAPPINGS});
    const remaining = plan.steps.find(
      (step) => step.name === "new-file-coverage: remaining packages"
    );
    expect(remaining?.command).toContain("--skip-packages=");
    expect(remaining?.command).toContain("ui");
    expect(remaining?.command).toContain(`--base=${BASE}`);
  });

  it("runs the full demo job set for a ui-only change (ui-ci demo parity)", () => {
    const plan = planPrepush({baseSha: BASE, changedFiles: ["ui/src/Box.tsx"], mappings: MAPPINGS});
    const demo = plan.steps.find((step) => step.name.startsWith("ui-demo:"));
    expect(demo?.command).toContain("bun run test:ci");
    expect(demo?.command).toContain("check:demo-coverage");
  });

  it("mirrors demo-web-checks for demo, web check, and snapshot changes", () => {
    for (const file of [
      "demo/story-config/Button.config.tsx",
      "scripts/demo/webStoryChecks.ts",
      "scripts/demo/compareDemoSnapshots.ts",
      "demo/rendered-snapshots/web/Button/variants.png",
    ]) {
      const plan = planPrepush({baseSha: BASE, changedFiles: [file], mappings: MAPPINGS});
      const webChecks = plan.steps.find((step) => step.name.startsWith("demo-web-checks"));
      expect(webChecks?.command).toContain("bun test scripts/demo/");
      expect(webChecks?.command).toContain("bun run export");
      // The whole stable catalog, not one component.
      expect(webChecks?.command).toContain("bun run demo:web-checks");
      expect(webChecks?.command).toContain("bun run demo:snapshots:compare");
      expect(webChecks?.command).not.toContain("--only");
    }
  });

  it("fingerprints untracked file contents for the rulesync drift check", () => {
    const plan = planPrepush({
      baseSha: BASE,
      changedFiles: [".rulesync/rules/00-root.md"],
      mappings: MAPPINGS,
    });
    const rulesync = plan.steps.find((step) => step.name.startsWith("rulesync-check"));
    expect(rulesync?.command).toContain("git diff HEAD");
    expect(rulesync?.command).toContain("--stdin-paths");
  });

  it("passes the prepush base to the test-isolation check", () => {
    const plan = planPrepush({baseSha: BASE, changedFiles: ["api/src/api.ts"], mappings: MAPPINGS});
    expect(plan.steps.map((step) => step.command)).toContain(
      `bun run check:test-isolation --base ${BASE}`
    );
  });

  it("does not run package tests for a docs-only change", () => {
    // An explanation page: how-to, tutorial, and reference pages now run create-terreno-app's doc-snippet compile test.
    const names = stepNames(["docs/explanation/local-first-data.md"]);
    expect(names.some((name) => name.includes("test:coverage"))).toBe(false);
  });

  it("reports CI-only jobs instead of running them", () => {
    const plan = planPrepush({
      baseSha: BASE,
      changedFiles: ["example-frontend/e2e/login.spec.ts"],
      mappings: MAPPINGS,
    });
    expect(plan.ciOnly.map((item) => item.parameter)).toContain("run-e2e");
  });

  it("hints the smoke command for a package change instead of running it", () => {
    const plan = planPrepush({
      baseSha: BASE,
      changedFiles: ["syncdb/src/index.ts"],
      mappings: MAPPINGS,
    });
    const smoke = plan.ciOnly.find((item) => item.parameter === "run-smoke");
    expect(smoke?.hint).toStartWith("bun run smoke");
    expect(plan.steps.some((step) => step.command.includes("bun run smoke"))).toBe(false);
  });

  it("hints the smoke command for a change in every package workspace", () => {
    const {workspaces} = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
      workspaces: string[];
    };
    const unmapped = workspaces
      .filter((dir) => dir !== "website")
      .filter((dir) => {
        const plan = planPrepush({
          baseSha: BASE,
          changedFiles: [`${dir}/src/index.ts`],
          mappings: MAPPINGS,
        });
        return !plan.ciOnly.some((item) => item.parameter === "run-smoke");
      });
    expect(unmapped).toEqual([]);
  });

  it("does not hint the smoke command for a docs-only change", () => {
    const plan = planPrepush({
      baseSha: BASE,
      changedFiles: ["docs/how-to/circleci.md"],
      mappings: MAPPINGS,
    });
    expect(plan.ciOnly.map((item) => item.parameter)).not.toContain("run-smoke");
  });

  it("leaves the admin-spa smoke to the smoke job", () => {
    const plan = planPrepush({
      baseSha: BASE,
      changedFiles: ["admin-spa/app/index.tsx"],
      mappings: MAPPINGS,
    });
    const adminSpa = plan.steps.find((step) => step.name === "admin-spa-ci: typecheck, web build");
    expect(adminSpa?.command).toContain("bun run build:web");
    expect(adminSpa?.command).not.toContain("smoke");
    expect(plan.ciOnly.map((item) => item.parameter)).toContain("run-smoke");
  });

  it("plans every parameter with --all", () => {
    const plan = planPrepush({all: true, baseSha: BASE, changedFiles: [], mappings: MAPPINGS});
    expect(plan.parameters).toContain("run-api");
    expect(plan.parameters).toContain("run-cli");
  });
});

describe("unplannedParameters", () => {
  it("covers every parameter the CircleCI mapping can set", () => {
    expect(unplannedParameters({mappings: MAPPINGS})).toEqual([]);
  });
});

describe("parseArguments", () => {
  it("reads flags", () => {
    expect(parseArguments(["--all", "--dry-run", "--base", "origin/main"])).toEqual({
      all: true,
      base: "origin/main",
      isDryRun: true,
    });
  });
});
