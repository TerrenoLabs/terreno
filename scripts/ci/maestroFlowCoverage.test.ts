import {describe, it} from "bun:test";
import {readdirSync, readFileSync, statSync} from "node:fs";
import {join} from "node:path";
import {assert} from "chai";

const repoRoot = join(import.meta.dir, "../..");
const flowsDir = join(repoRoot, ".maestro/flows");
const ciConfigPath = join(repoRoot, ".circleci/continue-config.yml");
const NOT_A_FLOW = new Set(["config.yaml"]);
const LOCAL_ONLY_FLOWS = new Set(["signup.yaml"]);

const topLevelFlows = (): string[] =>
  readdirSync(flowsDir).filter(
    (name) => name.endsWith(".yaml") && !NOT_A_FLOW.has(name) && !LOCAL_ONLY_FLOWS.has(name)
  );

describe("Maestro flow coverage in CircleCI", () => {
  it("runs every top-level flow in a CircleCI Maestro job", () => {
    const config = readFileSync(ciConfigPath, "utf8");
    const missing = topLevelFlows().filter((name) => !config.includes(`.maestro/flows/${name}`));
    assert.deepEqual(missing, []);
  });

  it("runs the demo directory so new demo flows are picked up without editing CI", () => {
    const config = readFileSync(ciConfigPath, "utf8");
    const demoDir = join(flowsDir, "demo");
    assert.isTrue(statSync(demoDir).isDirectory());
    assert.include(config, "maestro test .maestro/flows/demo/");
  });

  it("runs the generated Android story flows in their own emulator job", () => {
    const config = readFileSync(ciConfigPath, "utf8");
    const generatedDir = join(flowsDir, "demo/generated");
    assert.isTrue(statSync(generatedDir).isDirectory());
    // `maestro test .maestro/flows/demo/` only runs top-level flows, so the web job never picks up
    // the Android flows; the Android job reads them through generated/manifest.json.
    assert.isTrue(statSync(join(generatedDir, "manifest.json")).isFile());
    assert.include(config, "  demo-android-checks:\n    machine:\n      image: android:");
    assert.include(config, "bun run demo:android-checks");
    assert.match(
      config,
      /maestro-demo:\n {4}when: << pipeline.parameters.run-maestro-demo >>\n {4}jobs:\n {6}- maestro-demo\n {6}- demo-android-build\n {6}- demo-android-checks:\n {10}requires:\n {12}- demo-android-build\n/
    );
  });
});

/** The text of one top-level job in continue-config.yml. */
const jobBlock = (config: string, job: string): string => {
  const start = config.indexOf(`\n  ${job}:\n`);
  assert.notStrictEqual(start, -1, `job ${job} not found`);
  const rest = config.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[a-z0-9-]+:\n/);
  return next === -1 ? rest : rest.slice(0, next + 1);
};

/** The steps of a job split on their `- ` list markers at step indent. */
const jobSteps = (block: string): string[] => block.split(/\n {6}- /).slice(1);

describe("demo Android CircleCI jobs", () => {
  const config = readFileSync(ciConfigPath, "utf8");

  it("builds the APK once and hands it to the checks through the workspace", () => {
    const build = jobBlock(config, "demo-android-build");
    assert.include(build, "bash scripts/ci/build-demo-android-apk.sh");
    assert.include(build, "persist_to_workspace:\n          root: /tmp/demo-apk");
    const checks = jobBlock(config, "demo-android-checks");
    assert.include(checks, "attach_workspace:\n          at: /tmp/demo-apk");
    assert.include(checks, "adb install -r /tmp/demo-apk/app-release.apk");
    assert.notInclude(checks, "build-demo-android-apk.sh");
  });

  it("runs the whole stable catalog sharded across parallel emulators", () => {
    const checks = jobBlock(config, "demo-android-checks");
    assert.match(checks, /\n {4}parallelism: \d+\n/);
    const shardCommand = [
      "bun run demo:android-checks --shard=$((CIRCLE_NODE_INDEX + 1))/$",
      "{CIRCLE_NODE_TOTAL}",
    ].join("");
    assert.include(checks, shardCommand);
    assert.notInclude(checks, "--only=");
  });

  it("finishes every sdkmanager install before the emulator boots in the background", () => {
    const steps = jobSteps(jobBlock(config, "demo-android-checks"));
    const background = steps.filter((step) => step.includes("background: true"));
    assert.lengthOf(background, 1);
    assert.notInclude(background[0] ?? "", "sdkmanager");
    assert.include(background[0] ?? "", '-avd "$AVD_NAME"');
    const bootIndex = steps.indexOf(background[0] ?? "");
    const sdkSteps = steps
      .map((step, index) => ({index, step}))
      .filter(({step}) => step.includes("sdkmanager"));
    assert.isAtLeast(sdkSteps.length, 1);
    for (const {index} of sdkSteps) {
      assert.isBelow(index, bootIndex);
    }
  });

  it("uploads the actual PNGs and the report even when the checks fail", () => {
    const checks = jobBlock(config, "demo-android-checks");
    assert.match(
      checks,
      /store_artifacts:\n {10}when: always\n {10}path: demo\/android-checks-output\n/
    );
    assert.match(checks, /persist_to_workspace:\n {10}when: always\n {10}root: \/tmp\n/);
  });
});
