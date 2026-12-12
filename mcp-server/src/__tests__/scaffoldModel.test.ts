import {describe, expect, test} from "bun:test";
import {readFileSync} from "node:fs";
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

const emptyProject = (files: Record<string, string> = {}): ProjectFiles => ({
  backendDir: "backend",
  frontendDir: "frontend",
  read: (path: string): string | undefined => files[path],
});

// Every T1 assertion looks only at the model and types directories, so it stays true once the
// route, test and screen parts are filled in by later tasks.
const modelEntries = (entries: PlanEntry[]): PlanEntry[] =>
  entries.filter(
    (entry) =>
      entry.path.startsWith("backend/src/models/") || entry.path.startsWith("backend/src/types/")
  );

const entryAt = (entries: PlanEntry[], path: string): PlanEntry => {
  const entry = entries.find((candidate) => candidate.path === path);
  if (!entry) {
    throw new Error(`No plan entry for ${path}`);
  }
  return entry;
};

const addedLines = (diff: string | undefined): string[] =>
  (diff ?? "").split("\n").filter((line) => line.startsWith("+") && !line.startsWith("+++"));

describe("planResource model and types", () => {
  test("plans exactly the types and model files as creates for an empty project", () => {
    const plan = planResource({project: emptyProject(), spec: NOTE_SPEC});

    const entries = modelEntries(plan.entries);
    expect(entries.map((entry) => `${entry.action} ${entry.path}`).sort()).toEqual([
      "create backend/src/models/note.ts",
      "create backend/src/types/models/noteTypes.ts",
    ]);
    expect(plan.resource).toEqual({collection: "notes", name: "Note", routePath: "/notes"});
    expect(plan.postSteps).toEqual(["bun run sdk"]);
  });

  test("the model has syncPlugin, strict throw, a description per field and local plugins", () => {
    const plan = planResource({project: emptyProject(), spec: NOTE_SPEC});
    const content = entryAt(plan.entries, "backend/src/models/note.ts").content ?? "";

    expect(content).toContain("syncPlugin");
    expect(content).toContain('strict: "throw"');
    // title, done, plus _id and ownerId.
    expect(content.match(/description:/g)?.length).toBe(4);
    expect(content).toContain('from "./modelPlugins"');
    expect(content).not.toMatch(/addDefaultPlugins[^;]*from "@terreno\/api"/);
    expect(content).not.toMatch(/\baddDefaultPlugins\b[\s\S]{0,40}@terreno\/api/);
  });

  test("the types file declares Methods, Statics, Model and Document with a string _id", () => {
    const plan = planResource({project: emptyProject(), spec: NOTE_SPEC});
    const content = entryAt(plan.entries, "backend/src/types/models/noteTypes.ts").content ?? "";

    expect(content).toContain("NoteMethods");
    expect(content).toContain("NoteStatics");
    expect(content).toContain("export interface NoteModel");
    expect(content).toContain("export interface NoteDocument");
    expect(content).toContain("_id: string;");
    for (const field of ["ownerId", "created", "updated", "deleted", "title", "done"]) {
      expect(content).toContain(`${field}`);
    }
  });

  test("skip sync leaves syncPlugin out of the model", () => {
    const plan = planResource({
      project: emptyProject(),
      spec: {...NOTE_SPEC, skip: ["sync"]},
    });
    const content = entryAt(plan.entries, "backend/src/models/note.ts").content ?? "";

    expect(content).not.toContain("syncPlugin");
  });

  test("edits models/index.ts with one added export line when the file exists", () => {
    const original = 'export * from "./user";\n';
    const plan = planResource({
      project: emptyProject({"backend/src/models/index.ts": original}),
      spec: NOTE_SPEC,
    });

    const entry = entryAt(plan.entries, "backend/src/models/index.ts");
    expect(entry.action).toBe("edit");
    expect((entry.content ?? "").trimEnd().endsWith('export * from "./note";')).toBe(true);
    expect(addedLines(entry.diff)).toHaveLength(1);
  });

  test("edits types/models/index.ts with one added export line when the file exists", () => {
    const plan = planResource({
      project: emptyProject({
        "backend/src/types/models/index.ts": 'export * from "./userTypes";\n',
      }),
      spec: NOTE_SPEC,
    });

    const entry = entryAt(plan.entries, "backend/src/types/models/index.ts");
    expect(entry.action).toBe("edit");
    expect((entry.content ?? "").trimEnd().endsWith('export * from "./noteTypes";')).toBe(true);
    expect(addedLines(entry.diff)).toHaveLength(1);
  });

  test("plans no index edits when the index files do not exist", () => {
    const plan = planResource({project: emptyProject(), spec: NOTE_SPEC});

    expect(plan.entries.some((entry) => entry.path.endsWith("/index.ts"))).toBe(false);
  });

  test("planning again over its own output yields only skips", () => {
    const first = planResource({
      project: emptyProject({
        "backend/src/models/index.ts": 'export * from "./user";\n',
        "backend/src/types/models/index.ts": 'export * from "./userTypes";\n',
      }),
      spec: NOTE_SPEC,
    });
    const files: Record<string, string> = {};
    for (const entry of modelEntries(first.entries)) {
      files[entry.path] = entry.content ?? "";
    }

    const second = planResource({project: emptyProject(files), spec: NOTE_SPEC});

    const entries = modelEntries(second.entries);
    expect(entries).toHaveLength(4);
    expect(entries.every((entry) => entry.action === "skip")).toBe(true);
    expect(entries.every((entry) => entry.reason === "already up to date")).toBe(true);
  });

  test("a differing model file is a conflict", () => {
    const plan = planResource({
      project: emptyProject({"backend/src/models/note.ts": "// mine\n"}),
      spec: NOTE_SPEC,
    });

    const entry = entryAt(plan.entries, "backend/src/models/note.ts");
    expect(entry.action).toBe("conflict");
    expect(entry.reason).toBe("exists with different content");
    expect(entryAt(plan.entries, "backend/src/types/models/noteTypes.ts").action).toBe("create");
  });

  test("names a multi-word resource TodoItem", () => {
    const plan = planResource({
      project: emptyProject(),
      spec: {fields: [{name: "title", type: "String"}], name: "TodoItem"},
    });

    expect(
      modelEntries(plan.entries)
        .map((entry) => entry.path)
        .sort()
    ).toEqual(["backend/src/models/todoItem.ts", "backend/src/types/models/todoItemTypes.ts"]);
    expect(plan.resource).toEqual({
      collection: "todo-items",
      name: "TodoItem",
      routePath: "/todo-items",
    });
  });

  test("honors the project's backend directory", () => {
    const plan = planResource({
      project: {backendDir: "server", frontendDir: "app", read: () => undefined},
      spec: NOTE_SPEC,
    });

    expect(plan.entries.some((entry) => entry.path === "server/src/models/note.ts")).toBe(true);
    expect(plan.entries.some((entry) => entry.path.startsWith("backend/"))).toBe(false);
  });
});

describe("planResource validation", () => {
  const plan = (spec: ResourceSpec): (() => unknown) => {
    return () => planResource({project: emptyProject(), spec});
  };
  const title = {name: "title", type: "String" as const};

  test("rejects a lowercase resource name", () => {
    expect(plan({fields: [title], name: "note"})).toThrow(
      "Resource name must be PascalCase, for example Note"
    );
  });

  test("rejects the User resource", () => {
    expect(plan({fields: [title], name: "User"})).toThrow("User is managed by the framework");
  });

  test("rejects an empty field list", () => {
    expect(plan({fields: [], name: "Note"})).toThrow("Pass at least one field");
  });

  test("rejects reserved field names", () => {
    for (const name of ["_id", "id", "ownerId", "created", "updated", "deleted"]) {
      expect(plan({fields: [{name, type: "String"}], name: "Note"})).toThrow(
        `Field "${name}" is reserved`
      );
    }
  });

  test("rejects a field listed twice", () => {
    expect(plan({fields: [title, title], name: "Note"})).toThrow('Field "title" is listed twice');
  });

  test("rejects an unknown field type", () => {
    const spec = {fields: [{name: "tags", type: "Array"}], name: "Note"} as unknown as ResourceSpec;
    expect(plan(spec)).toThrow(
      'Unknown field type "Array". Use String, Number, Boolean, Date or ObjectId'
    );
  });

  test("rejects field names that are not camelCase", () => {
    for (const name of ["my-field", "1x", "MyField"]) {
      expect(plan({fields: [{name, type: "String"}], name: "Note"})).toThrow(
        "Field name must be camelCase, for example dueDate"
      );
    }
  });

  test("rejects ref on a non-ObjectId field", () => {
    expect(plan({fields: [{name: "owner", ref: "User", type: "String"}], name: "Note"})).toThrow(
      'Field "owner": ref needs type ObjectId'
    );
  });

  test("accepts ref on an ObjectId field and emits it", () => {
    const result = planResource({
      project: emptyProject(),
      spec: {fields: [{name: "author", ref: "Person", type: "ObjectId"}], name: "Note"},
    });

    expect(entryAt(result.entries, "backend/src/models/note.ts").content).toContain('"Person"');
  });
});

describe("scaffold package wiring", () => {
  const packageJson = JSON.parse(
    readFileSync(fileURLToPath(new URL("../../package.json", import.meta.url)), "utf8")
  ) as {
    devDependencies?: Record<string, string>;
    dependencies?: Record<string, string>;
    exports?: Record<string, unknown>;
  };

  test("exports @terreno/mcp/scaffold", () => {
    expect(packageJson.exports?.["./scaffold"]).toBeDefined();
  });

  test("declares the devDependencies the scaffold tests need", () => {
    const all = {...packageJson.dependencies, ...packageJson.devDependencies};
    for (const name of [
      "@terreno/api",
      "@terreno/syncdb",
      "supertest",
      "passport-local-mongoose",
    ]) {
      expect(all[name]).toBeDefined();
    }
  });
});

// Planned files are placed beside a copy of the example app's modelPlugins so "@terreno/api" and
// "mongoose" resolve through the workspace node_modules exactly as they would in an app.
const virtualRoot = fileURLToPath(new URL("./__virtualBackend/", import.meta.url));
const MODEL_PLUGINS_SOURCE = readFileSync(
  fileURLToPath(new URL("../../../example-backend/src/models/modelPlugins.ts", import.meta.url)),
  "utf8"
);

const COMPILER_OPTIONS: ts.CompilerOptions = {
  esModuleInterop: true,
  lib: ["lib.es2022.d.ts"],
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  noEmit: true,
  skipLibCheck: true,
  strict: true,
  target: ts.ScriptTarget.ES2022,
  types: [],
};

const typeCheck = (virtualFiles: Record<string, string>): string[] => {
  const host = ts.createCompilerHost(COMPILER_OPTIONS);
  const {directoryExists, fileExists, getSourceFile, readFile} = host;
  // Module resolution skips directories that do not exist on disk, so virtual files need their
  // directories reported as present.
  host.directoryExists = (dirName): boolean =>
    Object.keys(virtualFiles).some((fileName) => fileName.startsWith(`${dirName}/`)) ||
    (directoryExists?.(dirName) ?? false);
  host.fileExists = (fileName): boolean => fileName in virtualFiles || fileExists(fileName);
  host.readFile = (fileName): string | undefined => virtualFiles[fileName] ?? readFile(fileName);
  host.getSourceFile = (fileName, languageVersion, onError, shouldCreate) =>
    fileName in virtualFiles
      ? ts.createSourceFile(fileName, virtualFiles[fileName], languageVersion, true)
      : getSourceFile(fileName, languageVersion, onError, shouldCreate);
  const program = ts.createProgram({
    host,
    options: COMPILER_OPTIONS,
    rootNames: Object.keys(virtualFiles),
  });
  return ts
    .getPreEmitDiagnostics(program)
    .filter((d) => !d.file || d.file.fileName in virtualFiles)
    .map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
};

describe("planned model and types compile", () => {
  test("zero diagnostics against the real @terreno/api and mongoose", () => {
    const plan = planResource({
      project: emptyProject(),
      spec: {
        fields: [
          {name: "title", required: true, type: "String", unique: true},
          {default: "false", name: "done", type: "Boolean"},
          {name: "count", type: "Number"},
          {name: "dueDate", type: "Date"},
          {name: "author", ref: "User", type: "ObjectId"},
        ],
        name: "Note",
      },
    });
    const files: Record<string, string> = {
      [`${virtualRoot}src/models/modelPlugins.ts`]: MODEL_PLUGINS_SOURCE,
    };
    for (const entry of modelEntries(plan.entries)) {
      files[`${virtualRoot}${entry.path.replace(/^backend\//, "")}`] = entry.content ?? "";
    }

    expect(typeCheck(files)).toEqual([]);
  }, 120_000);
});

// Biome with the scaffold backend's config must leave every planned file unchanged, or the
// next lint:fix would turn a rerun's skip into a conflict.
const BACKEND_CONFIG_DIR = fileURLToPath(
  new URL("../../../create-terreno-app/template/backend", import.meta.url)
);
const BIOME_BIN = fileURLToPath(new URL("../../../node_modules/.bin/biome", import.meta.url));

const biomeFormat = (path: string, content: string): string => {
  const result = Bun.spawnSync(
    [BIOME_BIN, "format", `--config-path=${BACKEND_CONFIG_DIR}`, `--stdin-file-path=${path}`],
    {stdin: new TextEncoder().encode(content)}
  );
  if (result.exitCode !== 0) {
    throw new Error(`biome failed: ${result.stderr.toString()}`);
  }
  return result.stdout.toString();
};

describe("planned files are stable under the scaffold formatter", () => {
  test("biome format changes nothing", () => {
    const plan = planResource({
      project: emptyProject({
        "backend/src/models/index.ts": 'export * from "./user";\n',
        "backend/src/types/models/index.ts": 'export * from "./userTypes";\n',
      }),
      spec: NOTE_SPEC,
    });
    const created = plan.entries.filter(
      (entry) => entry.action === "create" || entry.action === "edit"
    );
    expect(created.length).toBeGreaterThanOrEqual(4);

    for (const entry of modelEntries(created)) {
      const formatted = biomeFormat(
        `${BACKEND_CONFIG_DIR}/${entry.path.replace(/^backend\//, "")}`,
        entry.content ?? ""
      );
      expect(formatted).toBe(entry.content ?? "");
    }
  });
});
