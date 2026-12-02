# MCP-only bootstrap mode

Terreno's bootstrap (`create-terreno-app`, and `terreno bootstrap app`, which calls the same
generator) writes one shape today: a full-stack app with an Expo frontend. Teams that want a
remote MCP server follow the `bootstrap-mcp-server` skill by hand: scaffold the full app,
delete the frontend, add the admin SPA, wire MCP tokens, OAuth, the request log, and tool
switches. This plan makes that a generator mode, so one command writes a backend-only MCP
server whose admin console, served by the same process at `/console`, controls it: tools,
tokens, the request log, and the auth modes themselves (OAuth, Claude's client identity,
sign-up). Changes apply without a restart. Turning auth modes into runtime switches needs four
small `@terreno/api` additions, so any Terreno app gains them. App developers and agents
building MCP servers feel the difference; the full-app default does not change.

## The idea

A new generator, `generateMcpServerFiles(args)` (subpath export
`create-terreno-app/generateMcp`), returns a backend-only file set.
`create-terreno-app <name> --mcp` and `terreno bootstrap mcp` write it. The generated server
keeps the app's auth (Better Auth email/password and passkeys, account security, audit, RBAC),
drops sync and realtime, and adds:

- `mcpServiceTokens` (always on) for static-key clients (Claude Code, Cursor, Perplexity);
- `mcpOAuth` (dynamic client registration, consent at the console's `/console/oauth/consent`),
  plus Claude's published client identity (CIMD). While CIMD is on, every client consents on
  the API's built-in admin-only page, which asks for a TOTP code;
- `mcpRequireAuth: true`, so `/mcp` never serves anonymous callers;
- `mcpRequestLog` and `mcpToolSettings`;
- `AdminApp` with `mcpAdminModels({requestLog: true, toolSettings: true})` and
  `mcpAdminScripts()`, plus `AdminSpaServeApp` at `/console`, the operator's control panel;
- `AppConfiguration` settings `mcp.oauthEnabled` (default on), `mcp.claudeIdentityEnabled`
  (default off) and `auth.signUpOpen` (default off). The console's existing Configuration
  screen edits them, and the server reads them on each gated request;
- one starter tool (`whoami`) so `/mcp` mounts.

New in `@terreno/api`, each opt-in and unchanged when unset: `mcpRequireAuth`,
`mcpOAuth.isEnabled`, `mcpOAuth.clientIdMetadataDocuments.isEnabled`, and
`BetterAuthConfig.signUp.isOpen`.

Every origin (Better Auth URL, passkey origin and RP ID, CORS) comes from `PUBLIC_API_URL`,
because the console lives on the API's own origin; there is no `FRONTEND_URL`. Sign-up is
closed until an admin opens it in the console, and the seed takes the admin's credentials from env.

Rejected: a `template` switch inside `generateAllFiles`. The two shapes share backend
generators but differ in a dozen files; a separate entry point keeps the full-app path
untouched and its tests unchanged.

## The plan

| # | Task | Depends on | Lands in | Proves it |
| --- | --- | --- | --- | --- |
| T1 | MCP server generator (tracer) | none | create-terreno-app/src/generateMcp.ts | unit + generated-app `tsc` |
| T2 | MCP auth config and safe seed | T1 | generateMcp.ts | unit + generated-app `tsc` |
| T3 | `--mcp` flag on create-terreno-app | T1 | writeScaffold.ts, cli.ts | CLI unit tests |
| T4 | `terreno bootstrap mcp` command | T1 | cli bootstrap + linkTerreno | CLI unit tests |
| T5 | `mcpRequireAuth` on `/mcp` | none | api/src/mcp/server.ts | HTTP tests |
| T6 | Runtime MCP OAuth switch | T5 | api/src/mcp/oauth* | HTTP tests |
| T7 | Runtime CIMD + consent switch | T6 | api/src/mcp/oauth* | HTTP tests |
| T8 | Runtime sign-up switch | none | api/src/betterAuth* | HTTP tests |
| T9 | Wire console settings into the scaffold | T2, T6, T7, T8 | generateMcp.ts | unit + generated-app `tsc` |
| T10 | Smoke: boot, sign in, control MCP from the admin | T3, T9 | create-terreno-app/e2e/smoke.ts | http smoke |
| T11 | Changelog and cross-links | T3, T4, T9 | changelog, docs links | docs build |

Tracer: `generateMcpServerFiles` → generated `backend/src/server.ts` typechecks against the workspace packages
E2E: 1 smoke (http) in `create-terreno-app/e2e/smoke.ts`
Regression: None — every new behaviour is driven by the http smoke
User guide: None — developer tooling; the user guide covers the example app's end users
Design: None — no new screens; the admin console and its MCP group and consent screen already exist
Out of scope: X1–X4, X6–X8 (skill rewrite, MCP prompt, sample tools, deploy templates, single-binary build, confirm-before-disconnect dialog, console TOTP enrolment)
Open risks: smoke time (T10 may split out `smoke:mcp`); every OAuth-token tool call checks the OAuth switch, which T9 caches for 10 s and clears on console save, so other instances may lag by up to 10 s. Chain T5→T6→T7→T9→T10 is 5 deep: each link shares files or uses the previous task's option (reasons on each task's `Order:` line).
Elephant: an admin who turns OAuth off in the console instantly cuts off every Claude.ai/ChatGPT connector (their tokens stop working, T6). It's deliberate, but the switch gives no warning; the how-to must say so, and a confirm step on the screen is X7.

## E2E tests

| ID | Spec or flow | Layer | Proves | Written in |
| --- | --- | --- | --- | --- |
| E1 | create-terreno-app/e2e/smoke.ts (MCP section) | http | `--mcp` writes no `frontend/`; the generated backend boots; `/health` 200; `/console` 200 HTML; anonymous `/mcp` → 401 OAuth challenge; seeded admin signs in; `/admin/config` lists the MCP models; an admin-minted service token calls `whoami`; `PATCH /configuration` turns OAuth off (metadata 404, plain 401, service token still works) and on again; sign-up is refused until `auth.signUpOpen` is set, then succeeds | T10 |

## Regression cases

None — no hard-to-automate change; E1 drives the console's control path over HTTP, and T5–T8 cover each switch at the api layer.

## User guide

None — developer tooling; `docs/user-guide/` is the example app's end-user guide.

## Design

None — no new screens. The admin SPA's MCP group (`docs/how-to/manage-mcp-in-admin.md`), its
`/oauth/consent` route, and its schema-driven Configuration screen (`admin-spa/app/configuration.tsx`
→ `ConfigurationScreen`) already exist; the new settings appear there as fields from the
generated `AppConfiguration` schema.

## Tasks

- [x] **T1** — Add the MCP-only server generator
  - Depends on: none
  - Files: create-terreno-app/src/generateMcp.ts, create-terreno-app/src/generate.ts (export the shared backend generators it reuses), create-terreno-app/package.json (`"./generateMcp"` export), create-terreno-app/src/__tests__/generateMcp.test.ts, create-terreno-app/src/__tests__/generateAllFiles.fixture.test.ts (+ fixture), create-terreno-app/src/__tests__/generatedApp.compile.test.ts, docs/how-to/create-an-mcp-server.md (new), website/sidebars.ts (if present)
  - Criteria:
    - `generateMcpServerFiles(args: BootstrapArgs): GeneratedFile[]` is importable from `create-terreno-app/generateMcp`. `generateMcp.ts` imports from `generate.ts`; `generate.ts` never imports `generateMcp.ts` (no cycle).
    - It writes no path under `frontend/` and no `.github/workflows/frontend-ci.yml`.
    - The generated backend typechecks (`tsc --noEmit -p backend`) against the compiled workspace packages.
    - `generateAllFiles` output is unchanged: the first commit of this task records a fixture (a sorted `path → sha256(content)` JSON from master's output, with `PACKAGE_VERSION` replaced by `0.0.0-fixture` before hashing so release bumps don't break it) and the test compares against it.
  - Seam: exported function `generateMcpServerFiles`
  - Interface: `generateMcpServerFiles({appName, appDisplayName, description?, mcpServerUrl?}) → {path: string; content: string}[]`
  - Cases:
    - `{appName: "my-mcp", appDisplayName: "My MCP"}` → paths include `backend/package.json`, `backend/src/index.ts`, `backend/src/server.ts`, `backend/src/mcp/tools.ts`, `backend/src/access.ts`, `backend/src/utils/betterAuthConfig.ts`, `backend/src/scripts/seed.ts`, `backend/.env`, `backend/.env.example`, `README.md`, `Dockerfile`, `CLAUDE.md`, `.mcp.json`, `.github/workflows/backend-ci.yml`; no path starts with `frontend/`; no `frontend-ci.yml`
    - `README.md` and `CLAUDE.md` contain no `frontend` and do contain `/console` and `/mcp`
    - `backend/package.json` dependencies include `@terreno/admin-backend`, `@terreno/admin-spa`, `@terreno/api`, `@terreno/api-health`, each `^<create-terreno-app version>`; none of `@terreno/ui`, `@terreno/syncdb`, `expo`, `react`
    - `backend/src/server.ts` contains `mcpServiceTokens: {enabled: true`, `mcpRequestLog: {enabled: true`, `mcpToolSettings: true`, `mcpAdminModels({requestLog: true, toolSettings: true})`, `mcpAdminScripts()`, `new AdminSpaServeApp(`, `basePath: "/console"`; does not contain `SyncApp` or `RealtimeApp`
    - `backend/src/access.ts` spreads `mcpAdminStatements` into the statements
    - `backend/src/mcp/tools.ts` calls `registerMCPTool` with `name: "whoami"`; its handler returns `isError: true` with text `Authentication required` when `user` is undefined, else `{id, email}` of the caller; `server.ts` imports `./mcp/tools`
    - every relative import in generated `.ts` files resolves to a generated file
    - fixture test: `generateAllFiles({appName: "x", appDisplayName: "X"})` hashes equal the committed fixture
    - compile test: generated MCP backend passes `tsc --noEmit` (skips with the existing reason when workspace dist is missing; add `admin-spa/src/dist/index.d.ts` to `REQUIRED_DIST`)
  - Blast radius: `generate.ts` exports change → `generate.test.ts` full-app cases and the new fixture test must pass; `terreno bootstrap app` unaffected
  - Test skills: terreno-backend-tests (bun test + chai conventions)
  - Docs: `docs/how-to/create-an-mcp-server.md` — what the scaffold contains, layout table, `/console` + `/mcp`
- [x] **T2** — Generate MCP auth config and a safe seed
  - Depends on: T1
  - Files: create-terreno-app/src/generateMcp.ts, create-terreno-app/src/__tests__/generateMcp.test.ts, create-terreno-app/src/__tests__/generatedMcpAuthConfig.test.ts, docs/how-to/create-an-mcp-server.md
  - Criteria: the MCP scaffold's `betterAuthConfig.ts`, `server.ts` `mcpOAuth` block, `.env`, `.env.example`, and `seed.ts` follow the Interface below. The generated backend still typechecks. (T9 later adds the runtime switches; this task sets the static shape.)
  - Seam: `generateMcpServerFiles` output, plus the generated `betterAuthConfig.ts` loaded and called (as `generatedBetterAuthConfig.test.ts` does for the full app)
  - Interface:
    - `betterAuthConfig.ts`: `baseURL`, `trustedOrigins`, passkey `origin` and `rpID`, and `getWebOrigins()` derive from `PUBLIC_API_URL` (fallback `http://localhost:4000`); `signUp: {mode: "closed"}`; `twoFactor: {issuer: APP_NAME, trustDeviceDays: 30}` kept from the app scaffold (the built-in consent page asks for a TOTP code)
    - `server.ts` reads `publicApiUrl = process.env.PUBLIC_API_URL ?? "http://localhost:4000"`, except that when `NODE_ENV === "production"` and `PUBLIC_API_URL` is unset it throws `PUBLIC_API_URL is required in production` at startup
    - `server.ts` `mcpOAuth` (always configured): `{enabled: true, issuer: publicApiUrl, dynamicClientRegistration: true, grants: "readWrite", consentUrl: \`${publicApiUrl}/console/oauth/consent\`, allowedRedirectHosts: isDeployed ? ["claude.ai", "chatgpt.com"] : ["claude.ai", "chatgpt.com", "localhost", "127.0.0.1"], clientIdMetadataDocuments: {allowedClientIds: ["https://claude.ai/oauth/mcp-oauth-client-metadata", "https://claude.ai/oauth/claude-code-client-metadata"]}}`
    - `seed.ts`: admin email/password from `SEED_ADMIN_EMAIL` / `SEED_ADMIN_PASSWORD`; exits 1 with `Set SEED_ADMIN_EMAIL and SEED_ADMIN_PASSWORD` when `NODE_ENV === "production"` and either is unset; dev falls back to `admin@example.com` / `testpassword123`; creates no non-admin test user
  - Cases:
    - generated `betterAuthConfig.ts`, `.env`, `.env.example` contain no `FRONTEND_URL` and no `8082`
    - load generated config with `PUBLIC_API_URL=https://mcp.example.com` → `baseURL` `https://mcp.example.com`, passkey `rpID` `mcp.example.com`, `getWebOrigins()` contains `https://mcp.example.com`
    - loaded config's `signUp.mode` is `closed` and `twoFactor` is set
    - `server.ts` contains `consentUrl:` ending `/console/oauth/consent`, `dynamicClientRegistration: true`, `grants: "readWrite"`, both `allowedRedirectHosts` arrays, `clientIdMetadataDocuments`, and the literal `PUBLIC_API_URL is required in production`; it contains no `MCP_OAUTH_ENABLED` and no `AUTH_SIGN_UP`
    - `.env` and `.env.example` set `PUBLIC_API_URL=http://localhost:4000`; `.env.example` names `BETTER_AUTH_SECRET`, `MONGO_URI`, `SEED_ADMIN_EMAIL`, `SEED_ADMIN_PASSWORD`
    - `seed.ts` contains `SEED_ADMIN_EMAIL`, `SEED_ADMIN_PASSWORD`, and a `NODE_ENV === "production"` guard
    - full-app `generateAllFiles` fixture unchanged
  - Blast radius: none (generator output only)
  - Test skills: terreno-backend-tests
  - Docs: how-to auth section: env table (`PUBLIC_API_URL`, `SEED_ADMIN_*`), the two consent pages; link `expose-mcp-server-safely.md` and `enable-mcp-oauth.md`
- [x] **T3** — Add `--mcp` to create-terreno-app
  - Depends on: T1
  - Files: create-terreno-app/src/writeScaffold.ts, create-terreno-app/src/cli.ts, create-terreno-app/src/__tests__/cli.test.ts, docs/how-to/create-a-terreno-app.md, create-terreno-app/README.md
  - Criteria: `create-terreno-app <name> --mcp [--yes|--display-name]` writes the MCP file set to `<cwd>/<name>/` and prints MCP next steps; without `--mcp` behaviour is unchanged.
  - Seam: `runCli({argv, cwd, write, writeError})`
  - Interface: `parseCliArgs(argv)` returns `mcp: boolean`; `writeScaffold({..., mcp?: boolean})`; `runCli` → `{exitCode, success, nextSteps, targetPath}`
  - Cases:
    - `["my-mcp", "--mcp", "--yes"]` in empty tmp dir → exitCode 0; `my-mcp/backend/src/server.ts` exists; `my-mcp/frontend` does not
    - nextSteps include `cd my-mcp/backend`, `bun install`, `bun run seed`, `bun run dev`, and a line containing `http://localhost:4000/console`; none contains `frontend`
    - `["my-mcp", "--yes"]` → `frontend/` exists (default unchanged)
    - `["my-mcp", "--mcp"]` with no display name and no `--yes` → exitCode 1, same missing-display-name error as today
    - `--mcp` into a non-empty target → non-zero exit, existing files untouched
    - `["my-mcp", "--mcp", "extra"]` → exitCode 1 (unexpected positional, matching today's handling of extra positionals)
    - `["my-mcp", "--mcp", "--yes", "--mcp-server-url", "https://docs.example"]` → exitCode 0; `.mcp.json` points at `https://docs.example/mcp`; backend is the MCP scaffold
  - Blast radius: none (writes files only)
  - Test skills: terreno-backend-tests
  - Docs: `create-a-terreno-app.md` flag table gets `--mcp` (and says how it differs from `--mcp-server-url`, which only points editors at the hosted docs MCP) and links the new how-to; README flag list
- [x] **T4** — Add `terreno bootstrap mcp`
  - Depends on: T1
  - Files: cli/src/commands/bootstrap.ts, cli/src/help.ts, cli/src/linkTerreno.ts, cli/src/linkTerreno.test.ts, cli/src/moreCommands.test.ts, docs/reference/cli.md
  - Criteria: `terreno bootstrap mcp --name <kebab> --display-name <title> [--dir <path>] [--terreno-path <checkout>] [--json]` writes the MCP file set; `--terreno-path` links packages for a backend-only file set; help lists the command.
  - Seam: `runBootstrapCommand(parsed, io, json, pack?)` and `prepareLinkTerreno({checkout, files})`
  - Interface: same flags and JSON shape as `bootstrap app`: `{files: string[], linkedPackages: string[], ok: true, path: string}`. `prepareLinkTerreno` reads `backend/package.json` and `frontend/package.json` when present, requires `backend/package.json`, and requires `dist/` per package as today, plus `dist/server/` for `@terreno/admin-spa` (its web export).
  - Cases:
    - `bootstrap mcp --name my-mcp --display-name "My MCP" --dir <tmp>` → 0; `<tmp>/backend/src/server.ts` written; no `<tmp>/frontend`
    - `--json` → stdout JSON with `ok: true`, `files` containing `backend/src/server.ts` and no `frontend/` path
    - missing `--name` → 1 with usage containing `terreno bootstrap <app|mcp|rules>`
    - `--terreno-path ""` → 1, same message as `bootstrap app`
    - `prepareLinkTerreno` with an MCP file set (no `frontend/package.json`) and a fake checkout → no throw; plan includes `@terreno/admin-spa`
    - fake checkout where admin-spa has `dist/` but no `dist/server/` → throws a message containing `bun run --cwd admin-spa build:web`
    - file set missing `backend/package.json` → throws `Generated app is missing backend/package.json.`
    - full-app file set → unchanged behaviour (existing linkTerreno tests pass)
    - `terreno help bootstrap` text contains `bootstrap mcp`
  - Blast radius: `prepareLinkTerreno` is used by `bootstrap app` → its existing tests in `linkTerreno.test.ts` must pass
  - Test skills: terreno-backend-tests
  - Docs: `docs/reference/cli.md` `bootstrap mcp` row
- [x] **T5** — Require auth on `/mcp` (`mcpRequireAuth`)
  - Depends on: none
  - Files: api/src/terrenoApp.ts, api/src/mcp/server.ts, api/src/mcp/server.test.ts (or the closest existing `/mcp` HTTP test), docs/reference/api.md, docs/how-to/expose-mcp-tools.md
  - Criteria: `new TerrenoApp({mcpRequireAuth: true, ...})` makes `POST /mcp` with no valid credential answer 401 when OAuth is off or switched off (T6). Unset → today's behaviour.
  - Seam: HTTP `POST /mcp` on a `TerrenoApp` with one registered tool
  - Interface: `TerrenoAppOptions.mcpRequireAuth?: boolean` (default `false`). With it on and no auth: when OAuth is active, the existing challenge (401 + `WWW-Authenticate: Bearer resource_metadata=…`); otherwise 401 with JSON body `{title: "Authentication required"}` and no `WWW-Authenticate` header.
  - Cases:
    - `mcpRequireAuth: true`, no OAuth, no `Authorization` → 401, body `title` `Authentication required`, no `www-authenticate`
    - same, valid service token → 200, `tools/list` result lists the tool
    - same, `Authorization: Bearer mcp_bogus` → 401
    - `mcpRequireAuth` unset, no OAuth, no auth → 200 (today's anonymous behaviour, pinned)
    - `mcpRequireAuth: true` with OAuth on, no auth → 401 with `www-authenticate` starting `Bearer resource_metadata=`
  - Blast radius: none unless set; example-backend does not set it
  - Test skills: terreno-backend-tests
  - Docs: api reference option row; expose-mcp-tools note on anonymous access
- [x] **T6** — Switch MCP OAuth on and off at runtime
  - Depends on: T5
  - Order: both write `api/src/terrenoApp.ts` and `api/src/mcp/server.ts`; the off state relies on T5's plain 401
  - Files: api/src/mcp/oauthMetadata.ts, api/src/mcp/oauth.ts, api/src/mcp/oauthConsentPage.ts, api/src/mcp/auth.ts, api/src/mcp/server.ts, api/src/terrenoApp.ts, api/src/mcp/oauthRuntime.test.ts (new), docs/reference/api.md, docs/how-to/enable-mcp-oauth.md
  - Criteria: `mcpOAuth.isEnabled` gates every OAuth surface per request without a restart.
  - Seam: HTTP on a `TerrenoApp` with `mcpOAuth` configured, `mcpRequireAuth: true`, one tool, and a mutable flag behind `isEnabled`
  - Interface: `mcpOAuth.isEnabled?: () => boolean | Promise<boolean>`. When absent, OAuth is always on. When it resolves `false`:
    - `GET /.well-known/oauth-authorization-server` → 404
    - `GET /.well-known/oauth-protected-resource` and `GET /.well-known/oauth-protected-resource/mcp` → 404
    - every `/oauth/*` route (register, authorize, token, revoke, consent, including the built-in consent page) → 404
    - an OAuth access token (`mcpat_…`) on `/mcp` → 401
    - `/mcp` with no auth sends no OAuth challenge, so T5's plain 401 applies
    - service tokens are unaffected

    If `isEnabled` throws, OAuth is treated as disabled and one `error` line is logged.
  - Cases:
    - flag true → `GET /.well-known/oauth-authorization-server` 200 with `issuer`; flip false → 404; flip true → 200 (same process)
    - flag false → both protected-resource URLs 404; `POST /oauth/register` 404
    - mint an OAuth access token while true (existing token-flow test helper); flip false → `POST /mcp` with it → 401; flip true → 200
    - flag false, no auth → 401, body `title` `Authentication required`, no `www-authenticate`
    - flag false, service token → `tools/list` 200
    - `isEnabled` throws → metadata 404 and one `error` log line
    - `isEnabled` absent → existing OAuth suites pass unchanged
  - Blast radius: metadata, registration, token, revoke and consent routes all read the gate → one case each above; admin OAuth client/connection screens still list stored rows (no change)
  - Test skills: terreno-backend-tests
  - Docs: enable-mcp-oauth "Turn OAuth off at runtime" section (connectors are cut off immediately); api reference
- [x] **T7** — Switch Claude client identity (CIMD) and its consent page at runtime
  - Depends on: T6
  - Order: both write `oauth.ts`, `oauthMetadata.ts`, `oauthConsentPage.ts`, `terrenoApp.ts`
  - Files: api/src/mcp/oauthMetadata.ts, api/src/mcp/oauth.ts, api/src/mcp/oauthConsentPage.ts, api/src/terrenoApp.ts, api/src/mcp/oauthCimdRuntime.test.ts (new), docs/reference/api.md, docs/how-to/enable-mcp-oauth.md
  - Criteria: CIMD acceptance, its discovery flag, and the admin-only built-in consent turn on and off per request. Turning it off locks out Claude clients that already connected.
  - Seam: HTTP `/oauth/*` and discovery on a `TerrenoApp` with `consentUrl` (url mode), Better Auth with `twoFactor`, and a mutable flag
  - Interface: `mcpOAuth.clientIdMetadataDocuments: {allowedClientIds, isEnabled?: () => boolean | Promise<boolean>, consentWhileEnabled?: {requireAdmin: boolean}}`. The static `consent` stays `url` mode.
    - When `isEnabled` is given, the built-in consent page is mounted at boot. Boot throws `mcpOAuth.clientIdMetadataDocuments.isEnabled needs Better Auth with twoFactor` when either is missing.
    - While true: URL-form `client_id`s in `allowedClientIds` are accepted. Every client consents on the built-in page with `requireAdmin` from `consentWhileEnabled` (default `true`). The JSON approve route used by the console refuses as builtin mode does today. Discovery includes `client_id_metadata_document_supported: true`.
    - While false: URL-form `client_id`s are refused at authorize and at the token route, including refresh, with the same status and body as an unlisted client today, even if a client row is already stored. Consent redirects to `consentUrl`. Discovery omits `client_id_metadata_document_supported`.
    - If `isEnabled` throws, CIMD is treated as off and one `error` line is logged.
    - When `isEnabled` is absent, behaviour is today's static behaviour.
  - Cases:
    - flag false, empty DB, `client_id=https://claude.ai/oauth/mcp-oauth-client-metadata` at authorize → same status/body as an unlisted URL client today
    - flag true, same client (metadata fetch stubbed as in existing CIMD tests) → authorize redirects to the built-in page (`/oauth/consent/` path); complete the flow and get a refresh token; flip false → authorize again refused, and `POST /oauth/token` `grant_type=refresh_token` refused with the unlisted-client error
    - discovery: flag true → `client_id_metadata_document_supported: true`; flag false → key absent
    - flag true, a DCR-registered client → redirect to built-in page; flag false → redirect `Location` starts with `consentUrl`
    - flag true, a non-admin POSTs the built-in form at `/oauth/consent/:request` with correct email, password and TOTP → refused by `requireAdmin` (assert today's requireAdmin status and message); an admin with valid TOTP → approved
    - flag true, admin session calls the JSON approve route → refused (403, as builtin mode does today)
    - `isEnabled` given without `twoFactor` → `build()` throws the message above
    - `isEnabled` throws → treated as off; one `error` line
    - `isEnabled` absent → existing CIMD suites pass unchanged
  - Blast radius: consent for every client while on → DCR case; stored CIMD client rows → refresh case
  - Test skills: terreno-backend-tests
  - Docs: enable-mcp-oauth CIMD section, including that the admin needs TOTP enrolled before turning it on
- [x] **T8** — Open and close sign-up at runtime
  - Depends on: none
  - Files: api/src/betterAuth.ts, api/src/betterAuthFeatures.ts, api/src/betterAuthSetup.ts, api/src/betterAuthMethods.ts, api/src/betterAuthSignUpRuntime.test.ts (new), docs/how-to/configure-better-auth.md (the api reference row lands in T11, because T5–T7 also write docs/reference/api.md)
  - Criteria: `signUp.isOpen` decides per request whether new users may be created, on every Better Auth path, and never reveals which emails have accounts.
  - Seam: HTTP on a `TerrenoApp` with `BetterAuthApp` and a mutable flag
  - Interface: `BetterAuthConfig.signUp.isOpen?: () => boolean | Promise<boolean>`. When given, it overrides `mode`. A Terreno Better Auth plugin (its own plugin, not `options.databaseHooks`, which consumers may replace) adds:
    - a `before` hook on `/sign-up/*` that refuses before any user lookup: 400 `{code: "SIGN_UP_DISABLED"}`
    - a `user.create.before` backstop for social and other paths; a social callback that would create a user redirects with `error=signup_disabled`, as closed mode does today

    `GET /api/auth/terreno/methods` reports the current value. If `isOpen` throws, sign-up is treated as closed.
  - Cases:
    - flag false → `POST /api/auth/sign-up/email` (new email) → 400, `code` `SIGN_UP_DISABLED`; no user document created
    - flag false → same request with an existing user's email → 400, `code` `SIGN_UP_DISABLED` (identical body: no account enumeration)
    - flip true → new-email sign-up 200, user exists
    - flag false → existing user `POST /api/auth/sign-in/email` 200
    - flag false → social sign-in for an unknown email (existing social test harness with a stubbed provider) → redirect contains `error=signup_disabled`
    - flag false → `/api/auth/terreno/methods` reports sign-up closed; flip true → open
    - `isOpen` throws → sign-up refused 400 `SIGN_UP_DISABLED`
    - `isOpen` absent, `mode: "closed"` → existing closed-sign-up tests pass unchanged
  - Blast radius: methods endpoint (case above); social callbacks (case above)
  - Test skills: terreno-backend-tests
  - Docs: configure-better-auth "Open and close sign-up at runtime"
- [x] **T9** — Wire the console's MCP and auth settings into the generated server
  - Depends on: T2, T6, T7, T8
  - Order: shares `generateMcp.ts` with T2; uses T6–T8's options (join task)
  - Files: create-terreno-app/src/generateMcp.ts, create-terreno-app/src/__tests__/generateMcp.test.ts, create-terreno-app/src/__tests__/generatedMcpSettings.test.ts (new), create-terreno-app/src/__tests__/generatedApp.compile.test.ts, docs/how-to/create-an-mcp-server.md
  - Criteria: the generated `AppConfiguration` has the sections below, the console's existing Configuration screen edits them, and the generated server reads them through a short cache cleared on every console save.
  - Seam: `generateMcpServerFiles` output; the generated `settings.ts` loaded against a test Mongo; runtime behaviour end to end in T10
  - Interface:
    - generated `backend/src/models/appConfiguration.ts` adds `mcp: {oauthEnabled: Boolean default true, claudeIdentityEnabled: Boolean default false}` and `auth: {signUpOpen: Boolean default false}`, each with a `description`
    - generated `backend/src/utils/settings.ts` exports `isOAuthEnabled()`, `isClaudeIdentityEnabled()`, `isSignUpOpen()` and `clearSettingsCache()`. Values are cached for 10 s. `isOAuthEnabled` returns `value !== false`, so a document saved before the `mcp` section existed keeps OAuth on. The other two return `value === true`.
    - `server.ts`: `.configure(AppConfiguration, {postUpdate: clearSettingsCache})`; `mcpRequireAuth: true`; `mcpOAuth.isEnabled: isOAuthEnabled`; `clientIdMetadataDocuments: {allowedClientIds, isEnabled: isClaudeIdentityEnabled, consentWhileEnabled: {requireAdmin: true}}`; no static `consent: {mode: "builtin"}`
    - `betterAuthConfig.ts`: `signUp: {mode: "closed", isOpen: isSignUpOpen}`
    - `seed.ts` keeps its own Better Auth instance with sign-up config removed (as the app scaffold does), so it works while sign-up is closed
  - Cases:
    - appConfiguration file contains `oauthEnabled`, `claudeIdentityEnabled`, `signUpOpen` with those defaults and a `description` each
    - settings.ts against a test DB: fresh config → `isOAuthEnabled()` true, `isClaudeIdentityEnabled()` false, `isSignUpOpen()` false; a raw document with no `mcp` key → `isOAuthEnabled()` true; `updateConfig({mcp: {oauthEnabled: false}})` then `clearSettingsCache()` → false
    - server.ts contains `mcpRequireAuth: true`, `isEnabled: isOAuthEnabled`, `consentWhileEnabled`, `postUpdate: clearSettingsCache`, and no `mode: "builtin"`
    - compile test passes
  - Blast radius: none (generator output)
  - Test skills: terreno-backend-tests
  - Docs: how-to "Control the server from the console": what each switch does; changes apply on save, or within 10 s on other instances; service tokens keep working with OAuth off; turning OAuth off cuts connectors off; enrol the admin's TOTP (Better Auth `POST /api/auth/two-factor/enable` then `verify-totp`, with curl) before turning Claude identity on
- [x] **T10** — Smoke: boot, sign in, and control the MCP server from the admin
  - Depends on: T3, T9
  - Order: T3 provides the `--mcp` flag the smoke runs; T9 provides the switches it flips
  - Files: create-terreno-app/e2e/smoke.ts, docs/testing/e2e.md (smoke time, if it changes)
  - Criteria: E1, which proves end to end the request's "control the MCP server from the admin". The smoke runs the compiled CLI with `--mcp --yes`, links `node_modules` to the monorepo, and starts the generated backend (`bun src/index.ts`) on `freePort()` with `smokeMongoUri()` through `spawnUntilReady` on `/health`. Prerequisite: admin-spa's server build (`bun run --cwd admin-spa build:web`), which `smoke:local` already runs. Without it `/console` answers 503 (`admin-spa/src/serve.ts:176`), and the smoke fails with a message naming that command. The package smoke stays within 30 s excluding builds. If it cannot, the boot moves to its own `smoke:mcp` script and the IP records why.
  - Seam: real process (compiled `create-terreno-app` bin + generated backend) over HTTP
  - Interface: `bun run --cwd create-terreno-app smoke`; one `✅` line per check
  - Cases:
    - no `frontend/` directory after `--mcp`
    - `GET /health` → 200, body `healthy: true`; `GET /console` → 200, `content-type` contains `text/html`
    - `POST /mcp` `tools/list`, no `Authorization` → 401, `www-authenticate` starts with `Bearer resource_metadata=`
    - generated `bun run seed` with `SEED_ADMIN_EMAIL=smoke-admin@example.com`, `SEED_ADMIN_PASSWORD=smoke-pass-123`; `POST /api/auth/sign-in/email` with those → 200 and a session cookie
    - with that cookie `GET /admin/config` → 200; model `displayName`s include `MCP service tokens`, `MCP OAuth clients`, `MCP OAuth connections`, `MCP request log`, `MCP tools`
    - with that cookie `POST /mcp/service-tokens/create` body `{name: "smoke"}` → 200, `body.data.token` matches `/^mcp_[0-9a-f]{64}$/`; `POST /mcp` `tools/call` `whoami` with it → result text contains `smoke-admin@example.com`
    - `PATCH /configuration` body `{mcp: {oauthEnabled: false}}` → 200; `GET /.well-known/oauth-authorization-server` → 404; `POST /mcp` no auth → 401 with no `www-authenticate`; service token `whoami` still works; PATCH back to `true` → metadata 200
    - the seed ran while sign-up was closed (default), proving the seed path
    - `POST /api/auth/sign-up/email` new email → 400 `SIGN_UP_DISABLED`; `PATCH /configuration` `{auth: {signUpOpen: true}}` → same sign-up 200
    - that new non-admin user signs in and sends `PATCH /configuration` `{mcp: {oauthEnabled: false}}` → 403; `GET /.well-known/oauth-authorization-server` still 200
    - Claude identity switch: `POST /oauth/register` a client with redirect `http://127.0.0.1/cb`; `GET /oauth/authorize` (PKCE S256, admin session) → redirect `Location` contains `/console/oauth/consent`; `PATCH /configuration` `{mcp: {claudeIdentityEnabled: true}}` → same authorize → `Location` contains `/oauth/consent/` and not `/console/`
    - existing full-app checks unchanged
  - Blast radius: CircleCI `smoke` job time and prerequisites (it already builds admin-spa's web export)
  - Test skills: terreno-backend-tests; docs/testing/e2e.md smoke rules
  - Docs: docs/testing/e2e.md package smoke time
- [x] **T11** — Changelog and cross-links
  - Depends on: T3, T4, T9
  - Files: changelog/unreleased entry, docs/reference/api.md (`signUp.isOpen` row), docs/how-to/manage-mcp-in-admin.md (link to the new how-to and the runtime switches), docs/how-to/expose-mcp-server-safely.md (link)
  - Criteria: unreleased changelog names `--mcp`, `terreno bootstrap mcp`, `mcpRequireAuth`, `mcpOAuth.isEnabled`, `clientIdMetadataDocuments.isEnabled` / `consentWhileEnabled`, and `signUp.isOpen`; docs/reference/api.md has the `signUp.isOpen` row; the two MCP how-tos link `create-an-mcp-server.md`; docs build passes.
  - Cases: none (untestable: prose). Roast checks that links resolve and that the docs site builds.
  - Test skills: terreno:update-docs

## Assumptions

- `--mcp` is a boolean flag; `terreno bootstrap mcp` mirrors `bootstrap app`'s flags.
- The generated server keeps `organizations` + RBAC (`access.ts`) so `mcpAdminStatements` gate the MCP admin screens, and keeps `AuditApp` + `AccountSecurityApp` as part of "authentication options".
- `allowedRedirectHosts` deliberately differs from example-backend (which always allows loopback): loopback only outside production.
- `rateLimit` is on with `trustProxy: 1` when deployed (OAuth registration and token endpoints are unauthenticated), off in dev, as the app scaffold does.
- `.mcp.json` / `.cursor/mcp.json` still point editors at the hosted Terreno docs MCP (`--mcp-server-url`); the server's own `/mcp` is documented in README and CLAUDE.md.
- The CIMD switch copies example-backend: built-in consent, admins only, for every client while it is on (Q5).
- The console's settings are the only source of truth for the three auth switches; there are no env vars for them (Q7).
- The framework switches (T5–T8) ship in this plan's PR, not a separate plan (D4).
- Only admins can change them: `ConfigurationApp`'s update guard (`PATCH /configuration`) already requires admin.
- The generic Configuration screen renders boolean fields from the schema, so no screen work is needed (verified in T10 over HTTP, not by screenshot).
- The published `@terreno/admin-spa` ships its server build, so a scaffolded app's `/console` works after `bun install` (the skill's step 2 check relies on this).

## Open questions (recommendation assumed)

| ID | Question | Recommendation | Why | If answered differently | Tasks affected |
| --- | --- | --- | --- | --- | --- |
| Q2 | Expose scaffold-time flags for auth (`--oauth`, `--no-service-tokens`)? | No | Every mode is a console switch now | Flag parsing and conditional generation in T1–T4 | T1–T4 |
| Q4 | Keep organizations/RBAC in the MCP scaffold? | Yes | `mcpAdminStatements` gate the MCP admin screens | Drop `access.ts` and organizations; admin uses `IsAdmin` only | T1 |
| Q5 | While Claude identity (CIMD) is on, which consent page is used? | The built-in admin-only page for every client, as example-backend does | That setup is already tested there. The cost: while it's on, only an admin with TOTP enrolled can approve any connection | Keep console consent for registered clients and use the built-in page only for CIMD clients (more framework work in T7) | T7, T9 |
| Q9 | How does the admin enrol TOTP in an MCP-only scaffold, which has no app UI? | Document curl calls to Better Auth's `two-factor/enable` and `verify-totp` in the how-to; a console screen is X8 | Nothing in the console enrols TOTP today (`MemberSecurityPanel` only shows status) | Build the console self-enrolment screen in this plan (admin-spa + admin-frontend task) | T9 |
| Q6 | Include the single-binary build in this plan? | No, it's X6 | It wasn't requested, and it needs a manual regression case | Add a task after T9 plus a regression case | T9, T11 |
| Q7 | Should env vars be able to override the console switches (for example, to lock OAuth on in production)? | No: the console is the only source | One source of truth; an env override makes the screen lie | Add `MCP_OAUTH_LOCK`-style env overrides that make the field read-only | T9 |
| Q8 | When OAuth is switched off, should already-issued OAuth tokens stop working? | Yes, they're rejected until it's switched back on | "Off" should mean no OAuth access; connections resume when it's back on | Accept existing tokens, block only new registrations and authorizations | T6 |

## Expansions (follow up later)

| ID | Idea | Why it came up | Rough size | Depends on |
| --- | --- | --- | --- | --- |
| X1 | Rewrite the `bootstrap-mcp-server` skill (terreno-skills repo) to call `create-terreno-app --mcp` | Skill duplicates what the generator now does | S | T3 released |
| X2 | `terreno_bootstrap_mcp` prompt in `@terreno/mcp` | The full app has a `terreno_bootstrap` prompt | S | T3 |
| X3 | Model-backed sample tools (`mcp: {methods: [...]}` on a generated model) | A starter beyond `whoami` | S | T1 |
| X4 | Cloud Run / systemd deploy templates for the binary | Binary has no in-repo deploy recipe | M | X6 |
| X6 | Single-binary build with the console embedded (skill steps 5–6) | The `bootstrap-mcp-server` skill ships it | S | T9 |
| X7 | Confirm dialog on the Configuration screen for switches that cut off live connections | Elephant: turning OAuth off disconnects connectors without warning | S | T9 |
| X8 | Console screen for an admin to enrol TOTP | Needed before turning Claude identity on (Q9) | M | T7 |

## Decisions

| ID | Question asked | Answer | What it changes |
| --- | --- | --- | --- |
| D1 (durable) | New MCP-only mode, or replace the full-app bootstrap? | Add an MCP-only mode; full app stays the default | `--mcp` flag + `terreno bootstrap mcp`; `generateAllFiles` untouched |
| D2 | Should OAuth be on by default? | On by default | `mcp.oauthEnabled` defaults to true; `/mcp` answers anonymous callers with a 401 challenge |
| D4 | Ship the `@terreno/api` runtime switches (T5–T8) in this plan or separately? | One plan, one PR | T9–T10 prove the switches end to end in the same PR |
| D3 | Which controls should the console have? | The existing MCP screens, plus auth modes switchable at runtime | Adds T5–T9 (four opt-in `@terreno/api` switches + scaffold wiring); X5 pulled in as T5 |

## Sign-off

Status: approved 2026-11-28; complete — shipped in #1752 (verified 2026-11-30)
Cut: 3 rounds (third after D3 changed the plan), 35 findings: 28 fixed, 7 moved (OAuth default → D2, console controls → D3, CIMD consent → Q5, binary → Q6/X6, bundling → D4, TOTP enrolment → Q9/X8, disconnect warning → X7), 0 rebutted
