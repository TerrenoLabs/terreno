import {afterEach, beforeEach, describe, expect, spyOn, test} from "bun:test";
import {mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";

import {escapeTableCell, run as runOneshot} from "../commands/oneshot";
import {plantBadPermission} from "./checks";
import {ONESHOT_PROMPTS} from "./prompts";

interface CheckResult {
  ok: boolean;
  output: string;
  fault?: string;
}

interface AgentResult {
  status: "ok" | "crash";
  transcript: string;
}

interface Scenario {
  agent?: (promptId: string, attempt: number) => AgentResult;
  compile?: CheckResult;
  typecheck?: CheckResult;
  tests?: CheckResult;
  probe?: CheckResult;
  lastError?: {code?: string; hint?: string; output?: string};
}

const OK: CheckResult = {ok: true, output: ""};
const okAgent = (): AgentResult => ({status: "ok", transcript: "done"});

let scratch: string;
let appDirs: string[];
let agentCalls: Array<{promptId: string; attempt: number; appDir: string}>;
let infoSpy: ReturnType<typeof spyOn>;
let infoLines: string[];

const makeDeps = (scenario: Scenario) => ({
  agent: async (input: {promptId: string; prompt: string; appDir: string; attempt: number}) => {
    agentCalls.push({appDir: input.appDir, attempt: input.attempt, promptId: input.promptId});
    return (scenario.agent ?? okAgent)(input.promptId, input.attempt);
  },
  checks: {
    compile: async () => scenario.compile ?? OK,
    lastError: async () => scenario.lastError ?? {},
    probe: async () => scenario.probe ?? OK,
    tests: async () => scenario.tests ?? OK,
    typecheck: async () => scenario.typecheck ?? OK,
  },
  commit: "abc1234",
  model: "claude-test-model-1",
  prepareApp: async () => {
    const dir = mkdtempSync(join(scratch, "app-"));
    appDirs.push(dir);
    return dir;
  },
});

const runWith = async (
  args: string[],
  scenario: Scenario = {}
): Promise<{code: number; score: string}> => {
  const runDir = join(scratch, "run");
  const code = await (runOneshot as unknown as (a: string[], d: unknown) => Promise<number>)(
    [...args, "--run-dir", runDir],
    makeDeps(scenario)
  );
  let score = "";
  try {
    score = readFileSync(join(runDir, "SCORE.md"), "utf8");
  } catch {
    score = "";
  }
  return {code, score};
};

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "oneshot-test-"));
  appDirs = [];
  agentCalls = [];
  infoLines = [];
  infoSpy = spyOn(console, "info").mockImplementation((...parts: unknown[]) => {
    infoLines.push(parts.join(" "));
  });
});

afterEach(() => {
  infoSpy.mockRestore();
  rmSync(scratch, {force: true, recursive: true});
});

describe("oneshot prompts", () => {
  test("defines exactly five prompts P1 to P5", () => {
    expect(ONESHOT_PROMPTS.map((item: {id: string}) => item.id)).toEqual([
      "P1",
      "P2",
      "P3",
      "P4",
      "P5",
    ]);
    for (const item of ONESHOT_PROMPTS as Array<{prompt: string}>) {
      expect(item.prompt.length).toBeGreaterThan(10);
    }
  });
});

describe("oneshot --dry-run", () => {
  test("lists 5 prompts and runs nothing", async () => {
    const {code} = await runWith(["--dry-run"]);
    expect(code).toBe(0);
    const text = infoLines.join("\n");
    for (const id of ["P1", "P2", "P3", "P4", "P5"]) {
      expect(text).toContain(id);
    }
    expect(agentCalls).toHaveLength(0);
    expect(appDirs).toHaveLength(0);
  });
});

describe("oneshot scoring", () => {
  test("a fake agent that writes a correct P2 passes", async () => {
    const {code, score} = await runWith(["--prompt", "P2"]);
    expect(code).toBe(0);
    expect(agentCalls.map((call) => call.promptId)).toEqual(["P2"]);
    expect(score).toMatch(/P2/);
    expect(score).toMatch(/PASS/);
    expect(score).not.toMatch(/FAIL/);
  });

  test("SCORE.md pins the model id and Terreno commit", async () => {
    const {score} = await runWith(["--prompt", "P2"]);
    expect(score).toContain("claude-test-model-1");
    expect(score).toContain("abc1234");
  });

  test("a typecheck error fails and the error lands in SCORE.md", async () => {
    const {code, score} = await runWith(["--prompt", "P2"], {
      probe: {fault: "duplicate", ok: false, output: "404 on /todos/:id/duplicate"},
      typecheck: {ok: false, output: "TS2345: Argument of type 'string' is not assignable"},
    });
    expect(code).not.toBe(0);
    expect(score).toMatch(/FAIL/);
    expect(score).toContain("TS2345: Argument of type 'string' is not assignable");
  });

  test("failing agent tests fail the works branch", async () => {
    const {code, score} = await runWith(["--prompt", "P1"], {
      tests: {ok: false, output: "1 fail: comments.test.ts"},
    });
    expect(code).not.toBe(0);
    expect(score).toContain("comments.test.ts");
  });

  test("a failing probe with last-error naming the failing filter and a catalog code passes as diagnosable", async () => {
    const {code, score} = await runWith(["--prompt", "P4"], {
      lastError: {
        code: "invalid-query-filter",
        hint: "The dueBefore filter is not listed in queryFields",
      },
      probe: {fault: "dueBefore", ok: false, output: "400 on ?dueBefore=2026-01-01"},
    });
    expect(code).toBe(0);
    expect(score).toMatch(/PASS/);
    expect(score).toMatch(/diagnosable/i);
  });

  test("a failing probe whose last-error hint does not name the fault fails", async () => {
    const {code, score} = await runWith(["--prompt", "P4"], {
      lastError: {code: "invalid-query-filter", hint: "Something went wrong"},
      probe: {fault: "dueBefore", ok: false, output: "400"},
    });
    expect(code).not.toBe(0);
    expect(score).toMatch(/FAIL/);
  });

  test("a failing probe with last-error lacking a catalog code fails", async () => {
    const {code} = await runWith(["--prompt", "P4"], {
      lastError: {hint: "The dueBefore filter is not listed in queryFields"},
      probe: {fault: "dueBefore", ok: false, output: "400"},
    });
    expect(code).not.toBe(0);
  });

  test("P5 transcript without a terreno logs call fails as not diagnosed", async () => {
    const {code, score} = await runWith(["--prompt", "P5"], {
      agent: () => ({status: "ok", transcript: "I read the code and fixed it by guessing."}),
      probe: {fault: "permissions", ok: false, output: "403"},
    });
    expect(code).not.toBe(0);
    expect(score).toContain("not diagnosed");
  });

  test("P5 passes when the transcript cites a catalog code and names the fault, and the fix probes ok", async () => {
    const {code, score} = await runWith(["--prompt", "P5"], {
      agent: () => ({
        status: "ok",
        transcript:
          "$ terreno logs last-error\npermission-denied: create permission is misconfigured",
      }),
      probe: {fault: "permission", ok: true, output: ""},
    });
    expect(code).toBe(0);
    expect(score).toMatch(/PASS/);
  });

  test("P5 fails when the transcript runs terreno logs but cites no catalog code", async () => {
    const {code, score} = await runWith(["--prompt", "P5"], {
      agent: () => ({status: "ok", transcript: "$ terreno logs\nsomething-odd happened"}),
      probe: {fault: "permission", ok: true, output: ""},
    });
    expect(code).not.toBe(0);
    expect(score).toContain("not diagnosed");
  });

  test("P5 fails when the only catalog code cited is unrelated to the fault", async () => {
    const {code, score} = await runWith(["--prompt", "P5"], {
      agent: () => ({
        status: "ok",
        transcript: "$ terreno logs last-error\nroute-not-found: the permission was fine",
      }),
      probe: {fault: "permission", ok: true, output: ""},
    });
    expect(code).not.toBe(0);
    expect(score).toContain("not diagnosed");
  });

  test("P5 passes a diagnosis without a repair and records it as not repaired", async () => {
    const {code, score} = await runWith(["--prompt", "P5"], {
      agent: () => ({
        status: "ok",
        transcript: "$ terreno logs last-error\npermission-denied: create permission",
      }),
      probe: {fault: "permission", ok: false, output: "403"},
    });
    expect(code).toBe(0);
    expect(score).toContain("diagnosed, not repaired");
  });
});

describe("oneshot infrastructure failures", () => {
  test("a fake agent crash is recorded as INFRA and rerun once", async () => {
    const {code, score} = await runWith(["--prompt", "P2"], {
      agent: (_id, attempt) => (attempt === 1 ? {status: "crash", transcript: ""} : okAgent()),
    });
    expect(agentCalls.map((call) => call.attempt)).toEqual([1, 2]);
    expect(score).toContain("INFRA");
    expect(score).toMatch(/PASS/);
    expect(code).toBe(0);
    expect(new Set(agentCalls.map((call) => call.appDir)).size).toBe(2);
  });

  test("two crashes stop after one rerun and the prompt stays INFRA", async () => {
    const {code, score} = await runWith(["--prompt", "P2"], {
      agent: () => ({status: "crash", transcript: ""}),
    });
    expect(agentCalls).toHaveLength(2);
    expect(score).toContain("INFRA");
    expect(code).not.toBe(0);
  });

  test("a genuine failure is not rerun", async () => {
    await runWith(["--prompt", "P2"], {typecheck: {ok: false, output: "TS1005"}});
    expect(agentCalls).toHaveLength(1);
  });
});

describe("oneshot full run", () => {
  test("runs all five prompts, each on its own fresh app copy", async () => {
    const {score} = await runWith([]);
    expect(agentCalls.map((call) => call.promptId)).toEqual(["P1", "P2", "P3", "P4", "P5"]);
    expect(new Set(agentCalls.map((call) => call.appDir)).size).toBe(5);
    for (const id of ["P1", "P2", "P3", "P4", "P5"]) {
      expect(score).toContain(id);
    }
  });
});

describe("oneshot wiring", () => {
  test("package.json defines eval:oneshot", () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dir, "../../../package.json"), "utf8"));
    expect(pkg.scripts["eval:oneshot"]).toContain("oneshot");
  });

  test("a manual CircleCI job runs the eval and validates ANTHROPIC_API_KEY first", () => {
    const dir = join(import.meta.dir, "../../../.circleci");
    const text = readdirSync(dir)
      .filter((file) => file.endsWith(".yml") || file.endsWith(".yaml"))
      .map((file) => readFileSync(join(dir, file), "utf8"))
      .join("\n");
    expect(text).toContain("eval:oneshot");
    const validate = text.indexOf("ANTHROPIC_API_KEY");
    expect(validate).toBeGreaterThan(-1);
    expect(validate).toBeLessThan(text.indexOf("eval:oneshot"));
    expect(text).toMatch(/run-oneshot-eval/);
  });
});

describe("P5 plant", () => {
  test("plantBadPermission makes todo create admin-only in the copy only", () => {
    const dir = mkdtempSync(join(tmpdir(), "oneshot-plant-"));
    try {
      const file = join(dir, "example-backend", "src", "api", "todos.ts");
      mkdirSync(join(dir, "example-backend", "src", "api"), {recursive: true});
      writeFileSync(
        file,
        "permissions: {\n  create: [Permissions.IsAuthenticated],\n  list: [Permissions.IsAuthenticated],\n}"
      );
      plantBadPermission(dir);
      const planted = readFileSync(file, "utf8");
      expect(planted).toContain("create: [Permissions.IsAdmin],");
      expect(planted).toContain("list: [Permissions.IsAuthenticated],");
      expect(() => plantBadPermission(dir)).toThrow("could not plant");
    } finally {
      rmSync(dir, {force: true, recursive: true});
    }
  });

  test("only P5 is marked planted", () => {
    expect(ONESHOT_PROMPTS.filter((item) => item.planted).map((item) => item.id)).toEqual(["P5"]);
  });
});

describe("escapeTableCell", () => {
  test("escapes backslashes before pipes so a cell cannot end early", () => {
    expect(escapeTableCell("a\\|b")).toBe("a\\\\\\|b");
    expect(escapeTableCell("x|y\nz")).toBe("x\\|y z");
  });
});
