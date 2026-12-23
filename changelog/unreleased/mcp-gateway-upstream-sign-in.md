---
category: Added
---

**MCP gateway admins can sign in to an upstream MCP server instead of pasting a token.** In **MCP Gateway → Connections → Add MCP server**, **Sign in to the server** (the default) discovers the server's OAuth metadata, registers the gateway as a client, and opens the server's sign-in page. After the admin approves, the gateway stores the tokens encrypted with `MCP_GATEWAY_CREDENTIAL_KEY` and refreshes them on its own, one instance at a time so rotating refresh tokens survive. MCP servers from the create-terreno-app MCP scaffold support this with no changes. When the server ends the grant, the connection shows **Sign in again**. See [Sign in to an upstream server with OAuth](docs/reference/mcp-gateway.md#sign-in-to-an-upstream-server-with-oauth).
