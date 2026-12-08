import {afterEach, describe, it} from "bun:test";
import {spawnSync} from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {assert} from "chai";

import {jobCommandBlock} from "../check-package-coverage-ci";

const netlifyScript = join(import.meta.dir, "netlify-deploy.sh");
const continueConfig = readFileSync(
  join(import.meta.dir, "../../.circleci/continue-config.yml"),
  "utf8"
);

interface RecordedCall {
  args: string;
  cwd: string;
  tool: string;
  webBearer: string;
}

interface DeployRun {
  calls: RecordedCall[];
  root: string;
  status: number | null;
  stderr: string;
  stdout?: string;
}

const readCalls = (logPath: string): RecordedCall[] => {
  if (!existsSync(logPath)) {
    return [];
  }
  return readFileSync(logPath, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line): RecordedCall => {
      const [tool, cwd, webBearer, ...rest] = line.split("|");
      return {args: rest.join("|"), cwd, tool, webBearer};
    });
};

const tempDirs: string[] = [];

// Each stub appends `tool|cwd|EXPO_PUBLIC_BETTER_AUTH_WEB_BEARER|args` to calls.log.
const stubScript = (logPath: string, body = ""): string => `#!/usr/bin/env bash
set -euo pipefail
printf '%s|%s|%s|%s\\n' "$(basename "$0")" "$PWD" "\${EXPO_PUBLIC_BETTER_AUTH_WEB_BEARER:-}" "$*" >> "${logPath}"
${body}
`;

const writeExecutable = (path: string, content: string): void => {
  writeFileSync(path, content, {mode: 0o755});
};

/**
 * Runs a copy of netlify-deploy.sh inside a scratch repo whose compile, export, jq, asset-fix,
 * GitHub deployment and netlify-cli steps are all stubs, so nothing builds or touches the network.
 */
const runFrontendDeploy = (args: string[]): DeployRun => {
  const root = mkdtempSync(join(tmpdir(), "netlify-deploy-"));
  tempDirs.push(root);
  const logPath = join(root, "calls.log");
  const binDir = join(root, "bin");
  for (const dir of ["bin", "scripts/ci", "example-frontend", "demo/scripts"]) {
    mkdirSync(join(root, dir), {recursive: true});
  }
  copyFileSync(netlifyScript, join(root, "scripts/ci/netlify-deploy.sh"));
  writeFileSync(join(root, "example-frontend/app.json"), '{"expo":{"extra":{}}}\n');

  // `bun run export` in example-frontend leaves the dist directory the script publishes.
  writeExecutable(
    join(binDir, "bun"),
    stubScript(logPath, 'if [ "$*" = "run export" ]; then mkdir -p dist; fi')
  );
  writeExecutable(join(binDir, "bunx"), stubScript(logPath));
  writeExecutable(join(binDir, "node"), stubScript(logPath));
  // The script runs `jq --arg url <url> <filter> <file>`; echo the file back unchanged.
  writeExecutable(join(binDir, "jq"), stubScript(logPath, 'cat "${@: -1}"'));
  writeExecutable(join(root, "demo/scripts/fix-netlify-assets.sh"), stubScript(logPath));
  writeExecutable(
    join(root, "scripts/ci/github-deployment-lib.sh"),
    `with_github_deployment() {
  shift 3
  "$@"
}
`
  );

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NETLIFY_AUTH_TOKEN: "test-token",
    NETLIFY_FRONTEND_EXAMPLE_SITE_ID: "test-site",
    PATH: `${binDir}:${process.env.PATH ?? ""}`,
  };
  // CircleCI's BASH_ENV puts the real ~/.bun/bin back on PATH ahead of the stubs.
  delete env.BASH_ENV;
  delete env.ENV;
  delete env.EXPO_PUBLIC_BETTER_AUTH_WEB_BEARER;
  delete env.NETLIFY_WAIT_FOR_HEALTH_URL;

  const result = spawnSync("bash", [join(root, "scripts/ci/netlify-deploy.sh"), ...args], {
    encoding: "utf8",
    env,
  });
  const log = (() => {
    try {
      return readFileSync(logPath, "utf8");
    } catch {
      return "";
    }
  })();
  const calls = log
    .split("\n")
    .filter(Boolean)
    .map((line): RecordedCall => {
      const [tool, cwd, webBearer, ...rest] = line.split("|");
      return {args: rest.join("|"), cwd, tool, webBearer};
    });
  return {calls, root, status: result.status, stderr: result.stderr};
};

afterEach((): void => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, {force: true, recursive: true});
  }
});

const runDemoDeploy = (
  args: string[],
  extraEnv: NodeJS.ProcessEnv = {},
  bunBody = ""
): DeployRun => {
  const root = mkdtempSync(join(tmpdir(), "netlify-deploy-demo-"));
  tempDirs.push(root);
  const logPath = join(root, "calls.log");
  const binDir = join(root, "bin");
  for (const dir of ["bin", "scripts/ci", "demo/scripts"]) {
    mkdirSync(join(root, dir), {recursive: true});
  }
  copyFileSync(netlifyScript, join(root, "scripts/ci/netlify-deploy.sh"));

  writeExecutable(
    join(binDir, "bun"),
    stubScript(logPath, `if [ "$*" = "run export" ]; then mkdir -p dist; fi\n${bunBody}`)
  );
  writeExecutable(join(binDir, "bunx"), stubScript(logPath));
  writeExecutable(join(binDir, "node"), stubScript(logPath));
  writeExecutable(join(root, "demo/scripts/fix-netlify-assets.sh"), stubScript(logPath));
  writeExecutable(
    join(root, "scripts/ci/github-deployment-lib.sh"),
    `with_github_deployment() {
  shift 3
  "$@"
}
`
  );

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NETLIFY_AUTH_TOKEN: "test-token",
    NETLIFY_DEMO_SITE_ID: "test-demo-site",
    PATH: `${binDir}:${process.env.PATH ?? ""}`,
  };
  delete env.BASH_ENV;
  delete env.ENV;
  delete env.NETLIFY_WAIT_FOR_HEALTH_URL;
  delete env.NETLIFY_DRY_RUN;
  delete env.DEMO_VERSION_ALIASES;
  delete env.DEMO_FREEZE_PLAN_ONLY;
  delete env.NETLIFY_PREBUILT_DIR;
  Object.assign(env, extraEnv);
  for (const [key, value] of Object.entries(extraEnv)) {
    if (value === undefined) {
      delete env[key];
    }
  }

  const result = spawnSync("bash", [join(root, "scripts/ci/netlify-deploy.sh"), ...args], {
    encoding: "utf8",
    env,
  });
  return {
    calls: readCalls(logPath),
    root,
    status: result.status,
    stderr: result.stderr,
    stdout: result.stdout,
  };
};

describe("netlify-deploy.sh demo deep links", (): void => {
  it("rewrites unknown demo paths to index.html", (): void => {
    const run = runDemoDeploy(["demo", "preview", "pr-1617"]);

    assert.equal(run.status, 0, run.stderr);
    assert.equal(
      readFileSync(join(run.root, "demo/dist/_redirects"), "utf8"),
      "/*    /index.html   200\n"
    );
  });
});

describe("netlify-deploy.sh demo version manifest", (): void => {
  const publishCall = (run: DeployRun): RecordedCall | undefined =>
    run.calls.find(
      (call) =>
        call.tool === "bun" && call.args.startsWith("scripts/demo/publishDemoVersions.ts --out")
    );

  it("writes versions.json and serves it with CORS on a production deploy", (): void => {
    const run = runDemoDeploy(["demo", "production"]);

    assert.equal(run.status, 0, run.stderr);
    assert.equal(
      publishCall(run)?.args,
      "scripts/demo/publishDemoVersions.ts --out demo/dist/versions.json --probe --discover-branches"
    );
    const headers = readFileSync(join(run.root, "demo/dist/_headers"), "utf8");
    assert.include(headers, "/versions.json\n");
    assert.include(headers, "  Access-Control-Allow-Origin: *\n");
    assert.isTrue(
      run.calls.some((call) => call.tool === "bunx" && call.args.includes("--prod")),
      "the production deploy reaches the stubbed netlify-cli"
    );
  });

  it("passes explicitly listed aliases through to the manifest builder", (): void => {
    const run = runDemoDeploy(["demo", "production"], {DEMO_VERSION_ALIASES: "v57,v56"});

    assert.equal(run.status, 0, run.stderr);
    assert.match(publishCall(run)?.args ?? "", / --aliases v57,v56$/);
  });

  it("leaves versions.json and _headers out of preview deploys", (): void => {
    const run = runDemoDeploy(["demo", "preview", "pr-1617"]);

    assert.equal(run.status, 0, run.stderr);
    assert.isUndefined(publishCall(run));
    assert.isFalse(existsSync(join(run.root, "demo/dist/_headers")));
  });

  it("builds without credentials and prints the deploy instead of running it in dry-run mode", (): void => {
    const run = runDemoDeploy(["demo", "production"], {
      NETLIFY_AUTH_TOKEN: undefined,
      NETLIFY_DEMO_SITE_ID: undefined,
      NETLIFY_DRY_RUN: "1",
    });

    assert.equal(run.status, 0, run.stderr);
    assert.isDefined(publishCall(run));
    assert.isTrue(existsSync(join(run.root, "demo/dist/_headers")));
    assert.isFalse(
      run.calls.some((call) => call.tool === "bunx" && call.args.includes("netlify-cli")),
      "dry-run never calls netlify-cli"
    );
    assert.include(run.stdout ?? "", "Dry run: netlify-cli@latest deploy --no-build");
    assert.include(run.stdout ?? "", "--prod");
    assert.notInclude(run.stdout ?? "", "test-token");
  });
});

describe("netlify-deploy.sh demo major freeze", (): void => {
  const freezeStub =
    'if [ "${1:-}" = "scripts/demo/publishDemoVersions.ts" ] && [ "${2:-}" = "freeze" ]; then echo v57; fi';
  const callIndex = (run: DeployRun, prefix: string): number =>
    run.calls.findIndex((call) => call.tool === "bun" && call.args.startsWith(prefix));

  it("freezes the previous major before building production and lists its alias", (): void => {
    const run = runDemoDeploy(["demo", "production"], {DEMO_VERSION_ALIASES: "v56"}, freezeStub);

    assert.equal(run.status, 0, run.stderr);
    const freezeAt = callIndex(run, "scripts/demo/publishDemoVersions.ts freeze");
    const exportAt = run.calls.findIndex((call) => call.args === "run export");
    const manifestAt = callIndex(run, "scripts/demo/publishDemoVersions.ts --out");
    assert.notEqual(freezeAt, -1, "production runs the freeze");
    assert.isBelow(freezeAt, exportAt, "the freeze runs before the production build");
    assert.match(run.calls[manifestAt]?.args ?? "", / --aliases v56,v57$/);
  });

  it("passes --plan-only to the freeze when DEMO_FREEZE_PLAN_ONLY is set", (): void => {
    const run = runDemoDeploy(["demo", "production"], {DEMO_FREEZE_PLAN_ONLY: "1"}, freezeStub);

    assert.equal(run.status, 0, run.stderr);
    const freeze = run.calls[callIndex(run, "scripts/demo/publishDemoVersions.ts freeze")];
    assert.equal(freeze?.args, "scripts/demo/publishDemoVersions.ts freeze --plan-only");
  });

  it("keeps a plan-only freeze's alias out of versions.json, since nothing was deployed to it", (): void => {
    const run = runDemoDeploy(
      ["demo", "production"],
      {DEMO_FREEZE_PLAN_ONLY: "1", DEMO_VERSION_ALIASES: "v56"},
      freezeStub
    );

    assert.equal(run.status, 0, run.stderr);
    assert.match(
      run.calls[callIndex(run, "scripts/demo/publishDemoVersions.ts --out")]?.args ?? "",
      / --aliases v56$/
    );
    assert.include(run.stderr, "v57");
  });

  it("only plans the freeze in a dry run, so no old commit is checked out or built", (): void => {
    const run = runDemoDeploy(
      ["demo", "production"],
      {NETLIFY_AUTH_TOKEN: undefined, NETLIFY_DEMO_SITE_ID: undefined, NETLIFY_DRY_RUN: "1"},
      freezeStub
    );

    assert.equal(run.status, 0, run.stderr);
    const freeze = run.calls[callIndex(run, "scripts/demo/publishDemoVersions.ts freeze")];
    assert.equal(freeze?.args, "scripts/demo/publishDemoVersions.ts freeze --plan-only");
    assert.notInclude(
      run.calls[callIndex(run, "scripts/demo/publishDemoVersions.ts --out")]?.args ?? "",
      "--aliases"
    );
  });

  it("stops the production deploy when the freeze fails", (): void => {
    const run = runDemoDeploy(
      ["demo", "production"],
      {},
      'if [ "${2:-}" = "freeze" ]; then exit 3; fi'
    );

    assert.notEqual(run.status, 0);
    assert.isFalse(
      run.calls.some((call) => call.tool === "bunx" && call.args.includes("--prod")),
      "production is not replaced while the old major is unfrozen"
    );
  });

  it("never freezes from a preview deploy", (): void => {
    const run = runDemoDeploy(["demo", "preview", "pr-1617"], {}, freezeStub);

    assert.equal(run.status, 0, run.stderr);
    assert.equal(callIndex(run, "scripts/demo/publishDemoVersions.ts freeze"), -1);
  });

  it("publishes a prebuilt directory to an alias without building", (): void => {
    const prebuilt = mkdtempSync(join(tmpdir(), "demo-prebuilt-"));
    tempDirs.push(prebuilt);
    const run = runDemoDeploy(["demo", "preview", "v56"], {
      NETLIFY_DRY_RUN: "1",
      NETLIFY_PREBUILT_DIR: prebuilt,
    });

    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(run.calls, [], "nothing compiles or exports");
    assert.include(run.stdout ?? "", `--dir ${prebuilt} `);
    assert.include(run.stdout ?? "", "--alias v56");
    assert.include(
      run.stdout ?? "",
      `would publish ${prebuilt} to https://v56--terreno-demo.netlify.app`
    );
  });

  it("rejects a prebuilt directory that does not exist", (): void => {
    const run = runDemoDeploy(["demo", "preview", "v56"], {
      NETLIFY_DRY_RUN: "1",
      NETLIFY_PREBUILT_DIR: "/nonexistent/demo/dist",
    });

    assert.notEqual(run.status, 0);
    assert.include(run.stderr, "NETLIFY_PREBUILT_DIR");
  });
});

describe("demo major preview deploy in CircleCI", (): void => {
  it("deploys preview/<major> branches to the v<major> alias", (): void => {
    const job = jobCommandBlock(continueConfig, "deploy-demo-major-preview");
    assert.ok(job);
    assert.include(job, "skip_if_fork_deploy");
    assert.ok(
      job.indexOf("skip_if_fork_deploy") < job.indexOf("require_netlify_context"),
      "halt forks before the Netlify context gate"
    );
    assert.include(job, 'scripts/ci/netlify-deploy.sh demo preview "v${CIRCLE_BRANCH#preview/}"');
    assert.include(
      continueConfig,
      'matches: {pattern: "^preview/[0-9]+$", value: << pipeline.git.branch >>}'
    );
    assert.include(continueConfig, "only: /^preview\\/[0-9]+$/");
  });

  it("keeps preview/<major> branches out of the pr-<N> demo preview", (): void => {
    const config = Bun.YAML.parse(continueConfig) as {
      workflows: Record<
        string,
        {jobs: (string | Record<string, {filters?: {branches?: {ignore?: string[]}}}>)[]}
      >;
    };
    const entry = config.workflows["deploy-demo-preview"]?.jobs.find(
      (job) => typeof job === "object" && "deploy-demo-preview" in job
    ) as Record<string, {filters?: {branches?: {ignore?: string[]}}}> | undefined;
    assert.include(
      entry?.["deploy-demo-preview"]?.filters?.branches?.ignore ?? [],
      "/^preview\\/[0-9]+$/"
    );
  });

  it("publishes a v<major> alias without a versions.json", (): void => {
    const run = runDemoDeploy(["demo", "preview", "v59"], {NETLIFY_DRY_RUN: "1"});

    assert.equal(run.status, 0, run.stderr);
    assert.include(run.stdout ?? "", "--alias v59");
    assert.include(
      run.stdout ?? "",
      "would publish demo/dist to https://v59--terreno-demo.netlify.app"
    );
    assert.isFalse(existsSync(join(run.root, "demo/dist/_headers")));
  });
});

describe("netlify-deploy.sh frontend web bearer build", (): void => {
  for (const args of [
    ["frontend", "production"],
    ["frontend", "preview", "pr-7"],
  ]) {
    it(`builds the example frontend in bearer mode for ${args[1]}`, (): void => {
      const run = runFrontendDeploy(args);

      assert.equal(run.status, 0, run.stderr);
      const exportCall = run.calls.find(
        (call) => call.tool === "bun" && call.args === "run export"
      );
      assert.isDefined(exportCall, "the script exports the web build");
      assert.match(exportCall?.cwd ?? "", /\/example-frontend$/);
      assert.equal(exportCall?.webBearer, "true");
      assert.isTrue(
        run.calls.some((call) => call.tool === "bunx" && call.args.includes("netlify-cli")),
        "the deploy reaches the stubbed netlify-cli"
      );
    });
  }
});

describe("deployed web bearer smoke in CircleCI", (): void => {
  it("smokes the PR preview after deploy-frontend-preview publishes it", (): void => {
    const job = jobCommandBlock(continueConfig, "deploy-frontend-preview");
    assert.ok(job);
    const deployAt = job.indexOf('scripts/ci/netlify-deploy.sh frontend preview "pr-${PR_NUMBER}"');
    const installAt = job.indexOf("bunx playwright install --with-deps chromium");
    const smokeAt = job.indexOf("bun run smoke:deployed");
    assert.notEqual(deployAt, -1);
    assert.isAbove(installAt, deployAt);
    assert.isAbove(smokeAt, installAt);
    assert.include(
      job,
      'export SMOKE_BASE_URL="https://pr-${PR_NUMBER}--terreno-frontend.netlify.app"'
    );
    assert.include(
      job,
      'export SMOKE_API_URL="https://pr-${PR_NUMBER}---terreno-backend-example-7knxlrnpqq-uc.a.run.app"'
    );
    assert.include(job, "destination: deployed-bearer-smoke-playwright-report");
  });

  it("never smokes production, where it would create users", (): void => {
    const job = jobCommandBlock(continueConfig, "deploy-frontend");
    assert.ok(job);
    assert.include(job, "scripts/ci/netlify-deploy.sh frontend production");
    assert.notInclude(job, "smoke:deployed");
  });
});
