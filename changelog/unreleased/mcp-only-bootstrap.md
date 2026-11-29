---
category: Added
---

- `create-terreno-app --mcp` and `terreno bootstrap mcp` scaffold a backend-only MCP server (no `frontend/`) with the `/console` operator panel. See [Create an MCP server](docs/how-to/create-an-mcp-server.md).
- `mcpRequireAuth` on `@terreno/api`: `/mcp` answers 401 to any request without a valid credential, including `initialize` and `tools/list`.
- `mcpOAuth.isEnabled` switches MCP OAuth on and off at runtime. While off, discovery and `/oauth/*` answer 404 and OAuth tokens are refused; service tokens keep working.
- `clientIdMetadataDocuments.isEnabled` and `consentWhileEnabled` switch Claude's client identity on and off at runtime, with the built-in consent page restricted to admins while it is on.
- `signUp.isOpen` on the Better Auth config opens and closes sign-up per request; a closed sign-up answers 400 `SIGN_UP_DISABLED` without revealing which emails have accounts.
- The generated server reads these three switches from the console's Configuration screen.
- A stored Claude-identity client is refused at authorize, token, refresh, and `/mcp` once its URL leaves `allowedClientIds`, even with the runtime switch on.
