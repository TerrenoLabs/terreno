import {afterEach, beforeEach, describe, expect, test} from "bun:test";
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import {applyResourcePlan} from "../scaffold/applyResourcePlan.js";
import {planResource} from "../scaffold/planResource.js";
import type {ProjectFiles, ResourcePlan, ResourceSpec} from "../scaffold/types.js";

const SPEC: ResourceSpec = {
  fields: [{name: "title", required: true, type: "String"}],
  name: "Note",
};

let root = "";

const projectFor = (dir: string): ProjectFiles => ({
  backendDir: "backend",
  frontendDir: "frontend",
  read: (path: string): string | undefined => {
    const full = join(dir, path);
    return existsSync(full) ? readFileSync(full, "utf8") : undefined;
  },
});

const write = (path: string, content: string): void => {
  const full = join(root, path);
  mkdirSync(dirname(full), {recursive: true});
  writeFileSync(full, content);
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "scaffold-apply-"));
});

afterEach(() => {
  rmSync(root, {force: true, recursive: true});
});

describe("applyResourcePlan", () => {
  test("a clean plan writes every create and lists it in written", async () => {
    const plan = planResource({project: projectFor(root), spec: SPEC});

    const {written} = await applyResourcePlan({plan, root});

    expect(written).toContain("backend/src/models/note.ts");
    expect(written).toContain("backend/src/types/models/noteTypes.ts");
    for (const path of written) {
      expect(readFileSync(join(root, path), "utf8")).toBe(
        plan.entries.find((entry) => entry.path === path)?.content ?? ""
      );
    }
  });

  test("an edit entry rewrites the existing file with the planned content", async () => {
    write("backend/src/models/index.ts", 'export * from "./user";\n');
    const plan = planResource({project: projectFor(root), spec: SPEC});

    const {written} = await applyResourcePlan({plan, root});

    expect(written).toContain("backend/src/models/index.ts");
    expect(readFileSync(join(root, "backend/src/models/index.ts"), "utf8")).toContain(
      'export * from "./note";'
    );
  });

  test("a conflict without force throws and writes nothing", async () => {
    write("backend/src/models/note.ts", "// mine\n");
    const plan = planResource({project: projectFor(root), spec: SPEC});

    await expect(applyResourcePlan({plan, root})).rejects.toThrow(
      "Refusing to overwrite 1 file(s)"
    );

    expect(readFileSync(join(root, "backend/src/models/note.ts"), "utf8")).toBe("// mine\n");
    expect(existsSync(join(root, "backend/src/types/models/noteTypes.ts"))).toBe(false);
  });

  test("the refusal names the conflicting path", async () => {
    write("backend/src/models/note.ts", "// mine\n");
    const plan = planResource({project: projectFor(root), spec: SPEC});

    await expect(applyResourcePlan({plan, root})).rejects.toThrow("backend/src/models/note.ts");
  });

  test("force overwrites the conflicting file and writes the rest", async () => {
    write("backend/src/models/note.ts", "// mine\n");
    const plan = planResource({project: projectFor(root), spec: SPEC});

    const {written} = await applyResourcePlan({force: true, plan, root});

    expect(written).toContain("backend/src/models/note.ts");
    expect(readFileSync(join(root, "backend/src/models/note.ts"), "utf8")).toContain("syncPlugin");
    expect(existsSync(join(root, "backend/src/types/models/noteTypes.ts"))).toBe(true);
  });

  test("skip and manual entries are never written", async () => {
    const plan: ResourcePlan = {
      entries: [
        {action: "skip", content: "x", path: "backend/skipped.ts", reason: "already up to date"},
        {action: "manual", content: "snippet", path: "backend/manual.ts", reason: "not found"},
        {action: "create", content: "export {};\n", path: "backend/created.ts"},
      ],
      postSteps: [],
      resource: {collection: "notes", name: "Note", routePath: "/notes"},
      warnings: [],
    };

    const {written} = await applyResourcePlan({plan, root});

    expect(written).toEqual(["backend/created.ts"]);
    expect(existsSync(join(root, "backend/skipped.ts"))).toBe(false);
    expect(existsSync(join(root, "backend/manual.ts"))).toBe(false);
  });

  test("applying twice over the same plan is a no-op the second time", async () => {
    const plan = planResource({project: projectFor(root), spec: SPEC});
    await applyResourcePlan({plan, root});

    const again = planResource({project: projectFor(root), spec: SPEC});
    const {written} = await applyResourcePlan({plan: again, root});

    expect(written).toEqual([]);
  });
});
