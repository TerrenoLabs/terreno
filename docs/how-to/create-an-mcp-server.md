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
| `.mcp.json`, `.cursor/mcp.json`, `CLAUDE.md`, `README.md` | Editor and agent setup |

## Auth

| Variable | Default | Purpose |
| --- | --- | --- |
| `PUBLIC_API_URL` | `http://localhost:4000` | Better Auth base URL, passkey origin, and OAuth issuer. Required in production. There is no `FRONTEND_URL`. |
| `SEED_ADMIN_EMAIL` | `admin@example.com` (dev only) | Email of the one seeded admin. Required with `NODE_ENV=production`. |
| `SEED_ADMIN_PASSWORD` | `testpassword123` (dev only) | Password of the seeded admin. Required with `NODE_ENV=production`. |

- The generated `backend/.env` holds random per-scaffold development secrets, a `TERRENO_DEV_ENV=generated` marker, and no seed credentials. With `NODE_ENV=production` the server refuses to start while that marker is set or `PUBLIC_API_URL` is a localhost origin, and unless `BETTER_AUTH_SECRET`, `TOKEN_SECRET`, `REFRESH_TOKEN_SECRET`, and `SESSION_SECRET` are set.
- The seed signs in as `admin@example.com` / `testpassword123` in development. Set `SEED_ADMIN_EMAIL` and `SEED_ADMIN_PASSWORD` to choose your own; `bootstrap` prints these defaults in its next steps.
- Sign-up is closed. Admins come from the seed or the console. The seed creates one admin and no other user; in production it fails unless both `SEED_ADMIN_*` variables are set.
- `server.ts` turns on `mcpOAuth` statically: dynamic client registration open to any https redirect (and loopback http), the two Claude client metadata documents, and `perTool` grants, so whoever approves a connection (a person in Claude, or an admin signing an MCP gateway in) chooses tool by tool. Who may approve a connection depends on the consent page (next bullet).
- Two consent pages exist. With Claude identity off, `consentUrl` points at the console page at `/console/oauth/consent`: any signed-in console user can approve. With Claude identity on, every approval moves to the built-in page at `/oauth/consent`, and only an admin can approve there (`consentWhileEnabled.requireAdmin`).
- Related: [Expose an MCP server safely](expose-mcp-server-safely.md) and [Enable MCP OAuth](enable-mcp-oauth.md).

### Connect other clients (Cursor, Shade)

Clients that register themselves (RFC 7591), such as Cursor and Shade, connect with no allowlist: the scaffold leaves `mcpOAuth.allowedRedirectHosts` unset. If you set it to restrict registration, list every client's redirect host, or clients fail with "its sign-in doesn't let them register as a client". To move an existing MCP server onto this stack, use the `migrate-to-terreno-mcp` skill.

### Put it behind an MCP gateway

A [Terreno MCP gateway](../reference/mcp-gateway.md#sign-in-to-an-upstream-server-with-oauth) can add this server by signing in to it, with no token to copy:

1. On the gateway console, open **MCP Gateway → Connections → Add MCP server**, enter this server's `{PUBLIC_API_URL}/mcp`, keep **Sign in to the server**, and select **Sign in**.
2. In the tab that opens, sign in to this server's console and approve. The gateway registers itself as a client, stores its tokens encrypted, and renews them on its own.

The gateway then calls this server as the account that approved, so approve with an account (or a dedicated service account) that has only the access the gateway's tools need. The gateway's callback must be https in production. If you set `allowedRedirectHosts`, add the gateway's host. Turning `mcp.oauthEnabled` off, revoking the gateway's client, or resetting that account's password ends the sign-in; the gateway then asks its admins to sign in again. A gateway that can't run a browser sign-in can still use a token from **MCP service tokens** in this console as an access token.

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
- The Claude identity consent page asks the admin for a password and a TOTP code, so enrol the code before you turn Claude identity on. Better Auth serves these under `/api/auth`:

```bash
BASE=http://localhost:4000
# 1. Sign in. The cookie jar keeps the session.
curl -c jar.txt -X POST $BASE/api/auth/sign-in/email \
  -H 'content-type: application/json' -H "origin: $BASE" \
  -d '{"email":"<ADMIN_EMAIL>","password":"<ADMIN_PASSWORD>"}'
# 2. Start enrolment. The response carries a totpURI: add it to an authenticator app.
curl -b jar.txt -X POST $BASE/api/auth/two-factor/enable \
  -H 'content-type: application/json' -H "origin: $BASE" \
  -d '{"password":"<ADMIN_PASSWORD>"}'
# 3. Confirm with the first code the app shows.
curl -b jar.txt -X POST $BASE/api/auth/two-factor/verify-totp \
  -H 'content-type: application/json' -H "origin: $BASE" \
  -d '{"code":"<VERIFICATION_CODE>"}'
```

## Endpoints

- `/mcp` — the MCP endpoint. Call it with a service token minted in the console (MCP > Service tokens). See [Connect with a service token](connect-mcp-service-token.md).
- `/console` — the admin console, with the MCP group ([Manage MCP from the admin panel](manage-mcp-in-admin.md)).
- `/health` — health check.

## Add a tool

Add another `registerMCPTool` call to `registerWhoamiTool` in `backend/src/mcp/tools.ts` (or export a second function and call it from `server.ts`). See [Expose MCP tools](expose-mcp-tools.md).
