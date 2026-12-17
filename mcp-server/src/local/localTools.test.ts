import {afterEach, beforeEach, describe, expect, it} from "bun:test";
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {assert} from "chai";
import {DateTime} from "luxon";

import {LOCAL_TOOL_NAMES} from "./localToolNames.js";
import {handleLocalToolCall, localMcpTools} from "./localTools.js";
import {resolveTerrenoLogDirs} from "./logPaths.js";
import {resolveMetroHttpBase} from "./metro/metroDevSession.js";
import {lastError, readLogs} from "./tools/readLogs.js";
import {evaluate, navigate} from "./tools/runtime.js";

describe("local tool names", () => {
  it("lists exactly the tools the local server defines", (): void => {
    expect(localMcpTools.map((tool) => tool.name)).toEqual([...LOCAL_TOOL_NAMES]);
  });
});

describe("local MCP runtime tools", () => {
  let projectRoot: string;
  let previousEval: string | undefined;
  let previousMetroUrl: string | undefined;
  let previousMongoUri: string | undefined;
  let previousProjectRoot: string | undefined;

  beforeEach((): void => {
    projectRoot = mkdtempSync(join(tmpdir(), "terreno-local-tools-"));
    previousEval = process.env.TERRENO_MCP_EVAL;
    previousMetroUrl = process.env.TERRENO_METRO_URL;
    previousMongoUri = process.env.MONGO_URI;
    previousProjectRoot = process.env.TERRENO_PROJECT_ROOT;
    process.env.TERRENO_PROJECT_ROOT = projectRoot;
    Reflect.deleteProperty(process.env, "TERRENO_MCP_EVAL");
    Reflect.deleteProperty(process.env, "TERRENO_METRO_URL");
    Reflect.deleteProperty(process.env, "MONGO_URI");
  });

  afterEach((): void => {
    rmSync(projectRoot, {force: true, recursive: true});
    if (previousEval === undefined) {
      Reflect.deleteProperty(process.env, "TERRENO_MCP_EVAL");
    } else {
      process.env.TERRENO_MCP_EVAL = previousEval;
    }
    if (previousMetroUrl === undefined) {
      Reflect.deleteProperty(process.env, "TERRENO_METRO_URL");
    } else {
      process.env.TERRENO_METRO_URL = previousMetroUrl;
    }
    if (previousMongoUri === undefined) {
      Reflect.deleteProperty(process.env, "MONGO_URI");
    } else {
      process.env.MONGO_URI = previousMongoUri;
    }
    if (previousProjectRoot === undefined) {
      Reflect.deleteProperty(process.env, "TERRENO_PROJECT_ROOT");
    } else {
      process.env.TERRENO_PROJECT_ROOT = previousProjectRoot;
    }
  });

  it("discovers bootstrap, example, and root log directories", (): void => {
    expect(resolveTerrenoLogDirs()).toEqual([
      join(projectRoot, "backend", ".terreno", "logs"),
      join(projectRoot, "example-backend", ".terreno", "logs"),
      join(projectRoot, ".terreno", "logs"),
    ]);
  });

  it("publishes browser automation for agent proof", async (): Promise<void> => {
    assert.isTrue(localMcpTools.some((tool) => tool.name === "browser"));
    assert.isTrue(localMcpTools.some((tool) => tool.name === "get_syncdb_state"));
    assert.isTrue(localMcpTools.some((tool) => tool.name === "syncdb_action"));
    assert.isTrue(localMcpTools.some((tool) => tool.name === "syncdb_snapshot"));
    assert.isFalse(localMcpTools.some((tool) => tool.name === "get_rtk_state"));
    const result = await handleLocalToolCall("browser", {action: "close"});
    assert.include(result.content[0]?.text ?? "", '"ok": true');
    try {
      await handleLocalToolCall("browser", {action: "invalid"});
      assert.fail("Expected invalid browser action to fail");
    } catch (error) {
      assert.include(String(error), "Unknown or missing browser action");
    }
  });

  it("routes local tool calls and returns static schema without Mongo", async (): Promise<void> => {
    const modelsDir = join(projectRoot, "backend", "src", "models");
    mkdirSync(modelsDir, {recursive: true});
    writeFileSync(
      join(projectRoot, "backend", ".env"),
      ["# no database configured", "INVALID_LINE", "OTHER=value"].join("\n")
    );
    writeFileSync(join(modelsDir, "todo.ts"), "export const todoSchema = {title: String};\n");
    writeFileSync(join(modelsDir, "index.ts"), "export * from './todo';\n");

    const application = await handleLocalToolCall("application_info", {});
    const schema = await handleLocalToolCall("database_schema", {summary: false});
    const query = await handleLocalToolCall("database_query", {operation: "invalid"});
    const logs = await handleLocalToolCall("read_logs", {sources: ["backend", 42]});
    const error = await handleLocalToolCall("last_error", {sources: ["browser", null]});
    const removedRtkState = await handleLocalToolCall("get_rtk_state", {slice: "rtk"});
    const evaluation = await handleLocalToolCall("evaluate", {code: 42});
    const unknown = await handleLocalToolCall("unknown", {});
    const syncdbMissing = await handleLocalToolCall("get_syncdb_state", {
      collection: "todos",
      entityId: "todo-1",
      includeDebugEvents: false,
      limit: 1,
      name: "app",
    });
    const syncdbAction = await handleLocalToolCall("syncdb_action", {
      action: "flush",
      collection: "todos",
      data: {title: "x"},
      deleted: false,
      entityId: "todo-1",
      id: "todo-1",
      maxAttempts: 1,
      mutationId: "m1",
      operation: "update",
      seq: 1,
      snapshotId: "snap",
      strategy: "keepLocal",
      stream: "todos",
    });
    const syncdbSnapshot = await handleLocalToolCall("syncdb_snapshot", {
      action: "list",
      collection: "todos",
      entityId: "todo-1",
      includeDebugEvents: true,
      limit: 10,
      name: "app",
      otherSnapshotId: "b",
      snapshotId: "a",
    });

    assert.include(application.content[0]?.text ?? "", "# Application info");
    assert.include(schema.content[0]?.text ?? "", "### todo.ts");
    assert.include(schema.content[0]?.text ?? "", "Live MongoDB");
    assert.include(query.content[0]?.text ?? "", "Unsupported operation");
    assert.include(logs.content[0]?.text ?? "", '"entries"');
    assert.include(error.content[0]?.text ?? "", "No recent error-level entries");
    assert.equal(removedRtkState.content[0]?.text, "Unknown tool: get_rtk_state");
    assert.include(evaluation.content[0]?.text ?? "", "Refused");
    assert.equal(unknown.content[0]?.text, "Unknown tool: unknown");
    assert.include(syncdbMissing.content[0]?.text ?? "", "CDP:");
    assert.include(syncdbAction.content[0]?.text ?? "", "Refused");
    assert.include(syncdbSnapshot.content[0]?.text ?? "", "[");

    const summary = await handleLocalToolCall("database_schema", {summary: true});
    assert.include(summary.content[0]?.text ?? "", "Found 1 model file(s)");
  });

  it("merges example-backend and browser JSONL logs", async (): Promise<void> => {
    const backendLogDir = join(projectRoot, "example-backend", ".terreno", "logs");
    mkdirSync(backendLogDir, {recursive: true});
    const timestamp = DateTime.utc().toISO();
    const browserTimestamp = DateTime.fromISO(timestamp).plus({milliseconds: 1}).toISO();
    writeFileSync(
      join(backendLogDir, "app.log"),
      `${JSON.stringify({level: "info", message: "backend ready", timestamp})}\n`
    );
    writeFileSync(
      join(backendLogDir, "browser.log"),
      `${JSON.stringify({level: "error", message: "client failed", timestamp: browserTimestamp})}\n`
    );

    const result = JSON.parse(await readLogs({entries: 10, sources: ["backend", "browser"]})) as {
      entries: Array<{message?: string}>;
    };
    expect(result.entries.map((entry) => entry.message)).toEqual([
      "backend ready",
      "client failed",
    ]);

    const latest = JSON.parse(await lastError({sources: ["browser"]})) as {message?: string};
    expect(latest.message).toBe("client failed");
  });

  it("keeps evaluate and navigate opt-in", async (): Promise<void> => {
    expect(await evaluate({code: "1 + 1"})).toContain("Refused");
    expect(await navigate({path: "/profile"})).toContain("Refused");

    process.env.TERRENO_MCP_EVAL = "1";
    expect(await evaluate({code: "  "})).toBe("No code provided.");
    expect(await navigate({path: "  "})).toBe("No path provided.");
  });

  it("filters durable logs by time and level and reports no error", async (): Promise<void> => {
    const rootLogDir = join(projectRoot, ".terreno", "logs");
    mkdirSync(rootLogDir, {recursive: true});
    const threshold = DateTime.utc();
    writeFileSync(
      join(rootLogDir, "app.log"),
      [
        JSON.stringify({
          level: "error",
          message: "old failure",
          timestamp: threshold.minus({minutes: 1}).toISO(),
        }),
        "plain line without timestamp",
        JSON.stringify({
          level: "info",
          message: "new info",
          timestamp: threshold.plus({milliseconds: 1}).toISO(),
        }),
      ].join("\n")
    );

    const filtered = JSON.parse(
      await readLogs({
        level: "info",
        since: threshold.toISO(),
        sources: ["backend"],
      })
    ) as {entries: Array<{message?: string}>};
    expect(filtered.entries).toHaveLength(1);
    expect(filtered.entries[0]?.message).toBe("new info");
    expect(await lastError({sources: ["backend"]})).toContain("old failure");
    expect(await lastError({sources: ["browser"]})).toContain("No recent error-level entries");
  });

  it("resolves Metro from explicit URL or frontend scripts", (): void => {
    process.env.TERRENO_METRO_URL = "https://metro.example.test/";
    expect(resolveMetroHttpBase()).toBe("https://metro.example.test");

    Reflect.deleteProperty(process.env, "TERRENO_METRO_URL");
    const frontendDir = join(projectRoot, "example-frontend");
    mkdirSync(frontendDir, {recursive: true});
    writeFileSync(
      join(frontendDir, "package.json"),
      JSON.stringify({scripts: {web: "expo start --web --port 9090"}})
    );
    expect(resolveMetroHttpBase()).toBe("http://localhost:9090");
  });
});

interface ScaffoldPlanEntry {
  action: string;
  path: string;
}

interface ScaffoldOutput {
  applied: boolean;
  plan: {entries: ScaffoldPlanEntry[]; postSteps: string[]};
  written: string[];
}

describe("local MCP scaffold_resource", () => {
  let projectRoot: string;
  let previousProjectRoot: string | undefined;

  const NOTE_ARGS = {fields: [{name: "title", required: true, type: "String"}], name: "Note"};

  beforeEach((): void => {
    projectRoot = mkdtempSync(join(tmpdir(), "terreno-scaffold-tool-"));
    previousProjectRoot = process.env.TERRENO_PROJECT_ROOT;
    process.env.TERRENO_PROJECT_ROOT = projectRoot;
    Reflect.deleteProperty(process.env, "TERRENO_MCP_EVAL");
    for (const dir of ["backend", "frontend"]) {
      mkdirSync(join(projectRoot, dir), {recursive: true});
      writeFileSync(join(projectRoot, dir, "package.json"), "{}");
    }
    writeFileSync(join(projectRoot, "package.json"), '{"workspaces":["backend","frontend"]}');
  });

  afterEach((): void => {
    rmSync(projectRoot, {force: true, recursive: true});
    if (previousProjectRoot === undefined) {
      Reflect.deleteProperty(process.env, "TERRENO_PROJECT_ROOT");
    } else {
      process.env.TERRENO_PROJECT_ROOT = previousProjectRoot;
    }
  });

  const call = async (args: Record<string, unknown>) => {
    const result = await handleLocalToolCall("scaffold_resource", args);
    return {
      isError: (result as {isError?: boolean}).isError,
      structured: (result as {structuredContent?: unknown}).structuredContent as ScaffoldOutput,
      text: result.content[0]?.text ?? "",
    };
  };

  it("lists scaffold_resource with an output schema", (): void => {
    const tool = localMcpTools.find((t) => t.name === "scaffold_resource") as
      | {outputSchema?: {properties?: Record<string, unknown>}}
      | undefined;
    expect(tool).toBeDefined();
    expect(Object.keys(tool?.outputSchema?.properties ?? {})).toEqual(
      expect.arrayContaining(["plan", "applied", "written"])
    );
  });

  it("returns the plan and writes nothing by default", async (): Promise<void> => {
    const {isError, structured, text} = await call(NOTE_ARGS);

    expect(isError).toBeFalsy();
    expect(structured.applied).toBe(false);
    expect(structured.written).toEqual([]);
    expect(structured.plan.entries.map((e) => `${e.action} ${e.path}`)).toContain(
      "create backend/src/models/note.ts"
    );
    expect(JSON.parse(text)).toEqual(structured);
    expect(existsSync(join(projectRoot, "backend/src/models/note.ts"))).toBe(false);
  });

  it("applies with dryRun false without TERRENO_MCP_EVAL", async (): Promise<void> => {
    const {structured} = await call({...NOTE_ARGS, dryRun: false});

    expect(structured.applied).toBe(true);
    expect(structured.written).toContain("backend/src/models/note.ts");
    expect(structured.written.some((p) => p.startsWith("backend/src/api/"))).toBe(true);
    expect(structured.written.some((p) => p.includes("test"))).toBe(true);
    expect(
      structured.written.filter((p) => p.startsWith("frontend/")).length
    ).toBeGreaterThanOrEqual(3);
    for (const path of structured.written) {
      expect(existsSync(join(projectRoot, path))).toBe(true);
    }
  });

  it("is idempotent: a second apply writes nothing", async (): Promise<void> => {
    await call({...NOTE_ARGS, dryRun: false});
    const {structured} = await call({...NOTE_ARGS, dryRun: false});

    expect(structured.applied).toBe(true);
    expect(structured.written).toEqual([]);
    const actions = structured.plan.entries.map((e) => e.action);
    expect(actions).not.toContain("create");
    expect(actions).not.toContain("edit");
    expect(actions).not.toContain("conflict");
    expect(
      structured.plan.entries.find((e) => e.path === "backend/src/models/note.ts")?.action
    ).toBe("skip");
  });

  it("refuses to overwrite a differing file unless force is set", async (): Promise<void> => {
    mkdirSync(join(projectRoot, "backend/src/models"), {recursive: true});
    writeFileSync(join(projectRoot, "backend/src/models/note.ts"), "// mine\n");

    const refused = await call({...NOTE_ARGS, dryRun: false});

    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("Refusing to overwrite 1 file(s)");
    expect(readFileSync(join(projectRoot, "backend/src/models/note.ts"), "utf8")).toBe("// mine\n");
    expect(existsSync(join(projectRoot, "backend/src/api/notes.ts"))).toBe(false);

    const forced = await call({...NOTE_ARGS, dryRun: false, force: true});
    expect(forced.structured.applied).toBe(true);
    expect(readFileSync(join(projectRoot, "backend/src/models/note.ts"), "utf8")).not.toBe(
      "// mine\n"
    );
  });

  it("returns validation errors as tool errors", async (): Promise<void> => {
    const {isError, text} = await call({...NOTE_ARGS, name: "note"});

    expect(isError).toBe(true);
    expect(text).toContain("PascalCase");
  });

  it("reports a missing backend and frontend directory", async (): Promise<void> => {
    const empty = mkdtempSync(join(tmpdir(), "terreno-scaffold-empty-"));
    process.env.TERRENO_PROJECT_ROOT = empty;
    try {
      const {isError, text} = await call(NOTE_ARGS);
      expect(isError).toBe(true);
      expect(text).toContain(`Could not find a backend/ and frontend/ directory from ${empty}`);
    } finally {
      rmSync(empty, {force: true, recursive: true});
    }
  });
});
