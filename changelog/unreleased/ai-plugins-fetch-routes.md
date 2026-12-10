---
category: Added
---

`AiApp`, `HarnessApp`, and `ObservabilityApp` expose `fetchRoutes`, the route tables `register` mounts, so `TerrenoApp.fetch` and `toFetch` serve chat, histories, projects, skills, files, MCP, harness, and observability routes. `terreno doctor --transport fetch` reports `mcpOAuth` and `mcpServiceTokens` as Express-only; the fetch OpenAPI document and `/mcp` challenge no longer advertise them. The Workers how-to exports `toFetch(routeTable)`.
