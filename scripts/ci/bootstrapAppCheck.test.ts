import {afterAll, describe, expect, it} from "bun:test";
import {readFileSync} from "node:fs";
import {createServer, type Server} from "node:net";
import {join} from "node:path";
import {parse} from "yaml";

import {readMappings} from "../check-circleci-parity/lib";
import {planPrepush} from "./prepush/plan";

const repoRoot = join(import.meta.dir, "../..");
const read = (relativePath: string): string => readFileSync(join(repoRoot, relativePath), "utf8");

const script = read("scripts/ci/check-bootstrap-app.sh");
const workflowText = read(".github/workflows/bootstrap-app-check.yml");

interface Job {
  "runs-on"?: string;
  if?: string;
  needs?: string | string[];
  steps?: {name?: string; run?: string; uses?: string; with?: Record<string, string>}[];
  "timeout-minutes"?: number;
}
interface Workflow {
  jobs: Record<string, Job>;
  on: {
    pull_request?: {paths?: string[]};
    push?: {tags?: string[]};
    schedule?: unknown[];
  };
}
const workflow = parse(workflowText) as Workflow;
const jobs = Object.entries(workflow.jobs);
const jobText = (job: Job): string => JSON.stringify(job);

describe("check-bootstrap-app.sh: full variant", () => {
  it("accepts BOOTSTRAP_SOURCE and BOOTSTRAP_VERSION, defaulting to checkout", () => {
    expect(script).toContain("BOOTSTRAP_SOURCE");
    expect(script).toContain("BOOTSTRAP_VERSION");
    expect(script).toMatch(/BOOTSTRAP_SOURCE:-checkout/);
    expect(script).toContain("npm");
  });

  it("generates through bunx create-terreno-app@<version> for the npm source", () => {
    expect(script).toMatch(/create-terreno-app@/);
  });

  it("boots the generated app with `bun run dev` and probes health, web and login", () => {
    expect(script).toContain("bun run dev");
    expect(script).toContain("4000/health");
    expect(script).toContain("healthy");
    expect(script).toContain("8082");
    expect(script).toContain("180");
    expect(script).toContain("test@example.com");
    expect(script).toContain("testpassword123");
  });

  it("creates a todo over REST and expects it listed with the two seeded ones", () => {
    expect(script).toMatch(/\/todos/);
    expect(script).toContain("201");
  });

  it("runs the generated backend tests and the todos Playwright spec", () => {
    expect(script).toMatch(/bun run test/);
    expect(script).toContain("e2e/todos.spec.ts");
    expect(script).toMatch(/playwright/i);
  });

  it("sends SIGINT, expects exit within 15 s, and checks ports 4000, 8082, 27017 are closed", () => {
    expect(script).toMatch(/SIGINT|kill -INT|kill -2/);
    expect(script).toContain("15");
    expect(script).toContain("27017");
  });

  it("reads the Mongo port from MONGO_PORT and checks every app port after shutdown", () => {
    expect(script).toContain('MONGO_PORT="${MONGO_PORT:-27017}"');
    expect(script).toMatch(/APP_PORTS=\(4000 8082 "\$MONGO_PORT"\)/);
    expect(script).toMatch(/for port in "\$\{APP_PORTS\[@\]\}"; do\s+if port_is_open/);
  });

  it("prints the failing step and the last 50 lines of terreno dev output", () => {
    expect(script).toMatch(/tail -n ?50/);
  });
});

describe("check-bootstrap-app.sh: minimal variant", () => {
  it("regenerates with --minimal, typechecks, runs backend tests, and greps for todo", () => {
    expect(script).toContain("--minimal");
    expect(script).toMatch(/grep -ri?[a-z]* ?-?[a-z]* todo|grep -[a-z]*i[a-z]*r? .*todo/i);
    expect(script).toContain("node_modules");
  });
});

describe("check-bootstrap-app.sh: busy port", () => {
  let blocker: Server | undefined;
  afterAll(() => {
    blocker?.close();
  });

  it("fails fast with `Port 4000 is in use`", async () => {
    blocker = createServer();
    const bound = await new Promise<boolean>((resolve) => {
      blocker?.once("error", () => resolve(false));
      blocker?.listen(4000, "127.0.0.1", () => resolve(true));
    });
    if (!bound) {
      // Another process already holds 4000; the precondition the case needs is met anyway.
      blocker = undefined;
    }
    const proc = Bun.spawn(["bash", join(repoRoot, "scripts/ci/check-bootstrap-app.sh")], {
      cwd: repoRoot,
      stderr: "pipe",
      stdout: "pipe",
    });
    const timer = setTimeout(() => proc.kill(), 15_000);
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    clearTimeout(timer);
    expect(`${out}${err}`).toContain("Port 4000 is in use");
    expect(code).not.toBe(0);
  }, 30_000);
});

describe("bootstrap-app-check workflow", () => {
  it("runs on pull requests touching the template, the dev command, or the script", () => {
    const paths = workflow.on.pull_request?.paths ?? [];
    expect(paths).toContain("create-terreno-app/**");
    expect(paths).toContain("cli/src/dev/**");
    expect(paths).toContain("cli/src/commands/dev.ts");
    expect(paths).toContain("scripts/ci/check-bootstrap-app.sh");
  });

  it("still runs weekly and on tags", () => {
    expect(workflow.on.schedule?.length).toBeGreaterThan(0);
    expect(workflow.on.push?.tags?.length).toBeGreaterThan(0);
  });

  it("caches ~/.cache/mongodb-binaries", () => {
    expect(workflowText).toContain("~/.cache/mongodb-binaries");
    expect(workflowText).toContain("actions/cache");
  });

  it("has a tag job that waits on npm for both packages, then runs with BOOTSTRAP_SOURCE=npm", () => {
    const npmJob = jobs.find(([, job]) => jobText(job).includes("BOOTSTRAP_SOURCE"))?.[1];
    expect(npmJob).toBeDefined();
    const text = jobText(npmJob as Job);
    expect(text).toContain("npm view");
    expect(text).toContain("create-terreno-app@");
    expect(text).toContain("@terreno/cli@");
    expect(text).toContain("npm");
    expect(text).toMatch(/1800|30 ?\* ?60|30 minutes|30m/i);
    expect(text).toMatch(/refs\/tags|startsWith\(github\.ref, 'refs\/tags/);
  });

  it("has a macos-latest job on schedule and tags", () => {
    const macJob = jobs.find(([, job]) => job["runs-on"] === "macos-latest")?.[1];
    expect(macJob).toBeDefined();
    expect(jobText(macJob as Job)).toContain("check-bootstrap-app.sh");
    expect(jobText(macJob as Job)).not.toContain("mongodb-binaries");
    expect(jobText(macJob as Job)).toMatch(/schedule|tags/);
  });

  it("has at least three jobs: checkout, npm, macos", () => {
    expect(jobs.length).toBeGreaterThanOrEqual(3);
  });

  it("stays on GitHub Actions only", () => {
    expect(workflowText.toLowerCase()).not.toContain("circleci");
  });
});

describe("prepush path map", () => {
  it("plans a bootstrap check step when the template changes", () => {
    const plan = planPrepush({
      baseSha: "abc123",
      changedFiles: ["create-terreno-app/template/backend/src/server.ts"],
      mappings: readMappings({repoRoot}),
    });
    const text = JSON.stringify(plan.steps) + JSON.stringify(plan.ciOnly);
    expect(text.toLowerCase()).toContain("bootstrap");
  });
});

describe("docs", () => {
  it("states the measured wall-clock on the create-terreno-app e2e page", () => {
    const page = read("docs/testing/e2e/create-terreno-app.md");
    expect(page).toContain("check-bootstrap-app.sh");
    expect(page).toMatch(/\d+ ?(min|minutes)/i);
    expect(page).toContain("--minimal");
  });

  it("lists the check in the e2e package table", () => {
    expect(read("docs/testing/e2e.md")).toContain("check-bootstrap-app");
  });
});
