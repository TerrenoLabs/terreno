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
      /maestro-demo:\n {4}when: << pipeline.parameters.run-maestro-demo >>\n {4}jobs:\n {6}- maestro-demo\n {6}- demo-android-checks\n/
    );
  });
});
