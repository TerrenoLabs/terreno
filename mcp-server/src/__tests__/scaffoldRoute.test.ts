import {describe, expect, test} from "bun:test";
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";
import {dirname, join} from "node:path";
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

const BUILD_APP_WITH_MARKERS = `import {TerrenoApp} from "@terreno/api";
import {userRouter} from "./api/users";
// terreno:router-imports

export const buildApp = () =>
  new TerrenoApp({userModel: User})
    .register(userRouter)
    // terreno:routers
    ;
`;

const SERVER_TODAY = `import {TerrenoApp} from "@terreno/api";
import {todoRouter} from "./api/todos";
import {userRouter} from "./api/users";

new TerrenoApp({userModel: User})
  .register(todoRouter)
  .register(userRouter)
  .start();
`;

const BACKEND_PACKAGE_WITH_ADMIN = JSON.stringify({
  dependencies: {"@terreno/admin-backend": "1.0.0", "@terreno/api": "1.0.0"},
});

const project = (files: Record<string, string> = {}): ProjectFiles => ({
  backendDir: "backend",
  frontendDir: "frontend",
  read: (path: string): string | undefined => files[path],
});

const plan = (spec: ResourceSpec, files: Record<string, string> = {}) =>
  planResource({project: project(files), spec});

const entryAt = (entries: PlanEntry[], path: string): PlanEntry => {
  const entry = entries.find((candidate) => candidate.path === path);
  if (!entry) {
    throw new Error(`No plan entry for ${path}`);
  }
  return entry;
};

const routeContent = (spec: ResourceSpec = NOTE_SPEC, files: Record<string, string> = {}): string =>
  entryAt(plan(spec, files).entries, "backend/src/api/notes.ts").content ?? "";

const addedLines = (diff: string | undefined): string[] =>
  (diff ?? "").split("\n").filter((line) => line.startsWith("+") && !line.startsWith("+++"));

const MARKER_FILES = {
  "backend/package.json": BACKEND_PACKAGE_WITH_ADMIN,
  "backend/src/buildApp.ts": BUILD_APP_WITH_MARKERS,
};

describe("planResource route file", () => {
  test("creates the route and edits the registration file at the markers", () => {
    const result = plan(NOTE_SPEC, MARKER_FILES);

    expect(entryAt(result.entries, "backend/src/api/notes.ts").action).toBe("create");
    const edit = entryAt(result.entries, "backend/src/buildApp.ts");
    expect(edit.action).toBe("edit");
    const lines = (edit.content ?? "").split("\n");
    const importAt = lines.findIndex(
      (line) => line.trim() === 'import {noteRouter} from "./api/notes";'
    );
    expect(importAt).toBeGreaterThan(-1);
    expect(lines[importAt + 1]).toBe("// terreno:router-imports");
    const registerAt = lines.findIndex((line) => line.trim() === ".register(noteRouter)");
    expect(registerAt).toBeGreaterThan(-1);
    expect(lines[registerAt + 1].trim()).toBe("// terreno:routers");
    expect(addedLines(edit.diff)).toHaveLength(2);
  });

  test("uses the three-argument modelRouter with owner filter, sync scope and queryFields", () => {
    const content = routeContent(NOTE_SPEC, MARKER_FILES);

    expect(content).toContain('modelRouter("/notes", Note,');
    expect(content).toContain("OwnerQueryFilter");
    expect(content).toContain('sync: {scope: {type: "owner", field: "ownerId"}}');
    expect(content).toMatch(/^ {2}admin: \{/m);
    expect(content).toContain('queryFields: ["title", "done"]');
    expect(content).toContain('sort: "-created"');
    expect(content).not.toContain("router.use(");
    expect(content).not.toContain("Permissions.IsAny");
  });

  test("pins the owner permission defaults", () => {
    const content = routeContent(NOTE_SPEC, MARKER_FILES);

    expect(content).toContain("create: [Permissions.IsAuthenticated]");
    expect(content).toContain("list: [Permissions.IsAuthenticated]");
    expect(content).toContain("read: [Permissions.IsOwner]");
    expect(content).toContain("update: [Permissions.IsOwner]");
    expect(content).toContain("delete: [Permissions.IsOwner]");
  });

  test("admin block scopes rows with adminOwnedBy and lists the first three fields", () => {
    const content = routeContent(
      {
        fields: [
          {name: "a", type: "String"},
          {name: "b", type: "String"},
          {name: "c", type: "String"},
          {name: "d", type: "String"},
        ],
        name: "Note",
      },
      MARKER_FILES
    );

    expect(content).toContain('adminAccess: {isOwned: adminOwnedBy("ownerId")}');
    expect(content).toMatch(/import \{[^}]*adminOwnedBy[^}]*\} from "@terreno\/admin-backend";/);
    expect(content).toContain('listFields: ["a", "b", "c", "ownerId", "created"]');
    expect(content).toContain('defaultSort: "-created"');
    expect(content).toContain('displayName: "Notes"');
  });

  test("admin display name is the plural in words for a multi-word resource", () => {
    const result = plan(
      {fields: [{name: "title", type: "String"}], name: "TodoItem"},
      MARKER_FILES
    );
    const content = entryAt(result.entries, "backend/src/api/todoItems.ts").content ?? "";

    expect(content).toContain('modelRouter("/todo-items", TodoItem,');
    expect(content).toContain('displayName: "Todo Items"');
    expect(content).toContain("todoItemRouter");
  });

  test("opens with a comment about who can see and change what", () => {
    const content = routeContent(NOTE_SPEC, MARKER_FILES);

    expect(content.trimStart().startsWith("//")).toBe(true);
    expect(content).toContain("admin: true can read and change every user's rows");
  });

  test("preCreate takes ownerId from ctx.user and the file has no casts", () => {
    const content = routeContent(NOTE_SPEC, MARKER_FILES);

    expect(content).toMatch(/preCreate: \(body, ctx\)/);
    expect(content).toContain("ownerId: ctx.user");
    expect(content).not.toMatch(/\bas\b\s+[A-Za-z{(\[]/);
    expect(content).not.toContain(" as ");
  });

  test("a project without @terreno/admin-backend gets no admin block and a warning", () => {
    const files = {
      ...MARKER_FILES,
      "backend/package.json": JSON.stringify({dependencies: {"@terreno/api": "1.0.0"}}),
    };
    const result = plan(NOTE_SPEC, files);
    const content = entryAt(result.entries, "backend/src/api/notes.ts").content ?? "";

    expect(content).not.toMatch(/^ {2}admin: \{/m);
    expect(content).not.toContain("adminOwnedBy");
    expect(result.warnings).toContain(
      "@terreno/admin-backend is not a dependency of backend; skipped the admin entry."
    );
  });

  test("an unreadable backend package.json keeps the admin block", () => {
    const content = routeContent(NOTE_SPEC, {
      "backend/src/buildApp.ts": BUILD_APP_WITH_MARKERS,
    });

    expect(content).toMatch(/^ {2}admin: \{/m);
  });

  test("skip sync and admin leaves both blocks out", () => {
    const content = routeContent({...NOTE_SPEC, skip: ["sync", "admin"]}, MARKER_FILES);

    expect(content).not.toContain("sync:");
    expect(content).not.toMatch(/^ {2}admin: \{/m);
  });

  test("skip sync alone keeps the admin block", () => {
    const content = routeContent({...NOTE_SPEC, skip: ["sync"]}, MARKER_FILES);

    expect(content).not.toContain("sync:");
    expect(content).toMatch(/^ {2}admin: \{/m);
  });

  test("an existing different route file is a conflict", () => {
    const result = plan(NOTE_SPEC, {...MARKER_FILES, "backend/src/api/notes.ts": "// mine\n"});

    const entry = entryAt(result.entries, "backend/src/api/notes.ts");
    expect(entry.action).toBe("conflict");
    expect(entry.reason).toBe("exists with different content");
  });
});

describe("planResource router registration", () => {
  test("edits server.ts in today's scaffold shape when there is no buildApp.ts or marker", () => {
    const result = plan(NOTE_SPEC, {
      "backend/package.json": BACKEND_PACKAGE_WITH_ADMIN,
      "backend/src/server.ts": SERVER_TODAY,
    });

    const edit = entryAt(result.entries, "backend/src/server.ts");
    expect(edit.action).toBe("edit");
    const lines = (edit.content ?? "").split("\n");
    const importAt = lines.indexOf('import {noteRouter} from "./api/notes";');
    expect(importAt).toBeGreaterThan(-1);
    // The import follows the last `from "./api/` line.
    expect(lines[importAt - 1]).toBe('import {userRouter} from "./api/users";');
    const registerAt = lines.findIndex((line) => line.trim() === ".register(noteRouter)");
    expect(lines[registerAt - 1].trim()).toBe(".register(userRouter)");
    expect(addedLines(edit.diff)).toHaveLength(2);
  });

  test("prefers buildApp.ts over server.ts when both exist", () => {
    const result = plan(NOTE_SPEC, {
      ...MARKER_FILES,
      "backend/src/server.ts": SERVER_TODAY,
    });

    expect(entryAt(result.entries, "backend/src/buildApp.ts").action).toBe("edit");
    expect(result.entries.some((entry) => entry.path === "backend/src/server.ts")).toBe(false);
  });

  test("manual entry carrying both lines when there are no markers and no userRouter", () => {
    const result = plan(NOTE_SPEC, {
      "backend/src/buildApp.ts": "export const buildApp = () => undefined;\n",
    });

    const manual = entryAt(result.entries, "backend/src/buildApp.ts");
    expect(manual.action).toBe("manual");
    expect(manual.reason).toBe(
      "Could not find where routers are registered in backend/src/buildApp.ts"
    );
    expect(manual.content).toContain('import {noteRouter} from "./api/notes";');
    expect(manual.content).toContain(".register(noteRouter)");
    expect(result.entries.filter((entry) => entry.action === "edit")).toHaveLength(0);
  });

  test("manual entry at buildApp.ts when no registration file is readable", () => {
    const result = plan(NOTE_SPEC, {});

    const manual = entryAt(result.entries, "backend/src/buildApp.ts");
    expect(manual.action).toBe("manual");
    expect(manual.reason).toBe("backend/src/buildApp.ts not found");
    expect(manual.content).toContain('import {noteRouter} from "./api/notes";');
    expect(manual.content).toContain(".register(noteRouter)");
  });

  test("a partial project asks for the file contents instead", () => {
    const result = planResource({
      project: {...project(), partial: true},
      spec: NOTE_SPEC,
    });

    const manual = entryAt(result.entries, "backend/src/buildApp.ts");
    expect(manual.action).toBe("manual");
    expect(manual.reason).toBe(
      "Pass the current contents of backend/src/buildApp.ts in existingFiles to get an exact edit"
    );
  });

  test("skips when the registration file already imports and registers the router", () => {
    const registered = BUILD_APP_WITH_MARKERS.replace(
      "// terreno:router-imports",
      'import {noteRouter} from "./api/notes";\n// terreno:router-imports'
    ).replace("// terreno:routers", ".register(noteRouter)\n    // terreno:routers");
    const result = plan(NOTE_SPEC, {...MARKER_FILES, "backend/src/buildApp.ts": registered});

    expect(entryAt(result.entries, "backend/src/buildApp.ts").action).toBe("skip");
  });

  test("honors a custom backend directory", () => {
    const result = planResource({
      project: {
        backendDir: "server",
        frontendDir: "app",
        read: (path) => (path === "server/src/buildApp.ts" ? BUILD_APP_WITH_MARKERS : undefined),
      },
      spec: NOTE_SPEC,
    });

    expect(entryAt(result.entries, "server/src/api/notes.ts").action).toBe("create");
    expect(entryAt(result.entries, "server/src/buildApp.ts").action).toBe("edit");
  });
});

// Planned files sit beside a copy of the example app's modelPlugins so "@terreno/api" and
// "mongoose" resolve through the workspace node_modules exactly as they would in an app.
const virtualRoot = fileURLToPath(new URL("./__virtualRouteBackend/", import.meta.url));
const MODEL_PLUGINS_SOURCE = readFileSync(
  fileURLToPath(new URL("../../../example-backend/src/models/modelPlugins.ts", import.meta.url)),
  "utf8"
);
const USER_TYPES = `export interface UserDocument {
  _id: string;
  admin: boolean;
  email: string;
  id: string;
}
`;
// What a scaffolded app registers once, so `ctx.user` is typed without a cast.
const EXPRESS_USER = `import type {} from "@terreno/api/expressUser";
export {};
`;
const TERRENO_REGISTER = `import type {UserDocument} from "./models/userTypes";
declare module "@terreno/api" {
  interface TerrenoRegister {
    user: UserDocument;
  }
}
`;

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

describe("planned route compiles", () => {
  test("route, model and types produce zero diagnostics against the real @terreno/api", () => {
    const result = plan(NOTE_SPEC, MARKER_FILES);
    const files: Record<string, string> = {
      [`${virtualRoot}src/models/modelPlugins.ts`]: MODEL_PLUGINS_SOURCE,
      [`${virtualRoot}src/types/models/userTypes.ts`]: USER_TYPES,
      [`${virtualRoot}src/types/terrenoRegister.ts`]: TERRENO_REGISTER,
      [`${virtualRoot}src/types/expressUser.ts`]: EXPRESS_USER,
    };
    const wanted = [
      "backend/src/api/notes.ts",
      "backend/src/models/note.ts",
      "backend/src/types/models/noteTypes.ts",
    ];
    for (const path of wanted) {
      files[`${virtualRoot}${path.replace(/^backend\//, "")}`] =
        entryAt(result.entries, path).content ?? "";
    }

    expect(typeCheck(files)).toEqual([]);
  }, 120_000);
});

// Biome with the scaffold backend's config must leave the route file unchanged, or the next
// lint:fix would turn a rerun's skip into a conflict.
const BACKEND_CONFIG_DIR = fileURLToPath(
  new URL("../../../create-terreno-app/template/backend", import.meta.url)
);
const biomeBin = (): string =>
  join(
    dirname(createRequire(import.meta.url).resolve("@biomejs/biome/package.json")),
    "..",
    "..",
    ".bin",
    "biome"
  );

const biomeFormat = (path: string, content: string): string => {
  const result = Bun.spawnSync(
    [biomeBin(), "format", `--config-path=${BACKEND_CONFIG_DIR}`, `--stdin-file-path=${path}`],
    {stdin: new TextEncoder().encode(content)}
  );
  if (result.exitCode !== 0) {
    throw new Error(`biome failed: ${result.stderr.toString()}`);
  }
  return result.stdout.toString();
};

describe("planned route is stable under the scaffold formatter", () => {
  test("biome format changes nothing", () => {
    const content = routeContent(NOTE_SPEC, MARKER_FILES);
    expect(content.length).toBeGreaterThan(0);

    expect(biomeFormat(`${BACKEND_CONFIG_DIR}/src/api/notes.ts`, content)).toBe(content);
  });
});
