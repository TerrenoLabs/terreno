import {describe, expect, test} from "bun:test";
import {mkdtemp, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {generateSyncDbSdk} from "@terreno/syncdb/codegen";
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

const LAYOUT_PATH = "frontend/app/(tabs)/_layout.tsx";
const SYNCDB_PATH = "frontend/store/syncdb.ts";

const LAYOUT_WITH_MARKER = `import {Tabs} from "expo-router";
import type React from "react";

const TabLayout: React.FC = () => {
  return (
    <Tabs>
      <Tabs.Screen name="index" options={{title: "Home"}} />
      {/* terreno:tabs */}
      <Tabs.Screen name="profile" options={{title: "Profile"}} />
    </Tabs>
  );
};

export default TabLayout;
`;

const LAYOUT_WITHOUT_MARKER = LAYOUT_WITH_MARKER.replace("      {/* terreno:tabs */}\n", "");

const LAYOUT_WITH_NEITHER = `import {Tabs} from "expo-router";
import type React from "react";

const TabLayout: React.FC = () => {
  return <Tabs>{null}</Tabs>;
};

export default TabLayout;
`;

const project = (files: Record<string, string> = {}): ProjectFiles => ({
  backendDir: "backend",
  frontendDir: "frontend",
  read: (path: string): string | undefined => files[path],
});

const NOTE_FILES = {[LAYOUT_PATH]: LAYOUT_WITH_MARKER};

const frontendEntries = (entries: PlanEntry[]): PlanEntry[] =>
  entries.filter((entry) => entry.path.startsWith("frontend/"));

const entryAt = (entries: PlanEntry[], path: string): PlanEntry => {
  const entry = entries.find((candidate) => candidate.path === path);
  if (!entry) {
    throw new Error(`No plan entry for ${path}`);
  }
  return entry;
};

const contentAt = (entries: PlanEntry[], path: string): string => {
  const entry = entryAt(entries, path);
  expect(entry.action).toBe("create");
  return entry.content ?? "";
};

const LIST_PATH = "frontend/app/(tabs)/notes.tsx";
const FORM_PATH = "frontend/app/notes/new.tsx";
const DETAIL_PATH = "frontend/app/notes/[id].tsx";
const SCREEN_PATHS = [LIST_PATH, FORM_PATH, DETAIL_PATH];

const planNote = (files: Record<string, string> = NOTE_FILES, spec: ResourceSpec = NOTE_SPEC) =>
  planResource({project: project(files), spec});

describe("planResource screens", () => {
  test("plans three screen creates and one layout edit above the marker", () => {
    const plan = planNote();
    const entries = frontendEntries(plan.entries);

    expect(entries.map((entry) => `${entry.action} ${entry.path}`).sort()).toEqual(
      [
        `create ${DETAIL_PATH}`,
        `create ${FORM_PATH}`,
        `create ${LIST_PATH}`,
        `edit ${LAYOUT_PATH}`,
      ].sort()
    );
    const layout = entryAt(entries, LAYOUT_PATH).content ?? "";
    expect(layout).toContain('name="notes"');
    expect(layout).toContain('title: "Notes"');
    expect(layout).toContain('tabBarButtonTestID: "tab-notes"');
    expect(layout.indexOf('name="notes"')).toBeLessThan(layout.indexOf("{/* terreno:tabs */}"));
    expect(layout).toContain("{/* terreno:tabs */}");
  });

  test("the list screen reads the generated hook with loading and empty states", () => {
    const content = contentAt(planNote().entries, LIST_PATH);

    expect(content).toContain("useNotes");
    expect(content).toContain('from "@/store/syncDbSdk"');
    expect(content).toContain('testID="notes-screen"');
    expect(content).toContain("notes-create-button");
    expect(content).toContain("notes-empty");
    expect(content).toContain("notes-item-");
    expect(content).toContain("Spinner");
    expect(content).toContain("export default");
    expect(content).not.toContain("fetch(");
    expect(content).not.toContain("axios");
    expect(content).not.toContain("StyleSheet.create");
    expect(content).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });

  test("the form screen has one field per spec field and a save button", () => {
    const content = contentAt(planNote().entries, FORM_PATH);

    expect(content).toContain("useCreateNote");
    expect(content).toContain("note-form-title-input");
    expect(content).toContain("note-form-done-input");
    expect(content).toContain("note-form-save-button");
    expect(content).toContain("TextField");
    expect(content).toContain("BooleanField");
    expect(content).toContain("export default");
    expect(content).not.toContain("fetch(");
    expect(content).not.toContain("StyleSheet.create");
  });

  test("each field type renders its matching @terreno/ui field", () => {
    const plan = planNote(NOTE_FILES, {
      fields: [
        {name: "count", type: "Number"},
        {name: "dueDate", type: "Date"},
        {name: "author", type: "ObjectId"},
        {name: "title", type: "String"},
      ],
      name: "Note",
    });
    const content = contentAt(plan.entries, FORM_PATH);

    expect(content).toContain("NumberField");
    expect(content).toContain("DateTimeField");
    expect(content).toContain("TextField");
    for (const field of ["count", "dueDate", "author", "title"]) {
      expect(content).toContain(`note-form-${field}-input`);
    }
  });

  test("the form screen mints the _id so the new list row links to its detail screen", () => {
    const content = contentAt(planNote().entries, FORM_PATH);

    expect(content).toContain('import {generateMutationId} from "@terreno/syncdb";');
    expect(content).toContain("const id = generateMutationId();");
    expect(content).toContain("createNote({data: {...toPayload(values), _id: id}, id});");
  });

  test("the detail screen's waiting state does not share the form's root test id", () => {
    const content = contentAt(planNote().entries, DETAIL_PATH);

    expect(content.match(/testID="note-detail-screen"/g)?.length).toBe(1);
    expect(content).toContain('testID="note-detail-loading"');
    expect(content).toContain('testID="note-detail-missing"');
  });

  test("the detail screen reads, updates and deletes with confirmation", () => {
    const content = contentAt(planNote().entries, DETAIL_PATH);

    expect(content).toContain("useNote(");
    expect(content).toContain("useUpdateNote");
    expect(content).toContain("useDeleteNote");
    expect(content).toContain("note-detail-screen");
    expect(content).toContain("note-detail-delete-button");
    expect(content).toContain("withConfirmation");
    expect(content).toContain("note-form-title-input");
    expect(content).not.toContain("fetch(");
  });

  test("names a multi-word resource's files, hooks and test ids", () => {
    const plan = planNote(
      {"frontend/app/(tabs)/_layout.tsx": LAYOUT_WITH_MARKER},
      {fields: [{name: "title", type: "String"}], name: "TodoItem"}
    );

    const list = contentAt(plan.entries, "frontend/app/(tabs)/todo-items.tsx");
    expect(list).toContain("useTodoItems");
    expect(list).toContain("todo-items-screen");
    expect(contentAt(plan.entries, "frontend/app/todo-items/new.tsx")).toContain(
      "useCreateTodoItem"
    );
    expect(contentAt(plan.entries, "frontend/app/todo-items/[id].tsx")).toContain("useTodoItem(");
    expect(entryAt(plan.entries, LAYOUT_PATH).content).toContain('name="todo-items"');
    expect(entryAt(plan.entries, LAYOUT_PATH).content).toContain('title: "Todo Items"');
  });

  test("honors the project's frontend directory", () => {
    const plan = planResource({
      project: {backendDir: "server", frontendDir: "app", read: () => undefined},
      spec: NOTE_SPEC,
    });

    expect(plan.entries.some((entry) => entry.path === "app/app/(tabs)/notes.tsx")).toBe(true);
    expect(plan.entries.some((entry) => entry.path.startsWith("frontend/"))).toBe(false);
  });

  test("planning again over its own output yields only skips for the screens", () => {
    const first = planNote();
    const files: Record<string, string> = {...NOTE_FILES};
    for (const entry of frontendEntries(first.entries)) {
      files[entry.path] = entry.content ?? "";
    }

    const second = planNote(files);

    const entries = frontendEntries(second.entries);
    expect(entries).toHaveLength(4);
    expect(entries.every((entry) => entry.action === "skip")).toBe(true);
    expect(entries.every((entry) => entry.reason === "already up to date")).toBe(true);
  });

  test("a differing screen file is a conflict", () => {
    const plan = planNote({...NOTE_FILES, [LIST_PATH]: "// mine\n"});

    const entry = entryAt(plan.entries, LIST_PATH);
    expect(entry.action).toBe("conflict");
    expect(entry.reason).toBe("exists with different content");
    expect(entryAt(plan.entries, FORM_PATH).action).toBe("create");
  });
});

describe("planResource tab entry", () => {
  test("places the tab before the profile tab when the marker is missing", () => {
    const plan = planNote({[LAYOUT_PATH]: LAYOUT_WITHOUT_MARKER});

    const entry = entryAt(plan.entries, LAYOUT_PATH);
    expect(entry.action).toBe("edit");
    const layout = entry.content ?? "";
    expect(layout.indexOf('name="notes"')).toBeGreaterThan(layout.indexOf('name="index"'));
    expect(layout.indexOf('name="notes"')).toBeLessThan(layout.indexOf('name="profile"'));
  });

  test("reports a manual step when neither the marker nor a profile tab exists", () => {
    const plan = planNote({[LAYOUT_PATH]: LAYOUT_WITH_NEITHER});

    const entry = entryAt(plan.entries, LAYOUT_PATH);
    expect(entry.action).toBe("manual");
    expect(entry.reason).toBe(`Could not find where tabs are declared in ${LAYOUT_PATH}`);
    expect(entry.content).toContain('name="notes"');
  });

  test("the screens are still created when the tab entry is manual", () => {
    const plan = planNote({[LAYOUT_PATH]: LAYOUT_WITH_NEITHER});

    for (const path of SCREEN_PATHS) {
      expect(entryAt(plan.entries, path).action).toBe("create");
    }
  });
});

describe("planResource collection list reminder", () => {
  const manualFor = (plan: {entries: PlanEntry[]}): PlanEntry | undefined =>
    plan.entries.find((entry) => entry.path === SYNCDB_PATH && entry.action === "manual");

  const editFor = (plan: {entries: PlanEntry[]}): PlanEntry | undefined =>
    plan.entries.find((entry) => entry.path === SYNCDB_PATH && entry.action === "edit");

  test("adds the collection to a hand-typed one-line list", () => {
    const plan = planNote({
      ...NOTE_FILES,
      [SYNCDB_PATH]: "// synced\nexport const SYNC_COLLECTIONS: string[] = [];\n",
    });

    expect(manualFor(plan)).toBeUndefined();
    const entry = editFor(plan);
    expect(entry?.content).toBe(
      '// synced\nexport const SYNC_COLLECTIONS: string[] = ["notes"];\n'
    );
    expect(entry?.diff).toContain('+export const SYNC_COLLECTIONS: string[] = ["notes"];');
  });

  test("appends to a list that already has collections, and skips one already listed", () => {
    const appended = editFor(
      planNote({
        ...NOTE_FILES,
        [SYNCDB_PATH]: 'export const SYNC_COLLECTIONS: string[] = ["todos"];\n',
      })
    );
    expect(appended?.content).toBe(
      'export const SYNC_COLLECTIONS: string[] = ["todos", "notes"];\n'
    );

    const listed = planNote({
      ...NOTE_FILES,
      [SYNCDB_PATH]: 'export const SYNC_COLLECTIONS: string[] = ["notes"];\n',
    });
    expect(editFor(listed)).toBeUndefined();
    expect(manualFor(listed)).toBeUndefined();
  });

  test("adds a manual step when the collection list is not a one-line literal", () => {
    const plan = planNote({
      ...NOTE_FILES,
      [SYNCDB_PATH]: "export const SYNC_COLLECTIONS: string[] = [\n  ...extra,\n];\n",
    });

    const entry = manualFor(plan);
    expect(entry).toBeDefined();
    expect(entry?.reason).toContain('Add "notes"');
    expect(entry?.reason).toContain(SYNCDB_PATH);
  });

  test("adds no step when syncdb.ts imports the generated SYNC_COLLECTIONS", () => {
    const plan = planNote({
      ...NOTE_FILES,
      [SYNCDB_PATH]:
        'import {SYNC_COLLECTIONS as SDK_SYNC_COLLECTIONS} from "@/store/syncDbSdk";\nexport const SYNC_COLLECTIONS: string[] = [...SDK_SYNC_COLLECTIONS];\n',
    });

    expect(manualFor(plan)).toBeUndefined();
  });

  test("adds no step when syncdb.ts is unreadable", () => {
    expect(manualFor(planNote())).toBeUndefined();
  });
});

describe("planResource skip screens and sync", () => {
  test("skip screens plans nothing under frontend", () => {
    const plan = planNote(
      {...NOTE_FILES, [SYNCDB_PATH]: "export const SYNC_COLLECTIONS: string[] = [];\n"},
      {...NOTE_SPEC, skip: ["screens"]}
    );

    expect(frontendEntries(plan.entries)).toEqual([]);
  });

  test("skip sync plans no screens and warns", () => {
    const plan = planNote(NOTE_FILES, {...NOTE_SPEC, skip: ["sync"]});

    expect(frontendEntries(plan.entries)).toEqual([]);
    expect(plan.warnings).toContain("Screens need a synced collection; skipped.");
  });

  test("skip screens alone adds no sync warning", () => {
    const plan = planNote(NOTE_FILES, {...NOTE_SPEC, skip: ["screens"]});

    expect(plan.warnings).not.toContain("Screens need a synced collection; skipped.");
  });
});

// Biome with the scaffold frontend's config must leave every screen unchanged, or the next
// lint:fix would turn a rerun's skip into a conflict.
const FRONTEND_CONFIG_DIR = fileURLToPath(
  new URL("../../../create-terreno-app/template/frontend", import.meta.url)
);
const BIOME_BIN = fileURLToPath(new URL("../../../node_modules/.bin/biome", import.meta.url));

const biomeFormat = (path: string, content: string): string => {
  const result = Bun.spawnSync(
    [BIOME_BIN, "format", `--config-path=${FRONTEND_CONFIG_DIR}`, `--stdin-file-path=${path}`],
    {stdin: new TextEncoder().encode(content)}
  );
  if (result.exitCode !== 0) {
    throw new Error(`biome failed: ${result.stderr.toString()}`);
  }
  return result.stdout.toString();
};

describe("planned screens are stable under the scaffold formatter", () => {
  test("biome format changes nothing", () => {
    const plan = planNote({
      ...NOTE_FILES,
      [SYNCDB_PATH]: "export const SYNC_COLLECTIONS: string[] = [];\n",
    });

    for (const path of SCREEN_PATHS) {
      const content = contentAt(plan.entries, path);
      expect(content.length).toBeGreaterThan(0);
      expect(
        biomeFormat(`${FRONTEND_CONFIG_DIR}/${path.replace(/^frontend\//, "")}`, content)
      ).toBe(content);
    }
  });
});

// The screens are placed in a virtual app directory beside the real workspace node_modules, so
// "@terreno/ui", "react" and "expo-router" resolve as they would in an app. "@/store/syncDbSdk"
// is the real generator's output for the same resource.
const virtualRoot = fileURLToPath(new URL("./__virtualFrontend/", import.meta.url));

const NOTES_OPENAPI = {
  components: {
    schemas: {
      CreateNoteBody: {
        properties: {_id: {type: "string"}, done: {type: "boolean"}, title: {type: "string"}},
        required: ["title"],
        type: "object",
      },
      Note: {
        properties: {
          _id: {type: "string"},
          created: {type: "string"},
          done: {type: "boolean"},
          ownerId: {type: "string"},
          title: {type: "string"},
          updated: {type: "string"},
        },
        required: ["_id", "title", "ownerId", "created", "updated"],
        type: "object",
      },
      UpdateNoteBody: {
        properties: {done: {type: "boolean"}, title: {type: "string"}},
        type: "object",
      },
    },
  },
  info: {title: "Example", version: "1.0.0"},
  openapi: "3.0.3",
  paths: {
    "/notes": {
      get: {
        responses: {
          "200": {
            content: {
              "application/json": {
                schema: {
                  properties: {
                    data: {items: {$ref: "#/components/schemas/Note"}, type: "array"},
                  },
                  type: "object",
                },
              },
            },
          },
        },
        "x-terreno-sync": {collection: "notes", scope: "owner"},
      },
      post: {
        requestBody: {
          content: {
            "application/json": {schema: {$ref: "#/components/schemas/CreateNoteBody"}},
          },
        },
      },
    },
    "/notes/{id}": {
      delete: {},
      get: {},
      patch: {
        requestBody: {
          content: {
            "application/json": {schema: {$ref: "#/components/schemas/UpdateNoteBody"}},
          },
        },
      },
    },
  },
};

const COMPILER_OPTIONS: ts.CompilerOptions = {
  baseUrl: virtualRoot,
  esModuleInterop: true,
  jsx: ts.JsxEmit.ReactJSX,
  lib: ["lib.es2022.d.ts", "lib.dom.d.ts"],
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  noEmit: true,
  paths: {"@/*": [`${virtualRoot}*`]},
  skipLibCheck: true,
  strict: true,
  target: ts.ScriptTarget.ES2022,
  types: [],
};

const typeCheck = (virtualFiles: Record<string, string>, checked: string[]): string[] => {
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
    .filter((d) => d.file && checked.includes(d.file.fileName))
    .map((d) => `${d.file?.fileName}: ${ts.flattenDiagnosticMessageText(d.messageText, "\n")}`);
};

describe("planned screens compile", () => {
  test("zero diagnostics against the real @terreno/ui and a generated syncDbSdk", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scaffold-screens-"));
    try {
      const schema = join(dir, "openapi.json");
      await writeFile(schema, JSON.stringify(NOTES_OPENAPI));
      const sdk = await generateSyncDbSdk({format: false, out: join(dir, "syncDbSdk.ts"), schema});

      const plan = planNote();
      const files: Record<string, string> = {[`${virtualRoot}store/syncDbSdk.ts`]: sdk};
      const checked: string[] = [];
      for (const path of SCREEN_PATHS) {
        const fileName = `${virtualRoot}${path.replace(/^frontend\//, "")}`;
        files[fileName] = contentAt(plan.entries, path);
        checked.push(fileName);
      }
      expect(checked).toHaveLength(3);

      expect(typeCheck(files, checked)).toEqual([]);
    } finally {
      await rm(dir, {force: true, recursive: true});
    }
  }, 120_000);
});
