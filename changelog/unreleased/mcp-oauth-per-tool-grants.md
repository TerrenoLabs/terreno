---
category: Added
---

**MCP OAuth can ask for consent tool by tool.** `mcpOAuth.grants: "perTool"` makes every MCP tool its own permission (scope `mcp:tool:<name>`, or the tool's declared `scope`), so the consent screen shows one checkbox per tool and a token can use only the tools it was granted. The list follows the registered tools at runtime. Tokens issued under `"readOnly"` / `"readWrite"` keep their `mcp:read` / `mcp:write` reach until they lapse. New MCP servers from `create-terreno-app` use `"perTool"`, so an admin signing an MCP gateway in to one picks which tools the gateway may use. See [Choose grants](docs/how-to/enable-mcp-oauth.md#choose-grants).
