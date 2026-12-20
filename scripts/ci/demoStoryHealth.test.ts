import {describe, expect, it} from "bun:test";
import {readFileSync} from "node:fs";
import {join} from "node:path";

const CONFIG_PATH = join(import.meta.dir, "../../.circleci/continue-config.yml");
const rawConfig = readFileSync(CONFIG_PATH, "utf8");

interface Job {
  steps: (string | Record<string, Record<string, unknown> | undefined>)[];
}

const config = Bun.YAML.parse(rawConfig) as {
  jobs: Record<string, Job>;
  workflows: Record<string, {jobs: (string | Record<string, {requires?: unknown[]}>)[]}>;
};

const stepsOf = (job: string, kind: string): Record<string, unknown>[] => {
  return config.jobs[job].steps
    .filter((step): step is Record<string, Record<string, unknown>> => typeof step === "object")
    .filter((step) => kind in step)
    .map((step) => step[kind] ?? {});
};

describe("demo story health in CircleCI", () => {
  it("never comments on the pull request", () => {
    expect(rawConfig).not.toContain("gh pr comment");
  });

  it("persists every demo-web-checks shard's reports for the fan-in", () => {
    const persisted = stepsOf("demo-web-checks", "persist_to_workspace");
    expect(persisted).toEqual([
      {paths: ["web-checks-output", "demo-snapshots-output"], root: "/tmp/demo-health"},
    ]);
    const commands = stepsOf("demo-web-checks", "run").map((step) => String(step.command));
    expect(commands.some((command) => command.includes("report-*.json"))).toBe(true);
  });

  it("unit tests the web check logic on the first shard only", () => {
    const unitTest = stepsOf("demo-web-checks", "run").find((step) =>
      String(step.command).includes("bun test scripts/demo/")
    );
    expect(String(unitTest?.command)).toContain('[ "$CIRCLE_NODE_INDEX" = "0" ]');
  });

  it("runs demo-story-health after demo-web-checks whether the shards passed or failed", () => {
    const entry = config.workflows.ui.jobs.find(
      (job) => typeof job === "object" && "demo-story-health" in job
    ) as Record<string, {requires?: unknown[]}>;
    expect(entry["demo-story-health"].requires).toEqual([
      {"demo-web-checks": ["success", "failed"]},
    ]);
  });

  it("writes the health file, the JUnit summary, and stores the artifacts", () => {
    const commands = stepsOf("demo-story-health", "run").map((step) => String(step.command));
    expect(commands.some((command) => command.includes("bun run demo:story-health"))).toBe(true);
    expect(stepsOf("demo-story-health", "attach_workspace")).toEqual([{at: "/tmp/demo-health"}]);
    expect(stepsOf("demo-story-health", "store_test_results")).toEqual([
      {path: "/tmp/demo-health/junit"},
    ]);
    const artifacts = stepsOf("demo-story-health", "store_artifacts").map((step) => step.path);
    expect(artifacts).toContain("/tmp/demo-health/story-health.json");
    expect(artifacts).toContain("/tmp/demo-health/demo-snapshots-output/diff");
  });
});
