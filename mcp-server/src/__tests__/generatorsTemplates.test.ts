import {describe, expect, test} from "bun:test";
import {planResource} from "../scaffold/planResource.js";
import type {ProjectFiles} from "../scaffold/types.js";
import {generateModel, generateRoute, generateScreen, handleToolCall} from "../tools.js";

const LAYOUT = `import {Tabs} from "expo-router";
import type React from "react";

const TabLayout: React.FC = () => {
  return (
    <Tabs>
      <Tabs.Screen name="index" options={{title: "Home"}} />
      {/* terreno:tabs */}
    </Tabs>
  );
};

export default TabLayout;
`;

const project: ProjectFiles = {
  backendDir: "backend",
  frontendDir: "frontend",
  read: (path: string): string | undefined =>
    path === "frontend/app/(tabs)/_layout.tsx" ? LAYOUT : undefined,
};

describe("generateModel uses the current templates", () => {
  const model = generateModel({
    fields: [{name: "title", required: true, type: "String"}],
    hasOwner: true,
    name: "Note",
  });

  test("imports plugins from ./modelPlugins and is strict with descriptions", () => {
    expect(model).toContain('from "./modelPlugins"');
    expect(model).toContain('strict: "throw"');
    expect(model).toContain("description:");
  });

  test("does not import addDefaultPlugins from @terreno/api", () => {
    expect(model).not.toMatch(/import\s*\{[^}]*addDefaultPlugins[^}]*\}\s*from\s*"@terreno\/api"/);
  });

  test("appends the types file under a divider", () => {
    expect(model).toContain("// --- src/types/models/noteTypes.ts ---");
  });

  test("emits ownerId only when hasOwner, never syncPlugin", () => {
    expect(model).toContain("ownerId");
    expect(model).not.toContain("syncPlugin");
    const lone = generateModel({fields: [{name: "title", type: "String"}], name: "Note"});
    expect(lone).not.toContain("ownerId");
    expect(lone).not.toContain("syncPlugin");
  });

  test("passes an Array field through without throwing", () => {
    const out = generateModel({fields: [{name: "tags", type: "Array"}], name: "Note"});
    expect(out).toContain("tags: {");
    expect(out).toContain("type: Array");
    expect(out).toContain("tags?: unknown[]");
  });

  test("accepts and ignores softDelete", () => {
    const out = generateModel({
      fields: [{name: "title", type: "String"}],
      name: "Note",
      softDelete: true,
    });
    expect(out).toContain('from "./modelPlugins"');
  });
});

describe("generateRoute uses the current templates", () => {
  test("owner filtered route uses the three-argument form", () => {
    const out = generateRoute({modelName: "Note", ownerFiltered: true, routePath: "/notes"});
    expect(out).toContain('modelRouter("/notes", Note,');
    expect(out).toContain("OwnerQueryFilter");
    expect(out).not.toContain("router.use(");
    expect(out).not.toContain("sync:");
    expect(out).not.toContain("Permissions.IsAny");
  });

  test("without ownerFiltered there is no owner filter and all permissions are IsAuthenticated", () => {
    const out = generateRoute({modelName: "Note", routePath: "/notes"});
    expect(out).not.toContain("OwnerQueryFilter");
    expect(out).not.toContain("router.use(");
    expect(out).not.toContain("Permissions.IsAny");
    expect(out.match(/Permissions\.IsAuthenticated/g)?.length ?? 0).toBeGreaterThanOrEqual(5);
  });
});

describe("generateScreen uses the current templates", () => {
  const list = generateScreen({modelName: "Note", name: "NoteList", type: "list"});

  test("list screen uses the generated hook", () => {
    expect(list).toContain("useNotes");
    expect(list).toContain('from "@/store/syncDbSdk"');
  });

  test("starts with the synced collection comment", () => {
    const [first] = list.split("\n");
    expect(first).toContain('Needs a synced collection "notes"');
    expect(first).toContain("terreno generate resource Note");
  });

  test("list screen minus its first line equals the planResource list screen", () => {
    const plan = planResource({
      project,
      spec: {
        fields: [
          {name: "title", required: true, type: "String"},
          {default: "false", name: "done", type: "Boolean"},
        ],
        name: "Note",
      },
    });
    const entry = plan.entries.find((e) => e.path === "frontend/app/(tabs)/notes.tsx");
    const generated = generateScreen({
      fields: ["title", "done"],
      modelName: "Note",
      name: "NoteList",
      type: "list",
    });
    expect(generated.split("\n").slice(1).join("\n")).toBe(entry?.content ?? "");
  });

  test("detail and form screens carry the comment and use the hook", () => {
    for (const type of ["detail", "form"] as const) {
      const out = generateScreen({fields: ["title"], modelName: "Note", name: "NoteX", type});
      expect(out.split("\n")[0]).toContain('Needs a synced collection "notes"');
      expect(out).toContain('from "@/store/syncDbSdk"');
    }
  });

  test("empty screen is unchanged", () => {
    expect(generateScreen({name: "Blank", type: "empty"})).toBe(`import React from "react";
import { Box, Page, Text } from "@terreno/ui";

const BlankScreen: React.FC = () => {
  return (
    <Page navigation={undefined} title="Blank">
      <Box padding={4}>
        <Text>Content goes here</Text>
      </Box>
    </Page>
  );
};

export default BlankScreen;
`);
  });
});

describe("tool handlers emit the new templates", () => {
  const text = (r: unknown): string =>
    (r as {content: Array<{text: string}>}).content.map((c) => c.text).join("\n");

  test("terreno_generate_model and route", async () => {
    const model = text(
      await handleToolCall("terreno_generate_model", {
        fields: [{name: "title", type: "String"}],
        name: "Note",
      })
    );
    expect(model).toContain('from "./modelPlugins"');
    const route = text(
      await handleToolCall("terreno_generate_route", {modelName: "Note", routePath: "/notes"})
    );
    expect(route).toContain('modelRouter("/notes", Note,');
    expect(route).not.toContain("router.use(");
  });
});
