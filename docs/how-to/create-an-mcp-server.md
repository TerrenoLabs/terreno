# Create an MCP server

Generate a backend-only Terreno app that serves MCP at `/mcp` and an admin console at `/console`. There is no `frontend/` directory.

The generator is `generateMcpServerFiles` from `create-terreno-app/generateMcp`. It reuses the full-app model and route generators. Auth config, env files, and the seed are MCP-specific (see [Auth](#auth)).

## What the scaffold contains

| Path | Purpose |
| --- | --- |
| `backend/src/server.ts` | `TerrenoApp` with service tokens, request log, and tool settings on; `AdminApp` with the MCP admin screens; `AdminSpaServeApp` at `/console` |
| `backend/src/mcp/tools.ts` | Sample `whoami` tool. Rejects anonymous callers with `Authentication required` |
| `backend/src/access.ts` | RBAC statements including `mcpAdminStatements` |
| `backend/src/utils/betterAuthConfig.ts` | Better Auth config derived from `PUBLIC_API_URL`; sign-up closed, two-factor on |
| `backend/src/scripts/seed.ts` | Seeds one admin from `SEED_ADMIN_EMAIL` / `SEED_ADMIN_PASSWORD` |
| `Dockerfile`, `.github/workflows/backend-ci.yml` | Backend-only image and CI |
| `.mcp.json`, `CLAUDE.md`, `README.md` | Editor and agent setup |

## Auth

| Variable | Default | Purpose |
| --- | --- | --- |
| `PUBLIC_API_URL` | `http://localhost:4000` | Better Auth base URL, passkey origin, and OAuth issuer. Required in production. There is no `FRONTEND_URL`. |
| `SEED_ADMIN_EMAIL` | `admin@example.com` (dev only) | Email of the one seeded admin. Required with `NODE_ENV=production`. |
| `SEED_ADMIN_PASSWORD` | `testpassword123` (dev only) | Password of the seeded admin. Required with `NODE_ENV=production`. |

- Sign-up is closed. Admins come from the seed or the console. The seed creates one admin and no other user; in production it fails unless both `SEED_ADMIN_*` variables are set.
- `server.ts` turns on `mcpOAuth` statically: dynamic client registration for `claude.ai` and `chatgpt.com` (plus `localhost` and `127.0.0.1` outside production), the two Claude client metadata documents, `readWrite` grants, and admin-only consent.
- Two consent pages exist. The console page at `/console/oauth/consent` is the one `consentUrl` points to, and the built-in page at `/oauth/consent` is served by the framework. Only an admin can approve on either.
- Related: [Expose an MCP server safely](expose-mcp-server-safely.md) and [Enable MCP OAuth](enable-mcp-oauth.md).

## Control the server from the console

Open `/console` > Configuration. Three switches live in the generated `AppConfiguration`:

| Setting | Default | Effect |
| --- | --- | --- |
| `mcp.oauthEnabled` | on | Off: OAuth discovery and `/oauth/*` answer 404 and OAuth tokens are refused on `/mcp`. |
| `mcp.claudeIdentityEnabled` | off | On: Claude connects by its published client identity, and only admins can approve it. |
| `auth.signUpOpen` | off | On: anyone can create an account. Off: only the seed script or an admin creates users. |

Changes apply on save. Other server instances read the settings through a 10-second cache, so they catch up within 10 seconds.

- Service tokens keep working with OAuth off.
- Turning OAuth off cuts off every Claude.ai and ChatGPT connector at once, with no warning.
- The Claude identity consent page asks the admin for a TOTP code. Enrol it first with Better Auth: `POST /api/auth/two-factor/enable`, then `POST /api/auth/two-factor/verify-totp`, for example with `curl` and your session cookie. Then turn Claude identity on.

## Endpoints

- `/mcp` — the MCP endpoint. Call it with a service token minted in the console (MCP > Service tokens). See [Connect with a service token](connect-mcp-service-token.md).
- `/console` — the admin console, with the MCP group ([Manage MCP from the admin panel](manage-mcp-in-admin.md)).
- `/health` — health check.

## Add a tool

Add another `registerMCPTool` call to `registerWhoamiTool` in `backend/src/mcp/tools.ts` (or export a second function and call it from `server.ts`). See [Expose MCP tools](expose-mcp-tools.md).
