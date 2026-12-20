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

interface ParsedConfig {
  commands?: Record<string, {steps?: unknown[]}>;
  jobs: Record<string, {steps?: unknown[]}>;
  workflows: Record<string, {jobs?: (string | Record<string, {requires?: unknown[]}>)[]}>;
}

const parsed = Bun.YAML.parse(readFileSync(ciConfigPath, "utf8")) as ParsedConfig;

/** One job's steps as {kind, body}; a bare string step (`- checkout`) has an empty body. */
const parsedSteps = (job: string): {body: Record<string, unknown>; kind: string}[] => {
  const steps = parsed.jobs[job]?.steps;
  assert.isDefined(steps, `job ${job} not found`);
  return (steps ?? []).map((step) => {
    if (typeof step === "string") {
      return {body: {}, kind: step};
    }
    const [kind, body] = Object.entries(step as Record<string, unknown>)[0] ?? ["", {}];
    return {body: (body ?? {}) as Record<string, unknown>, kind};
  });
};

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

  it("generates the demo typedoc JSON before Metro bundles the APK", () => {
    const script = readFileSync(join(repoRoot, "scripts/ci/build-demo-android-apk.sh"), "utf8");
    const generate = script.indexOf("bun run generate-types");
    assert.isAbove(generate, -1);
    assert.isBelow(generate, script.indexOf("bunx expo prebuild"));
  });

  it("hides ANR dialogs so one System UI stall cannot cover a whole shard", () => {
    const checks = jobBlock(config, "demo-android-checks");
    const hide = checks.indexOf("adb shell settings put global hide_error_dialogs 1");
    assert.isAbove(hide, -1);
    assert.isBelow(hide, checks.indexOf("bun run demo:android-checks"));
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

  it("persists and uploads the shard report even when stories fail, then fails the shard", () => {
    const steps = parsedSteps("demo-android-checks");
    const runIndex = steps.findIndex(
      (step) => step.kind === "run" && String(step.body.name) === "Run Android story checks"
    );
    assert.isAtLeast(runIndex, 0);
    const runCommand = String(steps[runIndex]?.body.command);
    // A story failure is recorded in a status file instead of failing the step, so the
    // persist_to_workspace and store_artifacts steps below still run (they have no `when`).
    assert.include(runCommand, "|| status=$?");
    assert.include(runCommand, 'echo "$status" > /tmp/demo-android-checks.status');

    const persistIndex = steps.findIndex((step) => step.kind === "persist_to_workspace");
    const artifactsIndex = steps.findIndex(
      (step) => step.kind === "store_artifacts" && step.body.path === "demo/android-checks-output"
    );
    assert.isAbove(persistIndex, runIndex);
    assert.isAbove(artifactsIndex, runIndex);
    assert.deepEqual(steps[persistIndex]?.body, {
      paths: ["android-checks-output"],
      root: "/tmp/demo-health",
    });
    const stage = steps.find(
      (step) => step.kind === "run" && String(step.body.command).includes("report-*.json")
    );
    assert.include(String(stage?.body.command), "/tmp/demo-health/android-checks-output/");

    const last = steps.at(-1);
    assert.strictEqual(last?.kind, "run");
    assert.strictEqual(last?.body.when, "always");
    assert.include(String(last?.body.command), "cat /tmp/demo-android-checks.status");
    assert.include(String(last?.body.command), 'test "$android" = 0');
  });

  it("puts `when` only on run steps anywhere in the config", () => {
    const offenders: string[] = [];
    const scan = (owner: string, steps: unknown[] | undefined): void => {
      for (const step of steps ?? []) {
        if (typeof step !== "object" || step === null) {
          continue;
        }
        for (const [kind, body] of Object.entries(step)) {
          // `- when:` / `- unless:` are conditional steps, not a `when` attribute.
          if (kind === "run" || kind === "when" || kind === "unless") {
            continue;
          }
          if (typeof body === "object" && body !== null && "when" in body) {
            offenders.push(`${owner}: ${kind}`);
          }
        }
      }
    };
    for (const [name, job] of Object.entries(parsed.jobs)) {
      scan(`job ${name}`, job.steps);
    }
    for (const [name, command] of Object.entries(parsed.commands ?? {})) {
      scan(`command ${name}`, command.steps);
    }
    assert.deepEqual(offenders, []);
  });

  it("fans the Android shard reports into story health in the same workflow", () => {
    const workflowJobs = parsed.workflows["maestro-demo"]?.jobs ?? [];
    const entry = workflowJobs.find(
      (job): job is Record<string, {requires?: unknown[]}> =>
        typeof job === "object" && "demo-android-story-health" in job
    );
    assert.deepEqual(entry?.["demo-android-story-health"]?.requires, [
      {"demo-android-checks": ["success", "failed"]},
    ]);
    const steps = parsedSteps("demo-android-story-health");
    assert.deepEqual(steps.find((step) => step.kind === "attach_workspace")?.body, {
      at: "/tmp/demo-health",
    });
    const write = steps.find(
      (step) => step.kind === "run" && String(step.body.command).includes("demo:story-health")
    );
    assert.include(
      String(write?.body.command),
      "--android-dir=/tmp/demo-health/android-checks-output"
    );
    assert.deepEqual(steps.find((step) => step.kind === "store_test_results")?.body, {
      path: "/tmp/demo-health/junit",
    });
  });
});
