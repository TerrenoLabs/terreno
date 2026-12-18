---
category: Breaking
---

- Outside development and test, Terreno closes public registration, restricts OpenAPI to admins and requires authentication for MCP by default. Review `signupEnabled`, `openApiAccess` and `mcpRequireAuth` before upgrading.
- Public signup starts without roles or organization memberships. Grant access explicitly after approval. Legacy signup accepts only email, password and name.
- REST and MCP list filters now require per-field `queryOperators` for structured filters. Generated routes default to admin access unless you configure ownership or permissions.
