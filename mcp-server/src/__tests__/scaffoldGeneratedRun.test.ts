import {describe, expect, test} from "bun:test";
import {cpSync, existsSync, mkdtempSync, readFileSync, rmSync} from "node:fs";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {applyResourcePlan} from "../scaffold/applyResourcePlan.js";
import {planResource} from "../scaffold/planResource.js";
import type {ResourceSpec} from "../scaffold/types.js";

const NOTE_SPEC: ResourceSpec = {
  fields: [
    {name: "title", required: true, type: "String"},
    {default: "false", name: "done", type: "Boolean"},
  ],
  name: "Note",
  skip: ["screens"],
};

const FIXTURE = fileURLToPath(new URL("./fixtures/scaffoldApp", import.meta.url));
// Inside mcp-server/ so workspace packages (@terreno/api, @terreno/test) resolve.
const MCP_ROOT = fileURLToPath(new URL("../..", import.meta.url));

describe("generated resource run", () => {
  test("the planned model, route and test pass under bun test against in-memory MongoDB", async () => {
    const root = mkdtempSync(join(MCP_ROOT, ".scaffold-run-"));
    try {
      const backend = join(root, "backend");
      cpSync(FIXTURE, backend, {recursive: true});
      const plan = planResource({
        project: {
          backendDir: "backend",
          frontendDir: "frontend",
          read: (path: string): string | undefined => {
            const full = join(root, path);
            return existsSync(full) ? readFileSync(full, "utf8") : undefined;
          },
        },
        spec: NOTE_SPEC,
      });
      expect(plan.warnings.join("\n")).not.toContain("No test preload");
      const {written} = await applyResourcePlan({plan, root});
      expect(written).toContain("backend/src/api/notes.test.ts");

      const result = Bun.spawnSync(["bun", "test", "--timeout=60000", "src/api/notes.test.ts"], {
        cwd: backend,
        env: {...process.env, NODE_ENV: "test"},
      });
      const output = `${result.stdout.toString()}\n${result.stderr.toString()}`;

      expect(output).toMatch(/\b0 fail\b/);
      const passing = Number(/(\d+) pass\b/.exec(output)?.[1] ?? 0);
      expect(passing).toBeGreaterThanOrEqual(6);
      expect(result.exitCode).toBe(0);
    } finally {
      rmSync(root, {force: true, recursive: true});
    }
  }, 240_000);
});
