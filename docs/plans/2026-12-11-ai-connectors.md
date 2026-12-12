# AI connectors: admin-configured MCP servers that users sign in to

Status: approved 2026-12-12
Slug: `ai-connectors`
State: `.terreno/pipeline/ai-connectors.json`
Request (verbatim): "add support for connectors that allow access to data into gpt. like the ability to custom add a connector like slack to bring that data in"
Follow-up (verbatim): "ensure it's possible for an admin to configure the tools for other users though, though the users will have to do their own login to connect the tool"

## Brief

GPT chat (`@terreno/ai`) gets a way to reach outside data on demand. Admins add **connectors**
at runtime. A connector is a remote MCP server, such as Slack's hosted MCP server, plus its
OAuth app credentials. For each connector the admin chooses which tools are on, which tools
need approval, and which users get it. Each user then connects with **their own account**,
through OAuth or a personal token. After that, the connector's tools appear only in that
user's chat turns, and they see only the data that account can see.

Today `@terreno/ai` has one code-configured `MCPService`: a fixed server list (the example app
reads one SSE URL from `MCP_SERVER_URL`), shared by every user, and it cannot change at
runtime. That path stays as it is.

**Human decisions so far:** live MCP connectors come first, and sync/ingestion is parked
(Expansions). Admins add connectors and choose the tools and the audience. Users do their own
login.

**Naming:** in this repo, "connector" already means the opposite direction: an external
assistant such as Claude.ai connecting *into* a Terreno app's `/mcp`
(`docs/user-guide/account/connect-ai-assistant.md`). The code calls the new thing
`AiConnector`. The docs say "AI connectors (outbound)" and link the two pages to each other.
See OQ-5.

**Elephant:** prompt injection. Text in a Slack message can tell the model to call another
connector's tool, or a write tool, and send data out. The plan's answer is approval by default
for every connector tool (T3), admin tool allowlists (T2), and an audit row for every call
(T3). Once an admin turns approval off for a tool, the human reading the chat is the only
guard left.

## Scope

- `AiConnector`, an admin-managed model:
  - URL and transport (`http` or `sse`).
  - Auth type: `none`, `bearer` (a per-user token), or `oauth`.
  - OAuth client credentials, encrypted.
  - `enabled`.
  - `audience`: `{roles, userIds}`. When both are empty, every authenticated user is in it.
  - Per-tool config (`enabled`, `requireApproval`), filled in by tool discovery.
  - `phiApproved` and `logToolResults`.
- `AiConnectorConnection`, one per (user, connector): encrypted tokens, `status`
  (`connected`, `needsReauth`, `error`), and `lastError`.
- Connector tools are resolved per request in the chat turn (`chatTurn.ts`, `gpt.ts`, and
  `/gpt/tools`). Each tool is namespaced `<connectorSlug>__<tool>`. Connections open with a
  timeout and close in `finally`.
- A server-side OAuth 2.1 client:
  - Discovery (RFC 9728 and RFC 8414), PKCE S256, and a `state` tied to the user and
    connector with a TTL.
  - A callback on the backend.
  - Token refresh, and `needsReauth` after a 401.
  - Dynamic client registration when the admin gives no client id.
- Encrypting secrets at rest, with key rotation. There is no server-side helper for this today.
- An outbound URL guard (SSRF), and an audit trail.
- Admin screen: the `AiConnector` model in `AIAdminApp` (the "AI" group), plus a "Discover
  tools" action.
- User screen: a "Connectors" settings screen in example-frontend. It lists the connectors the
  user is in the audience for, connects (OAuth or token), shows status, and disconnects. Web
  and native.
- Wiring in the example app, a regenerated SDK, and docs (explanation, reference, how-to, user
  guide).

## Non-scope

- Data sync or ingestion (copying Slack into Mongo). See Expansion E-1.
- Slack-specific adapters. Slack is reached only through its MCP server.
- Users adding their own arbitrary URLs. See Expansion E-2.
- Changes to the code-configured `MCPService` / `MCP_SERVER_URL` path.
- MCP resources and prompts. Only tools are in scope.

## Architecture decisions

1. **A client per request, not a shared one.** `resolveConnectorTools({user})` loads the
   user's connections. It keeps those that are connected, whose connector is enabled, and whose
   audience includes the user.
   - It opens one `createMCPClient` per connection. `@ai-sdk/mcp` 1.0.104 is installed. It
     supports `type: 'http' | 'sse'` and `authProvider` (checked in
     `node_modules/@ai-sdk/mcp/dist/index.d.ts`).
   - It keeps only the tools the admin enabled, and wraps each one with its namespaced name,
     its approval flag, and the audit write.
   - It closes the clients after the turn.
   - A connection that fails or takes longer than 5 s is skipped and logged.
   - Host, MCPService, and built-in tools win any name clash. The namespace prevents clashes
     between connectors.
2. **A server-side `OAuthClientProvider` backed by Mongo**, one per (user, connector).
   - `redirectToAuthorization(url)` stores the URL instead of redirecting. The connect action
     returns `{authorizationUrl}`.
   - `saveCodeVerifier` and the `state` go on an `AiConnectorAuthState` document: TTL 10 min,
     single use.
   - `saveTokens` encrypts the tokens onto the connection.
   - `clientInformation` returns the admin's client id and decrypted secret, or a stored client
     from dynamic registration.
3. **The OAuth callback is a backend route.** `GET /ai/connectors/oauth/callback` reads `code`
   and `state`. The state record holds the user, so the callback needs no session cookie. It
   exchanges the code, then redirects to a `returnUrl` checked against the `AiApp` allowlist
   `connectors.returnUrls`. It is an OAuth redirect endpoint, the same exception the auth
   plugins get in `docs/explanation/model-router-actions.md`. Everything else is a
   `modelRouter` action.
4. **Encryption.** `encryptSecret` / `decryptSecret` use AES-256-GCM.
   - `AI_CONNECTOR_SECRET_KEY` (32 bytes, base64) encrypts.
   - `AI_CONNECTOR_PREVIOUS_SECRET_KEYS` (a comma list) only decrypts, which is how keys rotate.
     The ciphertext carries a key id: `v1:<kid>:<iv>:<tag>:<ct>`.
   - Encrypted fields are `select: false`. They never appear in `toJSON`, OpenAPI, admin
     list/read, or sync. Admins can write them but not read them back.
   - A connection token that cannot be decrypted turns the connection into `needsReauth`.
   - A client secret that cannot be decrypted returns 500 `Connector secret unreadable` and
     logs an error.
5. **Audience and per-tool config live on the connector.** `audience: {roles: string[],
   userIds: ObjectId[]}`. When both are empty, every authenticated user is in the audience, so
   apps without RBAC can still pick users.
   - "Discover tools" uses the admin's own connection. Admins may connect to any connector,
     enabled or not and in its audience or not, so they can set it up before users see it.
   - When discovery merges tools, new ones start as `{enabled: false, requireApproval: true}`
     and vanished ones get `missing: true`. The admin's existing settings are kept.
6. **Approval.** Connector tools set the AI SDK's `needsApproval` from `requireApproval`, which
   defaults to true. They reuse the approval asks in `chatTurn.ts` (`origin: "approval"`).
   Approval asks need chat asks turned on (with asks off, a `needsApproval` tool never runs).
   So `connectors.enabled` without `asks` throws when `AiApp` is constructed.
7. **Disable and disconnect.** Tools are resolved every turn, so `enabled: false` takes effect
   for everyone on the next turn.
   - Disconnect deletes the tokens and revokes them at the provider when it advertises a
     revocation endpoint (best effort).
   - Deleting a connector deletes its connections.
   - `deleteUserConnectorData(userId)` is exported for apps to call when they delete or disable
     a user.
8. **Audit.** The connector routers set `audit: true`, which needs `AuditApp`. Every connector
   tool call writes an audit event
   `{userId, connectorId, tool, outcome: "approved" | "denied" | "auto" | "error"}`. Arguments
   and results are left out. Connect, disconnect, and needs-reauth changes are audited too.
9. **Outbound URL guard (SSRF).** `assertSafeOutboundUrl(url)` resolves the host.
   - It refuses non-https URLs and private, loopback, link-local (including
     `169.254.169.254`), and unique-local addresses. Loopback over http is allowed only when
     `NODE_ENV !== "production"`.
   - It runs on the connector URL at save, and on every discovered metadata, authorization,
     token, registration, and revocation URL.
   - It also runs inside a custom `fetch` used by the MCP transport, with `redirect: "manual"`,
     a 5 s timeout, and a 64 KiB cap on metadata bodies.
10. **Outbound PHI.** Tool arguments the model builds can carry chat content, which may be
    PHI, to the vendor. A connector carries `phiApproved` (the admin attests the vendor is under
    a BAA or approved for PHI; default false) and `logToolResults` (default true; false keeps
    results out of `AIRequest` logs). D-3: a connector with `phiApproved: false` cannot be set
    `enabled: true` (400 `Connector not approved for PHI`) unless the app sets
    `connectors.requirePhiApproval: false`.
11. **Model-level enforcement.** Encryption of secret fields, `assertSafeOutboundUrl` on `url`, and
    the PHI gate run in `AiConnector` `pre("validate")` hooks. Every write path, including the
    generic admin CRUD that `AIAdminApp` mounts, goes through them.
12. **Approval text is ours, not the vendor's.** Connector tools build their own confirm text:
    `Allow <Connector name> to run <tool>?`, with the arguments shown truncated to 500 chars. The
    vendor's tool description is never used as the approval prompt.
13. **`/gpt/tools` lists from saved config.** For a connected user it lists the connector's
    enabled `tools[]`, with `source: "connector"`. It opens no live connection.

## Risks

- **Prompt injection and data exfiltration** across connectors (see Elephant).
- **Outbound PHI.** Chat content goes to third-party MCP servers as tool arguments (decision
  10, D-3).
- **Outside data persisted.** Connector results are stored in `GptHistory`, which syncs to
  devices, and in `AIRequest` logs unless `logToolResults: false`. The explanation page
  documents this.
- **SSRF.** Covered by decision 9.
- **Turn latency.** Each turn opens N connectors. A 5 s timeout and parallel connects bound
  the delay. Caching is Expansion E-4.
- **Lost key.** Losing the key breaks every connection. Users see `Needs reauth` and
  reconnect. Connector client secrets must be re-entered. The how-to says so.
- **Provider quirks.** Slack's MCP server needs a registered Slack app; this is unverified.
  Confidential clients are covered by `addClientAuthentication`.

## Rollout

Connectors are opt-in through a shared `connectors` option, `{enabled, returnUrls,
requirePhiApproval?}`, plus `AI_CONNECTOR_SECRET_KEY` and a registered `AuditApp`. Two ways to
turn them on:

- **`AiApp`:** `new AiApp({aiService, asks: {...}, connectors: {...}})`.
- **Route registrars** (the example backend's path, `example-backend/src/api/ai.ts:823`): set
  `chat.connectors` and call the new `addAiConnectorRoutes(router, {chat})`.

Both paths call one validator, `validateConnectorOptions`. It throws when asks are off or the
key is missing. `AIAdminApp({connectors: true})` adds the admin screens. With connectors off,
no routes, models, or admin screens are added. No migration is needed: the collections are new.

## Assumptions

- Models go in `ai/src/models/`, types in `ai/src/types/`, and routes in
  `ai/src/routes/connectors.ts`, as `modelRouter` routes plus actions.
- Audience roles come from the existing RBAC (`api/src/rbac`).
- No test touches Slack.
  - Backend tests start an in-process MCP server (`@modelcontextprotocol/server`, Streamable
    HTTP) with an optional bearer check, plus a stub authorization server.
  - OAuth e2e points a connector at the example backend's own `/mcp`. Playwright already sets
    `MCP_OAUTH_ENABLED=true` and `PUBLIC_API_URL` for it (`example-frontend/playwright.config.ts:219`).
- The example backend already turns asks on (`example-backend/src/api/ai.ts:801`).

## E2E tests

Guide: `docs/testing/e2e.md`.

| Criterion | Layer | Spec | Written by |
| --- | --- | --- | --- |
| Admin creates a connector to the example backend's `/demo-mcp`, connects on the Connector tools screen, discovers `echo`, enables it, and restricts the audience to a role | browser | `example-frontend/e2e/admin-ai-connectors.spec.ts` | T8 |
| A user in the audience sees the connector in Settings → Connectors, connects with a token, and sees `Connected`. A user outside the audience does not see it | browser | `example-frontend/e2e/ai-connectors.spec.ts` | T7 |
| A user connects an OAuth connector (the example backend's own `/mcp`), completes consent, returns to Settings, and sees `Connected`. Disconnect returns it to `Not connected` | browser | `example-frontend/e2e/ai-connectors.spec.ts` | T9 |
| The connected user's `GET /gpt/tools` includes `{name: "demo__echo", source: "connector"}` and drops it after the admin disables the connector (checked through Playwright `request` inside the browser spec) | http | `example-frontend/e2e/ai-connectors.spec.ts` | T7 |

Running a connector tool through a real chat turn, including the approval ask, is proven by
the backend integration tests in T0 and T3 with the AI SDK mock model. The e2e chat path uses
the `mockGpt` SSE stubs, which do not reach the backend, so an e2e chat assertion would prove
nothing more.

## Regression cases

| Case | Suite | Why manual |
| --- | --- | --- |
| Start: iOS or Android dev build, signed in, an OAuth connector in the user's audience. Action: Settings → Connectors → Connect. Expected: the system auth sheet opens; after consent, the app returns to Settings → Connectors and the row shows `Connected` | `docs/regression/ai.md` | The OS auth session and the return through the app scheme cannot be driven by the web-only Playwright/Maestro setup |

## User guide

| Page | Change | Task |
| --- | --- | --- |
| `docs/user-guide/ai/connectors.md` | New: what connectors are, Connect / Disconnect, what `Needs reauth` means, and that a tool may ask "Allow …?" before it runs | T7, T9 |
| `docs/user-guide/ai/chat.md` | Update: connected apps' tools can be used in chat and may ask for approval | T3 |
| `docs/user-guide/account/connect-ai-assistant.md` | Update: one line pointing to Connectors for the other direction | T7 |
| `docs/user-guide/admin/ai-connectors.md` | New: add a connector, set up the OAuth app, the PHI/BAA attestation, and audience; then on the Connector tools screen, Connect, Discover tools, and turn approval on or off per tool | T8 |

## Design

None — follows existing patterns. The user screen copies
`example-frontend/app/settings/skills.tsx`: a Card list with a status Badge, Buttons, and a
Modal for entering a token. The admin screen is the generated admin model form with
`fieldOverrides` plus an admin action. There is no new layout.

## Tasks

Dependency graph. T1 and T10 run in parallel with T0. The chain
T0 → T2 → T3 → T4 → T5 → T6 is serial because each link edits `routes/connectors.ts` and
`service/connectorTools.ts`, which the previous link wrote. T7, T8, and T9 fan out after it.

### T0 — Tracer: a connector with no auth reaches one user's chat turn

- Depends on: none
- Files: `ai/src/models/aiConnector.ts`, `ai/src/models/aiConnectorConnection.ts`, `ai/src/types/connectors.ts`, `ai/src/service/connectorTools.ts`, `ai/src/routes/connectors.ts`, `ai/src/service/chatTurn.ts` (~1310), `ai/src/routes/gpt.ts` (~418 `/gpt/tools`, ~466), `ai/src/aiApp.ts`, `ai/src/types/index.ts` (`GptRouteOptions.connectors`), `ai/src/index.ts` (export `addAiConnectorRoutes`, `validateConnectorOptions`)
- Criteria:
  - `validateConnectorOptions` throws `connectors require asks` when asks are off. `AiApp` and `addAiConnectorRoutes` both call it.
  - `GET /gpt/tools` lists a connected user's enabled connector tools with `source: "connector"`, without opening a connection.
  - The `AiConnector` model exists. In this task it supports `authType: "none"` only, and each entry in `tools[]` has `{name, description, enabled}`.
  - `POST /ai/connectors/:id/connect` returns 200 `{data: {connectorId, status: "connected"}}`. An unknown id returns 404. A connector that is disabled for a non-admin returns 404.
  - `DELETE /ai/connectors/:id/connection` returns 200 `{data: {deleted: true}}`. It only ever touches the caller's own connection.
  - A connected user's chat turn includes `<slug>__<tool>` for enabled tools only. Other users' turns do not. The remote tool runs, and its result reaches the model.
  - After disconnect, the next turn has no connector tools.
  - A connector that is down, or that hangs past 5 s, is skipped with `logger.warn`, and the turn still completes.
  - The existing `mcpService` behaviour is unchanged.
- Verification: `bun test --only-failures ai/src/service/connectorTools.test.ts ai/src/routes/connectors.test.ts ai/src/routes/gpt.test.ts ai/src/aiApp.test.ts`
- Docs: `docs/reference/ai.md` (the `connectors` option, routes, models), `docs/explanation/ai-connectors.md` (new: the per-request seam, namespacing, inbound vs outbound)
- Skills: `terreno:terreno-backend-api`, `terreno:terreno-backend-tests`, `terreno:mongoose-schema-safety`
- Test brief:
  - Seam: HTTP (`supertest` on `AiApp`) and `resolveConnectorTools({user})`.
  - Interface: `resolveConnectorTools({user}): Promise<{tools: Record<string, Tool>; close: () => Promise<void>}>`, plus the routes and bodies in the criteria.
  - Cases:
    - User A is connected and user B is not: A's turn has `demo__echo`, B's does not.
    - A tool with `enabled: false` is absent.
    - Connectors `a` and `b` both expose `search`: both `a__search` and `b__search` are present.
    - A host tool named `demo__echo` is kept, and the connector's copy is dropped with a warning.
    - The server is down: the turn finishes and a warning is logged.
    - The server hangs: it is skipped after 5 s and `close` is still called.
    - The mock model calls `demo__echo` with `{text: "hi"}`: the history holds a tool result `"hi"`.
    - Connecting to an unknown id returns 404.
    - User B's `DELETE` leaves A's connection intact.
    - `AiApp` with connectors and no asks throws.
  - Blast radius: the `/gpt/tools` listing, `runBufferedChatTurn`, and the existing `MCPService` tests.
  - Test skills: `terreno:terreno-backend-tests`.

### T1 — Encrypt secrets at rest, with rotation

- Depends on: none
- Files: `ai/src/service/secretBox.ts`, `ai/src/service/secretBox.test.ts`
- Criteria:
  - `encryptSecret(plain)` returns `v1:<kid>:<iv>:<tag>:<ct>`, and `decryptSecret` round-trips it.
  - Text encrypted under a previous key still decrypts when that key is listed in `AI_CONNECTOR_PREVIOUS_SECRET_KEYS`.
  - A tampered tag, an unknown kid, or a missing or short key throws `SecretBoxError` with a code (`tampered`, `unknownKey`, `missingKey`).
- Verification: `bun test --only-failures ai/src/service/secretBox.test.ts`
- Docs: `docs/reference/ai.md` (env vars, rotation)
- Skills: `terreno:backend-test-env`
- Test brief:
  - Seam: function.
  - Cases:
    - Round trip.
    - Two encryptions of the same text produce different ciphertexts.
    - Flipping one byte throws `tampered`.
    - Previous-key ciphertext decrypts after rotation.
    - A ciphertext whose key was removed throws `unknownKey`.
    - No key throws `missingKey`.
  - Blast radius: none.
  - Test skills: `terreno:backend-test-env`.

### T10 — Outbound URL guard

- Depends on: none
- Files: `ai/src/service/safeOutbound.ts`, `ai/src/service/safeOutbound.test.ts`
- Criteria:
  - `assertSafeOutboundUrl(url, {allowLoopbackHttp})` throws `UnsafeUrlError` for non-https URLs and for hosts that resolve to `10/8`, `172.16/12`, `192.168/16`, `127/8`, `169.254/16`, `::1`, `fc00::/7`, or `fe80::/10`.
  - `allowLoopbackHttp` (true outside production) lets `http://127.0.0.1` and `http://localhost` through.
  - The connection uses the address that was checked, through a custom `lookup` or dispatcher, so DNS rebinding cannot swap in a private IP.
  - `safeFetch(url, init, {maxBytes, timeoutMs})` applies the guard, `redirect: "manual"` (a 3xx is an error), the timeout, and the size cap.
- Verification: `bun test --only-failures ai/src/service/safeOutbound.test.ts`
- Docs: `docs/explanation/ai-connectors.md` (SSRF section)
- Skills: `security-audit`, `terreno:terreno-backend-tests`
- Test brief:
  - Seam: function. Inject a DNS resolver.
  - Cases:
    - `https://10.0.0.5` is refused.
    - `https://metadata.internal`, resolving to `169.254.169.254`, is refused.
    - `http://example.com` is refused.
    - `https://example.com`, resolving to `93.184.216.34`, is allowed.
    - Loopback http is allowed only with the flag.
    - A 302 response makes `safeFetch` throw.
    - A 70 KiB body with a 64 KiB cap throws.
    - A hang throws after `timeoutMs`.
    - A resolver that returns `93.184.216.34` and then `127.0.0.1` makes the actual connection go to `93.184.216.34`, or the call is refused.
  - Blast radius: none.

### T2 — Admin config: audience, per-tool settings, discovery, audit of config

- Depends on: T0, T10
- Files: `ai/src/models/aiConnector.ts`, `ai/src/routes/connectors.ts`, `ai/src/service/connectorTools.ts`
- Criteria:
  - `audience: {roles, userIds}`. When both are empty, every authenticated user is in the audience. A user outside the audience gets 404 on connect and never receives the connector's tools.
  - Admins may connect to any connector, whatever its `enabled` or `audience`.
  - Setting a connector to `enabled: false` hides it from users and drops its tools on the next turn.
  - The admin-only `POST /ai/connectors/:id/discoverTools` uses the admin's own connection and merges the server's tools:
    - New tools get `{enabled: false, requireApproval: true}`.
    - Existing settings are kept.
    - Tools that vanished get `missing: true`.
    - Without an admin connection it returns 409 `Connect this connector first`.
  - The user list (`GET /ai/connectors/available`) returns `{id, name, description, authType, tools: [{name, description}], status}` only: no URL, no secrets, no approval config.
  - Non-admins get 403 on create, update, delete, and discover.
  - Connector create, update, and delete write audit events.
  - Setting `enabled: true` while `phiApproved: false` returns 400 `Connector not approved for PHI`, unless `requirePhiApproval: false` (D-3). This is enforced in the model hook.
  - Saving a connector URL runs `assertSafeOutboundUrl` from T10 in the `pre("validate")` hook and returns 400 `Connector URL not allowed` when it fails.
- Verification: `bun test --only-failures ai/src/routes/connectors.test.ts`
- Docs: `docs/explanation/ai-connectors.md` (admin control model)
- Skills: `terreno:terreno-backend-api`, `terreno:terreno-backend-tests`
- Test brief:
  - Seam: HTTP.
  - Cases:
    - Audience role `clinician`: a user without the role gets 404 on connect, and `available` omits the connector.
    - Audience `userIds: [A]`: only A sees the connector.
    - An admin connects to a disabled connector: 200.
    - An admin disables the connector: an already-connected user's next turn has no `demo__*` tools.
    - Discover merge keeps an existing `requireApproval: false`, adds a new tool as disabled, and marks a vanished tool `missing`.
    - Discover without an admin connection returns 409.
    - A non-admin POST to discover returns 403.
    - Creating with `https://10.0.0.1/mcp` returns 400.
    - An update writes an audit event.
  - Blast radius: T0 tool resolution.

### T3 — Approval by default, and an audit of every tool call

- Depends on: T2
- Files: `ai/src/service/connectorTools.ts`, `ai/src/service/chatTurn.ts`
- Criteria:
  - With `requireApproval: true`, the turn pauses on an approval ask (`origin: "approval"`, `toolName: "<slug>__<tool>"`).
    - Approve: the remote server receives the call, and the audit outcome is `approved`.
    - Deny: the model gets `{approved: false, reason}`, the server receives nothing, and the outcome is `denied`.
  - The approval ask's prompt is exactly `Allow Demo to run echo?`, with args `{"text":"hi"}`. It is never the vendor description.
  - With `requireApproval: false`, the tool runs at once, and the outcome is `auto`.
  - A remote error gives the outcome `error`.
  - With `logToolResults: false`, the `AIRequest` row omits the tool result.
- Verification: `bun test --only-failures ai/src/routes/gptApprovals.test.ts ai/src/service/connectorTools.test.ts`
- Docs: `docs/user-guide/ai/chat.md`, `docs/explanation/ai-connectors.md` (prompt injection, audit)
- Skills: `terreno:terreno-backend-tests`, `terreno:ai-prompt-governance`
- Test brief:
  - Seam: an HTTP chat turn with the mock model.
  - Cases: the four outcomes above, each with its exact audit event.
  - Blast radius: the existing approval asks for host tools (`gptApprovals.test.ts` must stay green).

### T4 — Personal bearer-token connectors

- Depends on: T3, T1
- Files: `ai/src/models/aiConnectorConnection.ts`, `ai/src/routes/connectors.ts`, `ai/src/service/connectorTools.ts`, `ai/src/aiApp.ts`
- Criteria:
  - `authType: "bearer"`: connect takes `{token}`, encrypts it, and sends `Authorization: Bearer` every turn.
  - The token never appears in a response, in OpenAPI, or in an admin read.
  - `AiApp` with connectors and no `AI_CONNECTOR_SECRET_KEY` throws `missingKey`.
  - A 401 from the server sets `status: "needsReauth"`, skips the connector, and writes an audit event.
  - A token that cannot be decrypted sets `needsReauth`.
- Verification: `bun test --only-failures ai/src/routes/connectors.test.ts ai/src/aiApp.test.ts`
- Docs: `docs/reference/ai.md`
- Skills: `terreno:terreno-backend-tests`
- Test brief:
  - Seam: HTTP plus the in-process MCP server with a bearer check.
  - Cases:
    - The right token makes tools work.
    - The value stored in Mongo starts with `v1:`.
    - GET of the connection has no `token` key.
    - A wrong token gives `needsReauth`, and the turn still completes.
    - A rotated-away key gives `needsReauth`.
    - A missing key makes `AiApp` throw.
  - Blast radius: T0 resolution.

### T5 — OAuth connect: discovery, PKCE, state, callback

- Depends on: T4, T10
- Files: `ai/src/service/connectorOAuth.ts`, `ai/src/models/aiConnectorAuthState.ts`, `ai/src/routes/connectors.ts`, `ai/src/aiApp.ts`
- Criteria:
  - `authType: "oauth"`: `POST /ai/connectors/:id/connect` with `{returnUrl}` returns `{data: {authorizationUrl}}`. A `returnUrl` outside `connectors.returnUrls` returns 400.
  - Discovery follows RFC 9728 and then RFC 8414. It uses the admin `clientId` and encrypted `clientSecret` when set, and dynamic registration otherwise.
  - `GET /ai/connectors/oauth/callback` exchanges the code with the stored PKCE verifier, encrypts the tokens, consumes the state, and 302s to `returnUrl?connector=<id>&status=connected`.
  - An unknown, expired, or reused state gives a 302 with `status=error`, and no tokens are saved.
  - Every outbound URL goes through T10's `safeFetch`.
- Verification: `bun test --only-failures ai/src/service/connectorOAuth.test.ts ai/src/routes/connectors.test.ts`
- Docs: `docs/how-to/add-an-ai-connector.md` (new: a Slack MCP example, the redirect URI to register, key setup), `docs/reference/ai.md`
- Skills: `terreno:terreno-backend-api`, `terreno:terreno-backend-tests`, `security-audit`
- Test brief:
  - Seam: HTTP against a stub authorization server and an MCP server on ephemeral ports.
  - Cases:
    - The happy path stores tokens starting with `v1:`.
    - A reused state is rejected.
    - A state older than 10 min is rejected.
    - User A's state cannot complete for B.
    - A `returnUrl` not on the allowlist returns 400.
    - Discovered `authorization_endpoint` `https://169.254.169.254/x` is refused.
    - A confidential client sends `client_secret`.
    - With no client id, dynamic registration is used.
  - Blast radius: none outside connectors.

### T6 — OAuth lifecycle: refresh, needs-reauth, disconnect, revoke, cascades

- Depends on: T5
- Files: `ai/src/service/connectorOAuth.ts`, `ai/src/service/connectorTools.ts`, `ai/src/routes/connectors.ts`, `ai/src/index.ts`
- Criteria:
  - An expired access token is refreshed before the turn, and the rotated tokens are saved.
  - A failed refresh or a 401 sets `needsReauth` and skips the connector.
  - Disconnect deletes the tokens and revokes them when the provider advertises revocation. Revocation failures are logged and never block the delete.
  - Deleting a connector deletes its connections.
  - `deleteUserConnectorData(userId)` deletes all of the user's connections and revokes their tokens.
- Verification: `bun test --only-failures ai/src/service/connectorOAuth.test.ts`
- Docs: `docs/explanation/ai-connectors.md` (lifecycle), `docs/reference/ai.md` (`deleteUserConnectorData`)
- Skills: `terreno:terreno-backend-tests`
- Test brief:
  - Seam: service plus HTTP with the stub authorization server.
  - Cases:
    - An expired token is refreshed, and the new token is stored.
    - A failed refresh gives `needsReauth`.
    - A revocation 500 still deletes the connection.
    - Deleting a connector cascades to its connections.
    - `deleteUserConnectorData` removes 2 of 2 connections.
  - Blast radius: T0 resolution.

### T7 — User settings screen: list, token connect, status, disconnect

- Depends on: T4, T2
- Files: `example-backend/src/api/ai.ts`, `example-frontend/store/apiSdk.ts` (regenerated), `example-frontend/app/settings/connectors.tsx`, `example-frontend/app/settings/_layout.tsx`, `example-frontend/e2e/ai-connectors.spec.ts`
- Criteria:
  - `example-backend/src/api/ai.ts` sets `chat.connectors` (`returnUrls`, `requirePhiApproval: false` for the demo), calls `addAiConnectorRoutes`, and reads `AI_CONNECTOR_SECRET_KEY`. `AuditApp` is already registered (`server.ts:481`).
  - The example backend adds two demo MCP endpoints for e2e that expose an `echo` tool: `/demo-mcp` (no auth) and `/demo-mcp-bearer` (requires `Bearer demo-token`). It is mounted only when `NODE_ENV !== "production"`.
  - When an admin opens Settings → Connectors, the list shows every connector, whatever its `enabled` or audience, so the admin can connect before running Discover.
  - Settings → Connectors lists the connectors in the user's audience with a status Badge: `Not connected`, `Connected`, or `Needs reauth`.
  - A bearer connector opens a token Modal. Connect then shows `Connected`.
  - Disconnect asks for confirmation, then resets the status.
  - testIDs follow `settings-connectors-*`.
  - The screen has loading, error, and empty states.
- Verification: `bun run frontend:test`; `bun run frontend:e2e -- ai-connectors.spec.ts`; screenshots saved to `/opt/cursor/artifacts/`
- Docs: `docs/user-guide/ai/connectors.md`, `docs/user-guide/account/connect-ai-assistant.md`
- Skills: `terreno:terreno-ui`, `terreno:terreno-frontend-tests`, `terreno:verify-ui-changes`, `terreno:generate-sdk`
- Test brief:
  - Seam: RNTL component plus a Playwright spec.
  - Cases:
    - The list renders all three Badges.
    - The token modal submits, and the status flips to `Connected`.
    - Disconnect confirms first.
    - A user outside the audience sees the empty state `No connectors available`.
    - The `/gpt/tools` http row passes.
  - Blast radius: settings navigation.

### T8 — Admin screens for connectors

- Depends on: T7, T2, T1
- Files: `ai/src/aiAdminApp.ts`, `ai/src/aiAdminApp.test.ts`, `admin-frontend/src/widgets/AIConnectorToolsScreenWidget.tsx` (new), `admin-frontend/src/index.tsx` (export), the screen-widget registry that maps `ai-requests` to `AIRequestsScreenWidget` (wire `ai-connector-tools` the same way), `example-backend/src/server.ts` (`AIAdminApp({connectors: true})`), `example-frontend/e2e/admin-ai-connectors.spec.ts`
- Criteria:
  - `AIAdminApp({connectors: true})` contributes `AiConnector` to the "AI" group. List fields: name, url, authType, enabled, phiApproved, updated. Secret fields are write-only: they show as `set` / `not set` and are never echoed. Audience uses the roles picker plus a user picker. Without `connectors: true`, neither the model nor the screen appears.
  - A custom screen, "Connector tools" (`ai-connector-tools`, built like `AIRequestsScreenWidget` on `useAdminRpc`), lists connectors with the admin's connection status. It has:
    - **Connect** for none/bearer connectors (OAuth admins connect from Settings → Connectors).
    - **Discover tools**, which calls `POST /ai/connectors/:id/discoverTools`.
    - A per-tool table with `enabled` and `requireApproval` toggles, saved through `PATCH`.
  - Writes through the generic admin CRUD still encrypt secrets and enforce the URL guard and PHI gate (decision 11).
- Verification: `bun test --only-failures ai/src/aiAdminApp.test.ts ai/src/routes/connectors.test.ts`; `bun run --cwd admin-frontend test:ci`; `bun run frontend:e2e -- admin-ai-connectors.spec.ts` (against the example backend's `/demo-mcp`)
- Docs: `docs/user-guide/admin/ai-connectors.md`, `docs/how-to/add-an-ai-connector.md`, `docs/reference/ai.md` (`AIAdminApp` option)
- Skills: `terreno:building-admin-interfaces`, `terreno:verify-ui-changes`
- Test brief:
  - Seam: the admin CRUD over HTTP, the widget in RNTL, and a Playwright spec.
  - Cases:
    - An admin-CRUD create with `clientSecret: "s"` stores a value starting with `v1:`, and the read has no secret value.
    - An admin-CRUD create with `https://10.0.0.1/mcp` returns 400.
    - Enabling a connector with `phiApproved: false` returns 400 when `requirePhiApproval` is on.
    - In the widget: Connect, then Discover, fills `echo`; toggling approval persists.
    - `AIAdminApp()` without the option has no `AiConnector` model.
    - A non-admin cannot see the screens.
    - The Skills entry is unchanged.
  - Blast radius: the Skills admin entry and `ai-requests` screen in `AIAdminApp`.

### T9 — OAuth connect from the app (web and native)

- Depends on: T6, T7
- Files: `example-frontend/app/settings/connectors.tsx`, `example-frontend/e2e/ai-connectors.spec.ts`, `example-backend/src/api/ai.ts` (`returnUrls`), `docs/regression/ai.md`
- Criteria:
  - For an OAuth connector, Connect calls the connect action and opens `authorizationUrl` with `WebBrowser.openAuthSessionAsync(url, returnUrl)`.
  - On return, the screen refetches and shows `Connected`, or shows an error Toast.
  - `Needs reauth` shows a Reconnect button that runs the same flow.
- Verification: `bun run frontend:e2e -- ai-connectors.spec.ts` (the OAuth row); the native regression case
- Docs: `docs/user-guide/ai/connectors.md` (sign-in flow)
- Skills: `terreno:terreno-ui`, `terreno:verify-ui-changes`
- Test brief:
  - Seam: a Playwright spec plus RNTL with `WebBrowser` mocked.
  - Cases:
    - The consent round trip ends at `Connected`.
    - Denied consent shows the Toast `Couldn't connect` and leaves `Not connected`.
    - A `needsReauth` connection shows Reconnect.
  - Blast radius: the T7 screen.

## Open questions

| # | Question | Recommendation (plan assumes) | Changes if different |
| --- | --- | --- | --- |
| OQ-1 | Should connector tools require approval by default? | Yes, and the admin can turn it off per tool | T3 becomes opt-in, and the injection risk grows |
| OQ-2 | Should native OAuth ship in v1, or web only? | Both, via `openAuthSessionAsync` (T9) | Web-only drops the native work in T9 and the regression case |
| OQ-3 | Are connector results kept in `GptHistory` like other tool results? | Yes, with `logToolResults` controlling `AIRequest` only | Redacting results from history adds a task |
| OQ-4 | Can non-admins see a connector's URL? | No | Small T2 change |
| OQ-5 | What does the UI call these? | "Connectors" in Settings; "AI connectors (outbound)" in the docs | Copy only |

## Expansions

- E-1: Sync/ingestion connectors (a scheduled pull into Mongo plus search). This is the next IP.
- E-2: Users adding their own connector URLs, under an admin allow/deny policy.
- E-3: A shared admin-owned account per connector.
- E-4: Caching connector clients and tool lists across turns.
- E-5: MCP resources and prompts.
- E-6: Calling `deleteUserConnectorData` automatically from a User hook in `@terreno/api`.

## Decisions

- D-1 (human, 2026-12-11): Live MCP connectors come first. Sync/ingestion is parked as E-1.
- D-2 (human, 2026-12-11): Admin catalog, user auth. Admins add and configure connectors (tools, approval, audience). Each user signs in with their own account.
- D-3 (human, 2026-12-12): Block by default: a connector without the PHI/BAA attestation cannot be enabled unless the app sets `connectors.requirePhiApproval: false`.

## Sign-off

Cut round 1 found 12 findings (4 blocking):

- Fixed by editing the IP: F1 (asks required), F3 (audit), F4 (T10 guard), F5 (serial chain with reasons), F6 (key check moved to T4), F7 (verify command), F8 (discovery via the admin's connection), F9 (literal codes and cases), F10 (rotation and cascades), F11 (`userIds` audience), F12 (relabelled http, with chat proof in T0/T3).
- F2 (outbound PHI): part of it went into the plan as decision 10. The rest became the fundamental question OQ-0 for the human.

Couldn't-assess items:

- `@ai-sdk/mcp` `authProvider`: verified in the installed 1.0.104 `index.d.ts`.
- The e2e OAuth env: verified at `playwright.config.ts:219`.
- Slack's registration requirement: unverified. It is listed in Risks.

Cut round 2 found 10 findings (4 blocking):

- Fixed by editing the IP: F1 (registrar path plus a shared validator), F2 (custom admin screen instead of an admin action), F3 (model-level hooks), F4 (admin connect, `/demo-mcp` target, T8 depends on T7), F5 (`AIAdminApp` option), F6 (DNS rebinding pin), F7 (our own approval text), F9 (`/gpt/tools` lists from saved config), F10 (`server.ts` dropped from T7).
- F8: answered by the human (D-3).

Couldn't-assess items, now carried as Assumptions:

- Whether nested `tools[]` renders in the admin form. Moot: T8 edits tools on its own screen.
- The `chatTurn.ts` ~1310 seam: confirmed by round 1.
