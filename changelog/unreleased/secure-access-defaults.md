---
category: Breaking
---

- `TerrenoApp` accepts `signupEnabled` to open or close registration across Better Auth, Passport and GitHub together. Unknown GitHub identities are refused while signup is closed, and GitHub login no longer links to an existing account by email. `openApiAccess` also accepts an array of permission checks.
- Public signup starts without roles or organization memberships, even when the schema sets defaults. Grant access explicitly after approval.
- REST and MCP list filters now require per-field `queryOperators` for structured filters. Generated routes default to admin access unless you configure ownership or permissions.
