# One login and separate grants for each MCP connection

Terreno already authenticates MCP clients and stores the grants a user approves. An operator should be able to connect two assistants to the same account and let only one search production logs. A new gateway package will expose approved tools from private MCP servers through that single login.

## The idea

Install `@terreno/mcp-gateway` on a dedicated TerrenoApp. Use the existing app-hosted consent screen with explicit read and write grants. Read examples include `logs.read` and `issues.read`. Each connection gets its own OAuth token family. Reauthorize to expand, revoke to disconnect. Admins select multiple owners and configure each registered OAuth app independently. A configurable policy can instead map verified identities to live RBAC scopes and machine token IDs to individual grants. Never treat a user session as proof of OAuth consent.

## The plan

| # | Task | Depends on | Lands in | Proves it |
| --- | --- | --- | --- | --- |
| T1 | Isolated tools per request | none | API | authenticated HTTP |
| T2 | Scope selection and policy | T1 | gateway | matrix |
| T3 | Proxy reads and writes | T2 | gateway | loopback smoke |
| T4 | Private rollout | T3, T6 | host | consent round trip |
| T5 | Persist owners and app permissions | T2 | gateway | policy HTTP tests |
| T6 | Configure gateway in admin | T5 | admin frontend | browser |

Tracer: authenticate, list one allowed tool, call it and deny a hidden name.
E2E: the gateway smoke covers independent token families. The dedicated browser spec covers two apps and two owners.
Regression: covered by automation.
User guide: admin guide plus existing account flow.
Design: four custom admin screens, existing account consent.
Out of scope: vendor code and deployment in the first package slice.
Open risks: a trusted upstream could return sensitive data. Use least-privilege credentials and limit results. A write can complete after a timeout.
Elephant: An upstream can change what a tool means without changing its name or schema. Require a new scope key when expanding its data access.

## Contract and rollout

Replace the process registry on this mount with a request provider. Keep existing API behavior elsewhere. Generate explicit grants from configured routes. Use the same filtered catalog for discovery and calls. Intersect exact OAuth scopes with current policy on each request. Deny missing grants and unrecognized credential kinds. Allow machine connections only by explicit token ID. Support curated and discovered read and write grants. Pass all tools selects the currently enabled scopes per app or token. New scopes require new approval. Use separate operator-configured HTTP destinations and credentials, no forwarded headers, redirects or retries. Record metadata without inputs or results. Fail closed on policy or transport errors.

Start locally with a fake upstream, then stage the [infra backend](https://github.com/TerrenoLabs/terreno/blob/master/docs/implementationPlans/infra-mcp.md) on a private network. Revoke grants and remove the mount to roll back. Never publish a direct route to the backend. No token migration. Every tool set is bound to a versioned scope including its names, upstream URL, upstream names and strict input schemas. Broadening a set changes its scope. Operators must explicitly enable that version, then each owner must approve it. Never transfer an old approval to a new scope. Use a separate key for a change invisible to these fields.

Store one revisioned policy per issuer. The Owners screen selects permitted Terreno accounts. OAuth apps lists public authorization-code clients by ID and redirect URI, with individual scope toggles. Reject unknown IDs, duplicate owners, unknown scopes and stale saves. Start empty. Enforce admin permissions on server actions. Supply trusted tools, issuer, consent URL and secret resolvers at host installation. Never accept an arbitrary target with a server-held bearer from the browser. Connections selects trusted upstream tool groups. Service tokens grants individual permissions to specific machine credentials and requires an owner. All four screens govern day-to-day access without a redeploy. The [first-build catalog](../reference/mcp-gateway.md#run-the-example) specifies the seven independent search groups. Vendor implementations belong to the private backend. Read [authentication](../explanation/authentication.md) and [OAuth setup](../how-to/enable-mcp-oauth.md) first.

## E2E tests

| ID | Spec or flow | Layer | Proves | Written in |
| --- | --- | --- | --- | --- |
| E1 | mcp-gateway/e2e/smoke.ts | smoke | real HTTP reads and writes reach only the approved upstream, including revocation checks | T3 |
| E2 | example-frontend/e2e/mcpOAuthConsent.spec.ts | Playwright | extend existing grant selection to two approvals for the same owner and client ID and revoke one | T4 |
| E3 | example-frontend/e2e/gateway.spec.ts | Playwright | a service token with all enabled tools, two owners and two apps with disjoint scopes, remove an owner and a grant live, reject stale writes and non-admin access | T6 |

## Regression cases

None — all new behavior is automatable. AUTH-005 remains the third-party connector check.

## User guide

Add docs/user-guide/admin/mcp-gateway.md for all four custom screens (T6). Existing account/connect-ai-assistant.md covers the unchanged consent flow. Document installation in docs/reference/mcp-gateway.md.

## Design

Canvas: none — local design files. Reuse TerrenoOAuthConsentScreen unchanged. Builtin approval of all requested grants is unsuitable.

| Artboard | Task | State |
| --- | --- | --- |
| [Starting admin](https://github.com/TerrenoLabs/terreno/blob/47ce2eb57c386d38970a3ad119b8b8ebe9dd56ec/docs/specs/mcp-gateway/design/current-admin.png) | T6 | Existing navigation |
| [Connections](https://github.com/TerrenoLabs/terreno/blob/47ce2eb57c386d38970a3ad119b8b8ebe9dd56ec/docs/specs/mcp-gateway/design/connections.png) | T6 | Enabled and paused groups |
| [Service tokens](https://github.com/TerrenoLabs/terreno/blob/47ce2eb57c386d38970a3ad119b8b8ebe9dd56ec/docs/specs/mcp-gateway/design/machines.png) | T6 | Empty state |
| [Owners](https://github.com/TerrenoLabs/terreno/blob/47ce2eb57c386d38970a3ad119b8b8ebe9dd56ec/docs/specs/mcp-gateway/design/owners.png) | T6 | Two owners saved |
| [OAuth apps](https://github.com/TerrenoLabs/terreno/blob/47ce2eb57c386d38970a3ad119b8b8ebe9dd56ec/docs/specs/mcp-gateway/design/apps.png) | T6 | One permission allowed |

## Tasks

- [x] **T1** — Serve a dedicated tool catalog
  Depends on: none
  Files: api/src/mcp/oauth{,Metadata,.test}.ts, api/src/mcp/auth.ts, api/src/mcp/server.ts, api/src/terrenoApp.ts, api/src/mcp/server.test.ts, docs/reference/api.md
  Seam: POST /mcp
  Interface: mcpToolProvider receives verified MCPAuthResult and returns MCPToolDefinition[] per request.
  Cases: propagate oauthHasRefreshToken from stored hasRefreshToken, test both real grant kinds. Use consent.scopesFor({userId,clientId}) for display and approval. Require an explicit subset, reject conflicting builtin consent. Wrong owner gets 403 without consuming the request, then owner succeeds. Test denial audit at the HTTP boundary for a parsed tools/call absent from the filtered catalog. Emit outcome and actor only.
  Cases: missing credentials return 401, empty global registry still mounts, unrelated global tools stay hidden, list and direct call agree.
  Blast radius: existing registry, settings and request logging retain defaults for ordinary apps.
  Test skills: Bun HTTP integration, run API MCP tests.

- [x] **T2** — Bind grants to one connection
  Depends on: T1
  Files: mcp-gateway/src/index.ts, package manifests, lockfile, docs/reference/mcp-gateway.md
  Seam: createMcpGateway returns app options and grants.
  Interface: owner IDs and per-client scope keys or async policy returning scope names, approved routes with scope, label, description and Zod input.
  Cases: same owner A logs.read sees logs only, B issues.read sees issues only. Wrong owner, expired or empty grant, session, JWT and unmapped service token expose nothing. Reject duplicate names at startup.
  Blast radius: scope changes take effect next request. No user-wide cache. Require oauthHasRefreshToken === true from verified token storage. Refuse owner-mapped client_credentials and unmarked legacy rows. Test thrown policies return no tools. Bind each project to its own scope, upstream credential and strict schema. Two projects sharing a tool name must use different public aliases. Unknown and forbidden projects must both fail before dispatch.
  Test skills: Bun matrix in mcp-gateway/src/index.test.ts.

- [x] **T3** — Forward a curated read
  Depends on: T2
  Files: mcp-gateway/src/http.ts, mcp-gateway/e2e/smoke.ts, gateway exports and reference
  Seam: MCP v2 client over HTTP.
  Interface: URL, upstream bearer supplier and fixed tool name, return MCP content.
  Cases: logs maps to query_logs once, wrong scope makes zero calls, timeout yields generic error, client closes. Bound requests to 10s and returned text to 1 MiB. Reject malformed input before dispatch. Test a redirect to a second listener receives zero requests, oversized output and failures return "Upstream unavailable" with isError, and only server credentials reach the upstream. Audit actor, tool and outcome without arguments.
  Blast radius: isolate credentials between requests, no global client state.
  Test skills: Bun smoke and typecheck.

- [x] **T4** — Stage an operator deployment
  Depends on: T3, T6
  Files: example-backend/src, example-frontend/e2e/gateway.spec.ts, example-frontend/playwright.config.ts, .circleci/continue-config.yml, example-frontend/e2e/mcpOAuthConsent.spec.ts, docs/how-to/enable-mcp-oauth.md
  Seam: hosted consent to private fixture.
  Interface: two approvals under one OAuth client ID with different subsets and one issuer. Preserve the disjoint-app checks in example-frontend/e2e/gateway.spec.ts and run both gateway scenarios.
  Cases: approve logs alone, refresh, verify issues hidden, revoke and expect 401 while the second approval still works. Check successful calls via request log. Check denial metadata from T1. Assert no arguments, bearer or result.
  Use a dedicated GATEWAY_FIXTURE=1 mode on the example backend on 4000 with existing consent URL on 8082 and loopback fake on a free port. Start and stop the fake with the fixture, with no vendor secrets. Run GATEWAY_FIXTURE=1 MCP_OAUTH_ENABLED=true bun run frontend:e2e in an isolated job with the Playwright config selecting this flow and forbidding skips. Leave ordinary jobs unchanged.
  Blast radius: test-only configuration, preserve regular example tools.
  Test skills: debug-with-mcp, Playwright E2, bun run smoke:local.

- [x] **T5** — Admin policy storage
  Depends on: T2
  Files: mcp-gateway/src/admin.ts, example-backend/src/server.ts, gateway manifest
  Seam: GET /mcp-gateway/policy and POST /mcp-gateway/savePolicy via modelRouter
  Interface: ownerIds, enabledScopes, apps and machines with clientId and exact scopes, revision.
  Cases: save two owners at revision 0, expect revision 1. Stale save 409, non-admin refused, deleted owner loses access, tool expansion blocks previous consent.
  Blast radius: isolate by issuer. Each approval, list and call reads current policy.
  Test skills: Bun HTTP integration.

- [x] **T6** — Manage access in the console
  Depends on: T5
  Files: admin-frontend/src/widgets/{GatewayScreens.tsx,builtInWidgets.ts}, example-frontend/e2e/gateway.spec.ts, docs/user-guide/admin/mcp-gateway.md
  Design: Connections, Owners, OAuth apps and Service tokens above
  Seam: Admin sidebar → MCP Gateway
  Interface: enable and pause trusted upstream groups, add/remove owner by user ID, allow and remove individual app and service-token scopes, save.
  Cases: empty, two owners, app with logs allowed and issues blocked, stale update error, saved state after reload.
  Blast radius: generic admin hosts stay unchanged unless the backend contributes these screens.
  Test skills: debug-with-mcp, verify-ui, Playwright E3.

- [x] **T7** — Admin-managed connections with a config lock
  Depends on: T5, T6
  Files: mcp-gateway/src/{admin.ts,connections.ts,index.ts,http.ts}, api/src/mcp/oauthMetadata.ts, admin-frontend/src/widgets/{GatewayScreens.tsx,GatewayConnectionForm.tsx}, example-backend/src/server.ts, docs/reference/mcp-gateway.md, docs/user-guide/admin/mcp-gateway.md
  Seam: POST /mcp-gateway/saveConnection, refreshConnection, deleteConnection; Connections → Add MCP server
  Interface: admins add, edit, refresh and remove upstream servers by default. Credentials are AES-256-GCM encrypted with MCP_GATEWAY_CREDENTIAL_KEY, write-only, and part of the wire scope. MCP_GATEWAY_CONNECTIONS=config (or connections: "config") serves only deployment-code grants and refuses console changes. `mcpOAuth.grants` accepts a live source so new scopes work without a restart.
  Cases: discovery failure stores nothing, credential never returned, collision refused, new credential changes scopes, second instance reloads, delete removes tools, lock returns 403 and ignores stored rows, missing key 503, a connection added after build is accepted by OAuth metadata, authorize and service-token tools/list.
  Blast radius: existing hosts become admin-managed unless locked. Docs lead with a warning and the reasons to lock.
  Test skills: Bun HTTP integration, isolated screen tests, verify-ui.

- [x] **T8** — Sign in to upstream servers with OAuth
  Depends on: T7
  Files: mcp-gateway/src/{upstreamOAuth.ts,admin.ts,connections.ts}, admin-frontend/src/widgets/{GatewayScreens.tsx,GatewayConnectionForm.tsx}, docs/reference/mcp-gateway.md, docs/how-to/create-an-mcp-server.md, docs/user-guide/admin/mcp-gateway.md
  Seam: POST /mcp-gateway/startConnectionSignIn, GET /mcp-gateway/oauthCallback, POST /mcp-gateway/connectionSignInStatus; Connections → Add MCP server → Sign in
  Interface: the gateway discovers the upstream's OAuth metadata, registers once per authorization server, runs PKCE authorization code with `resource`, stores tokens encrypted like pasted credentials, and refreshes under a per-connection lease. Refresh keeps wire scopes; a new sign-in changes them. A refused refresh marks the connection "Sign in again".
  Cases: sign-in through a TerrenoApp configured like the MCP scaffold, tool call as the approving user, refresh, two instances refreshing at once keep the grant alive, revoked grant then sign in again, single-use callback state, refused sign-in, no OAuth on the server, locked mode, discovered URLs limited to https or allowed loopback.
  Blast radius: MCP scaffold servers need no change (registration is open to https redirects). Hosts that set allowedRedirectHosts must list the gateway host.
  Test skills: Bun HTTP integration, isolated screen tests, verify-ui.

## Open questions (recommendation assumed)

None.

## Expansions (follow up later)

| ID | Idea | Why it came up | Rough size | Depends on |
| --- | --- | --- | --- | --- |
| X1 | Confirmed writes with elicitation and audit | Prior infra plan | L | T4 |
| X2 | Additional identity providers and machine provisioning | Sandbox lifecycle | M | T2 |

## Decisions

| ID | Question asked | Answer | What it changes |
| --- | --- | --- | --- |
| D1 (durable) | Where is auth enforced? | Shared gateway | Infra supplies search tools behind it |
| D2 | Owner count? | Multiple owners | Authorize each independently |
| D3 | Configuration surface? | Custom admin screens | Connections, Owners, OAuth apps and Service tokens |
| D4 | Broader tools? | New scopes in the first build | Versioned grants from T2 |
| D5 | Which side selects OAuth scopes? | Per registered client, with owner consent | Upstream credentials are provisioned by the host |
| D6 | Who adds upstream servers? | Admins from the console by default; an env lock restricts to deployment config | Encrypted credential storage, live OAuth grants, loud lock-down docs |
| D7 | How does the gateway authenticate to a Terreno upstream? | OAuth sign-in by default, pasted token as the fallback | Dynamic registration and refresh leases; the gateway acts as the approving account |

## Sign-off

Status: implemented in [PR #1818](https://github.com/TerrenoLabs/terreno/pull/1818) after approval on 2026-12-14.

Cut: 2 initial rounds and 1 structural revision, 14 findings. 13 addressed in the plan, Q1 resolved by approval of the recommendation in D5.

**Implementation evidence**

PR #1818 implements T1–T6. The dedicated CircleCI gateway job passed the browser consent, refresh and revocation checks against the private fixture. The example runs in gateway mode when MCP_GATEWAY_UPSTREAM is set. Its operator-only Playwright test uses GATEWAY_FIXTURE=1 and a seeded test instance. Start the fixture using the [example instructions](../reference/mcp-gateway.md#run-the-example). The fake private service for E1 lives inside the package smoke and needs no cloud credentials. The admin browser test exercises the existing authorization-code flow and revocations without vendor calls.
