import {describe, expect, it} from "bun:test";
import {readFileSync} from "node:fs";
import {join} from "node:path";

const ROOT = join(import.meta.dir, "..", "..");
const read = (relativePath: string): string => readFileSync(join(ROOT, relativePath), "utf8");

const EXPECTED_DEV =
  "bun cli/dist/bin.js dev --backend example-backend --frontend example-frontend";

describe("root dev command", () => {
  it("runs terreno dev for the example stack", () => {
    const manifest = JSON.parse(read("package.json")) as {scripts: Record<string, string>};
    expect(manifest.scripts.dev).toBe(EXPECTED_DEV);
  });
});

describe("CONTRIBUTING.md development setup", () => {
  const contributing = read("CONTRIBUTING.md");

  it("tells contributors to run bun run dev", () => {
    expect(contributing).toContain("bun run dev");
  });

  it("no longer carries the manual env-var recipe", () => {
    expect(contributing).not.toContain("TOKEN_SECRET=dev-token-secret");
  });

  it("runs bootstrap before dev, because dev needs cli/dist", () => {
    const bootstrapAt = contributing.indexOf("bun run bootstrap");
    const devAt = contributing.indexOf("bun run dev");
    expect(bootstrapAt).toBeGreaterThanOrEqual(0);
    expect(devAt).toBeGreaterThan(bootstrapAt);
  });
});

describe("root rule source", () => {
  const rule = read(".rulesync/rules/00-root.md");

  it("starts the stack with bun run dev", () => {
    expect(rule).toContain("bun run dev");
  });

  it("keeps the manual recipe only under a 'without `terreno dev`' heading", () => {
    const headingMatch = /^#+ .*without `terreno dev`.*$/im.exec(rule);
    expect(headingMatch).not.toBeNull();
    const recipeAt = rule.indexOf("TOKEN_SECRET=dev-token-secret");
    expect(recipeAt).toBeGreaterThan(headingMatch?.index ?? Number.POSITIVE_INFINITY);
  });
});

describe("run-tests-locally doc", () => {
  it("mentions bun run dev", () => {
    expect(read("docs/how-to/run-tests-locally.md")).toContain("bun run dev");
  });
});

describe("cli/e2e/devSmoke.ts harness", () => {
  const smoke = read("cli/e2e/devSmoke.ts");

  it("passes no secret to the child; the tracked example-backend/.env supplies them", () => {
    expect(smoke).not.toMatch(/\bTOKEN_SECRET\s*:/);
    expect(smoke).not.toMatch(/\bREFRESH_TOKEN_SECRET\s*:/);
    expect(smoke).not.toMatch(/\bSESSION_SECRET\s*:/);
  });

  it("starts the stack through the root dev script", () => {
    expect(smoke).toMatch(/"run",\s*"dev"/);
  });
});
