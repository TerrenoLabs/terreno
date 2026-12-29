/**
 * Grant enforcement for MCP OAuth tokens: decides which tools a token may see and call from the
 * scopes it was granted and the app's resolved `mcpOAuth.grants`.
 */
import type {RequestCredential} from "../requestContext";
import type {McpOAuthGrant} from "./oauthMetadata";
import type {MCPToolDefinition} from "./toolGenerator";
import {mcpToolScope} from "./toolGrants";

/** Scopes of the `readOnly` / `readWrite` presets, still honored on tokens under per-tool grants. */
const UMBRELLA_SCOPES: Record<string, "read" | "write"> = {
  "mcp:read": "read",
  "mcp:write": "write",
};

export interface CanUseMcpToolOptions {
  /** The tool being listed or called. Only its `access`, `name` and `scope` are read. */
  tool: Pick<MCPToolDefinition, "access" | "name" | "scope">;
  /** How the caller authenticated. Only `oauth` credentials are limited by grants. */
  credential: RequestCredential | undefined;
  /** Scopes on the caller's OAuth access token. */
  tokenScopes: string[] | undefined;
  /** Resolved `mcpOAuth.grants`, or undefined when the app does not enforce grants. */
  grants: McpOAuthGrant[] | undefined;
  /** True with `grants: "perTool"`. */
  perToolGrants?: boolean;
}

/**
 * True when the caller may see and call `tool`.
 *
 * - Credentials other than an OAuth token, and apps without `grants`, may use every tool.
 * - A tool that declares `scope` requires exactly that scope on the token.
 * - A `read` tool needs a granted scope whose grant has `read` or `write` access (write implies
 *   read); a `write` tool needs a granted scope whose grant has `write` access.
 * - Token scopes that match no grant (for example the legacy `mcp` scope) allow nothing.
 * - With per-tool grants, a tool needs its own scope (`mcp:tool:<name>` or its declared `scope`),
 *   so one granted tool never unlocks another. Tokens issued before an app switched from the
 *   `readOnly` / `readWrite` presets keep their `mcp:read` / `mcp:write` reach until they lapse;
 *   new authorizations cannot request those scopes, because they are no longer advertised.
 */
export const canUseMcpTool = ({
  tool,
  credential,
  tokenScopes,
  grants,
  perToolGrants,
}: CanUseMcpToolOptions): boolean => {
  if (credential !== "oauth" || !grants) {
    return true;
  }
  const scopes = tokenScopes ?? [];
  if (perToolGrants) {
    if (scopes.includes(mcpToolScope(tool))) {
      return true;
    }
    // A tool with its own scope never accepted the umbrella scopes, so it still doesn't.
    if (tool.scope) {
      return false;
    }
    const umbrella = scopes.map((scope) => UMBRELLA_SCOPES[scope]).filter(Boolean);
    return tool.access === "read" ? umbrella.length > 0 : umbrella.includes("write");
  }
  if (tool.scope) {
    return scopes.includes(tool.scope);
  }
  const grantedAccess = grants
    .filter((grant) => scopes.includes(grant.scope))
    .map((grant) => grant.access);
  if (tool.access === "read") {
    return grantedAccess.length > 0;
  }
  return grantedAccess.includes("write");
};
