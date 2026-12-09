import {describe, expect, test} from "bun:test";
import {handlePromptRequest} from "../prompts.js";
import type {PlanEntry, ResourcePlan} from "../scaffold/types.js";
import {handleToolCall, tools} from "../tools.js";

const BUILD_APP = `import {TerrenoApp} from "@terreno/api";
// terreno:router-imports

export const buildApp = () =>
  new TerrenoApp({userModel: User})
    .register(userRouter)
    // terreno:routers
    ;
`;

const NOTE_ARGS = {fields: [{name: "title", required: true, type: "String"}], name: "Note"};

const PASS_BUILD_APP =
  "Pass the current contents of backend/src/buildApp.ts in existingFiles to get an exact edit";
const PASS_LAYOUT =
  "Pass the current contents of frontend/app/(tabs)/_layout.tsx in existingFiles to get an exact edit";

const run = async (
  args: Record<string, unknown>
): Promise<{plan: ResourcePlan; text: string; structured: unknown}> => {
  const result = (await handleToolCall("terreno_scaffold_resource", args)) as {
    content: Array<{text: string}>;
    structuredContent?: unknown;
  };
  const text = result.content[0].text;
  return {
    plan: (JSON.parse(text) as {plan: ResourcePlan}).plan,
    structured: result.structuredContent,
    text,
  };
};

const entryAt = (entries: PlanEntry[], path: string): PlanEntry | undefined =>
  entries.find((entry) => entry.path === path);

describe("terreno_scaffold_resource", () => {
  test("is in the tools list with an outputSchema and names the apply paths", () => {
    const tool = tools.find((candidate) => candidate.name === "terreno_scaffold_resource") as
      | (typeof tools)[number]
      | undefined;
    expect(tool).toBeDefined();
    expect(tool?.outputSchema).toBeDefined();
    expect(tool?.description).toContain("scaffold_resource");
    expect(tool?.description).toContain("terreno generate resource");
  });

  test("without existingFiles creates the model and asks for the wiring files", async () => {
    const {plan, structured} = await run(NOTE_ARGS);

    expect(entryAt(plan.entries, "backend/src/models/note.ts")?.action).toBe("create");
    const manualReasons = plan.entries
      .filter((entry) => entry.action === "manual")
      .map((entry) => entry.reason);
    expect(manualReasons).toContain(PASS_BUILD_APP);
    expect(manualReasons).toContain(PASS_LAYOUT);
    expect(plan.warnings).toContain(
      "Plan only: the hosted server cannot see your files. Files listed as create may already exist."
    );
    expect((structured as {plan: ResourcePlan}).plan.entries).toEqual(plan.entries);
  });

  test("manual entries carry the snippet in content", async () => {
    const {plan} = await run(NOTE_ARGS);
    const manual = entryAt(plan.entries, "backend/src/buildApp.ts");
    expect(manual?.action).toBe("manual");
    expect(manual?.content).toContain("noteRouter");
  });

  test("a marked buildApp.ts in existingFiles becomes an edit with a two-line diff", async () => {
    const {plan} = await run({
      ...NOTE_ARGS,
      existingFiles: {"backend/src/buildApp.ts": BUILD_APP},
    });

    const edit = entryAt(plan.entries, "backend/src/buildApp.ts");
    expect(edit?.action).toBe("edit");
    const added = (edit?.diff ?? "")
      .split("\n")
      .filter((line) => line.startsWith("+") && !line.startsWith("+++"));
    expect(added).toHaveLength(2);
    const manual = plan.entries.filter((entry) => entry.action === "manual");
    expect(manual).toHaveLength(1);
    expect(manual[0].reason).toBe(PASS_LAYOUT);
  });

  test("backendDir and frontendDir prefix every path", async () => {
    const {plan} = await run({...NOTE_ARGS, backendDir: "example-backend"});
    expect(entryAt(plan.entries, "example-backend/src/models/note.ts")?.action).toBe("create");
    expect(plan.entries.some((entry) => entry.path.startsWith("backend/"))).toBe(false);
  });

  test("never writes: the same inputs return the same plan", async () => {
    const first = await run(NOTE_ARGS);
    const second = await run(NOTE_ARGS);
    expect(second.plan).toEqual(first.plan);
  });

  test("an invalid name returns a text result with the PascalCase message", async () => {
    const result = await handleToolCall("terreno_scaffold_resource", {
      fields: NOTE_ARGS.fields,
      name: "note",
    });
    expect(result.content[0].text).toContain("PascalCase");
  });
});

describe("terreno_create_crud_feature prompt", () => {
  test("points the agent at the scaffold tool and the CLI first", () => {
    const text = handlePromptRequest("terreno_create_crud_feature", {
      fields: "title:string",
      name: "Product",
    }).messages[0].content.text;
    expect(text).toContain("terreno generate resource");
    expect(text).toContain("terreno_scaffold_resource");
  });
});
