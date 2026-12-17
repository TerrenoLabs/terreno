import {describe, expect, test} from "bun:test";
import {fileURLToPath} from "node:url";
import ts from "typescript";
import {planResource} from "../scaffold/planResource.js";
import type {PlanEntry, ProjectFiles, ResourceSpec} from "../scaffold/types.js";

const NOTE_SPEC: ResourceSpec = {
  fields: [
    {name: "title", required: true, type: "String"},
    {default: "false", name: "done", type: "Boolean"},
  ],
  name: "Note",
};

const TEST_PATH = "backend/src/api/notes.test.ts";
const NO_PRELOAD_WARNING =
  "No test preload in backend/bunfig.toml; the generated test needs a database. See the terreno-test-setup skill.";
const BUNFIG_WITH_PRELOAD = '[test]\npreload = ["./src/tests/setup.ts"]\n';

const project = (files: Record<string, string> = {}): ProjectFiles => ({
  backendDir: "backend",
  frontendDir: "frontend",
  read: (path: string): string | undefined => files[path],
});

const WITH_PRELOAD = {"backend/bunfig.toml": BUNFIG_WITH_PRELOAD};

const plan = (spec: ResourceSpec = NOTE_SPEC, files: Record<string, string> = WITH_PRELOAD) =>
  planResource({project: project(files), spec});

const testEntry = (entries: PlanEntry[]): PlanEntry | undefined =>
  entries.find((entry) => entry.path === TEST_PATH);

const testContent = (
  spec: ResourceSpec = NOTE_SPEC,
  files: Record<string, string> = WITH_PRELOAD
): string => testEntry(plan(spec, files).entries)?.content ?? "";

describe("planResource backend test file", () => {
  test("creates the test and reports no warnings when a preload exists", () => {
    const result = plan();

    expect(testEntry(result.entries)?.action).toBe("create");
    expect(result.warnings).toEqual([]);
  });

  test("exercises create, list, read and delete over HTTP with two users", () => {
    const content = testContent();

    expect(content).toContain('import {noteRouter} from "./notes";');
    expect(content).toContain('describe("notes"');
    expect(content).toContain(".expect(401)");
    expect(content).toContain(".expect(403)");
    expect(content).toContain('title: "sample"');
    expect(content).toContain("generateTokens");
    expect(content).toContain("supertest");
    expect(content).toContain("TerrenoApp");
    expect(content).toContain(".post(");
    expect(content).toContain(".get(");
    expect(content).toContain(".delete(");
    expect(content).toContain("admin: true");
  });

  test("also calls a route through toFetch", () => {
    const content = testContent();

    expect(content).toContain("toFetch");
    expect(content).toMatch(/toFetch\(/);
  });

  test("warns when bunfig.toml is absent", () => {
    const result = plan(NOTE_SPEC, {});

    expect(testEntry(result.entries)?.action).toBe("create");
    expect(result.warnings).toContain(NO_PRELOAD_WARNING);
  });

  test("warns when bunfig.toml has no preload", () => {
    const result = plan(NOTE_SPEC, {"backend/bunfig.toml": "[test]\ncoverage = false\n"});

    expect(result.warnings).toContain(NO_PRELOAD_WARNING);
  });

  test("skip test leaves out the entry and the warning", () => {
    const result = plan({...NOTE_SPEC, skip: ["test"]}, {});

    expect(testEntry(result.entries)).toBeUndefined();
    expect(result.entries.some((entry) => entry.path.endsWith(".test.ts"))).toBe(false);
    expect(result.warnings).not.toContain(NO_PRELOAD_WARNING);
  });

  test("sample values follow the field types", () => {
    const content = testContent({
      fields: [
        {name: "count", required: true, type: "Number"},
        {name: "owner", ref: "User", required: true, type: "ObjectId"},
        {name: "active", required: true, type: "Boolean"},
        {name: "due", required: true, type: "Date"},
      ],
      name: "Note",
    });

    expect(content).toContain("count: 1");
    expect(content).toMatch(/owner: "[0-9a-f]{24}"/);
    expect(content).toContain("active: true");
    expect(content).toMatch(/due: "\d{4}-\d{2}-\d{2}T[\d:.]+Z"/);
  });

  test("the planned file parses as TypeScript with no syntax diagnostics", () => {
    const content = testContent();
    expect(content.length).toBeGreaterThan(0);

    const source = ts.createSourceFile("notes.test.ts", content, ts.ScriptTarget.ES2022, true);
    const diagnostics = (source as unknown as {parseDiagnostics: ts.Diagnostic[]}).parseDiagnostics;
    expect(diagnostics).toEqual([]);
  });

  test("the planned file is byte-identical after Biome under the scaffold backend config", () => {
    const content = testContent();
    expect(content.length).toBeGreaterThan(0);
    const configDir = fileURLToPath(
      new URL("../../../create-terreno-app/template/backend", import.meta.url)
    );
    const biomeBin = fileURLToPath(new URL("../../../node_modules/.bin/biome", import.meta.url));
    const result = Bun.spawnSync(
      [
        biomeBin,
        "format",
        `--config-path=${configDir}`,
        `--stdin-file-path=${configDir}/src/api/notes.test.ts`,
      ],
      {stdin: new TextEncoder().encode(content)}
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe(content);
  });
});

describe("planResource backend test file for a Better Auth-only app", () => {
  const BETTER_AUTH_FILES: Record<string, string> = {
    ...WITH_PRELOAD,
    "backend/src/models/user.ts": "userSchema.plugin(rbacUserPlugin);\n",
    "backend/src/utils/betterAuthConfig.ts": "export const buildBetterAuthConfig = () => ({});\n",
  };
  const content = (): string => testContent(NOTE_SPEC, BETTER_AUTH_FILES);

  test("signs users up through Better Auth instead of Passport", () => {
    const text = content();

    expect(text).toContain('.post("/api/auth/sign-up/email")');
    expect(text).toContain("new BetterAuthApp({config, userModel: User})");
    expect(text).toContain('import {buildBetterAuthConfig} from "../utils/betterAuthConfig";');
    expect(text).toContain("$set: {admin: true}");
    expect(text).not.toContain("User.register");
    expect(text).not.toContain("generateTokens");
  });

  test("keeps the owner, other-user and admin cases", () => {
    const text = content();

    expect(text).toContain(".expect(401)");
    expect(text).toContain(".expect(403)");
    expect(text).toContain("lets an admin read another user's document");
  });

  test("compares an anonymous request through toFetch with supertest", () => {
    const text = content();

    expect(text).toContain("toFetch(noteRouter, {userModel: User} as never)");
    expect(text).toContain("expect(viaSupertest.status).toBe(401);");
  });

  test("keeps the Passport test when the User model uses Passport", () => {
    const text = testContent(NOTE_SPEC, {
      ...BETTER_AUTH_FILES,
      "backend/src/models/user.ts": "userSchema.plugin(passportLocalMongoose);\n",
    });

    expect(text).toContain("User.register");
  });

  test("parses and is byte-identical after Biome", () => {
    const text = content();
    const source = ts.createSourceFile("notes.test.ts", text, ts.ScriptTarget.ES2022, true);
    const diagnostics = (source as unknown as {parseDiagnostics: ts.Diagnostic[]}).parseDiagnostics;
    expect(diagnostics).toEqual([]);

    const configDir = fileURLToPath(
      new URL("../../../create-terreno-app/template/backend", import.meta.url)
    );
    const biomeBin = fileURLToPath(new URL("../../../node_modules/.bin/biome", import.meta.url));
    const result = Bun.spawnSync(
      [
        biomeBin,
        "format",
        `--config-path=${configDir}`,
        `--stdin-file-path=${configDir}/src/api/notes.test.ts`,
      ],
      {stdin: new TextEncoder().encode(text)}
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe(text);
  });
});
