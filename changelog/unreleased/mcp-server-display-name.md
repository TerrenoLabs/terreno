---
category: Added
---

`TerrenoApp` takes an `mcpServer: {name, title?}` option that names the MCP server. `name` and `title` are sent as `serverInfo` in the `initialize` result, and with `mcpOAuth` on, `title ?? name` is served as RFC 9728 `resource_name` in the protected-resource metadata, so clients such as Claude.ai show the app's name instead of guessing one from the domain. Unset, `serverInfo.name` stays `terreno-api-mcp` and `resource_name` is omitted.
