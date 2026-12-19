---
category: Added
---

New `@terreno/mcp-gateway` package: a scoped MCP proxy for `TerrenoApp` with upstream discovery, write permissions and a **Pass all tools** action. Owners, OAuth apps and service tokens each get a limited set of upstream tools, managed from new MCP Gateway admin screens in `@terreno/admin-frontend`. `@terreno/api` gains `mcpOAuth.consent.scopesFor` for per-client scope selection and `mcpToolProvider` for per-request tool catalogs.

Connections lists each MCP server once. Edit a server to select individual tools or all current tools. The standalone admin SPA supports gateway setup and per-connection OAuth scope selection. Discovery supports bounded retries and tool exclusions.
