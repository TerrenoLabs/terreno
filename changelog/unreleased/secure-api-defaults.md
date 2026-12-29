---
category: Breaking
---

- Public registration now requires an explicit opt-in. Use Better Auth `signUp: {mode: "open"}` or a runtime policy, and `authOptions.allowSignup: true` for legacy Passport. Check existing `SIGNUP_DISABLED=false` overrides. Generated apps default to `AUTH_SIGN_UP=closed`. Open registration explicitly on private seed instances that create users.
- Better Auth session cookie caching defaults to off. MCP requires credentials unless `mcpRequireAuth: false` is set. OpenAPI and Swagger require a signed-in user in every environment. Set `openApiAccess: "admin"` to require an administrator. SDK generators that previously fetched the spec anonymously can use a local JSON file.
- Ordinary account writes discard privilege and credential fields even without RBAC. Move privilege changes to authorized server actions. Anonymous users no longer pass owner, membership or authenticated write checks.
- List queries reject unsupported operators, nonpositive or fractional pagination and offsets above 1,000,000. Use escaped literal searches and cursor pagination.
