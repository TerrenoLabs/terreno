---
name: migrate-to-terreno-mcp
description: >-
  Move an existing MCP server (raw MCP SDK with hand-rolled OAuth, Python, a
  sidecar behind a gateway, or an older Terreno app) onto Terreno's MCP-only
  stack, and make it connectable from Claude.ai, ChatGPT, Cursor and other
  clients that need dynamic client registration. Invoke when asked to upgrade,
  port, or "use the terreno mcp server" for a project, or when a client says it
  cannot register or sign in to an MCP server.
---
# Migrate an MCP server onto Terreno

Target: `@terreno/api` >= 58.3.2 (the MCP-only bootstrap: `create-terreno-app --mcp`,
`terreno bootstrap mcp`). Read `docs/how-to/create-an-mcp-server.md` first; it is the source of
truth for the generated shape, env vars and console switches.

## 0. Gate

1. `npm view @terreno/api version` must be >= 58.3.2, and the published package must export
   `mcpRequireAuth` and `mcpOAuth.isEnabled`. A version number alone does not prove the feature
   shipped.
2. Record a **before** baseline for the server's public URL:
   `/.well-known/oauth-authorization-server` (is `registration_endpoint` present?),
   `/.well-known/oauth-protected-resource`, and an unauthenticated `POST /mcp` (expect 401 with a
   `WWW-Authenticate` challenge). Save it; it is the definition of done.
3. The project must be a git repo. If it is not, `git init` and commit the current tree first.
4. List the existing tools, their inputs and outputs, the storage they use, and every client
   already connected. Moving to Terreno's OAuth invalidates old registrations and tokens, so
   connectors must reconnect.

## 1. Pick the path

| Starting point | Path |
| --- | --- |
| Already a Terreno app | Bump every `@terreno/*` to the same version, then step 4 |
| TypeScript, raw MCP SDK, own OAuth | Generate a fresh `--mcp` app beside it (step 2), port the tools (step 3), delete the hand-rolled OAuth |
| Other language, or a third-party MCP binary (Grafana, etc.) | Keep it; generate a Terreno `--mcp` app that proxies to it as its tools, or fronts it as the OAuth gateway. Do not rewrite a binary you do not own |

## 2. Generate

```bash
bunx create-terreno-app@58.3.2 <name> --mcp   # or: terreno bootstrap mcp
```

Copy the generated `backend/` into the project (or adopt the project into it). Keep the
project's own git history, deploy files and secrets.

## 3. Port the tools

Each tool becomes one `registerMCPTool` call in `backend/src/mcp/tools.ts`, with a zod input
schema. Rules:

- Keep tool names, argument names and result shapes the same unless the old shape was broken.
  Clients and prompts depend on them.
- Storage: Terreno is Mongoose. Port small state (settings, caches) to models. Do not copy
  SQLite files into Mongo without a one-off migration script and a dry run. A read-only external
  API (Plex, Sonarr, Home Assistant) needs no storage; keep the client code as-is.
- Reject anonymous callers in every tool (`Authentication required`). Destructive tools stay
  behind the console's tool settings.
- Port the old tests. Add one test per tool that calls it through `/mcp` with a service token.

## 4. Make it connectable (the part that usually fails)

Clients such as Cursor, grokbot (Shade) and ChatGPT register themselves with RFC 7591 dynamic
client registration. A server with `dynamicClientRegistration: false`, or a redirect host that is
not on `allowedRedirectHosts`, answers with a registration error, which the client shows as
"its sign-in doesn't let them register as a client".

In `server.ts`, `mcpOAuth` must have:

```ts
dynamicClientRegistration: true,
allowedRedirectHosts: [
  "claude.ai", "claude.com", "chatgpt.com",
  "shade-api.nang.io",          // grokbot / Shade: https://shade-api.nang.io/mcp-connections/callback
  // "cursor.com", add the host of any other client's redirect URI
  ...(isProduction ? [] : ["localhost", "127.0.0.1"]),
],
```

- Find a client's redirect URI from its docs or its failed registration request. Add the exact
  hostname, not a wildcard, unless the client uses rotating subdomains.
- `mcpRequireAuth: true` so `/mcp` never answers anonymous callers.
- Claude's published identity (CIMD) needs the console switch `mcp.claudeIdentityEnabled`, and
  its consent page needs the admin to have a TOTP. Enrol it first (see the how-to) or leave the
  switch off. DCR clients use the console consent page.
- Service tokens (console > MCP > Service tokens) keep working for Claude Code and scripts.

## 5. Verify, then deploy

Done means all of these, with output:

1. `bun run compile` (or the repo's typecheck) and the test suite pass.
2. Local boot: `/health` 200, `/console` 200, anonymous `/mcp` -> 401 challenge.
3. **Registration probe**: `POST /oauth/register` with the target client's redirect URI returns
   201 and a `client_id`; a redirect URI on a host not in the list returns `invalid_redirect_uri`.
   Re-fetch both `.well-known` documents and confirm `registration_endpoint` is present.
4. A service token calls every ported tool and gets the same result shape as before.
5. After deploy, repeat 2 and 3 against the public URL, then connect the real client once.

Deploy as the project already does (Pier, Cloud Run, systemd). Tell the user which connectors
must reconnect. Never delete the old OAuth code until the registration probe passes in prod.

## Pitfalls

- A published version does not mean a feature shipped; check the package contents.
- Mixed `@terreno/*` versions break at runtime. Bump them together.
- `PUBLIC_API_URL` must be the public origin; Better Auth, passkeys and the OAuth issuer derive
  from it.
- Production refuses to start with the generated dev secrets; set the four secrets and
  `SEED_ADMIN_*`.
