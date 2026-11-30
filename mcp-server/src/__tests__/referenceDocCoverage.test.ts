import {describe, expect, test} from "bun:test";
import {readFileSync} from "node:fs";
import {fileURLToPath} from "node:url";
import {bootstrapTools} from "../bootstrap.js";
import {LOCAL_TOOL_NAMES} from "../local/localToolNames.js";
import {tools} from "../tools.js";

const referencePath = fileURLToPath(
  new URL("../../../docs/reference/mcp-server.md", import.meta.url)
);

/** Level-3 headings of the MCP reference page, so each tool has a section agents can find. */
const readSectionHeadings = (): string[] => {
  return readFileSync(referencePath, "utf-8")
    .split("\n")
    .filter((line) => line.startsWith("### "))
    .map((line) => line.slice(4));
};

/** A heading names a tool when the name appears as a whole identifier, not inside a longer one. */
const headingNamesTool = (heading: string, toolName: string): boolean => {
  return new RegExp(`(^|[^A-Za-z0-9_])${toolName}($|[^A-Za-z0-9_])`).test(heading);
};

const findUndocumented = (toolNames: readonly string[]): string[] => {
  const headings = readSectionHeadings();
  return toolNames.filter((name) => !headings.some((heading) => headingNamesTool(heading, name)));
};

describe("docs/reference/mcp-server.md tool coverage", () => {
  test("every hosted tool has a ### section", () => {
    expect(findUndocumented(tools.map((tool) => tool.name))).toEqual([]);
  });

  test("every bootstrap tool has a ### section", () => {
    expect(findUndocumented(bootstrapTools.map((tool) => tool.name))).toEqual([]);
  });

  test("every local tool has a ### section", () => {
    expect(findUndocumented(LOCAL_TOOL_NAMES)).toEqual([]);
  });

  test("a tool name only inside a longer identifier does not count", () => {
    expect(headingNamesTool("terreno_get_update_note", "terreno_get_update_note")).toBe(true);
    expect(headingNamesTool("`read_logs` / `last_error`", "last_error")).toBe(true);
    expect(headingNamesTool("read_local_storage", "read_local")).toBe(false);
  });
});
