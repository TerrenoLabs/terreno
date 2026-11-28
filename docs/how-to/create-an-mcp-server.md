# Create an MCP server

Generate a backend-only Terreno app that serves MCP at `/mcp` and an admin console at `/console`. There is no `frontend/` directory.

The generator is `generateMcpServerFiles` from `create-terreno-app/generateMcp`. It reuses the full-app backend generators, so models, auth config, and the seed match a normal Terreno app.

## What the scaffold contains

| Path | Purpose |
| --- | --- |
| `backend/src/server.ts` | `TerrenoApp` with service tokens, request log, and tool settings on; `AdminApp` with the MCP admin screens; `AdminSpaServeApp` at `/console` |
| `backend/src/mcp/tools.ts` | Sample `whoami` tool. Rejects anonymous callers with `Authentication required` |
| `backend/src/access.ts` | RBAC statements including `mcpAdminStatements` |
| `backend/src/utils/betterAuthConfig.ts` | Better Auth config |
| `backend/src/scripts/seed.ts` | Seeds the admin user |
| `Dockerfile`, `.github/workflows/backend-ci.yml` | Backend-only image and CI |
| `.mcp.json`, `CLAUDE.md`, `README.md` | Editor and agent setup |

## Endpoints

- `/mcp` — the MCP endpoint. Call it with a service token minted in the console (MCP > Service tokens). See [Connect with a service token](connect-mcp-service-token.md).
- `/console` — the admin console, with the MCP group ([Manage MCP from the admin panel](manage-mcp-in-admin.md)).
- `/health` — health check.

## Add a tool

Add another `registerMCPTool` call to `registerWhoamiTool` in `backend/src/mcp/tools.ts` (or export a second function and call it from `server.ts`). See [Expose MCP tools](expose-mcp-tools.md).
