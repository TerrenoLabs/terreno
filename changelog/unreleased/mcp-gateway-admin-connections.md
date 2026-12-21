---
category: Added
---

**MCP gateway admins can add MCP servers from the console by default.** **MCP Gateway → Connections → Add MCP server** takes a URL and credential, lists the server's tools, and stores the credential encrypted with `MCP_GATEWAY_CREDENTIAL_KEY`. Admins can edit, refresh and remove these servers, and every gateway instance picks up changes without a restart. `createManagedGateway` no longer requires `grants` in this mode.

**Lock it down on sensitive gateways:** set `MCP_GATEWAY_CONNECTIONS=config` (or `connections: "config"`) to serve only servers declared in deployment code, as before. The console then refuses to add or change servers. See [Choose who manages connections](docs/reference/mcp-gateway.md#choose-who-manages-connections) for the reasons to lock and setup steps for each mode.

`@terreno/api`: `mcpOAuth.grants` accepts a live source, `() => McpOAuthGrant[]`, read on every request, so OAuth scopes can change at runtime.
