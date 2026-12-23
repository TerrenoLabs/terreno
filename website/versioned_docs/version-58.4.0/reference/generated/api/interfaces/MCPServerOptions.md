## Properties

### betterAuth?

> `optional` **betterAuth?**: `Auth`\<`BetterAuthOptions`\>

***

### legacyAuth?

> `optional` **legacyAuth?**: `boolean`

When false, MCP refuses `TOKEN_SECRET` JWTs.

***

### mcpOAuth?

> `optional` **mcpOAuth?**: [`ResolvedMcpOAuthOptions`](ResolvedMcpOAuthOptions.md)

Resolved `mcpOAuth` options. When set, `/mcp` accepts OAuth access tokens and answers a
request without valid credentials with a 401 RFC 9728 challenge.

***

### mcpServiceTokens?

> `optional` **mcpServiceTokens?**: `boolean`

***

### requestLog?

> `optional` **requestLog?**: [`ResolvedMcpRequestLogOptions`](ResolvedMcpRequestLogOptions.md)

When set, each tool call writes a metadata-only `McpRequestLog` row.

***

### requireAuth?

> `optional` **requireAuth?**: `boolean`

When true, a request with no valid credential is answered 401 before any MCP method runs
(including `initialize` and `tools/list`). With OAuth active it gets the OAuth challenge;
otherwise a plain JSON 401 with no `WWW-Authenticate` header.

***

### toolSettings?

> `optional` **toolSettings?**: `boolean`

When true, tools are registered in `McpToolSetting` on mount and tools an admin turned off
are left out of `tools/list` and `tools/call`.

***

### userModel

> **userModel**: [`TerrenoUserModel`](../type-aliases/TerrenoUserModel.md)
