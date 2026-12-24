/**
 * Per-tool MCP OAuth grants: with `mcpOAuth.grants: "perTool"`, every MCP tool is its own
 * permission, so the person approving a connection can choose tool by tool.
 */
import type {McpOAuthGrant} from "./oauthMetadata";
import {getAllMCPTools, type MCPToolDefinition} from "./toolGenerator";

/** The `mcpOAuth.grants` value that offers one grant per MCP tool. */
export const PER_TOOL_GRANTS = "perTool";

/** Prefix of the scope a tool gets when it does not declare its own. */
export const MCP_TOOL_SCOPE_PREFIX = "mcp:tool:";

/** The scope that unlocks `tool` under per-tool grants: its own `scope`, or `mcp:tool:<name>`. */
export const mcpToolScope = (tool: Pick<MCPToolDefinition, "name" | "scope">): string =>
  tool.scope ?? `${MCP_TOOL_SCOPE_PREFIX}${tool.name}`;

/**
 * One grant per tool scope, in tool order. Tools that share a declared `scope` share a grant,
 * labelled with every tool name; it is a write grant when any of them writes.
 */
export const mcpToolGrants = (
  tools: readonly Pick<MCPToolDefinition, "access" | "description" | "name" | "scope">[]
): McpOAuthGrant[] => {
  const byScope = new Map<string, {names: string[]; descriptions: string[]; write: boolean}>();
  for (const tool of tools) {
    const scope = mcpToolScope(tool);
    const entry = byScope.get(scope) ?? {descriptions: [], names: [], write: false};
    entry.names.push(tool.name);
    if (tool.description) {
      entry.descriptions.push(tool.description);
    }
    entry.write ||= tool.access !== "read";
    byScope.set(scope, entry);
  }
  return [...byScope].map(([scope, {names, descriptions, write}]) => ({
    access: write ? "write" : "read",
    ...(descriptions.length === 1 ? {description: descriptions[0]} : {}),
    label: names.join(", "),
    scope,
  }));
};

/** Live grant source over the tools registered right now. */
export const registeredToolGrants = (): McpOAuthGrant[] => mcpToolGrants(getAllMCPTools());
