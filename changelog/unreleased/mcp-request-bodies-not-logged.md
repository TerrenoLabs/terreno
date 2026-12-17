---
category: Changed
---

`@terreno/api` no longer includes `/mcp` request bodies in debug request logs for an app that sets `mcpToolProvider`, because tool arguments can hold sensitive searches. The request line is still logged. A denied tool call from a per-request tool provider now logs one `[mcp] Tool denied` warning with the user ID only. Denying a pending MCP OAuth request now applies the same `scopesFor` policy as approving it.
