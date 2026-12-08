import {describe, it} from "bun:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdirSync, mkdtempSync, readFileSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";

const scriptPath = join(import.meta.dir, "publish-package.sh");
const script = readFileSync(scriptPath, "utf8");
const circleConfig = readFileSync(
  join(import.meta.dir, "../../.circleci/continue-config.yml"),
  "utf8"
);
const publishReleaseJob = circleConfig.slice(
  circleConfig.indexOf("\n  publish-release:\n"),
  circleConfig.indexOf("\nworkflows:\n")
);

const publishOnTag = readFileSync(
  join(import.meta.dir, "../../.github/workflows/publish-on-tag.yml"),
  "utf8"
);
const adminSpaGithubJob = publishOnTag.slice(
  publishOnTag.indexOf("\n  publish-admin-spa:\n"),
  publishOnTag.indexOf("\n  publish-blocks:\n")
);

describe("publish-package.sh", () => {
  it("does not bun install after pinning workspace versions to the unpublished tag", () => {
    const prepareMarker = "prepare-package-publish.mjs";
    const prepareIndex = script.indexOf(prepareMarker);
    assert.notEqual(prepareIndex, -1, "expected prepare-package-publish.mjs");
    const afterPrepare = script.slice(prepareIndex + prepareMarker.length);
    assert.doesNotMatch(
      afterPrepare,
      /\(cd "\$package_directory" && bun install\)/,
      "reinstall after pinning workspace:* looks for sibling @terreno packages on npm before they exist"
    );
  });

  it("runs test:ci before falling back to test so watch-mode scripts cannot hang publish", () => {
    const testCiIndex = script.indexOf("bun run test:ci");
    const testIndex = script.indexOf("bun run test)");
    assert.notEqual(testCiIndex, -1, "expected bun run test:ci");
    assert.notEqual(testIndex, -1, "expected bun run test fallback");
    assert.ok(
      testCiIndex < testIndex,
      "test:ci must run before test; ui's test script is bun test --watch"
    );
    assert.match(script, /pkg\.scripts\?\.\['test:ci'\]/, "expected test:ci script detection");
  });

  it("skips npm publish when the tag version is already on the registry", () => {
    assert.match(
      script,
      /Already on npm: \$\{package_name\}@\$\{version\}; skipping/,
      "retries of a partial tag publish must skip versions that already exist"
    );
    assert.match(
      script,
      /npm view "\$\{package_name\}@\$\{version\}" version/,
      "expected npm view guard"
    );
  });

  it("skips per-package compile and tests when the release job prebuilt everything", () => {
    const gate = script.indexOf('if [ "${TERRENO_PUBLISH_PREBUILT:-}" != "1" ]; then');
    assert.notEqual(gate, -1, "expected TERRENO_PUBLISH_PREBUILT gate");
    assert.ok(gate < script.indexOf("compile-workspace-deps.js"));
    assert.ok(gate < script.indexOf("bun run test:ci"));
  });

  it("rebuilds the create-terreno-app template at the stamped version, even when prebuilt", () => {
    const prepare = script.indexOf("prepare-package-publish.mjs");
    const rebuild = script.indexOf("bun scripts/buildTemplate.ts");
    const gate = script.indexOf('if [ "${TERRENO_PUBLISH_PREBUILT:-}" != "1" ]; then');
    assert.ok(prepare !== -1 && rebuild > prepare, "rebuild after the version is stamped");
    assert.ok(rebuild < gate, "rebuild must not sit behind the prebuilt gate");
    assert.match(script, /"\$package_directory" = "create-terreno-app"/);
  });

  it("publishes the GitHub cli job with workspace links for the build and pins them just before npm publish", () => {
    const start = publishOnTag.indexOf("  publish-cli:");
    const job = publishOnTag.slice(
      start,
      publishOnTag.indexOf("\n  publish-", start + 5) || undefined
    );
    const compile = job.indexOf("run: bun run compile");
    const replace = job.indexOf("Replace catalog and workspace references");
    const publish = job.indexOf("scripts/ci/npm-publish.sh");
    assert.ok(compile !== -1 && replace > compile && publish > replace);
    assert.ok(
      !job.slice(replace, publish).includes("bun install"),
      "no reinstall after the rewrite"
    );
  });

  it("refuses to publish a build:web package without its server export", () => {
    const guard = script.indexOf('if [ ! -f "$package_directory/dist/server/_expo/routes.json" ]');
    assert.notEqual(guard, -1, "expected a dist/server/_expo/routes.json guard");
    assert.ok(guard < script.indexOf("npm publish"), "the guard must run before npm publish");
    assert.match(script, /pkg\.scripts\?\.\['build:web'\]/, "expected build:web detection");
  });

  it("runs build:web when it compiles the package itself", () => {
    const gate = script.indexOf('if [ "${TERRENO_PUBLISH_PREBUILT:-}" != "1" ]; then');
    const build = script.indexOf("bun run build:web");
    assert.ok(gate !== -1 && build > gate, "build:web belongs in the non-prebuilt path");
    assert.ok(build < script.indexOf("npm publish"));
  });

  it("builds the admin-spa web export in publish-release before publishing", () => {
    const build = publishReleaseJob.indexOf("(cd admin-spa && bun run build:web)");
    const publish = publishReleaseJob.indexOf("name: Publish packages");
    assert.notEqual(build, -1, "publish-release must run admin-spa build:web");
    assert.ok(build < publish, "build:web must run before the publish step");
  });

  it("checks the server export before npm publish in the GitHub admin-spa job", () => {
    const build = adminSpaGithubJob.indexOf("run: bun run build:web");
    const check = adminSpaGithubJob.indexOf("test -f dist/server/_expo/routes.json");
    const publish = adminSpaGithubJob.indexOf("scripts/ci/npm-publish.sh");
    assert.ok(build !== -1 && check !== -1 && publish !== -1);
    assert.ok(build < check && check < publish);
  });

  it("asks CircleCI for an npm OIDC token before publishing", () => {
    const oidc = script.indexOf(
      `circleci run oidc get --claims '{"aud": "npm:registry.npmjs.org"}'`
    );
    assert.notEqual(oidc, -1, "trusted publishing needs the npm:registry.npmjs.org audience");
    assert.match(script, /export NPM_ID_TOKEN/);
    assert.ok(oidc < script.indexOf("npm publish --tag"));
  });

  it("only writes NPM_TOKEN to the npmrc when it is set", () => {
    assert.doesNotMatch(script, /validate-env\.sh NPM_TOKEN/, "NPM_TOKEN is optional under OIDC");
    assert.match(script, /if \[ -n "\$\{NPM_TOKEN:-\}" \]; then\n  printf/);
  });

  it("installs an OIDC-capable npm on Node 22.14 in both publish jobs", () => {
    const manualJob = circleConfig.slice(
      circleConfig.indexOf("\n  publish-package-manual:\n    executor:"),
      circleConfig.indexOf("\n  publish-release:\n")
    );
    for (const job of [manualJob, publishReleaseJob]) {
      assert.match(job, /executor: node22_publish/);
      assert.match(job, /- install_npm_for_trusted_publishing\n/);
    }
    assert.match(circleConfig, /node22_publish:\n    docker:\n      - image: cimg\/node:22\.14\n/);
    assert.match(circleConfig, /sudo npm install -g npm@11\.\d+\.\d+/);
  });

  it("writes a per-invocation npmrc so parallel publishes keep their token", () => {
    assert.doesNotMatch(script, /\$HOME\/\.npmrc/);
    assert.match(script, /NPM_CONFIG_USERCONFIG="\$npmrc" npm publish/);
  });

  it("compiles every package the release publishes", () => {
    const lists = publishReleaseJob.matchAll(/packages=\(\n([\s\S]*?)\)/g);
    const packageLists = [...lists].map((match) =>
      match[1]
        .split("\n")
        .flatMap((line) => line.trim().split(/\s+/))
        .filter((token) => token.length > 0)
    );
    assert.equal(packageLists.length, 2, "expected a compile list and a publish list");
    const [compilePackages, publishPackages] = packageLists;
    assert.deepEqual(
      compilePackages,
      publishPackages,
      "a published package missing from the prebuild list fails typecheck"
    );
  });

  it("compiles once and publishes in parallel without a Mongo sidecar in publish-release", () => {
    assert.match(publishReleaseJob, /executor: node22_publish\n/);
    assert.ok(!publishReleaseJob.includes("wait_for_mongo"), "release no longer runs tests");
    assert.match(
      publishReleaseJob,
      /TERRENO_SKIP_WORKSPACE_DEPS=1 bun run "\$\{filters\[@\]\}" compile/
    );
    assert.match(publishReleaseJob, /export TERRENO_PUBLISH_PREBUILT=1/);
    assert.match(publishReleaseJob, /xargs -P \d+/);
  });
});

describe("GitHub Actions publish fallback", () => {
  const workflowNames = [
    "publish-on-tag.yml",
    "publish-syncdb-manual.yml",
    "publish-feature-flags-manual.yml",
  ];

  for (const workflowName of workflowNames) {
    it(`${workflowName} publishes through npm trusted publishing`, () => {
      const workflow = readFileSync(
        join(import.meta.dir, "../../.github/workflows", workflowName),
        "utf8"
      );
      const jobs = workflow
        .slice(workflow.indexOf("\njobs:\n"))
        .split(/\n(?= {2}[a-z0-9-]+:\n)/)
        .filter((job) => job.includes("name: Publish to npm"));
      assert.ok(jobs.length > 0, "expected publish jobs");
      for (const job of jobs) {
        assert.match(job, /permissions:\n {6}contents: read\n {6}id-token: write\n/);
        assert.match(job, /npm install -g npm@11\.\d+\.\d+/);
        assert.doesNotMatch(job, /missing\+=\("NPM_TOKEN"\)/, "NPM_TOKEN is only a fallback");
        assert.doesNotMatch(job, /^ +(?:run: )?npm publish/m, "publish through npm-publish.sh");
        assert.ok(job.indexOf("npm install -g npm@") < job.indexOf("scripts/ci/npm-publish.sh"));
        assert.match(
          job,
          /\n {4}environment: npm-publish\n/,
          "trusted publishers pin this environment"
        );
        assert.match(job, /\$GITHUB_WORKSPACE\/scripts\/ci\/npm-publish\.sh/);
      }
    });
  }
});

describe("npm-publish.sh", () => {
  const publishScriptPath = join(import.meta.dir, "npm-publish.sh");
  const scratch = mkdtempSync(join(tmpdir(), "npm-publish-"));
  const fakeBin = join(scratch, "bin");
  mkdirSync(fakeBin);
  // A stand-in npm prints which npmrc and token the real one would have used.
  writeFileSync(
    join(fakeBin, "npm"),
    '#!/bin/sh\necho "userconfig=$NPM_CONFIG_USERCONFIG token=${NODE_AUTH_TOKEN:-} args=$*"\n',
    {mode: 0o755}
  );
  const run = (token: string): string =>
    execFileSync(publishScriptPath, ["--tag", "beta"], {
      encoding: "utf8",
      env: {
        NODE_AUTH_TOKEN: token,
        NPM_CONFIG_USERCONFIG: join(scratch, "setup-node.npmrc"),
        PATH: `${fakeBin}:${process.env.PATH}`,
        RUNNER_TEMP: scratch,
      },
    });

  it("swaps in an empty npmrc when NODE_AUTH_TOKEN is empty so npm uses OIDC", () => {
    const output = run("");
    assert.match(
      output,
      new RegExp(`userconfig=${join(scratch, "oidc.npmrc")} token= args=publish --tag beta`)
    );
    assert.equal(readFileSync(join(scratch, "oidc.npmrc"), "utf8"), "");
  });

  it("keeps setup-node's npmrc when NODE_AUTH_TOKEN is set", () => {
    const output = run("abc");
    assert.match(output, new RegExp(`userconfig=${join(scratch, "setup-node.npmrc")} token=abc`));
  });
});
