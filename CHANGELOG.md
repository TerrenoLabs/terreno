# Changelog

All notable changes to this project are documented in this file.

These packages are versioned in lockstep and published at the same version:

<!-- terreno:lockstep-names:start -->
`@terreno/admin-backend`, `@terreno/admin-frontend`, `@terreno/admin-spa`, `@terreno/ai`, `@terreno/announcements`, `@terreno/api`, `@terreno/api-health`, `@terreno/blocks`, `@terreno/cli`, `@terreno/comms`, `@terreno/feature-flags`, `@terreno/jobs`, `@terreno/mcp`, `@terreno/mcp-gateway`, `@terreno/syncdb`, `@terreno/test`, `@terreno/ui`, `create-terreno-app`
<!-- terreno:lockstep-names:end -->

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Version numbers follow the [versioning policy](docs/explanation/versioning-policy.md):
the major tracks the Expo SDK, and while the public API is still moving a minor may include
breaking changes, always with an upgrade note.

Unreleased changes live in [`changelog/unreleased/`](changelog/unreleased/) as one
file per feature. `bun run changelog:assemble <version>` folds those files into a
dated section below when cutting a release.

Upgrade notes for consumer action live in [`mcp-server/src/docs/upgrades/`](mcp-server/src/docs/upgrades/). Fetch a range with the MCP tool `terreno_get_upgrade_guide`. Format: [`mcp-server/src/docs/upgrades/README.md`](mcp-server/src/docs/upgrades/README.md).

## [Unreleased]

Unreleased changes live in [`changelog/unreleased/`](changelog/unreleased/). Add one Markdown file per feature (see that directory's README) instead of editing this section.

## [58.5.0] - 2026-12-31

Upgrade note: [`mcp-server/src/docs/upgrades/58.5.0.md`](mcp-server/src/docs/upgrades/58.5.0.md).

### Breaking

- In production, `TerrenoApp` with `corsOrigin` unset, `true` or `"*"` logs a `cors-wildcard` warning at `build()`, and throws with `secureDefaults: "enforce"`. Set `corsOrigin` to an explicit origin, array or RegExp.
- `TerrenoApp` JSON bodies are bounded by `bodyParser.jsonLimit` (default `1mb` with `secureDefaults: "enforce"`). In `warn` mode the limit stays `50mb` and the first JSON body over 1 MB under each path logs a `json-limit` warning. Raise a single route with `bodyParser.routeJsonLimits`, for example `{"/uploads": "10mb"}`.
- `modelRouter` scopes `list` to the caller's own rows when `permissions.list` contains `Permissions.IsOwner` and the router has no `queryFilter` or `access`. Admins still see every row. Set `ownerScopedList: false` to keep the old behavior. A model with no `ownerId` path stays unscoped with a warning, and a router whose `read`, `update` or `delete` is owner-gated but whose `list` is open logs a warning naming `queryFilter`.
- `TerrenoApp.build()` flags a `populatePaths` entry with no `fields`, or with only `-` blocklist fields, because a populated document skips the referenced model's permissions. It warns under `secureDefaults: "warn"` and throws under `"enforce"`. Add a `fields` allowlist such as `fields: ["name"]`.
- Request log lines no longer include the request body. They end with ` Body: <n> bytes` instead. Set `loggingOptions.logRequestBodies: true` to log the redacted JSON body as before.
- `create-terreno-app` now generates backends with `secureDefaults: "enforce"`, a non-empty `profileWritableFields` allowlist, and frontends with `wipeOnSignOut: true`. The example backend runs under `TERRENO_SECURE_DEFAULTS=enforce` in Playwright.
- `TerrenoApp` accepts `signupEnabled` to open or close registration across Better Auth, Passport and GitHub together. Unknown GitHub identities are refused while signup is closed, and GitHub login no longer links to an existing account by email. `openApiAccess` also accepts an array of permission checks.
- Public signup starts without roles or organization memberships, even when the schema sets defaults. Grant access explicitly after approval.
- REST and MCP list filters now require per-field `queryOperators` for structured filters. Generated routes default to admin access unless you configure ownership or permissions.
- Public registration now requires an explicit opt-in. Use Better Auth `signUp: {mode: "open"}` or a runtime policy, and `authOptions.allowSignup: true` for legacy Passport. Check existing `SIGNUP_DISABLED=false` overrides. Generated apps default to `AUTH_SIGN_UP=closed`. Open registration explicitly on private seed instances that create users.
- Better Auth session cookie caching defaults to off. MCP requires credentials unless `mcpRequireAuth: false` is set. OpenAPI and Swagger require a signed-in user in every environment. Set `openApiAccess: "admin"` to require an administrator. SDK generators that previously fetched the spec anonymously can use a local JSON file.
- Ordinary account writes discard privilege and credential fields even without RBAC. Move privilege changes to authorized server actions. Anonymous users no longer pass owner, membership or authenticated write checks.
- List queries reject unsupported operators, nonpositive or fractional pagination and offsets above 1,000,000. Use escaped literal searches and cursor pagination.
- Secure defaults: check these when upgrading (the release's upgrade note carries this list):

  1. Find routers that use `list: [Permissions.IsOwner]` with no `queryFilter`: `rg "list: \[Permissions.IsOwner\]"`. Confirm each should be owner-scoped, or set `ownerScopedList: false`.
  2. Start the app with `NODE_ENV=production` and read the first boot log for `[secure-defaults]` lines. Each one names the option that fixes it. The codes are `weak-secret`, `json-limit`, `raw-body`, `profile-writable-fields`, `cors-wildcard`, `rate-limit-memory-store` and `populate-without-fields`. On 58.x they are warnings; under `secureDefaults: "enforce"` they are errors.
  3. Check `rateLimit.skip` functions that read `req.body`. The limiter now runs before body parsing, so `req.body` is `undefined` there.
  4. Check for backend-served pages that another origin frames. `X-Frame-Options: SAMEORIGIN` is now sent. Set `securityHeaders: {frameOptions: false}` or `securityHeaders: false` to change it.
  5. On Cloud Run and Vercel, check code that reads `req.ip`, `req.protocol`, `req.secure` or `req.hostname`. When `rateLimit.trustProxy` is unset, Express `trust proxy` is now `1` on those platforms, so these values follow the forwarded headers. Build links from a configured base URL, not `req.hostname`.
- `TerrenoApp` sends `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` and `X-Frame-Options: SAMEORIGIN` on every response, plus `Strict-Transport-Security: max-age=15552000` in production, and never sends `X-Powered-By`. Pages the backend serves can no longer be framed cross-origin. Tune with `securityHeaders: {frameOptions, referrerPolicy, hsts, contentTypeOptions}` or turn off with `securityHeaders: false`.

### Added

- **`@terreno/ai` — AI Artifacts Studio (opt-in, off by default):** named artifacts (images,
  designs, templates and characters) saved to Google Cloud Storage. **Existing apps are
  unaffected unless you opt in** by passing `artifacts` (alongside `fileStorageService`,
  `gcsBucket`, and `imageGeneration`) to `AiApp`; without `artifacts`, no `/gpt/artifacts`
  routes, artifact chat tools, or artifact system-prompt instructions are mounted. When enabled,
  each artifact keeps its versions, has an owner plus a per-artifact access list of editors and
  viewers, and lives in an organization workspace (when the app has organizations on) or in
  personal scope. Routes under `/gpt/artifacts` generate, revise,
  render, share and list versions, and five chat tools let the agent do the same. Templates are
  SVG with declared variables, so a render is reproducible, and long text wraps; characters are referenced by `@Name`
  and kept consistent across artifacts. Image generation supports Nano Banana 3
  (`gemini-nano-banana-3`), with `artifacts.svgModel` as the SVG fallback. Three built-in skills
  (`artifact-studio`, `svg-templates`, `characters`) are also opt-in via `builtInSkills`.
- **`@terreno/ui` (opt-in):** `ArtifactViewer` (standalone or in `GPTChat`'s side panel, a sheet
  below the desktop width), `ArtifactCard`, and `ShareArtifactModal`. `GPTChat` takes optional
  `resolveArtifact`, `onArtifactShare`, `onArtifactRevise`, `artifactViewer` and
  `onOpenArtifact` props; omitting them leaves `GPTChat` unchanged. `renderSidePanel`,
  `onCloseSidePanel` and `renderArtifactDetails` put your own list and details in that panel.
- **`@terreno/blocks` (opt-in):** the `svg` block and `svgMarkupIssues` accept `<image>` with a
  base64 PNG, JPEG or WebP data URL (every other `href` is still refused). `blocksPromptSection`
  takes `{artifacts: true}` (default `false`) to describe the artifact block.
- **`@terreno/api`:** `GET /orgs/joined` lists the enabled organizations the caller belongs to in any
  role (`[{_id, name}]`), for workspace pickers. `areOrganizationsEnabled(app)` tells a plugin
  whether the host app has organizations on.
- AI observability groups traces into sessions. `@terreno/ai` adds `GET /ai/observability/sessions` and `GET /ai/observability/sessions/:id`, and chat threads now become sessions by default (harness tasks owned by a conversation set `sessionId` too). A `sessionId` that fails validation is dropped with a warning. `@terreno/admin-frontend` adds the Sessions list and Session timeline admin screens, a session link on trace detail, and a session filter on Traces.
- **MCP gateway admins can add MCP servers from the console by default.** **MCP Gateway → Connections → Add MCP server** takes a URL and credential, lists the server's tools, and stores the credential encrypted with `MCP_GATEWAY_CREDENTIAL_KEY`. Admins can edit, refresh and remove these servers, and every gateway instance picks up changes without a restart. `createManagedGateway` no longer requires `grants` in this mode.

  **Lock it down on sensitive gateways:** set `MCP_GATEWAY_CONNECTIONS=config` (or `connections: "config"`) to serve only servers declared in deployment code, as before. The console then refuses to add or change servers. See [Choose who manages connections](docs/reference/mcp-gateway.md#choose-who-manages-connections) for the reasons to lock and setup steps for each mode.

  `@terreno/api`: `mcpOAuth.grants` accepts a live source, `() => McpOAuthGrant[]`, read on every request, so OAuth scopes can change at runtime.
- **The MCP gateway prefixes a server's tools with its name when a tool name is already taken.** When an admin adds a server from **MCP Gateway → Connections** and leaves **Tool prefix** blank, the gateway compares the server's tools with every tool already served. If any name clashes, every tool on that server is served under a prefix made from the server name, such as `linear_search`, and the server's card names the clashing tools and servers. A typed prefix still wins. The gateway keeps the prefix it chose, and **Refresh tools** never renames a running server's tools: a refresh that finds a new clash is refused and names the tools. `GET /mcp-gateway/policy` adds `toolPrefix` and `prefixClashes` to each connection.
- **MCP gateway admins can sign in to an upstream MCP server instead of pasting a token.** In **MCP Gateway → Connections → Add MCP server**, **Sign in to the server** (the default) discovers the server's OAuth metadata, registers the gateway as a client, and opens the server's sign-in page. After the admin approves, the gateway stores the tokens encrypted with `MCP_GATEWAY_CREDENTIAL_KEY` and refreshes them on its own, one instance at a time so rotating refresh tokens survive. MCP servers from the create-terreno-app MCP scaffold support this with no changes. When the server ends the grant, the connection shows **Sign in again**. See [Sign in to an upstream server with OAuth](docs/reference/mcp-gateway.md#sign-in-to-an-upstream-server-with-oauth).
- New `@terreno/mcp-gateway` package: a scoped MCP proxy for `TerrenoApp` with upstream discovery, write permissions and a **Pass all tools** action. Owners, OAuth apps and service tokens each get a limited set of upstream tools, managed from new MCP Gateway admin screens in `@terreno/admin-frontend`. `@terreno/api` gains `mcpOAuth.consent.scopesFor` for per-client scope selection and `mcpToolProvider` for per-request tool catalogs.

  Connections lists each MCP server once. Edit a server to select individual tools or all current tools. The standalone admin SPA supports gateway setup and per-connection OAuth scope selection. Discovery supports bounded retries and tool exclusions.
- **The built-in MCP OAuth consent page lets the approver choose each permission.** With `mcpOAuth.consent.mode: "builtin"` (or while Claude identity routes approvals there), `/oauth/consent/:request` shows a checkbox per requested grant, all checked to start. The token carries only the grants left checked, the same narrowing the app-hosted consent screens already offer. An MCP gateway's consent screen already shows one checkbox per tool.
- **MCP OAuth can ask for consent tool by tool.** `mcpOAuth.grants: "perTool"` makes every MCP tool its own permission (scope `mcp:tool:<name>`, or the tool's declared `scope`), so the consent screen shows one checkbox per tool and a token can use only the tools it was granted. The list follows the registered tools at runtime. Tokens issued under `"readOnly"` / `"readWrite"` keep their `mcp:read` / `mcp:write` reach until they lapse. New MCP servers from `create-terreno-app` use `"perTool"`, so an admin signing an MCP gateway in to one picks which tools the gateway may use. See [Choose grants](docs/how-to/enable-mcp-oauth.md#choose-grants).
- `AuthOptions.profileWritableFields` and `signupWritableFields` allowlist the user fields `PATCH /auth/me` and `POST /auth/signup` may write. Unset, `secureDefaults: "warn"` keeps today's behaviour and warns once per field outside `name` and `email`; `"enforce"` applies that list.
- `TerrenoApp` takes a `secureDefaults` option (`"warn"` or `"enforce"`), also read from `TERRENO_SECURE_DEFAULTS`. In production, `build()` reports any `TOKEN_SECRET`, `REFRESH_TOKEN_SECRET`, `SESSION_SECRET` or `BETTER_AUTH_SECRET` that is under 32 characters or a known example value. `warn` logs once per variable; `enforce` throws. The default becomes `enforce` in Terreno 59.

### Changed

- Admin tables fit the screen. On web at the default row height, `DataTable` (`@terreno/ui`) shrinks auto-sized columns before it scrolls sideways, and its toolbar now defaults to `toolbarAlign="end"`. Column `contentWidth` and cell `text` give custom cells a measurable size. In `@terreno/admin-frontend`, list screens put their create button in the page header (`Page` gains `rightButtonVariant` and `rightButtonTestID`), boolean admin list filters accept `defaultValue`, and Feature Flags hides archived flags until you change the **Archived** filter under **More filters**.
- The example backend no longer tracks `.env`. `bun run dev` and `bun run seed` create it from `.env.example` on first run and never overwrite an existing one.
- The local MCP `database_query` tool now refuses a Mongo URI with a non-loopback host or a `mongodb+srv://` URI unless `TERRENO_MCP_ALLOW_REMOTE_DB=1`. It refuses collections named like sessions, accounts, tokens, verifications or API keys (including through `$lookup`, `$graphLookup` and `$unionWith`) and redacts string values of credential-like keys as `<REDACTED>`, unless `TERRENO_MCP_ALLOW_SENSITIVE_DATA=1`. `$where`, `$function`, `$accumulator`, `$out` and `$merge` are refused in filters and pipelines at any depth.
- `@terreno/api` no longer includes `/mcp` request bodies in debug request logs for an app that sets `mcpToolProvider`, because tool arguments can hold sensitive searches. The request line is still logged. A denied tool call from a per-request tool provider now logs one `[mcp] Tool denied` warning with the user ID only. Denying a pending MCP OAuth request now applies the same `scopesFor` policy as approving it.
- `SimpleContent` (`ModalSheet`) on iOS and Android now presents a native sheet from `@expo/ui` (a SwiftUI sheet on iOS, a Material 3 `ModalBottomSheet` on Android) instead of `react-native-modalize`. The sheet sizes to its content, can be dismissed by swiping down or tapping the backdrop, and keeps the same `open()` / `close()` ref handle. Web still uses `Modal`. `@expo/ui` is a native module, so apps need a new native build (the Expo fingerprint changes) before an OTA update that carries this version. Content no longer sits in a scroll view: a sheet whose content is taller than the screen should wrap it in a `ScrollView`. `react-native-modalize` and its patch are removed.
- Agent hooks no longer run lint, compile and static analysis every time an agent stops. `bun run prepush` now runs once, before a PR is opened (`gh pr create` or `brewery forge pr create`), and blocks the command if it fails.
- `TerrenoApp` now runs the HTTP rate limiter before the JSON and urlencoded body parsers, so requests with oversized or malformed bodies count against the limit. `setupAuth` takes a third `{skipUrlencodedParser}` argument that `TerrenoApp` uses to mount the urlencoded parser after the limiter.
- In production with `rateLimit.store` unset, `TerrenoApp` reports `rate-limit-memory-store` under `secureDefaults: "warn"` and uses the Mongo store under `"enforce"`. An explicit `store` is used as given. A `WebhooksApp` with `idempotency.store` unset now logs one warning at `register()` in production, in both modes; its store does not change. The Mongo store now waits up to 10 seconds for the mongoose connection to open, then answers `503`. Before, it answered `500` immediately.
- The rate limiter now trusts one proxy hop by default on Cloud Run (`K_SERVICE`) and Vercel (`VERCEL`), so clients get separate buckets without `rateLimit.trustProxy: 1`. `req.protocol`, `req.secure` and `req.hostname` follow the forwarded headers there. An explicit `trustProxy`, including `false`, still wins. When trust proxy is off and a request carries `X-Forwarded-For`, the limiter logs one error naming `rateLimit.trustProxy`.
- `req.rawBody` is captured only for `WebhooksApp` routes and paths in `bodyParser.rawBodyPaths`. In `warn` mode it is still set everywhere, and reading it on any other path logs a `raw-body` warning once per first path segment. In `enforce` mode it is `undefined` elsewhere. The default becomes `enforce` in Terreno 59.
- **@terreno/api** now accepts up to 64 distinct SyncDB collection subscriptions per socket, up from 50.
- **@terreno/syncdb:** `client.signOut()` with a signed-in user and `wipeOnSignOut` unset still keeps local data, but now logs one `console.warn` per client saying so. `wipeOnSignOut` defaults to `true` in Terreno 59; set it explicitly to silence the warning. The docs now state that native local data is not encrypted by the library.

### Fixed

- `Modal` and `ActionSheet` on iOS and Android use the theme's `surface.base` as the sheet background, so dark mode no longer shows a white border around the content.
- `HtmlFrame` no longer crashes the app on Android. It passed the iOS-only `dataDetectorTypes` prop to the WebView, which Android's native props parser rejects with an abort; the prop is now sent on iOS only. `SimpleContent` (`ModalSheet`) content is also capped at 640 and centered on Android tablets and in landscape, where the Material sheet is narrower than the window and clipped the content.
- **@terreno/syncdb** now generates the correct TypeScript type for arrays of enum values. Regenerate your collection SDK to pick up the fix.

## [58.4.3] - 2026-12-10

Upgrade note: [`mcp-server/src/docs/upgrades/58.4.3.md`](mcp-server/src/docs/upgrades/58.4.3.md).

### Changed

- Admin AI observability: sensitive traces no longer start with I/O sections and score comments collapsed. Their sections open like any other trace and follow the saved open/closed state.

## [58.4.2] - 2026-12-10

Upgrade note: [`mcp-server/src/docs/upgrades/58.4.2.md`](mcp-server/src/docs/upgrades/58.4.2.md).

### Changed

- Admin AI observability: the prompt hub's **Traces** tab lists traces from every prompt version. It was filtered to the latest version, so it showed zero traces whenever production still ran an older version.
- Trace detail and review item accordions start open and remember which sections you closed, per device, for the next trace or review item. Sensitive trace I/O still starts collapsed.
- Trace Input, Output, Model parameters and Metadata show JSON objects and arrays as bold `key:` fields with nested values indented, and fall back to pretty-printed JSON for plain text or very deep or large values.

### Fixed

- `ConsentFormEditor` and `ConsentResponseViewer` (`@terreno/admin-frontend`) take an optional `backHref` for the header back arrow. Hosts that list consent records somewhere other than `{routeBase}/consent-forms` and `{routeBase}/consent-responses` (for example under a generic `[modelName]` admin route) pass their list route, so the arrow no longer opens a route the host doesn't have. The default is unchanged.

## [58.4.1] - 2026-12-09

Upgrade note: [`mcp-server/src/docs/upgrades/58.4.1.md`](mcp-server/src/docs/upgrades/58.4.1.md).

### Added

- `TerrenoApp` takes an `mcpServer: {name, title?}` option that names the MCP server. `name` and `title` are sent as `serverInfo` in the `initialize` result, and with `mcpOAuth` on, `title ?? name` is served as RFC 9728 `resource_name` in the protected-resource metadata, so clients such as Claude.ai show the app's name instead of guessing one from the domain. Unset, `serverInfo.name` stays `terreno-api-mcp` and `resource_name` is omitted.

### Changed

- Admin AI observability trace detail shows Input, Output and Metadata once: trace-level sections are hidden while the selected span's detail shows the same value. Section titles no longer end in "(sensitive)"; the sensitive badge by the trace name is the single label, and sensitive content still starts collapsed.
- `LoginScreen` always titles itself "Sign in"; the returning-user subtitle is "Choose an account."
- `MarkdownEditorField`'s link toolbar button is a `link` icon instead of an emoji, and every toolbar button has an accessibility label.
- `ConflictSheet` shows "No conflicts left." when every conflict is resolved.
- Admin home lists models as rows inside one Models card, without a field count; org members drops the always-disabled Invite button; the announcement overview drops its "Launch workflow" block.

### Fixed

- Generated MCP `*_list` tools now work from claude.ai and the Claude API. Their input schemas named the logical combinators `$and` / `$or`, which the Claude API rejects as property keys, so every list tool was dropped. They are now `and` / `or` (also accepted inside nested branches) and are translated to Mongo `$and` / `$or`; `$and` / `$or` are still accepted from older clients. A model with a filterable field literally named `and` or `or` keeps that field, and combines filters with `$and` / `$or`.

## [58.4.0] - 2026-12-07

Upgrade note: [`mcp-server/src/docs/upgrades/58.4.0.md`](mcp-server/src/docs/upgrades/58.4.0.md).

### Breaking

- `@terreno/test` is now an optional peer dependency of `@terreno/api`, and test files no longer ship in the `@terreno/api` package. An app that imports `@terreno/api/testing` must add `@terreno/test` to its own `devDependencies`.
- MCP OAuth dynamic client registration is now on by default, so Cursor, Shade and other clients that register themselves can sign in without a pre-made `client_id`. **Upgrade note:** an app with `mcpOAuth.enabled` that never set `dynamicClientRegistration` now exposes an unauthenticated `POST /oauth/register`. Set `dynamicClientRegistration: false` to keep serving only clients you create. Registration makes public PKCE clients only, accepts app-scheme redirects such as `cursor://`, refuses redirects that run code, caps new clients at 20 an hour and 500 held (`maxRegistrationsPerHour`, `maxRegisteredClients`; unused clients over a day old are pruned), and the discovery, register, token and revoke endpoints answer CORS preflight. The consent page and `GET /oauth/authorize/:request` `redirectHost` name where the user is sent back to. `allowedRedirectHosts` is no longer required; when set it still limits every redirect, and app schemes then need `allowedRedirectSchemes`.

### Added

- CircleCI Smarter Testing suites for the ten package test suites
  (`<package>/.circleci/test-suites.yml`), run through a Bun adapter
  (`scripts/ci/testsuite/bunAtoms.ts`). `chunk validate test-<package>` runs only the test
  files a local change affects. A package CI job keeps its 95% coverage gate when the
  package's own files change, and runs `circleci testsuite run "<package>"` with results on
  the Tests tab when only an upstream package changed. See `docs/how-to/smarter-testing.md`.
- `@terreno/cli` is published in lockstep with the other packages, and the release script now fails when a `workspace:*` dependency does not resolve to a public workspace package. `@terreno/syncdb` ships a `LICENSE`.
- Every stable demo story now has interaction steps, an axe run, and a cropped web PNG golden; the rest are `stability: "exclude"` with a specific `excludeReason`. A stable story with no steps fails `bun run demo:web-checks` and `catalogIssues`, and a stable story with no golden fails `bun run demo:snapshots:compare`. Both commands take `--shard=<i>/<n>` (sorted story ids, dealt round-robin) and `--concurrency=<n>` (pages checked at once, default 4), time out a hung story after 90 seconds, and the CircleCI `demo-web-checks` job runs the whole catalog across `parallelism: 6` containers. Steps gain an `expectVisible` action for content with no text or role.
- `bun run demo:snapshots:compare [--only=<Component>] [--update]` screenshots each stable demo story in Chromium, crops it to the rendered content, and diffs it against `demo/rendered-snapshots/web/<Component>/<story-slug>.png` with the chart pixel matcher. A missing golden fails unless `--update` writes it. The CircleCI `demo-web-checks` job runs it for Button and stores actual and diff PNGs as the `demo-snapshots` artifact.
- `bun run demo:web-checks [--only=<Component>]` opens registered demo stories alone in Chromium, runs each story's `interactions` steps, and runs axe on the story. Serious and critical axe violations fail; moderate ones warn; excluded stories are skipped with their reason. The CircleCI `demo-web-checks` job runs it for Button on `ui/**` and `demo/**` pull requests.
- The example app's fallback chat model list now includes Gemini 4 Neon (`gemini-4-neon`), Gemini 4 Argon (`gemini-4-argon`) and Nano Banana 2.1 (`gemini-nano-banana-2.1`). Google deprecated Argon: from 2026-12-15 it routes to `gemini-4-carbon`.
- `example-backend` adds `bun run graphic`, which draws a graphic with Nano Banana 2.1, has Gemini 4 Neon critique it against the brief, and edits it round by round (`--from`, `--feedback`). The new `generate-graphic` agent skill runs that loop. See `docs/how-to/generate-graphics.md`.
- GPT chat steering. `GPTChat` (`@terreno/ui`) keeps the composer enabled while a reply streams: what the user sends waits in a queue above the composer (the submit button reads "Queue") and goes out as one message when the reply ends, unless the reply ended waiting on a question or with an error (pass the new `lastTurnFailed` prop). New optional `onSendNow` prop shows a "Send now" button that sends the queue and the input at once, and `GPTChatMessage.isInterrupted` captions a stopped reply "Stopped". `@terreno/ai`: `POST /gpt/prompt` accepts `interrupt: true` to stop the reply the conversation is still streaming (also on another server instance) before running the new prompt; the partial reply is saved with the new `interrupted` status, unanswered host tool calls get a cancelled result, and the stopped stream ends `{interrupted: true}`, `{done}`. New `interruptWaitMs` route option (default 10 seconds). Clients that predate `interrupted` treat it as a finished reply.
- `@terreno/ai`: `defaultSystemPrompt` on `AiApp` and `addGptRoutes` puts an app-wide system
  prompt first in every chat turn. Mount the exported `aiConfigurationSchema` on a
  `configurationPlugin` model and read it with `configurationPromptGetter` so admins edit it on
  the Configuration screen.
- `@terreno/ai`: skills in Anthropic's `SKILL.md` format. `skills: true` mounts `/gpt/skills`
  (CRUD plus `POST /gpt/skills/upload` for a `SKILL.md` or `.zip` package) with user and global
  scopes, and gives tool-capable chat turns a `## Skills` catalog, a `load_skill` tool, and
  leading `/name` activation. `AIAdminApp` adds **AI → Skills** for global skills. New exports:
  `GptSkill`, `addSkillRoutes`, `parseSkillPackage`.
- `@terreno/ai`: `imageGeneration` adds a built-in `generate_image` tool. The chat model writes
  the prompt, an optional style prompt is prepended, skill and attachment reference images are
  read server-side, and images are stored under `generated/<userId>/` and saved on the reply.
  At most 4 calls per turn by default. New export: `createGenerateImageTool`.
- `@terreno/ai`: `FileStorageService.upload` accepts an optional `keyPrefix` (default `uploads`,
  so existing keys are unchanged).
- `@terreno/ai`: the `generate_image` tool validates its input at runtime (prompt 1–4000
  characters, at most 4 references, no unknown keys), so a malformed call never reaches storage
  or the image model. `FileStorageService.upload` deletes the stored object when creating its
  `FileAttachment` fails, so a failed upload leaves no orphaned file.
- `@terreno/ui`: `GPTChat` takes an optional `toolLabel(toolCall)` that names a tool row (for
  example "Used skill team-poster"); return `undefined` to keep `Tool: <name>`. A tool result
  with an `error` string shows that error in its row. New export: `ToolLabelInput`. New testIDs:
  `gpt-tool-call-{toolName}`, `gpt-tool-call-error-{toolName}`, and
  `gpt-message-image-{messageIndex}-{partIndex}`.
- `@terreno/ai/harness` keeps long conversations inside the model's window: background and manual `compact`, `reset` and `toolControl` handoffs, `historySearch` (`search_history`) over the original messages, conversation `fork` at any message, and `defineDoc` typed documents with `docState`, `docHistory`, and `rewindDoc`. New events: `context.compacted`, `context.reset`, `conversation.forked`, `doc.updated`.
- Admins can work harness runs from a new **AI Harness → Runs** admin screen (`@terreno/admin-frontend` `HarnessRuns`, custom screen `harness-runs`): a task tree filtered by status, abort with a reason, resolve an interrupted task (retry, abort, or complete with a result), and a link to the run's trace. `@terreno/ai/harness` adds the admin-only task list `GET /harness/tasks` (filters `status`, `rootTaskId`, `name`); the task lease is never returned or published in OpenAPI.
- `TerrenoApp` takes a `legacyAuth` option. `legacyAuth: false` mounts no Passport and no legacy auth routes, reads no JWT secrets, and makes sockets and MCP refuse legacy JWTs, so a Better Auth app runs on its own; `create-terreno-app` can scaffold one. Omitting the option keeps legacy auth on and logs a warning; the default becomes `false` in Terreno 60.
- List routes support cursor pagination. `?pagination=cursor` (or a non-empty `after`) pages by position instead of `skip`: the response adds `nextCursor`, which the next request sends as `after`. The sort must be one field, with `_id` as the tie-break. The cursor holds only a row id; the server reads that row under the caller's own filter, so a cursor never leaks a hidden sort value and another user's cursor is rejected. Cursor mode omits `total` unless the request sends `totalMode`. Requests without the new parameters are unchanged; `pagination` and `after` are now reserved and can no longer be used as field filters. See `docs/how-to/paginate-large-lists.md`.
- List routes no longer pay for `total` when they do not need to. When the first page holds the whole result, `total` is its row count and no `countDocuments` runs; on later pages the count runs beside the find. New `modelRouter` options `total: "exact" | "capped" | "none"` (default `"exact"`, so responses are unchanged) and `totalCap` (default 10000), and a `totalMode` query parameter that can lower the router's mode but never raise it. Capped mode reports `total: totalCap` with `totalCapped: true` when the result is larger; `none` omits `total`. The OpenAPI list schema documents `totalMode` and `totalCapped`. `totalMode` is now a reserved query parameter and can no longer be used as a field filter.
- A `migrate-to-terreno-mcp` agent skill that walks an existing MCP server onto the MCP-only stack, including the dynamic client registration and redirect host setup that clients like Cursor and Shade need to connect.
- `bun run dev` at the monorepo root starts MongoDB, the example backend and the example web app with one command.
- `describeMongoConnectionFailure` and `checkMongoDeployment` explain a standalone or unreachable MongoDB, `TerrenoApp` logs one error when sync or realtime runs on a standalone server, and Better Auth setup names every missing variable in one error.
- `@terreno/blocks` adds an `svg` block (`svg`, `alt`, optional `id`) for diagrams, icons, logos, and illustrations the agent draws itself. Validation accepts it with no host option; the prompt offers it only with `blocksPromptSection({svg: true})` / `uiBlocks.svg: true`, so hosts already on rich blocks do not start sending it to older clients. `validateBlocks` checks the markup against a case-sensitive drawing allowlist (`SVG_ALLOWED_ELEMENTS`, `SVG_ALLOWED_ATTRIBUTES`) and returns `SVG_TOO_LARGE`, `SVG_INVALID`, or `SVG_UNSAFE`. With `svg` on, the prompt also tells the model never to put SVG markup in a text block.
- `@terreno/ui` `BlocksView` draws an `svg` block as an `<img>` data URL on web and with `SvgXml` on iOS and Android.
- `@terreno/ai` sanitizes `svg` blocks to the same allowlist before storage.
- `createSyncDb` accepts `saveDebounceMs` (default 500) to set how long the web persister waits before writing changes to IndexedDB. It has no effect on native or with a custom `persisterFactory`. The web persister now logs one `console.warn` the first time a save is larger than 5 MiB, naming the size and the remedies: move large collections to `queryCollections` with `useWindowQuery`, or raise `saveDebounceMs`. Set `largeStoreWarnBytes` on `createEncryptedIndexedDbPersister` to change the threshold, or to `0` to turn the warning off. Its new `getLastSaveStats()` returns the size and duration of the last write.
- `terreno dev` runs the backend and the web app in one terminal, waits for the backend `/health`, and stops both on Ctrl+C.

  `terreno dev` also starts a persistent replica-set `mongod` (data in `.terreno/dev`, `--data-dir` to change) when `MONGO_URI` does not reach a replica set on a loopback host, and exits with a clear message for a standalone server, a wrong set name, or an unreachable remote host.
- `ToggleButton` in `@terreno/ui`: a small primary `Button` that stays active until it is pressed again. It works controlled (`value` and `onChange`) or uncontrolled (`defaultValue`), ignores presses while `disabled`, and exposes its state as `aria-pressed` on web and `accessibilityState.selected` on iOS and Android. `Button` gains an optional `pressed` prop that sets those; buttons that do not set it are unchanged.

  `Button` now keeps keyboard focus after a press when its `onClick` is synchronous: it no longer enters the loading state, which remounted the element and dropped focus. Buttons with an async `onClick` still show the loading state.
- `@terreno/api` apps register their user type once with `TerrenoRegister` and get a typed `user` in modelRouter actions, query filters, permissions, and hooks, with no `as unknown as UserDocument` cast. `@terreno/api/expressUser` types `req.user`, and `TerrenoUserModel` / `PassportUserModel` let any Mongoose user model be passed to a `userModel` option.

### Changed

- `modelRouter` gives a clearer error for an action name that contains `/`: it says action names are a single path segment and suggests a kebab-case name such as `review-queue-next`. Such names were already rejected; only the message is new.
- The admin sidebar is easier to scan. Each feature group is a collapsible section with a small uppercase header and indented links, and the link for the current page is highlighted. Collapsed sections are remembered on the device, and every section starts open. The bare **Models** header over screen-only groups is gone. Models without `admin.group` now appear under **Models** instead of **General**. A model that sets `admin.group: "General"` explicitly now gets its own section; drop the group to keep it under **Models**. An empty **Models** or **Screens** section shows a gray "No models" or "No screens" line. `AdminProvider.screens` registers a frontend-only admin screen in one place (component, sidebar label and group), with no backend `customScreens` entry. Every admin page except Home now has a title that matches its sidebar label and a back arrow, so model tables, model forms, Scripts, Version, Configuration, announcements and consent screens match the custom screens. Detail pages go back to their parent list, and `AdminScreenPage` defaults its back target to the `AdminProvider` `routeBase`. The **AI Requests** screen joins the **AI Observability** group.
- The bootstrap check now boots a generated app with `bun run dev` and no MongoDB. It checks health, the web app, sign-in, a todo round trip, the backend tests, the todos Playwright spec and a clean shutdown, then repeats the typecheck and tests for `--minimal`. It also runs against the published packages on tags and on macOS weekly.
- The realtime change stream now matches only the synced collections (minus `DEFAULT_IGNORED_COLLECTIONS` and `changeStream.ignoredCollections`) instead of every collection in the database, so writes to jobs, audit, session or log collections no longer cost MongoDB a full-document lookup. With no synced collection registered, `RealtimeApp` opens no change stream. Delta behaviour is unchanged.
- `@terreno/api` accepts ioredis 6 for the Redis rate-limit store: the optional peer range is now `^5.11.0 || ^6.0.0`. The example backend no longer depends on ioredis or the Socket.IO adapter packages.
- `MultiselectField`, `Pagination`, and `SegmentedControl` re-render only the options, page numbers, and segments that changed, including when the caller passes an inline handler. Selecting one of eight multiselect options now renders 10 components instead of 60. `ui/benchmarks/renderAudit/` adds render audits (`bun run performance:renders` in `ui/`) that count renders per prop change and fail when those components re-render more than their budget.
- 85 more `@terreno/ui` and `@terreno/admin-frontend` components re-render only what changed: list rows, table cells, form fields, chart marks, and sidebar items are memoized and receive stable handlers. Typing one search character in `AdminModelTable` now renders 128 components instead of 808, and one keystroke in `AddressField` renders 24 instead of 390. Each fixed component has a render audit with a budget (`bun run performance:renders` in `ui/` or `admin-frontend/`).
- `create-terreno-app` now runs `bun install` in the app root, `backend/` and `frontend/` after writing the files (`--no-install` skips it), and the generated app has a root `package.json` with `bun run dev` (`terreno dev`), `seed`, and `sdk` scripts. The printed next steps are `cd <name>` and `bun run dev`. `terreno bootstrap app --terreno-path` links `@terreno/cli` into the root package too.
- `create-terreno-app` now generates the scaffold backend from typechecked, linted source files in `create-terreno-app/template/backend` instead of template literals. Generated backends no longer carry `models/index.ts` or `types/**/index.ts` barrels, the backend `dev` script no longer hardcodes `PORT=4000` (`backend/.env` sets it), and `@types/express` is the Express 5 version.

  It now generates the scaffold frontend and the repository-level files (README, CLAUDE.md, Dockerfile, CI workflows, `pier.toml`, MCP config) the same way, from `create-terreno-app/template/frontend` and `create-terreno-app/template/root`. `generate.ts` holds no file body. The generated frontend's `utils/index.ts` barrel is now `utils/errorReporting.ts`, and its `better-auth` packages follow the repository catalog (`^1.7.7`).
- `sync:delta` fan-out now checks read permission and serializes the payload once per user instead of once per socket, and runs up to 16 users at a time instead of one socket at a time. Sockets are grouped only when every check would see the same user: the same loaded user document, or (without a `userModel`) the same token id, `admin` and `isAnonymous` claims. When the synced model has no modelRouter `responseHandler`, the payload is serialized once per change. The `sync:delta` wire format is unchanged. The `sync:resync-required` hint after change stream history loss is now sent with `io.local.emit`, so an app that attaches its own Socket.IO adapter does not receive it once per instance.
- `@terreno/syncdb` on the web now flushes a pending debounced save when the page is hidden (`visibilitychange` to `hidden`) or unloaded (`pagehide`), instead of waiting out the save debounce. This is best effort: the write is asynchronous, and a browser that discards the page at once can still lose a write made in the last moments. A failure is reported through `onSaveFailure`, as for any save.
- `@terreno/syncdb` is now MIT licensed, like every other published package. Its `package.json` and `LICENSE` previously said Apache-2.0.
- `ToggleButton` shows no icon by default. The new `showIcon` prop turns on a state-dependent icon: `activeIconName` (default `"check"`) while active and no icon while inactive. `ToggleButton` no longer accepts `iconName`; use `showIcon` and `activeIconName` instead. The demo has a `showIcon` control and an "Icon" story.

### Deprecated

- The `UserModel` type alias (use `PassportUserModel` or `TerrenoUserModel`), `createRouterWithAuth`, `setupEnvironment`, `gooseRestRouter` and `GooseRESTOptions` are deprecated and are removed in 59.0.0 or three minors after this release, whichever is later.
- Omitting `TerrenoApp`'s `legacyAuth` option is deprecated: set it explicitly. The default becomes `false` in Terreno 60.
- `RealtimeApp`'s `adapter` and `redisUrl` options, and `ChangeStreamConfig.additionalCollections`, are deprecated and have no effect; they are removed in the next major version. `adapter: "redis"` never attached an adapter, but it logged "Redis adapter configured", which read as if it had. It now logs one warning saying the option does nothing: Terreno sync needs no Socket.IO adapter, because every instance runs its own change stream, and an app that wants an adapter for its own rooms attaches it with `realtimeApp.getIo().adapter(...)`. Apps that set the options keep compiling.

### Fixed

- `@terreno/admin-frontend`: the Configuration screen shows saved values after a reload when the
  admin shell talks to the API over admin RPC. The RPC values query returned the `{data}` response
  envelope, so every field rendered empty.
- **@terreno/api:** `RbacRole.seedDefaults` (and `access.roles.seedDefaults()`) reads every seeded role in one query and writes only the rows that differ, in one `bulkWrite`. On an already-seeded catalog a boot now costs one `find` and no writes, instead of a `find` per role plus a `save` of `admin` and `auditor` every time. Inserts are upserts keyed on `name`, so services that cold-start together no longer race on the unique index.
- `Button`'s loading spinner now has the accessible name "Loading", so screen readers announce it and axe no longer reports `aria-progressbar-name` on web.
- A synced collection registered after `RealtimeApp` started now receives live deltas: the change stream closes and reopens with the wider collection list, resuming from where it stopped so no change is skipped or delivered twice. Restarts now resume from the MongoDB driver's own resume token, which advances even while the stream sees no events, so a quiet stream no longer resumes from a token that has left the oplog. A resume token MongoDB rejects is never reused.
- `@terreno/api`: `GET /configuration/meta` reports the schema default of fields inside a nested
  section. The default was missing, so the admin Configuration screen filled an unset field with
  `false` or `""` and saved that over the default on the next save. In the example app, saving
  the form closed sign-up (`auth.signUpOpen`).
- Agent rules, package READMEs, the docs, installable skills, package `.ai` guidelines, and the MCP bootstrap templates no longer teach removed APIs (`setupServer`, `modelRouterOptions`, `findOneOrThrow`, `modelInterfaces`, `@terreno/rtk` as a current package) or import names that no `@terreno/*` package exports. The security policy now states one support rule with no version numbers.
- New `bun run check:docs-code` fails when a fenced `ts` / `tsx` block in those files imports a missing `@terreno/*` export or a file names a removed API outside an allowlisted history page. New `bun run check:package-lists` (regenerate with `bun run packages:sync`) keeps the package lists in the README and agent rules equal to the workspace manifests. CircleCI runs both in the `docs-code-check` job.
- `linkSocialWithHandoff` is now exported from `@terreno/syncdb/auth`, as the docs already said.
- The docs site publishes `llms.txt` and `llms-full.txt` for coding agents.
- New "Build a todo app" tutorial, and the create-a-model how-to now covers local-first sync.
- The MCP model validator and server template recommend `findExactlyOne` / `findOneOrNone` instead of the nonexistent `findOneOrThrow`.
- Every `@terreno/ui` loading indicator (`Spinner`, `Body`, `IconButton`, `Banner`, `SocialLoginButton`, `EmojiSelector`, `AccountSecurityScreen`, and the login `OutlinePill`) now has the accessible name "Loading", so axe no longer reports `aria-progressbar-name` on web. `Slider` now takes its `title` as its accessible name and passes `aria-valuemin`, `aria-valuemax`, and `aria-valuenow`, fixing axe `aria-input-field-name` (for titled sliders) and `aria-required-attr`.
- `@terreno/ai` chat turns now treat Nano Banana model ids (such as `gemini-nano-banana-2.1`) as image-output models, like ids containing `image`: the turn offers no tools and asks the model for image output. Before, a Nano Banana turn was sent tools and returned text only.
- `@terreno/cli` (the `terreno` command) now publishes to npm with every tagged release, in lockstep with the other packages, and ships a README. Before this, the CircleCI release skipped it.
- `@terreno/ai`: Skill package files no longer get a `FileAttachment`, so `DELETE /files/<key>`
  can't remove a global skill's reference images while the skill still points at them. They are
  stored with the new `FileStorageService.storeObject`.
- `@terreno/ai`: `addSkillRoutes` and `setSkillFileStorage` accept a function that returns the
  storage service, so skill files follow GCS configured at runtime (the example app passes the
  same getter as `addFileRoutes`).
- `@terreno/ai` no longer strips inline SVG out of `html` blocks. The sanitizer used to drop every SVG element and keep only the text inside, so a drawing showed up as stray words. It now keeps the drawing allowlist and still removes scripts, event handlers, and outside references.
- `@terreno/syncdb` on the web no longer loses writes queued offline in one browser tab when another tab of the same app saves. Each save now runs under a Web Lock (`terreno-syncdb:<database>`), checks a `writeToken` record stored beside the encrypted store, and merges another tab's newer write into memory before writing. It merges only when the stored record belongs to the same signed-in user and schema version; otherwise the save overwrites as before. Wipes never merge. A write another tab was still sending when its state was merged is queued and sent again by the merging tab; the server applies each mutation id once. The encrypted record keeps its format and key, so older builds still read the data and a rollback needs no migration.

## [58.3.2] - 2026-11-29

### Added

- `create-terreno-app --expo` and `terreno bootstrap app --expo` set up Expo after writing the app: they install the frontend dependencies, sign in with `eas login` (or use `EXPO_TOKEN`), create the EAS project with `eas init`, and set up Android and iOS build credentials with `eas credentials:configure-build`. `--expo-account` picks the owning Expo account and `--expo-platform` limits the credentials step. `--bundle-id` writes the iOS bundle identifier and Android package into `app.json`. Generated apps now include `frontend/eas.json` with `development`, `preview`, and `production` build profiles. Without `--expo` the scaffold is unchanged apart from that file.
- `create-terreno-app --mcp` and `terreno bootstrap mcp` scaffold a backend-only MCP server (no `frontend/`) with the `/console` operator panel. See [Create an MCP server](docs/how-to/create-an-mcp-server.md).
- `mcpRequireAuth` on `@terreno/api`: `/mcp` answers 401 to any request without a valid credential, including `initialize` and `tools/list`.
- `mcpOAuth.isEnabled` switches MCP OAuth on and off at runtime. While off, discovery and `/oauth/*` answer 404 and OAuth tokens are refused; service tokens keep working.
- `clientIdMetadataDocuments.isEnabled` and `consentWhileEnabled` switch Claude's client identity on and off at runtime, with the built-in consent page restricted to admins while it is on.
- `signUp.isOpen` on the Better Auth config opens and closes sign-up per request; a closed sign-up answers 400 `SIGN_UP_DISABLED` without revealing which emails have accounts.
- The generated server reads these three switches from the console's Configuration screen.
- A stored Claude-identity client is refused at authorize, token, refresh, and `/mcp` once its URL leaves `allowedClientIds`, even with the runtime switch on.

## [58.3.1] - 2026-11-28

### Added

- `create-terreno-app` now wires error tracking: the backend calls `initErrorTracking` from `@terreno/api/sentry` (`backend/src/instrument.ts`, loaded first), the frontend calls `initErrorTracking` from `@terreno/syncdb/errorTracking`, `backend/.env.example` documents `SENTRY_DSN`, and a generated `pier.toml` carries a `public_env` stanza for the web DSN.

## [58.3.0] - 2026-11-28

### Added

- `@terreno/api` exports `initErrorTracking(options?)` (import it from `@terreno/api/sentry`, which loads neither Express nor Mongoose), an opt-in helper that starts `@sentry/bun` for Sentry or any Sentry-protocol server such as a self-hosted GlitchTip. It does nothing without a DSN (`SENTRY_DSN`), tags events with an environment (`SENTRY_ENVIRONMENT`, `ERROR_TRACKING_ENVIRONMENT` or `NODE_ENV`) and a release (`SENTRY_RELEASE` or `RELEASE`), turns tracing off, collects no user data, and redacts the `Authorization`, `Cookie` and `Set-Cookie` headers and any field named like `token`, `secret` or `password` before an event leaves the process. `redactSensitiveEvent` is exported for apps with their own `beforeSend`. Existing `Sentry.init` calls are unaffected. See [Track errors with Sentry or GlitchTip](docs/how-to/error-tracking.md).
- `@terreno/syncdb/errorTracking` exports `initErrorTracking(options?)`, the Expo and web counterpart of the API helper. It starts `@sentry/react` on web and `@sentry/react-native` on native (the SDK import is a platform file, so a web bundle never contains `@sentry/react-native`). Web reads the DSN from the runtime config Pier serves at `/pier-config.js` (`window.__PIER_CONFIG__.public.EXPO_PUBLIC_SENTRY_DSN`) before `EXPO_PUBLIC_SENTRY_DSN`; native reads `EXPO_PUBLIC_SENTRY_DSN` only. It turns personal data and tracing off, redacts credentials from events, and does nothing without a DSN. `captureApiError` and `isExternalTrackingDisabled` honor the server's `disableExternalErrorTracking`, and an unhandled `ApiError` carrying it is dropped. `@sentry/react` and `@sentry/react-native` are optional peer dependencies. See [Track errors with Sentry or GlitchTip](docs/how-to/error-tracking.md).

### Fixed

- `@terreno/test`: `authAsUser` now accepts a served app's URL (a string) as well as an Express app, and keeps one loopback server per agent. Previously a URL threw `The "options" argument must be of type object`, and two concurrent streaming requests on one agent dropped the second when the first finished.

## [58.2.0] - 2026-11-24

### Added

- `@terreno/api` MCP OAuth accepts Client ID Metadata Documents, so a Claude.ai connector can use "Use Claude's published identity" with no client to create. List the accepted ids in `mcpOAuth.clientIdMetadataDocuments.allowedClientIds` (for example `https://claude.ai/oauth/mcp-oauth-client-metadata`). `/oauth/authorize` fetches an allowlisted id's document with no redirects, a 5 second timeout, and a 16 KiB cap, caches it for 10 minutes, and stores it as a public `McpOAuthClient` (`McpOAuthClient.upsertFromMetadataDocument`). The metadata then has `client_id_metadata_document_supported: true`. A revoked metadata-document client stays revoked, and no other URL is ever fetched.
- `mcpOAuth.consent.mode: "builtin"` serves a consent page from the API at `/oauth/consent/:request`. It asks for email, password, and an authenticator code on every approval, checks them against Better Auth in-process without creating a session, refuses a reused code, and locks consent for an email after five failures in 15 minutes (`McpOAuthConsentAttempt`). `consentUrl` is optional in this mode. It needs a `BetterAuthApp` whose config sets `twoFactor`.
- `mcpOAuth.consent.requireAdmin` and `requireTwoFactor` limit who may approve a connection. The JSON approve endpoint answers 403 to anyone else and leaves the request pending; the built-in page shows an error.
- `GET /oauth/authorize/:request` and the approve endpoint now refuse a client revoked after authorize with 400 `The client was revoked`.

### Changed

- `@terreno/ui` default `primary500` is `#0C80A7`. `primary300` stays `#40B8E0` and `primary400` stays `#0E9DCD`. Light-mode `surface.primary` still maps to `primary400`. New `surface.primaryDark` maps to `primary500` in light mode and `primary300` in dark mode. Primary `Button` fills use `surface.primaryDark` (`#0C80A7` in light mode, `#40B8E0` in dark mode), including the active fill for variants other than primary and destructive. Dark-mode `border.ai` follows `primary500`, so it is `#0C80A7`. `IconButton`, `Slider`, and `DataTable` still use `surface.primary`. Custom theme configs may omit `surface.primaryDark`. Theme resolution copies `surface.primary` into that role, and `Button` uses `surface.primary` when a computed theme has no `primaryDark`, so older custom themes keep a primary fill.

### Fixed

- `@terreno/admin-spa` publishes with its web export again. 58.1.1 shipped without `dist/`, so `AdminSpaServeApp` answered `/console` with 503. Both release paths (CircleCI `publish-release` and the GitHub `publish-on-tag` fallback) now run `build:web` before `npm publish`, and refuse to publish when `dist/server/_expo/routes.json` or `dist/client/_expo` is missing.

## [58.1.1] - 2026-11-21

### Added

- AI observability traces now show their tags in the admin trace list and detail views, and the traces list can be filtered by tag with a new `tag` query parameter.

## [58.1.0] - 2026-11-21

Upgrade note: [`mcp-server/src/docs/upgrades/58.1.0.md`](mcp-server/src/docs/upgrades/58.1.0.md).

### Breaking

- **@terreno/ui:** `GPTChat` now reads as a transcript: user messages in a light bubble, assistant text on the page in a 760px column, and tool calls as one expandable row capped at 240px. Breaking changes for apps and e2e suites that select these elements:

  - `gpt-copy-image` is removed. Use `gpt-copy-msg-<index>` for copy. It copies the image for an image-only reply and the text when a reply has both.
  - Tool rows are labeled `Tool: <name>` instead of `Result: <name>`.
  - **Tools** (`gpt-tools-button`) appears beside the composer only when `mcpTools` has entries.
  - A user or assistant message with no text, content parts, or blocks renders nothing, including its action row.

  Download for an image reply is `gpt-download-image-<index>`. The **Tools** modal hides arguments until **Show arguments** is checked, and it resets to hidden when closed.
- **Upgrade:** switching an app with connected clients from the default `mcp` scope to `grants` ends access for live `mcp`-scoped tokens (users reconnect), and confidential clients stored with `scope: "mcp"` get `invalid_scope` at `/oauth/token` until their stored scope is updated. Custom tools from `registerMCPTool` default to `write`, so add `access: "read"` to read-only tools or read-only grants will not see them. Bearer-mode web apps add the consent path to `oauthHandoff.callbackPaths`. See [Enable MCP OAuth](docs/how-to/enable-mcp-oauth.md).
- **Behavior change, even without `grants`:** a confidential client whose stored `scope` lists only scopes the server no longer supports now gets `invalid_scope` from `client_credentials`, where it used to get a token. Update the client's `scope`, or leave it unset to receive every supported scope.

### Added

- **@terreno/admin-frontend:** AI Prompts nest by folder. A slash in a prompt name is a folder level: each folder is a table row you open, and an up row returns to the parent. Tag and search filters match prompts in every folder. The list filters by one tag.
- **@terreno/ai:** `GET /ai/observability/prompts` returns each prompt's `tags`, which the admin list filters on.
- **@terreno/admin-frontend:** dataset items open on their own page. Expected output is a form built from `expectedOutputSchema`, or from the stored JSON when no schema is set. The expected output is the golden label, and **Save and next** moves through the Needs review queue in list order.
- **@terreno/admin-frontend:** `AdminRolesList` takes `isActionVisible({resource, action})`. Return false to hide a statement action from the role list and the role editor. Hidden actions stay on a saved role and are written back unchanged. The predicate receives the resource, so the same verb can be hidden on one model and shown on another.
- **@terreno/ai:** end users can give feedback on any AI output. `POST /ai/observability/traces/:id/feedback` (trace owner only) records thumbs with an optional comment and outcome class as `user-feedback` scores, passive signals (`accepted`, `dismissed`, `copied`, `edited`, `regenerated`) as the new `user-signal` score source, and `flagDataset`. `recordTraceFeedback` exposes the same logic to server code.
- **@terreno/ai:** `createTraceId()` and the `traceId` generate option let a route return an output's trace id. `/gpt/prompt` stores `traceId` on each assistant reply, and `PATCH /gpt/histories/:id/rating` accepts a `comment` and records the rating on the reply's trace.
- **@terreno/ai:** `ObservabilityApp({feedbackReview: {evaluatorName}})` queues every thumbs-down trace in the review queue with reason `feedback`.
- **@terreno/ai:** `GET /ai/observability/traces` filters by `thumbs`, `signal`, and `hasComment`. Adding a trace the user rejected to a dataset now lands it `proofread: false` with a `user:` tag and `metadata.userFeedback`, so known-bad outputs never become gold labels.
- **@terreno/ui:** `ThumbsUpDownFeedback` takes `onCommentSubmit` for an optional comment (new `FeedbackCommentField`), and `GPTChat` takes `onRateComment` and `onMessageSignal`.
- **@terreno/admin-frontend:** AI Observability Traces adds **Thumbs**, **Signal**, and **Has comment** filters, shows each score's source, and shows user comments (collapsed on sensitive traces).
- **@terreno/admin-frontend:** dataset items open with review steps and an explanation of the golden label. **Save and next** on a Needs review item opens the next unproofread item in list order (wrapping), and the last one returns to the Needs review tab. The dataset shows a golden-label note and a Needs review empty state, and `?tab=needsReview` opens that tab.
- **@terreno/cli:** every MCP tool is now a `terreno` command, so an agent with a shell needs no MCP configuration. New commands: `terreno syncdb action` and `terreno syncdb snapshot`, `terreno storage read|write`, `terreno dev list|run`, `terreno dispatch`, `terreno docs notes search|get|ask`, and `terreno validate blocks`. `terreno tool list|schema|call` reaches any tool by its MCP name.
- **@terreno/cli:** `terreno browser <action>` drives one web page across separate commands. The page and SyncDB snapshots live in a background CLI session (`terreno session start|stop|status`) that those commands start themselves.
- **@terreno/cli:** `terreno login` signs in with Better Auth or JWT and saves a token that `terreno api` sends to the same API origin. `terreno logout` removes it.
- **@terreno/mcp:** new exports `@terreno/mcp/project-root` (`resolveTerrenoProjectRoot`) and `@terreno/mcp/local-tool-names` (`LOCAL_TOOL_NAMES`), and `checkUiBlocks` on `@terreno/mcp/tools`, which reports whether a block document is valid along with the `terreno-blocks validate` text.
- **@terreno/api:** `mcpOAuth.grants` enforces MCP OAuth scopes. Pass `"readOnly"` (`mcp:read`), `"readWrite"` (`mcp:read`, `mcp:write`), or your own `McpOAuthGrant[]` (`{scope, label, description?, access: "read" | "write"}`). Every MCP tool is `read` or `write` (CRUD `list`/`read` and GET actions are `read`; the rest are `write`), and an OAuth token sees and can call only the tools its grants allow. Write implies read. `MCPConfig.scopes`, an action's `mcp.scope`, and `registerMCPTool({access, scope})` tag tools; `canUseMcpTool` and `MCP_OAUTH_GRANT_PRESETS` are exported. Without `grants`, nothing changes.
- **@terreno/api:** `POST /oauth/authorize/:request/approve` accepts an optional `{scope}` so the user can approve a subset of the requested scopes, and `GET /oauth/authorize/:request` returns `grants` with each grant's label and description. `client_credentials` now intersects a client's stored scope with the supported scopes and answers `invalid_scope` when nothing is left.
- **@terreno/syncdb:** `TerrenoOAuthConsentScreen` is a drop-in MCP OAuth consent page: `TerrenoLoginScreen` inline while signed out, then the client, redirect host, a checkbox per grant, and Approve and Deny. `useMcpOAuthConsent` is the hook behind it. `TerrenoLoginScreen` and `useLoginController` take `methods` to show only some of the server's sign-in methods.
- **@terreno/api:** `modelRouter` takes an opt-in `bulk` option (`true` or `{maxItems, methods}`) that mounts `POST /<route>/bulk`. One request carries up to 100 create, update, and delete operations, each run through the router's permissions, hooks, validation, audit, and `responseHandler`. By default the batch runs in one MongoDB transaction and commits or rolls back together (replica set required); `"atomic": false` runs each operation on its own and returns a status per operation. See `docs/reference/api.md` ("modelRouter bulk writes").
- **@terreno/api:** `validateModelRouterBody`, which validates one create or update body the way `POST /` and `PATCH /:id` do.
- Role permissions can carry an optional description. `createAccess({ statementDescriptions })` merges app labels over the framework labels, and `GET /rbac/statements` returns them as `data.statementDescriptions`. The admin roles screen shows each label beside its action badge. Pass `showActionBadges={false}` to hide the badges and stack one label per line.

### Fixed

- Admin shell content padding uses longhand values. react-native-web drops a multi-value `padding` string, so admin pages sat flush against the sidebar.
- Data table alternate rows in light mode use `neutral100` (`#E6E6E6`) instead of `neutralLight` (`#CDCDCD`).
- **@terreno/ui:** `DraggableList` accepts `variableHeight`. Each row is as tall as its content, and the next row starts below it. During a drag, rows use their measured heights to pick the drop slot. `itemHeight` is the placeholder until a row is measured.
- **@terreno/admin-frontend:** arrays of subdocuments, such as feature-flag rules and variants, use `variableHeight`. A rule with a long user list no longer covers the Type and Variants fields below it.
- **@terreno/admin-frontend:** reordering an array of subdocuments by drag keeps the new order. Before, the rows snapped back to their original order after release.
- `@terreno/test`: `registerBackendPreload` and `registerSimpleMongoPreload` apply `testEnv` when they are called, not only in `beforeEach`. An app built in a test file's `beforeAll` used to miss it, so the first file in a run built its app without `TOKEN_SECRET`: `TerrenoApp` skipped the JWT strategy, and anonymous requests got 500 `Unknown authentication strategy "jwt"`.
- `@terreno/test`: new `testRequest(app)`, a drop-in for `supertest(app)` that binds 127.0.0.1. Under Bun, `supertest(app)` listens on the IPv6 wildcard only and sends to `127.0.0.1`, so on macOS another local process holding that port could answer, failing random tests with its 404 or 401. Bun also left each supertest server open after its request; these now close. `authAsUser` and `authWithToken` use the same server. `createLoopbackServer(app)` returns it for your own use.
- Web spell check is on again for prose `TextField` and `TextArea` values; browser autocorrect stays off on web so controlled inputs do not oscillate between two spellings.

## [58.0.6] - 2026-11-14

### Fixed

- `@terreno/ai` accepts `@ai-sdk/mcp` from `^1.0.21` again. 58.0.5 required `^1.0.104`, a version published days earlier, which apps that only install packages older than a minimum release age could not resolve.

## [58.0.5] - 2026-11-14

### Fixed

- GPT chat no longer shows an image twice for Gemini image models such as `gemini-3-pro-image`. The draft images Gemini returns while it reasons (`thought: true`) are no longer streamed or saved; the last draft is kept only when there is no final image.
- `@terreno/ai` works with Gemini and Vertex again on `ai` 6. 58.0.0 moved the Google providers to the `ai` 7 line (`@ai-sdk/google-vertex` 5, `@ai-sdk/provider` 4, `@ai-sdk/mcp` 2), whose models `ai` 6 rejects with `Unsupported model version v4`. The `@ai-sdk/google-vertex` peer is back to `^4.0.199`, the `@ai-sdk/provider` peer is removed, and `@ai-sdk/mcp` is back to `^1.0.104`. Apps should install `@ai-sdk/google-vertex` 4.x and `@ai-sdk/google` 3.x.

## [58.0.4] - 2026-11-11

### Fixed

- The admin consent form list loads again. `ConsentFormList` sorts by `-created` (and by its Title, Type, Version, Active, and Order columns), but `ConsentApp`'s `/consent-forms` router did not declare those as `sortFields`, so every list request returned 400 `sort-field-not-allowed`. Both `/consent-forms` and `/consent-responses` now allow sorting by the fields their admin metadata marks sortable; other fields are still rejected.

## [58.0.3] - 2026-11-11

Upgrade note: [`mcp-server/src/docs/upgrades/58.0.3.md`](mcp-server/src/docs/upgrades/58.0.3.md).

### Added

- `fix-code-scanning-alerts` skill: clears every open CodeQL alert on one PR. Fixes close on the master rescan; reviewed false positives go in `.github/code-scanning/dismissals.json` and a workflow dismisses them after merge. CodeQL now also scans pull requests and ignores test files. See `docs/how-to/fix-code-scanning-alerts.md`.
- **@terreno/syncdb:** `registerTerrenoDevClientDispatch`, `registerTerrenoDevStorage`, and `registerTerrenoDevCommand` for `terreno-mcp-local` dev tooling.
- **@terreno/mcp-server:** `read_logs` sources `network` and `native`; `dispatch_client_action`, storage read/write, and dev command list/invoke; CDP network capture with header redaction.

### Changed

- Package tests run as concurrent `bun test --shard` processes through `scripts/test-shards.ts` (half the cores by default, `TERRENO_TEST_SHARDS` to override), and `test:coverage` merges the shards' LCOV. CircleCI now pins Bun 1.4.4, the same version as the local toolchain.

### Fixed

- `Avatar` no longer freezes release builds when its image fails to load. The image error handler passed the native error event to `console.warn`, and with Sentry enabled the app hung while turning that event into a breadcrumb. It now logs only the error message.
- Mongo filters built from request values reject non-string input with 400 instead of running it as a query operator: AI request explorer `model`, observability review `status`, review batch `promptName`, experiment `datasetId`, trace list filters, push-token `platform`, and `loadDocOr404` ids (404). Sync conflict reloads and tombstone lookups match `_id` with `$eq`.
- Nested-path helpers in `populate`, RBAC field views, and MCP `excludeFields` skip `__proto__`, `constructor`, and `prototype`, so a crafted path can no longer touch `Object.prototype`.
- Removed polynomial-time regexes from bearer-header parsing, trailing-slash trimming (syncdb, ui `ListDetailLayout`, jobs Cloud Tasks runner, admin route paths), prompt references, judge score ranges, AI JSON fence stripping, and the MCP import parser.
- Dataset schema validation stops at the first error (`allErrors` off) to bound work on untrusted input.
- `isTestUser` in `@terreno/ui` matches `nang.io` and `example.com` as the email domain or a subdomain, not as a substring, and always returns a boolean.
- MCP OAuth metadata responses set an explicit JSON content type.
- The example app's AI session id comes from `expo-crypto` `randomUUID` instead of `Math.random`.

## [58.0.2] - 2026-11-09

### Fixed

- Patch the remaining critical and high security advisories in Terreno's dependency tree. `@terreno/ui` now asks for `@react-navigation/native` `^7.5.1`, whose `@react-navigation/core` no longer pulls in the vulnerable `decode-uri-component` (#1693). The docs site moves to tinypool 2.2.0 (critical) and serialize-javascript 7.1.4 (#1690, #1691), Metro's stale nested copy no longer brings in image-size 1.x (#1694), and rulesync 43.8.0 drops its pinned zod 4.6.5 (#1695). Dependabot now opens one security PR per advisory instead of one grouped PR per package block (#1689). Expo tooling still carries zod 3.25.76, which has no fixed 3.x release.

## [58.0.1] - 2026-11-09

### Added

- `@terreno/api/sentry` exports `SENTRY_V10_DATA_COLLECTION`, a Sentry 11 `dataCollection` setting that keeps Sentry 10's privacy defaults: no cookies, user info, database query data, HTTP bodies, or AI inputs and outputs, and IP-like headers and query params denied. Pass it to `Sentry.init({dataCollection})`. (#1687)

### Fixed

- Patch security advisories in Terreno's dependencies: Better Auth 1.7.7 (critical), multer 2.5.0, `@modelcontextprotocol/node` 2.1.2, `@modelcontextprotocol/sdk` 1.32.2, markdown-it 14.3.3, `@hono/node-server` 2.1.3, smol-toml 1.9.1, csv-parse 7, plus in-range lockfile fixes (undici, zod, dompurify, body-parser, qs, follow-redirects, and others). `bun audit` drops from 111 advisories to 15, all in transitive build and dev tooling. (#1687)
- Upgrade to Sentry 11 and Biome 2.5.13. (#1687)

## [58.0.0] - 2026-11-06

### Breaking

- `@terreno/admin-spa` now server-renders every admin page in the backend's Express process, behind an access gate that runs before anything renders. The first HTML holds the login form, the shell and the screen's data. Upgrade steps: [Upgrade to the server-rendered admin SPA](docs/how-to/upgrade-admin-spa-ssr.md).
- `AdminSpaServeApp`'s `distDir` (and example-backend's `ADMIN_SPA_DIST_DIR`) now names the export root, which holds `client/` and `server/`. `build:web` no longer writes `dist/index.html`. Rebuild, and copy the whole `dist` into images. Without `dist/server` the plugin answers 503 on `/console/*`.
- `basePath` must equal the `experiments.baseUrl` baked into the bundle (`/console` by default), or `register()` throws. Any other mount needs `experiments.baseUrl` set in `admin-spa/app.json` and a rebuild from source; the published package ships only the `/console` build. Mounting at the site root (`basePath: "/"`) is no longer supported.
- Terreno 58 targets Expo SDK 58 (`~58.0.14`), React Native `0.88.0`, and React `19.3.0`. `@terreno/ui` peers `react-native` `0.88.0`. Native catalog moves with the SDK: `react-native-gesture-handler` `~3.3.0`, `react-native-reanimated` `4.7.1` + `react-native-worklets` `0.13.0`, `react-native-screens` `~4.30.0`, `react-native-webview` `14.0.1`, `@sentry/react-native` `~8.28.0`, `@shopify/flash-list` `2.3.2`, `@shopify/react-native-skia` `2.14.0`. Rebuild dev clients and store binaries.
- Expo Router 58: set `export const unstable_settings = {initialRouteName}` on the layout instead of passing `initialRouteName` to `<Slot>` / navigators. `SidebarNavigation` ignores the prop.
- Expo Router 58 static rendering: a custom `app/+html.tsx` must render `headNodes` and `bodyNodes` from `useServerDocumentContext()` (`expo-router/html`), or exported pages ship without their JavaScript. `example-frontend` is updated.
- React Native 0.88 generated types: type refs as `ViewInstance`, `TextInstance`, `ScrollViewInstance`, and `TextInputInstance` (`Box.scrollRef`, `TextField.inputRef`, `Text` `ref`).
- `create-terreno-app` scaffolds Expo `~58.0.14`, React Native `0.88.0`, and React `19.3.0`.
- The Terreno 58 native module baseline lands in `example-frontend` and `demo`: `@stripe/stripe-react-native` 0.81.0, `react-native-purchases` and `react-native-purchases-ui` 10.12.2, `expo-device`, `expo-crypto`, `expo-local-authentication`, `expo-system-ui`, and `expo-build-properties` (Android Kotlin 2.2.21 and `compileSdkVersion` 37 pins). Rebuild every dev client and store binary. `react-native-otp-verify` is left out because it does not support the New Architecture. The demo has a hidden **Native Modules** page that shows each module's version and whether the running binary links it. See the 58.0.0 upgrade note.
- `TerrenoApp` turns HTTP rate limiting on by default. Omitting `rateLimit` now mounts the limiter with the memory store (auth 20 / 15 min, api 600 / 15 min). Pass `rateLimit: false` to turn it off. On Cloud Run pass `rateLimit: {trustProxy: 1}` so unauthenticated traffic keys by client IP. See the 58.0.0 upgrade note.
- `@terreno/admin-frontend` no longer takes an RTK `api`. The `api` prop is removed from every admin component (`AdminProvider`, `AdminShellLayout`, `AdminHome`, `AdminModelList`, `AdminModelTable`, `AdminModelForm`, `AdminScreenRouter`, `ConfigurationScreen`, `DocumentStorageBrowser`, `ConsentHistory`, comms, jobs, org, consent, and announcement screens, and widget props), and admin hooks drop their `api` argument (`useAdminConfig(apiBase)`, `useAdminScripts(apiBase)`, `useAdminRoles(apiBase)`, `useConfigurationApi({basePath})`, `useDocumentStorageApi(basePath)`, `useConsentHistory(baseUrl)`, `useOrganizationsApi(basePath)`, `useCommsDashboardApi()`, `useJobsDashboardApi()`, and the `useAiObservability*Api()` hooks).
- `useAdminApi(api, routePath, modelName)` is removed. Use `useAdminModelApi(routePath, modelName)`, which keeps the same hook names and calls the same `/admin/{routePath}` URLs through the admin fetch client. `AdminApi`, `EndpointBuilder`, and admin `injectEndpoints` are gone; `@reduxjs/toolkit` and `react-redux` are no longer peers of admin-frontend.
- `AdminProvider` is now the required auth binding for every admin request, including ObjectId and API-only model CRUD. Cookie SPAs pass `credentials="same-origin"`; embedded apps pass `apiOrigin` and `getAuthHeaders`. Product screens that reuse admin components wrap them in `AdminProvider`. See the 58.0.0 upgrade guide.
- Removed the legacy RTK realtime path. Use `sync` on `modelRouter` with `@terreno/syncdb` for live collection updates. `RealtimeApp`, `SyncApp`, socket auth, `sync:delta`, and admin `admin:model.changed` events are unchanged. See the 58.0.0 upgrade note.
- `@terreno/api`: `modelRouter` no longer accepts `realtime` (now a TypeScript error), and the change stream no longer emits the `sync` websocket event. Removed `RealtimeConfig`, `RealtimeEvent`, `DocumentSubscription`, `QuerySubscription`, `registerRealtime`, `getRealtimeRegistry`, `findRegistryEntryByCollection`, `findRegistryEntryByRoutePath`, `updateRealtimeRegistryOptions`, `clearRealtimeRegistry`, `RealtimeRegistryEntry`, the query-subscription store (`addQuerySubscription`, `removeQuerySubscription`, `removeAllSocketQueries`, `getQuerySubscriptionsForCollection`, `computeQueryId`, `clearQueryStore`), and `MAX_MODEL_SUBSCRIPTIONS` / `MAX_DOCUMENT_SUBSCRIPTIONS` / `MAX_QUERY_SUBSCRIPTIONS`. Sockets no longer handle `subscribe:model`, `subscribe:document`, or `subscribe:query`.
- `@terreno/rtk`: removed `realtimeList`, `realtimeDocument`, `setRealtimeSocket`, `getRealtimeSocket`, `useSyncConnection`, and the `RealtimeEvent` type. The rest of `@terreno/rtk` (including `useSocketConnection` and `useRealtimeDebug`) is removed in the same release; see `remove-rtk.md`.
- Removed `@terreno/rtk` and every Redux dependency (`@reduxjs/toolkit`, `react-redux`, `redux-persist`, `@rtk-query/codegen-openapi`). `@terreno/rtk` is not published for 58. `@terreno/syncdb` is the only frontend data, request, and session layer. Follow `docs/how-to/migrate-rtk-to-syncdb.md`, which maps every removed export to its replacement, and the 58.0.0 upgrade note.
- `@terreno/syncdb` adds `@terreno/syncdb/api` (`createApiClient`, `ApiError`), request hooks in `@terreno/syncdb/react` (`ApiClientProvider`, `useApiQuery`, `useLazyApiQuery`, `useApiMutation`, `useSocketEvent`), `@terreno/syncdb/config` (`baseUrl`, `baseWebsocketsUrl`, `appHeaders`), `@terreno/syncdb/auth` (`createBetterAuthClient`, `SessionProvider`, `useSession`, `jwtAuthAdapter`, `useJwtAuth`, token-expiry helpers), `@terreno/syncdb/flags` (`useFeatureFlags`, `useTerrenoFeatureFlags` on the sync socket), `@terreno/syncdb/app` (`useUpgradeCheck`, `hasPermission`, `canOpenAdminPage`, `installDevConsoleLogger`), `@terreno/syncdb/mcp` (`useMCPTools`), and `@terreno/syncdb/buildNumber`.
- `terreno-syncdb-codegen --api-out` generates typed hooks for every non-synced OpenAPI operation (same names as the RTK codegen), replacing `@rtk-query/codegen-openapi`. `bun run sdk` writes `store/apiSdk.ts`.
- `@terreno/ui` `ConsentNavigator`, `AnnouncementNavigator`, `useConsentForms`, `useSubmitConsent`, `useAnnouncements`, and `useAcknowledgeAnnouncement` take a request `client` instead of an RTK `api`.
- `GptHistory` (`gpt/histories`) is a synced collection and keeps its ObjectId `_id` (no migration). `McpServiceToken` (`mcp/service-tokens`, read-only) is a synced collection with String ids; run `mcpServiceTokenStringIdsMigration` (`@terreno/api`) before deploying 58 frontends.
- `create-terreno-app`, the `terreno_bootstrap` prompt, and the `terreno_generate_screen` tool scaffold apps without Redux or `@terreno/rtk`. The terreno-mcp-local `get_rtk_state` tool, the MCP resource `terreno://docs/rtk`, and `terreno state --slice rtk` are removed; use `get_syncdb_state` and `terreno state`.
- `@terreno/syncdb`: `useMCPTools` (and `MCPToolInfo`, `UseMCPToolsOptions`, `UseMCPToolsResult`) moved from `@terreno/syncdb/app` to the new `@terreno/syncdb/mcp` entry point. Change `import {useMCPTools} from "@terreno/syncdb/app"` to `import {useMCPTools} from "@terreno/syncdb/mcp"`. The hook imports the optional `@modelcontextprotocol/client` peer at the top level, so exporting it from `/app` broke every app that imported `/app` without that package installed, including apps scaffolded by `create-terreno-app`, which import `installDevConsoleLogger` from `/app`.

### Added

- `AdminSpaServeApp` options `internalOrigin` (where server renders fetch API data, default `http://127.0.0.1:${PORT ?? 4000}`) and `ssrApiPrefixes` (API paths a render may fetch). The plugin also serves Expo's root `/_expo/loaders/*`, with `Cache-Control: no-store, private` on pages and loader data.
- `@terreno/syncdb`: `SessionProvider` / session store `initialSession`, and the request client's `primeQuery(args, data)`, to start from data a server render already read.
- `@terreno/admin-frontend`: `AdminRpcSeed` and `adminRpcSeedKey` seed `useAdminRpcQuery` with server-fetched bodies; `buildAdminReadUrl`, `buildAdminListQueryParams`, `buildAdminApiListQueryRequest` and `homeWidgetUrls` build the exact URLs the screens request.
- `DataTable` columns size themselves when `width` is omitted. Each auto column starts at the wider of its header and its content (sampled from at most 50 rows, measured with a canvas on web and estimated on native), clamped to 80–360px, and auto columns grow to fill the table's container. Columns that set `width` keep it. `DataTableColumn.width` is now optional.
- `@terreno/syncdb` `createSyncDb({idFormats})` mints 24-hex ObjectIds for a collection set to `"objectId"`, so a model that keeps Mongoose's default ObjectId `_id` can sync without migrating its ids. `mutate()` throws on an explicit non-hex id for such a collection. `generateObjectId` and the `SyncIdFormat` type are exported.
- Sync `validation` nacks carry an optional `reason`: `invalid_id` when an ObjectId-keyed collection gets a non-hex id (rejected before the mutation is claimed), and `id_collision` when a create names an `_id` another document holds. A collision never touches the existing document and its message never names the holder. The ledger records the reason (`SyncMutation.nackReason`) so a redelivery replays it.
- `GET /sync/entities` leaves out non-hex ids for an ObjectId-keyed model instead of answering 400, so a rejected create queued for repair cannot fail the rest of the repair batch.

### Changed

- The admin comms dashboard's default 7-day range now ends at the next whole minute, so a server render and the hydrating browser request the same URL.

  `useAdminRpcQuery` treats the request's `X-Organization-Id` as part of its key. When the selected organization changes on the same URL, it drops the previous organization's data and loads again, even with `keepPreviousData`, so one organization's rows never show under another.

  `useAdminModelApi`'s `useReadQuery` builds its URL with `buildAdminReadUrl`, which encodes the id.
- The repository's agent rules now generate with rulesync 17 (up from 9). The root rule `.rulesync/rules/00-root.md` now generates `AGENTS.md`, which Devin and other AGENTS.md readers load, in place of `.devin/rules/00-root.md`. Never edit `AGENTS.md` by hand: edit the root rule and run `bun run rules`. The examples that existed only in the old hand-edited `AGENTS.md` (syncdb and RTK SDK usage) moved into the root rule, so `CLAUDE.md`, the Cursor root rule, and Copilot instructions get them too. Links in the root rule now resolve from the repository root. Generated Copilot hooks use the portable `command` field. Generated Copilot subagents no longer list `agent/runSubagent` as their only tool, so they get every default tool. Generated skills carry their `license`, `disable-model-invocation`, and Devin `triggers` frontmatter.
- `@terreno/syncdb/auth` `SessionProvider`: `logout()` no longer clears the session before the server answers. The session stays in the state until `authClient.signOut()` finishes (`signOutTimeoutMs`, default 10 seconds), and then it is cleared. Meanwhile the new `isSigningOut` state (`useSession().isSigningOut`) is true; `isLoading` is left alone, so a navigator gated on it keeps its screen. Before, a login screen that opened at once could find the still-live session and sign the user straight back in. A sign-out that fails or times out checks the session first. A session that is still live, or a cookie or native session the server cannot be asked about, stays signed in, and `error` is set to `SIGN_OUT_FAILED_MESSAGE` ("Couldn't sign out. Check your connection and try again."). A web bearer client, which drops its token before the request leaves, ends signed out. The global `auth/logout` action (a refused session) now ends signed out even when the sign-out request fails. With `apisToReset` (57.17.0), `logout()` purges the cache when the session clears, not when it is dispatched: a purge at dispatch refetched every mounted screen mid-sign-out, and a refetch that could not reach the server answered 401 and signed the user out even though the sign-out failed. A failed sign-out keeps both the session and the cache. The global `auth/logout` action still purges at once (only the first of several in flight) and again when the session clears. A sign-in for another user that lands while a sign-out is in flight is kept; a sign-out that started signed out asks `getSession` first, so a restore of the session it revoked is cleared. Show `selectBetterAuthIsSigningOut` on the sign-out control and `selectBetterAuthError` after a failed sign-out.

### Deprecated

- `@terreno/admin-spa` `rewriteIndexHtml` and `injectBaseGlobal` are deprecated: the server-rendered build has no `index.html`, and `app/+html.tsx` writes `window.__ADMIN_SPA_BASE__` itself. They will be removed in the next major release.

### Removed

- `@terreno/ui` no longer exports the `Filter` and `FilterProps` aliases deprecated in 57.7.0. Import `DropdownPanel` and `DropdownPanelProps` instead. `FilterSelectMenu`, `FilterBoolean`, `FilterAccordion`, and `FilterChangesBadge` keep their names.
- `@terreno/ui` no longer depends on `@react-native-community/blur`, `react-date-picker`, `react-datetime-picker`, `react-time-picker`, `react-native-picker-select`, `react-app-polyfill`, `react-dev-utils`, or `@types/mdurl`. None were imported. Apps that import one of these directly must add it to their own `package.json`.

### Fixed

- The admin configuration screen shows stored values again: `useConfigurationApi`'s values query unwraps the API's `{data}` envelope.
- syncdb window hydration no longer lets a REST page overwrite a newer synced entity. REST rows only fill ids the store lacks, and a stored entity at least as new as the fetched one is kept, so a live delta is never skipped.
- `@terreno/api`: `modelRouter("/path", Model, options)` no longer builds a router at registration. `TerrenoApp` mounts the router from `_buildWithContext`, which has OpenAPI wired in, so the eager one was built for nothing and logged "No options.openApi provided" for every model at import. `registration.router` now builds on first read, for code that mounts a registration by hand.
- `@terreno/api`: admin responses keep ObjectId, Date and other non-plain values intact. `scrubAdminFields` used to copy the own keys of every object it reached, so an ObjectId in an array field (or a bare ObjectId ref) came back as a plain `{i0, i1, i2, i3}` object and a Date became `{}`. It now scrubs only plain objects and Mongoose documents, and never treats a bare ObjectId as a populated document.
- `@terreno/syncdb`: logging out while `syncDb.start()` is still running no longer loses local writes or logs errors. `start()` now resolves the web encryption key from `GET /sync/key` before it loads the store, so the flush in `stop()` never needs the network after the session has ended. A `stop()` or `signOut()` call now cancels a `start()` that is running or queued ahead of it, so the transport never connects without a session. A failed key fetch is now retried on the next save instead of failing every save for the rest of the session.
- `@terreno/syncdb`: a record you create now gets the server's copy, including `_id` and other server-added fields. Before, the mutation ACK stamped the row's seq before the server's delta for that seq arrived, so the delta was dropped as a duplicate and the row kept only its optimistic data. Filters on real ids and anything else that reads server fields failed for that row. The ACK sets a marker on that row; the equal-seq delta applies only while the marker is set, and a later local edit clears it. Deltas older than the row's seq, and repeats of a delta the row already took, are still skipped.
- `@terreno/ui`: the `DateTimeActionSheet` time wheels show their numbers on physical iPhones. iOS now uses UIPickerView's natural 216pt height. The forced 104pt height looked fine in the simulator but showed empty rows on devices. Wheel items also take the theme's text color on iOS, not just Android, so they're no longer white on white on a dark-mode phone.

## [58.0.0-beta.4] - 2026-11-04

Upgrade note: [`mcp-server/src/docs/upgrades/58.0.0-beta.4.md`](mcp-server/src/docs/upgrades/58.0.0-beta.4.md).

### Breaking

- `@terreno/admin-spa` now server-renders every admin page in the backend's Express process, behind an access gate that runs before anything renders. The first HTML holds the login form, the shell and the screen's data. Upgrade steps: [Upgrade to the server-rendered admin SPA](docs/how-to/upgrade-admin-spa-ssr.md).
- `AdminSpaServeApp`'s `distDir` (and example-backend's `ADMIN_SPA_DIST_DIR`) now names the export root, which holds `client/` and `server/`. `build:web` no longer writes `dist/index.html`. Rebuild, and copy the whole `dist` into images. Without `dist/server` the plugin answers 503 on `/console/*`.
- `basePath` must equal the `experiments.baseUrl` baked into the bundle (`/console` by default), or `register()` throws. Any other mount needs `experiments.baseUrl` set in `admin-spa/app.json` and a rebuild from source; the published package ships only the `/console` build. Mounting at the site root (`basePath: "/"`) is no longer supported.
- Terreno 58 targets Expo SDK 58 (`~58.0.14`), React Native `0.88.0`, and React `19.3.0`. `@terreno/ui` peers `react-native` `0.88.0`. Native catalog moves with the SDK: `react-native-gesture-handler` `~3.3.0`, `react-native-reanimated` `4.7.1` + `react-native-worklets` `0.13.0`, `react-native-screens` `~4.30.0`, `react-native-webview` `14.0.1`, `@sentry/react-native` `~8.28.0`, `@shopify/flash-list` `2.3.2`, `@shopify/react-native-skia` `2.14.0`. Rebuild dev clients and store binaries.
- Expo Router 58: set `export const unstable_settings = {initialRouteName}` on the layout instead of passing `initialRouteName` to `<Slot>` / navigators. `SidebarNavigation` ignores the prop.
- Expo Router 58 static rendering: a custom `app/+html.tsx` must render `headNodes` and `bodyNodes` from `useServerDocumentContext()` (`expo-router/html`), or exported pages ship without their JavaScript. `example-frontend` is updated.
- React Native 0.88 generated types: type refs as `ViewInstance`, `TextInstance`, `ScrollViewInstance`, and `TextInputInstance` (`Box.scrollRef`, `TextField.inputRef`, `Text` `ref`).
- `create-terreno-app` scaffolds Expo `~58.0.14`, React Native `0.88.0`, and React `19.3.0`.
- The Terreno 58 native module baseline lands in `example-frontend` and `demo`: `@stripe/stripe-react-native` 0.81.0, `react-native-purchases` and `react-native-purchases-ui` 10.12.2, `expo-device`, `expo-crypto`, `expo-local-authentication`, `expo-system-ui`, and `expo-build-properties` (Android Kotlin 2.2.21 and `compileSdkVersion` 37 pins). Rebuild every dev client and store binary. `react-native-otp-verify` is left out because it does not support the New Architecture. The demo has a hidden **Native Modules** page that shows each module's version and whether the running binary links it. See the 58.0.0 upgrade note.
- `TerrenoApp` turns HTTP rate limiting on by default. Omitting `rateLimit` now mounts the limiter with the memory store (auth 20 / 15 min, api 600 / 15 min). Pass `rateLimit: false` to turn it off. On Cloud Run pass `rateLimit: {trustProxy: 1}` so unauthenticated traffic keys by client IP. See the 58.0.0 upgrade note.
- `@terreno/admin-frontend` no longer takes an RTK `api`. The `api` prop is removed from every admin component (`AdminProvider`, `AdminShellLayout`, `AdminHome`, `AdminModelList`, `AdminModelTable`, `AdminModelForm`, `AdminScreenRouter`, `ConfigurationScreen`, `DocumentStorageBrowser`, `ConsentHistory`, comms, jobs, org, consent, and announcement screens, and widget props), and admin hooks drop their `api` argument (`useAdminConfig(apiBase)`, `useAdminScripts(apiBase)`, `useAdminRoles(apiBase)`, `useConfigurationApi({basePath})`, `useDocumentStorageApi(basePath)`, `useConsentHistory(baseUrl)`, `useOrganizationsApi(basePath)`, `useCommsDashboardApi()`, `useJobsDashboardApi()`, and the `useAiObservability*Api()` hooks).
- `useAdminApi(api, routePath, modelName)` is removed. Use `useAdminModelApi(routePath, modelName)`, which keeps the same hook names and calls the same `/admin/{routePath}` URLs through the admin fetch client. `AdminApi`, `EndpointBuilder`, and admin `injectEndpoints` are gone; `@reduxjs/toolkit` and `react-redux` are no longer peers of admin-frontend.
- `AdminProvider` is now the required auth binding for every admin request, including ObjectId and API-only model CRUD. Cookie SPAs pass `credentials="same-origin"`; embedded apps pass `apiOrigin` and `getAuthHeaders`. Product screens that reuse admin components wrap them in `AdminProvider`. See the 58.0.0 upgrade guide.
- Removed the legacy RTK realtime path. Use `sync` on `modelRouter` with `@terreno/syncdb` for live collection updates. `RealtimeApp`, `SyncApp`, socket auth, `sync:delta`, and admin `admin:model.changed` events are unchanged. See the 58.0.0 upgrade note.
- `@terreno/api`: `modelRouter` no longer accepts `realtime` (now a TypeScript error), and the change stream no longer emits the `sync` websocket event. Removed `RealtimeConfig`, `RealtimeEvent`, `DocumentSubscription`, `QuerySubscription`, `registerRealtime`, `getRealtimeRegistry`, `findRegistryEntryByCollection`, `findRegistryEntryByRoutePath`, `updateRealtimeRegistryOptions`, `clearRealtimeRegistry`, `RealtimeRegistryEntry`, the query-subscription store (`addQuerySubscription`, `removeQuerySubscription`, `removeAllSocketQueries`, `getQuerySubscriptionsForCollection`, `computeQueryId`, `clearQueryStore`), and `MAX_MODEL_SUBSCRIPTIONS` / `MAX_DOCUMENT_SUBSCRIPTIONS` / `MAX_QUERY_SUBSCRIPTIONS`. Sockets no longer handle `subscribe:model`, `subscribe:document`, or `subscribe:query`.
- `@terreno/rtk`: removed `realtimeList`, `realtimeDocument`, `setRealtimeSocket`, `getRealtimeSocket`, `useSyncConnection`, and the `RealtimeEvent` type. The rest of `@terreno/rtk` (including `useSocketConnection` and `useRealtimeDebug`) is removed in the same release; see `remove-rtk.md`.
- Removed `@terreno/rtk` and every Redux dependency (`@reduxjs/toolkit`, `react-redux`, `redux-persist`, `@rtk-query/codegen-openapi`). `@terreno/rtk` is not published for 58. `@terreno/syncdb` is the only frontend data, request, and session layer. Follow `docs/how-to/migrate-rtk-to-syncdb.md`, which maps every removed export to its replacement, and the 58.0.0 upgrade note.
- `@terreno/syncdb` adds `@terreno/syncdb/api` (`createApiClient`, `ApiError`), request hooks in `@terreno/syncdb/react` (`ApiClientProvider`, `useApiQuery`, `useLazyApiQuery`, `useApiMutation`, `useSocketEvent`), `@terreno/syncdb/config` (`baseUrl`, `baseWebsocketsUrl`, `appHeaders`), `@terreno/syncdb/auth` (`createBetterAuthClient`, `SessionProvider`, `useSession`, `jwtAuthAdapter`, `useJwtAuth`, token-expiry helpers), `@terreno/syncdb/flags` (`useFeatureFlags`, `useTerrenoFeatureFlags` on the sync socket), `@terreno/syncdb/app` (`useUpgradeCheck`, `hasPermission`, `canOpenAdminPage`, `installDevConsoleLogger`), `@terreno/syncdb/mcp` (`useMCPTools`), and `@terreno/syncdb/buildNumber`.
- `terreno-syncdb-codegen --api-out` generates typed hooks for every non-synced OpenAPI operation (same names as the RTK codegen), replacing `@rtk-query/codegen-openapi`. `bun run sdk` writes `store/apiSdk.ts`.
- `@terreno/ui` `ConsentNavigator`, `AnnouncementNavigator`, `useConsentForms`, `useSubmitConsent`, `useAnnouncements`, and `useAcknowledgeAnnouncement` take a request `client` instead of an RTK `api`.
- `GptHistory` (`gpt/histories`) is a synced collection and keeps its ObjectId `_id` (no migration). `McpServiceToken` (`mcp/service-tokens`, read-only) is a synced collection with String ids; run `mcpServiceTokenStringIdsMigration` (`@terreno/api`) before deploying 58 frontends.
- `create-terreno-app`, the `terreno_bootstrap` prompt, and the `terreno_generate_screen` tool scaffold apps without Redux or `@terreno/rtk`. The terreno-mcp-local `get_rtk_state` tool, the MCP resource `terreno://docs/rtk`, and `terreno state --slice rtk` are removed; use `get_syncdb_state` and `terreno state`.
- `@terreno/syncdb`: `useMCPTools` (and `MCPToolInfo`, `UseMCPToolsOptions`, `UseMCPToolsResult`) moved from `@terreno/syncdb/app` to the new `@terreno/syncdb/mcp` entry point. Change `import {useMCPTools} from "@terreno/syncdb/app"` to `import {useMCPTools} from "@terreno/syncdb/mcp"`. The hook imports the optional `@modelcontextprotocol/client` peer at the top level, so exporting it from `/app` broke every app that imported `/app` without that package installed, including apps scaffolded by `create-terreno-app`, which import `installDevConsoleLogger` from `/app`.

### Added

- `AdminSpaServeApp` options `internalOrigin` (where server renders fetch API data, default `http://127.0.0.1:${PORT ?? 4000}`) and `ssrApiPrefixes` (API paths a render may fetch). The plugin also serves Expo's root `/_expo/loaders/*`, with `Cache-Control: no-store, private` on pages and loader data.
- `@terreno/syncdb`: `SessionProvider` / session store `initialSession`, and the request client's `primeQuery(args, data)`, to start from data a server render already read.
- `@terreno/admin-frontend`: `AdminRpcSeed` and `adminRpcSeedKey` seed `useAdminRpcQuery` with server-fetched bodies; `buildAdminReadUrl`, `buildAdminListQueryParams`, `buildAdminApiListQueryRequest` and `homeWidgetUrls` build the exact URLs the screens request.
- `DataTable` columns size themselves when `width` is omitted. Each auto column starts at the wider of its header and its content (sampled from at most 50 rows, measured with a canvas on web and estimated on native), clamped to 80–360px, and auto columns grow to fill the table's container. Columns that set `width` keep it. `DataTableColumn.width` is now optional.
- `@terreno/syncdb` `createSyncDb({idFormats})` mints 24-hex ObjectIds for a collection set to `"objectId"`, so a model that keeps Mongoose's default ObjectId `_id` can sync without migrating its ids. `mutate()` throws on an explicit non-hex id for such a collection. `generateObjectId` and the `SyncIdFormat` type are exported.
- Sync `validation` nacks carry an optional `reason`: `invalid_id` when an ObjectId-keyed collection gets a non-hex id (rejected before the mutation is claimed), and `id_collision` when a create names an `_id` another document holds. A collision never touches the existing document and its message never names the holder. The ledger records the reason (`SyncMutation.nackReason`) so a redelivery replays it.
- `GET /sync/entities` leaves out non-hex ids for an ObjectId-keyed model instead of answering 400, so a rejected create queued for repair cannot fail the rest of the repair batch.

### Changed

- The admin comms dashboard's default 7-day range now ends at the next whole minute, so a server render and the hydrating browser request the same URL.

  `useAdminRpcQuery` treats the request's `X-Organization-Id` as part of its key. When the selected organization changes on the same URL, it drops the previous organization's data and loads again, even with `keepPreviousData`, so one organization's rows never show under another.

  `useAdminModelApi`'s `useReadQuery` builds its URL with `buildAdminReadUrl`, which encodes the id.
- The repository's agent rules now generate with rulesync 17 (up from 9). The root rule `.rulesync/rules/00-root.md` now generates `AGENTS.md`, which Devin and other AGENTS.md readers load, in place of `.devin/rules/00-root.md`. Never edit `AGENTS.md` by hand: edit the root rule and run `bun run rules`. The examples that existed only in the old hand-edited `AGENTS.md` (syncdb and RTK SDK usage) moved into the root rule, so `CLAUDE.md`, the Cursor root rule, and Copilot instructions get them too. Links in the root rule now resolve from the repository root. Generated Copilot hooks use the portable `command` field. Generated Copilot subagents no longer list `agent/runSubagent` as their only tool, so they get every default tool. Generated skills carry their `license`, `disable-model-invocation`, and Devin `triggers` frontmatter.
- `@terreno/syncdb/auth` `SessionProvider`: `logout()` no longer clears the session before the server answers. The session stays in the state until `authClient.signOut()` finishes (`signOutTimeoutMs`, default 10 seconds), and then it is cleared. Meanwhile the new `isSigningOut` state (`useSession().isSigningOut`) is true; `isLoading` is left alone, so a navigator gated on it keeps its screen. Before, a login screen that opened at once could find the still-live session and sign the user straight back in. A sign-out that fails or times out checks the session first. A session that is still live, or a cookie or native session the server cannot be asked about, stays signed in, and `error` is set to `SIGN_OUT_FAILED_MESSAGE` ("Couldn't sign out. Check your connection and try again."). A web bearer client, which drops its token before the request leaves, ends signed out. The global `auth/logout` action (a refused session) now ends signed out even when the sign-out request fails. With `apisToReset` (57.17.0), `logout()` purges the cache when the session clears, not when it is dispatched: a purge at dispatch refetched every mounted screen mid-sign-out, and a refetch that could not reach the server answered 401 and signed the user out even though the sign-out failed. A failed sign-out keeps both the session and the cache. The global `auth/logout` action still purges at once (only the first of several in flight) and again when the session clears. A sign-in for another user that lands while a sign-out is in flight is kept; a sign-out that started signed out asks `getSession` first, so a restore of the session it revoked is cleared. Show `selectBetterAuthIsSigningOut` on the sign-out control and `selectBetterAuthError` after a failed sign-out.

### Deprecated

- `@terreno/admin-spa` `rewriteIndexHtml` and `injectBaseGlobal` are deprecated: the server-rendered build has no `index.html`, and `app/+html.tsx` writes `window.__ADMIN_SPA_BASE__` itself. They will be removed in the next major release.

### Removed

- `@terreno/ui` no longer exports the `Filter` and `FilterProps` aliases deprecated in 57.7.0. Import `DropdownPanel` and `DropdownPanelProps` instead. `FilterSelectMenu`, `FilterBoolean`, `FilterAccordion`, and `FilterChangesBadge` keep their names.

### Fixed

- The admin configuration screen shows stored values again: `useConfigurationApi`'s values query unwraps the API's `{data}` envelope.
- syncdb window hydration no longer lets a REST page overwrite a newer synced entity. REST rows only fill ids the store lacks, and a stored entity at least as new as the fetched one is kept, so a live delta is never skipped.
- `@terreno/api`: `modelRouter("/path", Model, options)` no longer builds a router at registration. `TerrenoApp` mounts the router from `_buildWithContext`, which has OpenAPI wired in, so the eager one was built for nothing and logged "No options.openApi provided" for every model at import. `registration.router` now builds on first read, for code that mounts a registration by hand.
- `@terreno/api`: admin responses keep ObjectId, Date and other non-plain values intact. `scrubAdminFields` used to copy the own keys of every object it reached, so an ObjectId in an array field (or a bare ObjectId ref) came back as a plain `{i0, i1, i2, i3}` object and a Date became `{}`. It now scrubs only plain objects and Mongoose documents, and never treats a bare ObjectId as a populated document.
- `@terreno/syncdb`: logging out while `syncDb.start()` is still running no longer loses local writes or logs errors. `start()` now resolves the web encryption key from `GET /sync/key` before it loads the store, so the flush in `stop()` never needs the network after the session has ended. A `stop()` or `signOut()` call now cancels a `start()` that is running or queued ahead of it, so the transport never connects without a session. A failed key fetch is now retried on the next save instead of failing every save for the rest of the session.
- `@terreno/syncdb`: a record you create now gets the server's copy, including `_id` and other server-added fields. Before, the mutation ACK stamped the row's seq before the server's delta for that seq arrived, so the delta was dropped as a duplicate and the row kept only its optimistic data. Filters on real ids and anything else that reads server fields failed for that row. The ACK sets a marker on that row; the equal-seq delta applies only while the marker is set, and a later local edit clears it. Deltas older than the row's seq, and repeats of a delta the row already took, are still skipped.
- `@terreno/ui`: the `DateTimeActionSheet` time wheels show their numbers on physical iPhones. iOS now uses UIPickerView's natural 216pt height. The forced 104pt height looked fine in the simulator but showed empty rows on devices. Wheel items also take the theme's text color on iOS, not just Android, so they're no longer white on white on a dark-mode phone.

## [58.0.0-beta.3] - 2026-11-03

Upgrade note: [`mcp-server/src/docs/upgrades/58.0.0-beta.3.md`](mcp-server/src/docs/upgrades/58.0.0-beta.3.md).

### Breaking

- Terreno 58 targets Expo SDK 58 (`~58.0.14`), React Native `0.88.0`, and React `19.3.0`. `@terreno/ui` peers `react-native` `0.88.0`. Native catalog moves with the SDK: `react-native-gesture-handler` `~3.3.0`, `react-native-reanimated` `4.7.1` + `react-native-worklets` `0.13.0`, `react-native-screens` `~4.30.0`, `react-native-webview` `14.0.1`, `@sentry/react-native` `~8.28.0`, `@shopify/flash-list` `2.3.2`, `@shopify/react-native-skia` `2.14.0`. Rebuild dev clients and store binaries.
- Expo Router 58: set `export const unstable_settings = {initialRouteName}` on the layout instead of passing `initialRouteName` to `<Slot>` / navigators. `SidebarNavigation` ignores the prop.
- Expo Router 58 static rendering: a custom `app/+html.tsx` must render `headNodes` and `bodyNodes` from `useServerDocumentContext()` (`expo-router/html`), or exported pages ship without their JavaScript. `example-frontend` is updated.
- React Native 0.88 generated types: type refs as `ViewInstance`, `TextInstance`, `ScrollViewInstance`, and `TextInputInstance` (`Box.scrollRef`, `TextField.inputRef`, `Text` `ref`).
- `create-terreno-app` scaffolds Expo `~58.0.14`, React Native `0.88.0`, and React `19.3.0`.
- The Terreno 58 native module baseline lands in `example-frontend` and `demo`: `@stripe/stripe-react-native` 0.81.0, `react-native-purchases` and `react-native-purchases-ui` 10.12.2, `expo-device`, `expo-crypto`, `expo-local-authentication`, `expo-system-ui`, and `expo-build-properties` (Android Kotlin 2.2.21 and `compileSdkVersion` 37 pins). Rebuild every dev client and store binary. `react-native-otp-verify` is left out because it does not support the New Architecture. The demo has a hidden **Native Modules** page that shows each module's version and whether the running binary links it. See the 58.0.0 upgrade note.
- `TerrenoApp` turns HTTP rate limiting on by default. Omitting `rateLimit` now mounts the limiter with the memory store (auth 20 / 15 min, api 600 / 15 min). Pass `rateLimit: false` to turn it off. On Cloud Run pass `rateLimit: {trustProxy: 1}` so unauthenticated traffic keys by client IP. See the 58.0.0 upgrade note.
- `@terreno/admin-frontend` no longer takes an RTK `api`. The `api` prop is removed from every admin component (`AdminProvider`, `AdminShellLayout`, `AdminHome`, `AdminModelList`, `AdminModelTable`, `AdminModelForm`, `AdminScreenRouter`, `ConfigurationScreen`, `DocumentStorageBrowser`, `ConsentHistory`, comms, jobs, org, consent, and announcement screens, and widget props), and admin hooks drop their `api` argument (`useAdminConfig(apiBase)`, `useAdminScripts(apiBase)`, `useAdminRoles(apiBase)`, `useConfigurationApi({basePath})`, `useDocumentStorageApi(basePath)`, `useConsentHistory(baseUrl)`, `useOrganizationsApi(basePath)`, `useCommsDashboardApi()`, `useJobsDashboardApi()`, and the `useAiObservability*Api()` hooks).
- `useAdminApi(api, routePath, modelName)` is removed. Use `useAdminModelApi(routePath, modelName)`, which keeps the same hook names and calls the same `/admin/{routePath}` URLs through the admin fetch client. `AdminApi`, `EndpointBuilder`, and admin `injectEndpoints` are gone; `@reduxjs/toolkit` and `react-redux` are no longer peers of admin-frontend.
- `AdminProvider` is now the required auth binding for every admin request, including ObjectId and API-only model CRUD. Cookie SPAs pass `credentials="same-origin"`; embedded apps pass `apiOrigin` and `getAuthHeaders`. Product screens that reuse admin components wrap them in `AdminProvider`. See the 58.0.0 upgrade guide.
- Removed the legacy RTK realtime path. Use `sync` on `modelRouter` with `@terreno/syncdb` for live collection updates. `RealtimeApp`, `SyncApp`, socket auth, `sync:delta`, and admin `admin:model.changed` events are unchanged. See the 58.0.0 upgrade note.
- `@terreno/api`: `modelRouter` no longer accepts `realtime` (now a TypeScript error), and the change stream no longer emits the `sync` websocket event. Removed `RealtimeConfig`, `RealtimeEvent`, `DocumentSubscription`, `QuerySubscription`, `registerRealtime`, `getRealtimeRegistry`, `findRegistryEntryByCollection`, `findRegistryEntryByRoutePath`, `updateRealtimeRegistryOptions`, `clearRealtimeRegistry`, `RealtimeRegistryEntry`, the query-subscription store (`addQuerySubscription`, `removeQuerySubscription`, `removeAllSocketQueries`, `getQuerySubscriptionsForCollection`, `computeQueryId`, `clearQueryStore`), and `MAX_MODEL_SUBSCRIPTIONS` / `MAX_DOCUMENT_SUBSCRIPTIONS` / `MAX_QUERY_SUBSCRIPTIONS`. Sockets no longer handle `subscribe:model`, `subscribe:document`, or `subscribe:query`.
- `@terreno/rtk`: removed `realtimeList`, `realtimeDocument`, `setRealtimeSocket`, `getRealtimeSocket`, `useSyncConnection`, and the `RealtimeEvent` type. The rest of `@terreno/rtk` (including `useSocketConnection` and `useRealtimeDebug`) is removed in the same release; see `remove-rtk.md`.
- Removed `@terreno/rtk` and every Redux dependency (`@reduxjs/toolkit`, `react-redux`, `redux-persist`, `@rtk-query/codegen-openapi`). `@terreno/rtk` is not published for 58. `@terreno/syncdb` is the only frontend data, request, and session layer. Follow `docs/how-to/migrate-rtk-to-syncdb.md`, which maps every removed export to its replacement, and the 58.0.0 upgrade note.
- Apps upgrading from `@terreno/rtk` must install `expo-constants` and `expo-network` themselves (rtk depended on them; `@terreno/syncdb` lists them as optional peers), plus the optional peers for the features they use: `better-auth`, `@better-auth/expo`, `@better-auth/passkey`, `@openfeature/web-sdk`, `@openfeature/react-sdk`, `@modelcontextprotocol/client`. See the upgrade note.
- `@terreno/syncdb` adds `@terreno/syncdb/api` (`createApiClient`, `ApiError`), request hooks in `@terreno/syncdb/react` (`ApiClientProvider`, `useApiQuery`, `useLazyApiQuery`, `useApiMutation`, `useSocketEvent`), `@terreno/syncdb/config` (`baseUrl`, `baseWebsocketsUrl`, `appHeaders`), `@terreno/syncdb/auth` (`createBetterAuthClient`, `SessionProvider`, `useSession`, `jwtAuthAdapter`, `useJwtAuth`, token-expiry helpers), `@terreno/syncdb/flags` (`useFeatureFlags`, `useTerrenoFeatureFlags` on the sync socket), `@terreno/syncdb/app` (`useUpgradeCheck`, `hasPermission`, `canOpenAdminPage`, `installDevConsoleLogger`, `useMCPTools`), and `@terreno/syncdb/buildNumber`.
- `terreno-syncdb-codegen --api-out` generates typed hooks for every non-synced OpenAPI operation (same names as the RTK codegen), replacing `@rtk-query/codegen-openapi`. `bun run sdk` writes `store/apiSdk.ts`.
- `@terreno/ui` `ConsentNavigator`, `AnnouncementNavigator`, `useConsentForms`, `useSubmitConsent`, `useAnnouncements`, and `useAcknowledgeAnnouncement` take a request `client` instead of an RTK `api`.
- `GptHistory` (`gpt/histories`) is a synced collection and keeps its ObjectId `_id` (no migration). `McpServiceToken` (`mcp/service-tokens`, read-only) is a synced collection with String ids; run `mcpServiceTokenStringIdsMigration` (`@terreno/api`) before deploying 58 frontends.
- `create-terreno-app`, the `terreno_bootstrap` prompt, and the `terreno_generate_screen` tool scaffold apps without Redux or `@terreno/rtk`. The terreno-mcp-local `get_rtk_state` tool, the MCP resource `terreno://docs/rtk`, and `terreno state --slice rtk` are removed; use `get_syncdb_state` and `terreno state`.

### Added

- `DataTable` columns size themselves when `width` is omitted. Each auto column starts at the wider of its header and its content (sampled from at most 50 rows, measured with a canvas on web and estimated on native), clamped to 80–360px, and auto columns grow to fill the table's container. Columns that set `width` keep it. `DataTableColumn.width` is now optional.
- `@terreno/syncdb` `createSyncDb({idFormats})` mints 24-hex ObjectIds for a collection set to `"objectId"`, so a model that keeps Mongoose's default ObjectId `_id` can sync without migrating its ids. `mutate()` throws on an explicit non-hex id for such a collection. `generateObjectId` and the `SyncIdFormat` type are exported.
- Sync `validation` nacks carry an optional `reason`: `invalid_id` when an ObjectId-keyed collection gets a non-hex id (rejected before the mutation is claimed), and `id_collision` when a create names an `_id` another document holds. A collision never touches the existing document and its message never names the holder. The ledger records the reason (`SyncMutation.nackReason`) so a redelivery replays it.
- `GET /sync/entities` leaves out non-hex ids for an ObjectId-keyed model instead of answering 400, so a rejected create queued for repair cannot fail the rest of the repair batch.

### Changed

- The repository's agent rules now generate with rulesync 17 (up from 9). The root rule `.rulesync/rules/00-root.md` now generates `AGENTS.md`, which Devin and other AGENTS.md readers load, in place of `.devin/rules/00-root.md`. Never edit `AGENTS.md` by hand: edit the root rule and run `bun run rules`. The examples that existed only in the old hand-edited `AGENTS.md` (syncdb and RTK SDK usage) moved into the root rule, so `CLAUDE.md`, the Cursor root rule, and Copilot instructions get them too. Links in the root rule now resolve from the repository root. Generated Copilot hooks use the portable `command` field. Generated Copilot subagents no longer list `agent/runSubagent` as their only tool, so they get every default tool. Generated skills carry their `license`, `disable-model-invocation`, and Devin `triggers` frontmatter.
- `@terreno/syncdb/auth` `SessionProvider`: `logout()` no longer clears the session before the server answers. The session stays in the state until `authClient.signOut()` finishes (`signOutTimeoutMs`, default 10 seconds), and then it is cleared. Meanwhile the new `isSigningOut` state (`useSession().isSigningOut`) is true; `isLoading` is left alone, so a navigator gated on it keeps its screen. Before, a login screen that opened at once could find the still-live session and sign the user straight back in. A sign-out that fails or times out checks the session first. A session that is still live, or a cookie or native session the server cannot be asked about, stays signed in, and `error` is set to `SIGN_OUT_FAILED_MESSAGE` ("Couldn't sign out. Check your connection and try again."). A web bearer client, which drops its token before the request leaves, ends signed out. The global `auth/logout` action (a refused session) now ends signed out even when the sign-out request fails. With `apisToReset` (57.17.0), `logout()` purges the cache when the session clears, not when it is dispatched: a purge at dispatch refetched every mounted screen mid-sign-out, and a refetch that could not reach the server answered 401 and signed the user out even though the sign-out failed. A failed sign-out keeps both the session and the cache. The global `auth/logout` action still purges at once (only the first of several in flight) and again when the session clears. A sign-in for another user that lands while a sign-out is in flight is kept; a sign-out that started signed out asks `getSession` first, so a restore of the session it revoked is cleared. Show `selectBetterAuthIsSigningOut` on the sign-out control and `selectBetterAuthError` after a failed sign-out.

### Removed

- `@terreno/ui` no longer exports the `Filter` and `FilterProps` aliases deprecated in 57.7.0. Import `DropdownPanel` and `DropdownPanelProps` instead. `FilterSelectMenu`, `FilterBoolean`, `FilterAccordion`, and `FilterChangesBadge` keep their names.

### Fixed

- `@terreno/syncdb`: logging out while `syncDb.start()` is still running no longer loses local writes or logs errors. `start()` now resolves the web encryption key from `GET /sync/key` before it loads the store, so the flush in `stop()` never needs the network after the session has ended. A `stop()` or `signOut()` call now cancels a `start()` that is running or queued ahead of it, so the transport never connects without a session. A failed key fetch is now retried on the next save instead of failing every save for the rest of the session.

## [58.0.0-beta.2] - 2026-11-03

Upgrade note: [`mcp-server/src/docs/upgrades/58.0.0-beta.2.md`](mcp-server/src/docs/upgrades/58.0.0-beta.2.md).

### Breaking

- Terreno 58 targets Expo SDK 58 (`~58.0.14`), React Native `0.88.0`, and React `19.3.0`. `@terreno/ui` peers `react-native` `0.88.0`. Native catalog moves with the SDK: `react-native-gesture-handler` `~3.3.0`, `react-native-reanimated` `4.7.1` + `react-native-worklets` `0.13.0`, `react-native-screens` `~4.30.0`, `react-native-webview` `14.0.1`, `@sentry/react-native` `~8.28.0`, `@shopify/flash-list` `2.3.2`, `@shopify/react-native-skia` `2.14.0`. Rebuild dev clients and store binaries.
- Expo Router 58: set `export const unstable_settings = {initialRouteName}` on the layout instead of passing `initialRouteName` to `<Slot>` / navigators. `SidebarNavigation` ignores the prop.
- Expo Router 58 static rendering: a custom `app/+html.tsx` must render `headNodes` and `bodyNodes` from `useServerDocumentContext()` (`expo-router/html`), or exported pages ship without their JavaScript. `example-frontend` is updated.
- React Native 0.88 generated types: type refs as `ViewInstance`, `TextInstance`, `ScrollViewInstance`, and `TextInputInstance` (`Box.scrollRef`, `TextField.inputRef`, `Text` `ref`).
- `create-terreno-app` scaffolds Expo `~58.0.14`, React Native `0.88.0`, and React `19.3.0`.
- The Terreno 58 native module baseline lands in `example-frontend` and `demo`: `@stripe/stripe-react-native` 0.81.0, `react-native-purchases` and `react-native-purchases-ui` 10.12.2, `expo-device`, `expo-crypto`, `expo-local-authentication`, `expo-system-ui`, and `expo-build-properties` (Android Kotlin 2.2.21 and `compileSdkVersion` 37 pins). Rebuild every dev client and store binary. `react-native-otp-verify` is left out because it does not support the New Architecture. The demo has a hidden **Native Modules** page that shows each module's version and whether the running binary links it. See the 58.0.0 upgrade note.
- `TerrenoApp` turns HTTP rate limiting on by default. Omitting `rateLimit` now mounts the limiter with the memory store (auth 20 / 15 min, api 600 / 15 min). Pass `rateLimit: false` to turn it off. On Cloud Run pass `rateLimit: {trustProxy: 1}` so unauthenticated traffic keys by client IP. See the 58.0.0 upgrade note.
- `@terreno/admin-frontend` no longer takes an RTK `api`. The `api` prop is removed from every admin component (`AdminProvider`, `AdminShellLayout`, `AdminHome`, `AdminModelList`, `AdminModelTable`, `AdminModelForm`, `AdminScreenRouter`, `ConfigurationScreen`, `DocumentStorageBrowser`, `ConsentHistory`, comms, jobs, org, consent, and announcement screens, and widget props), and admin hooks drop their `api` argument (`useAdminConfig(apiBase)`, `useAdminScripts(apiBase)`, `useAdminRoles(apiBase)`, `useConfigurationApi({basePath})`, `useDocumentStorageApi(basePath)`, `useConsentHistory(baseUrl)`, `useOrganizationsApi(basePath)`, `useCommsDashboardApi()`, `useJobsDashboardApi()`, and the `useAiObservability*Api()` hooks).
- `useAdminApi(api, routePath, modelName)` is removed. Use `useAdminModelApi(routePath, modelName)`, which keeps the same hook names and calls the same `/admin/{routePath}` URLs through the admin fetch client. `AdminApi`, `EndpointBuilder`, and admin `injectEndpoints` are gone; `@reduxjs/toolkit` and `react-redux` are no longer peers of admin-frontend.
- `AdminProvider` is now the required auth binding for every admin request, including ObjectId and API-only model CRUD. Cookie SPAs pass `credentials="same-origin"`; embedded apps pass `apiOrigin` and `getAuthHeaders`. Product screens that reuse admin components wrap them in `AdminProvider`. See the 58.0.0 upgrade guide.
- Removed the legacy RTK realtime path. Use `sync` on `modelRouter` with `@terreno/syncdb` for live collection updates. `RealtimeApp`, `SyncApp`, socket auth, `sync:delta`, and admin `admin:model.changed` events are unchanged. See the 58.0.0 upgrade note.
- `@terreno/api`: `modelRouter` no longer accepts `realtime` (now a TypeScript error), and the change stream no longer emits the `sync` websocket event. Removed `RealtimeConfig`, `RealtimeEvent`, `DocumentSubscription`, `QuerySubscription`, `registerRealtime`, `getRealtimeRegistry`, `findRegistryEntryByCollection`, `findRegistryEntryByRoutePath`, `updateRealtimeRegistryOptions`, `clearRealtimeRegistry`, `RealtimeRegistryEntry`, the query-subscription store (`addQuerySubscription`, `removeQuerySubscription`, `removeAllSocketQueries`, `getQuerySubscriptionsForCollection`, `computeQueryId`, `clearQueryStore`), and `MAX_MODEL_SUBSCRIPTIONS` / `MAX_DOCUMENT_SUBSCRIPTIONS` / `MAX_QUERY_SUBSCRIPTIONS`. Sockets no longer handle `subscribe:model`, `subscribe:document`, or `subscribe:query`.
- `@terreno/rtk`: removed `realtimeList`, `realtimeDocument`, `setRealtimeSocket`, `getRealtimeSocket`, `useSyncConnection`, and the `RealtimeEvent` type. The rest of `@terreno/rtk` (including `useSocketConnection` and `useRealtimeDebug`) is removed in the same release; see `remove-rtk.md`.
- Removed `@terreno/rtk` and every Redux dependency (`@reduxjs/toolkit`, `react-redux`, `redux-persist`, `@rtk-query/codegen-openapi`). `@terreno/rtk` is not published for 58. `@terreno/syncdb` is the only frontend data, request, and session layer. Follow `docs/how-to/migrate-rtk-to-syncdb.md`, which maps every removed export to its replacement, and the 58.0.0 upgrade note.
- `@terreno/syncdb` adds `@terreno/syncdb/api` (`createApiClient`, `ApiError`), request hooks in `@terreno/syncdb/react` (`ApiClientProvider`, `useApiQuery`, `useLazyApiQuery`, `useApiMutation`, `useSocketEvent`), `@terreno/syncdb/config` (`baseUrl`, `baseWebsocketsUrl`, `appHeaders`), `@terreno/syncdb/auth` (`createBetterAuthClient`, `SessionProvider`, `useSession`, `jwtAuthAdapter`, `useJwtAuth`, token-expiry helpers), `@terreno/syncdb/flags` (`useFeatureFlags`, `useTerrenoFeatureFlags` on the sync socket), `@terreno/syncdb/app` (`useUpgradeCheck`, `hasPermission`, `canOpenAdminPage`, `installDevConsoleLogger`, `useMCPTools`), and `@terreno/syncdb/buildNumber`.
- `terreno-syncdb-codegen --api-out` generates typed hooks for every non-synced OpenAPI operation (same names as the RTK codegen), replacing `@rtk-query/codegen-openapi`. `bun run sdk` writes `store/apiSdk.ts`.
- `@terreno/ui` `ConsentNavigator`, `AnnouncementNavigator`, `useConsentForms`, `useSubmitConsent`, `useAnnouncements`, and `useAcknowledgeAnnouncement` take a request `client` instead of an RTK `api`.
- `GptHistory` (`gpt/histories`) is a synced collection and keeps its ObjectId `_id` (no migration). `McpServiceToken` (`mcp/service-tokens`, read-only) is a synced collection with String ids; run `mcpServiceTokenStringIdsMigration` (`@terreno/api`) before deploying 58 frontends.
- `create-terreno-app`, the `terreno_bootstrap` prompt, and the `terreno_generate_screen` tool scaffold apps without Redux or `@terreno/rtk`. The terreno-mcp-local `get_rtk_state` tool, the MCP resource `terreno://docs/rtk`, and `terreno state --slice rtk` are removed; use `get_syncdb_state` and `terreno state`.

### Added

- `DataTable` columns size themselves when `width` is omitted. Each auto column starts at the wider of its header and its content (sampled from at most 50 rows, measured with a canvas on web and estimated on native), clamped to 80–360px, and auto columns grow to fill the table's container. Columns that set `width` keep it. `DataTableColumn.width` is now optional.
- `@terreno/syncdb` `createSyncDb({idFormats})` mints 24-hex ObjectIds for a collection set to `"objectId"`, so a model that keeps Mongoose's default ObjectId `_id` can sync without migrating its ids. `mutate()` throws on an explicit non-hex id for such a collection. `generateObjectId` and the `SyncIdFormat` type are exported.
- Sync `validation` nacks carry an optional `reason`: `invalid_id` when an ObjectId-keyed collection gets a non-hex id (rejected before the mutation is claimed), and `id_collision` when a create names an `_id` another document holds. A collision never touches the existing document and its message never names the holder. The ledger records the reason (`SyncMutation.nackReason`) so a redelivery replays it.
- `GET /sync/entities` leaves out non-hex ids for an ObjectId-keyed model instead of answering 400, so a rejected create queued for repair cannot fail the rest of the repair batch.

### Changed

- The repository's agent rules now generate with rulesync 17 (up from 9). The root rule `.rulesync/rules/00-root.md` now generates `AGENTS.md`, which Devin and other AGENTS.md readers load, in place of `.devin/rules/00-root.md`. Never edit `AGENTS.md` by hand: edit the root rule and run `bun run rules`. The examples that existed only in the old hand-edited `AGENTS.md` (syncdb and RTK SDK usage) moved into the root rule, so `CLAUDE.md`, the Cursor root rule, and Copilot instructions get them too. Links in the root rule now resolve from the repository root. Generated Copilot hooks use the portable `command` field. Generated Copilot subagents no longer list `agent/runSubagent` as their only tool, so they get every default tool. Generated skills carry their `license`, `disable-model-invocation`, and Devin `triggers` frontmatter.
- `@terreno/syncdb/auth` `SessionProvider`: `logout()` no longer clears the session before the server answers. The session stays in the state until `authClient.signOut()` finishes (`signOutTimeoutMs`, default 10 seconds), and then it is cleared. Meanwhile the new `isSigningOut` state (`useSession().isSigningOut`) is true; `isLoading` is left alone, so a navigator gated on it keeps its screen. Before, a login screen that opened at once could find the still-live session and sign the user straight back in. A sign-out that fails or times out checks the session first. A session that is still live, or a cookie or native session the server cannot be asked about, stays signed in, and `error` is set to `SIGN_OUT_FAILED_MESSAGE` ("Couldn't sign out. Check your connection and try again."). A web bearer client, which drops its token before the request leaves, ends signed out. The global `auth/logout` action (a refused session) now ends signed out even when the sign-out request fails. With `apisToReset` (57.17.0), `logout()` purges the cache when the session clears, not when it is dispatched: a purge at dispatch refetched every mounted screen mid-sign-out, and a refetch that could not reach the server answered 401 and signed the user out even though the sign-out failed. A failed sign-out keeps both the session and the cache. The global `auth/logout` action still purges at once (only the first of several in flight) and again when the session clears. A sign-in for another user that lands while a sign-out is in flight is kept; a sign-out that started signed out asks `getSession` first, so a restore of the session it revoked is cleared. Show `selectBetterAuthIsSigningOut` on the sign-out control and `selectBetterAuthError` after a failed sign-out.

### Removed

- `@terreno/ui` no longer exports the `Filter` and `FilterProps` aliases deprecated in 57.7.0. Import `DropdownPanel` and `DropdownPanelProps` instead. `FilterSelectMenu`, `FilterBoolean`, `FilterAccordion`, and `FilterChangesBadge` keep their names.

### Fixed

- `@terreno/syncdb`: logging out while `syncDb.start()` is still running no longer loses local writes or logs errors. `start()` now resolves the web encryption key from `GET /sync/key` before it loads the store, so the flush in `stop()` never needs the network after the session has ended. A `stop()` or `signOut()` call now cancels a `start()` that is running or queued ahead of it, so the transport never connects without a session. A failed key fetch is now retried on the next save instead of failing every save for the rest of the session.

## [58.0.0-beta.1] - 2026-11-02

Upgrade note: [`mcp-server/src/docs/upgrades/58.0.0-beta.1.md`](mcp-server/src/docs/upgrades/58.0.0-beta.1.md).

### Breaking

- Terreno 58 targets Expo SDK 58 (`~58.0.14`), React Native `0.88.0`, and React `19.3.0`. `@terreno/ui` peers `react-native` `0.88.0`. Native catalog moves with the SDK: `react-native-gesture-handler` `~3.3.0`, `react-native-reanimated` `4.7.1` + `react-native-worklets` `0.13.0`, `react-native-screens` `~4.30.0`, `react-native-webview` `14.0.1`, `@sentry/react-native` `~8.28.0`, `@shopify/flash-list` `2.3.2`, `@shopify/react-native-skia` `2.14.0`. Rebuild dev clients and store binaries.
- Expo Router 58: set `export const unstable_settings = {initialRouteName}` on the layout instead of passing `initialRouteName` to `<Slot>` / navigators. `SidebarNavigation` ignores the prop.
- Expo Router 58 static rendering: a custom `app/+html.tsx` must render `headNodes` and `bodyNodes` from `useServerDocumentContext()` (`expo-router/html`), or exported pages ship without their JavaScript. `example-frontend` is updated.
- React Native 0.88 generated types: type refs as `ViewInstance`, `TextInstance`, `ScrollViewInstance`, and `TextInputInstance` (`Box.scrollRef`, `TextField.inputRef`, `Text` `ref`).
- `create-terreno-app` scaffolds Expo `~58.0.14`, React Native `0.88.0`, and React `19.3.0`.
- The Terreno 58 native module baseline lands in `example-frontend` and `demo`: `@stripe/stripe-react-native` 0.81.0, `react-native-purchases` and `react-native-purchases-ui` 10.12.2, `expo-device`, `expo-crypto`, `expo-local-authentication`, `expo-system-ui`, and `expo-build-properties` (Android Kotlin 2.2.21 and `compileSdkVersion` 37 pins). Rebuild every dev client and store binary. `react-native-otp-verify` is left out because it does not support the New Architecture. The demo has a hidden **Native Modules** page that shows each module's version and whether the running binary links it. See the 58.0.0 upgrade note.
- `TerrenoApp` turns HTTP rate limiting on by default. Omitting `rateLimit` now mounts the limiter with the memory store (auth 20 / 15 min, api 600 / 15 min). Pass `rateLimit: false` to turn it off. On Cloud Run pass `rateLimit: {trustProxy: 1}` so unauthenticated traffic keys by client IP. See the 58.0.0 upgrade note.
- `@terreno/admin-frontend` no longer takes an RTK `api`. The `api` prop is removed from every admin component (`AdminProvider`, `AdminShellLayout`, `AdminHome`, `AdminModelList`, `AdminModelTable`, `AdminModelForm`, `AdminScreenRouter`, `ConfigurationScreen`, `DocumentStorageBrowser`, `ConsentHistory`, comms, jobs, org, consent, and announcement screens, and widget props), and admin hooks drop their `api` argument (`useAdminConfig(apiBase)`, `useAdminScripts(apiBase)`, `useAdminRoles(apiBase)`, `useConfigurationApi({basePath})`, `useDocumentStorageApi(basePath)`, `useConsentHistory(baseUrl)`, `useOrganizationsApi(basePath)`, `useCommsDashboardApi()`, `useJobsDashboardApi()`, and the `useAiObservability*Api()` hooks).
- `useAdminApi(api, routePath, modelName)` is removed. Use `useAdminModelApi(routePath, modelName)`, which keeps the same hook names and calls the same `/admin/{routePath}` URLs through the admin fetch client. `AdminApi`, `EndpointBuilder`, and admin `injectEndpoints` are gone; `@reduxjs/toolkit` and `react-redux` are no longer peers of admin-frontend.
- `AdminProvider` is now the required auth binding for every admin request, including ObjectId and API-only model CRUD. Cookie SPAs pass `credentials="same-origin"`; embedded apps pass `apiOrigin` and `getAuthHeaders`. Product screens that reuse admin components wrap them in `AdminProvider`. See the 58.0.0 upgrade guide.
- Removed the legacy RTK realtime path. Use `sync` on `modelRouter` with `@terreno/syncdb` for live collection updates. `RealtimeApp`, `SyncApp`, socket auth, `sync:delta`, and admin `admin:model.changed` events are unchanged. See the 58.0.0 upgrade note.
- `@terreno/api`: `modelRouter` no longer accepts `realtime` (now a TypeScript error), and the change stream no longer emits the `sync` websocket event. Removed `RealtimeConfig`, `RealtimeEvent`, `DocumentSubscription`, `QuerySubscription`, `registerRealtime`, `getRealtimeRegistry`, `findRegistryEntryByCollection`, `findRegistryEntryByRoutePath`, `updateRealtimeRegistryOptions`, `clearRealtimeRegistry`, `RealtimeRegistryEntry`, the query-subscription store (`addQuerySubscription`, `removeQuerySubscription`, `removeAllSocketQueries`, `getQuerySubscriptionsForCollection`, `computeQueryId`, `clearQueryStore`), and `MAX_MODEL_SUBSCRIPTIONS` / `MAX_DOCUMENT_SUBSCRIPTIONS` / `MAX_QUERY_SUBSCRIPTIONS`. Sockets no longer handle `subscribe:model`, `subscribe:document`, or `subscribe:query`.
- `@terreno/rtk`: removed `realtimeList`, `realtimeDocument`, `setRealtimeSocket`, `getRealtimeSocket`, `useSyncConnection`, and the `RealtimeEvent` type. The rest of `@terreno/rtk` (including `useSocketConnection` and `useRealtimeDebug`) is removed in the same release; see `remove-rtk.md`.
- Removed `@terreno/rtk` and every Redux dependency (`@reduxjs/toolkit`, `react-redux`, `redux-persist`, `@rtk-query/codegen-openapi`). `@terreno/rtk` is not published for 58. `@terreno/syncdb` is the only frontend data, request, and session layer. Follow `docs/how-to/migrate-rtk-to-syncdb.md`, which maps every removed export to its replacement, and the 58.0.0 upgrade note.
- `@terreno/syncdb` adds `@terreno/syncdb/api` (`createApiClient`, `ApiError`), request hooks in `@terreno/syncdb/react` (`ApiClientProvider`, `useApiQuery`, `useLazyApiQuery`, `useApiMutation`, `useSocketEvent`), `@terreno/syncdb/config` (`baseUrl`, `baseWebsocketsUrl`, `appHeaders`), `@terreno/syncdb/auth` (`createBetterAuthClient`, `SessionProvider`, `useSession`, `jwtAuthAdapter`, `useJwtAuth`, token-expiry helpers), `@terreno/syncdb/flags` (`useFeatureFlags`, `useTerrenoFeatureFlags` on the sync socket), `@terreno/syncdb/app` (`useUpgradeCheck`, `hasPermission`, `canOpenAdminPage`, `installDevConsoleLogger`, `useMCPTools`), and `@terreno/syncdb/buildNumber`.
- `terreno-syncdb-codegen --api-out` generates typed hooks for every non-synced OpenAPI operation (same names as the RTK codegen), replacing `@rtk-query/codegen-openapi`. `bun run sdk` writes `store/apiSdk.ts`.
- `@terreno/ui` `ConsentNavigator`, `AnnouncementNavigator`, `useConsentForms`, `useSubmitConsent`, `useAnnouncements`, and `useAcknowledgeAnnouncement` take a request `client` instead of an RTK `api`.
- `GptHistory` (`gpt/histories`) and `McpServiceToken` (`mcp/service-tokens`, read-only) are synced collections with String ids. Run the `gptHistoryStringIdsMigration` (`@terreno/ai`) and `mcpServiceTokenStringIdsMigration` (`@terreno/api`) before deploying 58 frontends.
- `create-terreno-app`, the `terreno_bootstrap` prompt, and the `terreno_generate_screen` tool scaffold apps without Redux or `@terreno/rtk`. The terreno-mcp-local `get_rtk_state` tool, the MCP resource `terreno://docs/rtk`, and `terreno state --slice rtk` are removed; use `get_syncdb_state` and `terreno state`.

### Added

- `DataTable` columns size themselves when `width` is omitted. Each auto column starts at the wider of its header and its content (sampled from at most 50 rows, measured with a canvas on web and estimated on native), clamped to 80–360px, and auto columns grow to fill the table's container. Columns that set `width` keep it. `DataTableColumn.width` is now optional.

### Changed

- The repository's agent rules now generate with rulesync 17 (up from 9). The root rule `.rulesync/rules/00-root.md` now generates `AGENTS.md`, which Devin and other AGENTS.md readers load, in place of `.devin/rules/00-root.md`. Never edit `AGENTS.md` by hand: edit the root rule and run `bun run rules`. The examples that existed only in the old hand-edited `AGENTS.md` (syncdb and RTK SDK usage) moved into the root rule, so `CLAUDE.md`, the Cursor root rule, and Copilot instructions get them too. Links in the root rule now resolve from the repository root. Generated Copilot hooks use the portable `command` field. Generated Copilot subagents no longer list `agent/runSubagent` as their only tool, so they get every default tool. Generated skills carry their `license`, `disable-model-invocation`, and Devin `triggers` frontmatter.
- `@terreno/syncdb/auth` `SessionProvider`: `logout()` no longer clears the session before the server answers. The session stays in the state until `authClient.signOut()` finishes (`signOutTimeoutMs`, default 10 seconds), and then it is cleared. Meanwhile the new `isSigningOut` state (`useSession().isSigningOut`) is true; `isLoading` is left alone, so a navigator gated on it keeps its screen. Before, a login screen that opened at once could find the still-live session and sign the user straight back in. A sign-out that fails or times out checks the session first. A session that is still live, or a cookie or native session the server cannot be asked about, stays signed in, and `error` is set to `SIGN_OUT_FAILED_MESSAGE` ("Couldn't sign out. Check your connection and try again."). A web bearer client, which drops its token before the request leaves, ends signed out. The global `auth/logout` action (a refused session) now ends signed out even when the sign-out request fails. With `apisToReset` (57.17.0), `logout()` purges the cache when the session clears, not when it is dispatched: a purge at dispatch refetched every mounted screen mid-sign-out, and a refetch that could not reach the server answered 401 and signed the user out even though the sign-out failed. A failed sign-out keeps both the session and the cache. The global `auth/logout` action still purges at once (only the first of several in flight) and again when the session clears. A sign-in for another user that lands while a sign-out is in flight is kept; a sign-out that started signed out asks `getSession` first, so a restore of the session it revoked is cleared. Show `selectBetterAuthIsSigningOut` on the sign-out control and `selectBetterAuthError` after a failed sign-out.

### Removed

- `@terreno/ui` no longer exports the `Filter` and `FilterProps` aliases deprecated in 57.7.0. Import `DropdownPanel` and `DropdownPanelProps` instead. `FilterSelectMenu`, `FilterBoolean`, `FilterAccordion`, and `FilterChangesBadge` keep their names.

### Fixed

- `@terreno/syncdb`: logging out while `syncDb.start()` is still running no longer loses local writes or logs errors. `start()` now resolves the web encryption key from `GET /sync/key` before it loads the store, so the flush in `stop()` never needs the network after the session has ended. A `stop()` or `signOut()` call now cancels a `start()` that is running or queued ahead of it, so the transport never connects without a session. A failed key fetch is now retried on the next save instead of failing every save for the rest of the session.

## [57.22.0] - 2026-11-03

Upgrade note: [`mcp-server/src/docs/upgrades/57.22.0.md`](mcp-server/src/docs/upgrades/57.22.0.md).

### Breaking

- `@terreno/ai` no longer integrates with Langfuse. The built-in observability prompt registry, traces, and review queue (`ObservabilityApp` with `createLocalObservabilityPlugin()`) replace it. Removed exports: `LangfuseApp`, `LangfuseCache`, `getCached`, `setCached`, `invalidateCache`, `initLangfuseClient`, `getLangfuseClient`, `isLangfuseInitialized`, `shutdownLangfuseClient`, `compilePrompt`, `createPrompt`, `getPrompt`, `invalidatePromptCache`, `initTracing`, `shutdownTracing`, `createTelemetryConfig`, `preparePromptForAI`, and the types `ChatMessage`, `GetPromptOptions`, `LangfuseAppOptions`, `LangfuseCachedPrompt`, `PaginatedResult`, `PreparePromptResult`, `PromptListItem`, `ScoreSubmission`, `ScoringFunction`, `TelemetrySettings`, `TraceListItem`. The `@terreno/ai/langfuseApp` and `@terreno/ai/langfuseClient` subpath exports are gone, along with the `@langfuse/client`, `@langfuse/otel`, and `@opentelemetry/*` dependencies of `@terreno/ai`.
- `addGptRoutes` drops `langfuseSystemPromptName`; use `systemPromptName` (a registry prompt) instead. Chat turns no longer set `experimental_telemetry`.
- `ControlPrimary` is now only `"local"`.
- The example backend no longer reads `LANGFUSE_SECRET_KEY`, `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_BASE_URL`, `LANGFUSE_ORGANIZATION`, `LANGFUSE_PROJECT`, or `LANGFUSE_PROJECT_ID`. Deploys (`.github/workflows/cd.yml`, `scripts/ci/gcp-deploy.sh`) no longer mount the Langfuse secrets, and `infra/flourish/main.tf` drops the `backend_secret_langfuse_secret_key` and `backend_secret_langfuse_public_key` modules, so the next `terraform apply` deletes those two Secret Manager secrets. Deploy a revision without the mounts before applying.

### Added

- `addGptRoutes` accepts `systemPromptName` and `systemPromptLabel`. A chat turn prepends that observability registry prompt to the system prompt and records its version on the trace.
- The example chat reads `chat-assistant` and the `generate_joke` tool reads `joke-generator` from the observability prompt registry.
- `bun run backend:seed` fills every AI Observability screen: labelled prompt versions for `example-summarize`, `joke-generator`, and `chat-assistant`, golden datasets, finished experiments, traces with scores, and review items in every status. Run it on an existing database with the `seedAiObservabilityDemo` admin script.
- Review batches: pick a human question set and press **Grab 10 recent traces** to give reviewers a fixed set of inputs and outputs (`POST /ai/observability/review/batches`).
- The review item screen shows one input, one output, and every question as Yes / No rows. On web, `Y` / `N` answer the highlighted question, `Enter` submits and moves to the next batch item, and `S` skips. Evaluator dimensions accept a reviewer `question`.
- Run any LLM judge over a batch and see overall and per-question agreement with the human answers, plus a list of disagreements (`POST /ai/observability/review/batches/:id/judgeRuns`).
- The AI observability seed adds the `summary-review-questions` question set, two judges for it, and a 10-item batch with 8 answers where one judge agrees 97% and the other 78%.
- Observability registry prompts can reference other prompts with `{{> base-rules}}`, `{{> base-rules label=staging}}`, or `{{> base-rules version=3}}` (default label `production`). Shared instructions live in one prompt; `PromptRegistry.get`, the playground, experiments, and judges use the resolved text.
- Every reference must resolve when it is saved. Creating a prompt, saving a version, and moving a label return 400 `Invalid prompt reference` for a malformed tag, an unknown prompt or version, or a label the referenced prompt does not have yet, 400 `Prompt reference cycle` when the change would make prompts include each other, and 400 `Prompt references nested too deeply` when it would nest the prompt, or any prompt that includes it, more than 5 levels.
- Traces stay named after the called prompt. `ObsTrace.prompts` lists it first, then each shared prompt version it pulled in, marked with `includedBy`. `PromptVersionRef.includes` and harness prompt refs carry the same list.

### Fixed

- Review queue: `Y` and `N` answer the highlighted question when a Yes/No segment is focused. **What the AI was given** and **What the AI wrote** are headings above the field cards.
- Review batches: **Save batch** sits on the New batch card. Search and **More filters** share a baseline.
- Prompt hub: description, folder, and tags sit on the Versions screen with the editor. System and template fields explain what to write.
- Evaluator detail loads the judge prompt `outputSchema` (so helpfulness no longer reports a missing dimension) and experiment rows open that experiment.

## [57.21.0] - 2026-11-01

Upgrade note: [`mcp-server/src/docs/upgrades/57.21.0.md`](mcp-server/src/docs/upgrades/57.21.0.md).

### Breaking

- The `terreno-scan` plugin is now `terreno-loop`, and its skills are renamed from `terreno-scan-*` to `terreno-loop-*`. The resident loop `terreno-scan-loop` is now `terreno-loop-run`: `/terreno-loop:run` in Claude Code, `/terreno-loop-run` in Cursor, `$terreno-loop-run` in Codex. Claude Code moves existing installs over through the marketplace `renames` entry. In Cursor and Codex, uninstall `terreno-scan` and install `terreno-loop`. Campaign state stays at `.terreno/scan/<goal>.json`, so campaigns already in progress resume.

### Added

- `@terreno/admin-spa` serves an MCP OAuth consent screen at `/console/oauth/consent`, so a backend with no product frontend can set `mcpOAuth.consentUrl` to `${issuer}/console/oauth/consent`. Any signed-in user can approve or deny a request with their Better Auth session; signed-out users sign in and return through the login screen's new `returnTo` parameter, which accepts only in-app paths.
- Claude Code plugins now publish to npm with every release, as `@terreno/agent-plugin` and `@terreno/agent-plugin-loop`. A new `terreno-releases` marketplace installs them at the latest stable release. To pin one release, add `TerrenoLabs/terreno#<version>` instead. See [Install agent skills](docs/how-to/install-agent-skills.md#pick-a-channel).
- The generated Claude plugin manifest no longer pins `version`. Before this change, plugins installed from the `TerrenoLabs/terreno` marketplace stayed on the `2.12.0` copy, because their version never changed. They now update on every commit. Run `/plugin update terreno@terreno-plugins` once to leave `2.12.0`.
- The `terreno-planning` lifecycle plugin (2.13.0) plans e2e tests and manual regression cases in every IP:

  - Grow requires `## E2E tests` and `## Regression cases` sections (either may be `None — <reason>`), read from the e2e guide at `docs/testing/e2e.md` or a `## Testing conventions` override in AGENTS.md or CLAUDE.md.
  - Regression cases stay minimal: most features add none. A case is only for what a developer or QA must check by hand, such as push notifications, and Roast fails one that repeats an existing case.
  - Pick writes each planned spec in the task that delivers it, and Roast runs it; a missing or failing row is `FAIL`.
  - Brew gates on every planned spec and merges regression cases into `docs/regression/<area>.md` with the next free ID.
  - Taste re-checks both sections after behaviour-changing fixes and renumbers regression ID collisions with `master`.
  - `bun run check:lifecycle-skills` enforces these phrases in every stage.
  - New `backfill-regression` skill proposes manual regression cases one area at a time and writes only the sets the human approves.
  - A consumer opts out of manual regression suites with `Regression suites | none` in its `## Testing conventions` table.
- The `terreno-planning` lifecycle plugin (2.14.0) grows an end-user guide with every feature:

  - Every IP has a `## User guide` section listing the guide pages it adds, updates, or retires, or `None — <reason>`. Pages live in `docs/user-guide/<area>/<feature>.md`, one feature per page, with `title`, `audience`, `platforms`, and `questions` frontmatter that chat agents use to answer "how do I…" questions.
  - Pick writes each page in the task that ships the feature, Roast checks it against the shipped screens, Brew gates on it and the index, and Taste keeps it current after fixes.
  - A repo opts out with `| User guide | none — <reason> |` in a `## User guide conventions` table in AGENTS.md or CLAUDE.md.
  - New `backfill-user-guide` skill drafts pages for features that shipped without one, one area at a time, and writes only the pages the human approves.
  - `bun run check:user-guide` validates the pages and index (CI `repo-policies`); `--uncovered <app dir>` lists screens no page names.
  - Terreno's own guide covers the example app's main features.
- `@terreno/api`: opt-in `mcpRequestLog` on `TerrenoApp` records one metadata-only `McpRequestLog` row per MCP tool call (tool, user, credential, service token or OAuth client, duration, outcome, error class; never arguments, results, or error text), expiring after `retentionDays` (default 30).
- `@terreno/api`: opt-in `mcpToolSettings` on `TerrenoApp` registers every MCP tool in `McpToolSetting` at startup; tools an admin switches off are hidden from `tools/list` and rejected by `tools/call`.
- `@terreno/api`: deleting an `McpOAuthToken` row revokes its whole connection (token family) and keeps the rows. New `McpOAuthToken.revokeAllForUser` and `McpServiceToken.revokeAllForUser`.
- `@terreno/admin-backend`: `mcpAdminModels()` adds MCP admin screens (service tokens, OAuth clients, OAuth connections, request log, tool switches), `mcpAdminStatements` for RBAC, and `mcpAdminScripts()` adds `mcp-sign-out-everywhere`. See [Manage MCP from the admin panel](docs/how-to/manage-mcp-in-admin.md).
- Docs: [Expose an MCP server safely](docs/how-to/expose-mcp-server-safely.md) (OAuth, service tokens, Cloudflare Tunnel, Access) and the `bootstrap-mcp-server` skill for a single-binary MCP server with the admin console embedded.
- Every workspace package has a real-process smoke test and an e2e page:

  - Each package's `e2e/smoke.ts` (or `smoke.spec.ts` for browser packages) runs its built output through its public entry: a server on a real port, the compiled binary, or a page in Chromium. `bun run --cwd <package> smoke` runs one; `bun run smoke` runs them all and prints each package's time. The CircleCI `smoke` job runs them on every package change.
  - `@terreno/test` adds the smoke helpers `smokeMongoUri()`, `spawnUntilReady()`, `spawnExampleBackend()`, `runBin()`, and `freePort()`.
  - The [E2E testing guide](docs/testing/e2e.md) explains the test tiers and links one page per package under `docs/testing/e2e/`.
  - Manual regression cases live in `docs/regression/<area>.md`, one file per area, and `bun run check:regression-suites` validates them.
  - example-frontend's smoke serves a web export that `bun run --cwd example-frontend export:smoke` builds once with a placeholder API URL; the smoke swaps in a `freePort()` API URL as it serves the bundle, so the 30 s smoke no longer rebuilds the export. `spawnUntilReady()` takes `stopGraceMs`, and `spawnExampleBackend()` stops example-backend after 0.5 s instead of 5 s.
- Every workspace package has a `typecheck` script that runs `tsc` over source and test files through a new `tsconfig.typecheck.json`. Root `bun run lint` ends with `bun run typecheck`, and CircleCI runs it in a new `typecheck` job. Test files that had type errors were fixed.

### Changed

- `@terreno/api`: deleting an `McpOAuthToken` row with document or query `deleteOne` now revokes that row's whole token family (the connection) and keeps the rows instead of removing one pair. `deleteMany` is unchanged.
- `@terreno/ui`: new `theme.field` tokens (`background`, `backgroundDisabled`, `border`, `borderFocus`, `borderError`, `borderDisabled`) style form inputs. `TextField`, `SelectField`, `DateTimeField`, `HeightField`, and `OtpField` read them instead of `surface.base` and `border.dark`. Defaults equal the old colors, but overriding `surface` or `border` no longer recolors those fields; use `setTheme({field: ...})`.

## [57.20.0] - 2026-10-30

Upgrade note: [`mcp-server/src/docs/upgrades/57.20.0.md`](mcp-server/src/docs/upgrades/57.20.0.md).

### Breaking

- `@terreno/api`: the app `User` claim guard moves before the Better Auth user is created, and
  legacy users can prove ownership with their password. 57.17.0 refused to link an unverified
  Better Auth user to an existing `User` by email, but only after the Better Auth user existed, so
  a later email verification could still hand that user the `User`. Now a Better Auth user claims
  an unlinked `User` only when the email is verified (by the provider), or when the sign-up (or
  email sign-in) password verifies against that `User`'s passport-local-mongoose hash. A refused
  sign-up answers 409 with `code: "VERIFY_EMAIL_TO_USE_ACCOUNT"` ("Verify your email to use this
  account"; OAuth callbacks redirect with that `error`) and creates no Better Auth user, account,
  or verification email. A `User` bound to another Better Auth account is refused before
  creation too, with `code: "ACCOUNT_ALREADY_EXISTS"`. `syncBetterAuthUser` throws `APIError`
  409 with the matching title, and never inserts a duplicate `User`. Emails match ignoring case.
  A refusal reveals that an app `User` has that email (an accepted account-existence signal).
  57.17.0's rules still hold: a verified-email link removes a legacy password the `User` never
  proved and bumps `tokenEpoch`, and `trustEmail` seeds skip the checks.
- `BetterAuthApp` registered without a `userModel` now adopts `TerrenoApp`'s before it creates
  Better Auth (new `adoptUserModel`, called by `TerrenoApp.build()`), so the guard runs whenever
  TerrenoApp's session middleware links app `User`s. The legacy hash check does not touch
  passport's `limitAttempts` counters.
- With a user model, the `terreno-app-user-sync` plugin syncs the app `User` as each Better Auth
  session is created, not only on the first authenticated request, and the OAuth provider id
  fills `oauthProvider`. A password-proven link that fails to save fails the sign-in with 500
  `APP_USER_LINK_FAILED`. `syncBetterAuthUser`'s options gain `password`;
  `seedBetterAuthUser` passes the seed password beside `trustEmail`.
- `accountLinking: {mode: "never"}` (or `options.account.accountLinking.enabled: false`) now
  refuses `POST {basePath}/link-social` with 403 `LINKING_DISABLED` instead of failing at the
  provider callback.
- Migration for JWT apps: users who sign up with their existing password, or sign in with a
  provider that verified their email, link at once. Users with no password hash (GitHub JWT
  sign-in) reset their password through JWT `POST /auth/forgotPassword` first, or sign in with a
  verified provider, so keep the JWT routes mounted during the move. See
  `docs/explanation/account-linking.md`.

### Added

- `AccountSecurityApp` adds access recovery routes under `/users/:id/security`: `revoke-sessions` deletes every Better Auth session (bearer clients get 401 on their next request; cookie sessions can survive up to Better Auth's 5-minute cookie cache) and bumps `tokenEpoch` when the User model has it; `send-password-reset` mails a reset link (501 without `sendMail` or `publicAppUrl`, 409 for a user with no Better Auth account); `disable` sets `User.disabled` and revokes sessions, and `enable` clears it (both need `isDisabledPlugin`). Each change is audited.
- `POST /users/:id/security/issue-sign-in-link` creates a Better Auth account for a legacy User with no Better Auth link and no password, links it by `betterAuthId`, and returns a single-use set-password link `{url, expiresAt}` for the administrator to hand over. The email stays unverified. A link that was never used can be issued again (the earlier one stops working). It needs the new RBAC statement `user:issueSignInLink`, which only `superadmin` holds by default (`admin: true` without RBAC).
- Security route actions can be marked `platformOnly` (`disable`, `enable`, and `issue-sign-in-link` are) and can name a `requiredPermission`. `mountSecurityRoutes(router, authorize, {includePlatformOnly})` leaves platform-only actions out unless asked, so org-admin prefixes never expose them.
- The security summary reports `emailVerified` and `legacyPassword`, and `AccountSecurityApp` takes a `publicAppUrl` option (defaulting to the registered `BetterAuthApp`'s).
- The example backend's User applies `isDisabledPlugin`, so its admin and security screens can disable accounts.
- `AccountSecurityApp` (`@terreno/api`) adds platform account-recovery routes: `GET /users/:id/security` summarizes a user's linked providers, passkeys, 2FA state and remaining backup codes, active sessions, last sign-in, and available actions without exposing any secret, and `POST /users/:id/security/reset-two-factor` turns a locked-out user's 2FA off and forgets their trusted devices. Access needs the new RBAC statement `user:manageSecurity` (held by `superadmin` and `operator`; an existing `operator` role gains it once on the next seed, and a later revocation sticks through the new `RbacRole.appliedGrants`) and the user's own session (JWT or Better Auth session; MCP tokens and any other credential get 403). Acting on yourself, or on someone holding a permission you lack (such as a superadmin), is refused with 403. The plugin refuses to start without `AuditApp` unless you pass `audit: false`. See `docs/reference/account-security.md`.
- `AuditEvent.source` accepts `security`. `recordSecurityAction` writes one security event per recovery action that changes something, and `onSecurityAction` lets in-process listeners react to it.
- `mountSecurityRoutes(router, authorize)` mounts the same handlers under another prefix with its own authorizer, and `TerrenoApp.getAccessControl()` returns the app's RBAC access control.
- `DELETE /users/:id/security/passkeys/:passkeyId` removes one of a user's passkeys (another user's passkey id is a 404), and `DELETE /users/:id/security/accounts/:providerId` unlinks a sign-in provider. The password can't be unlinked. Either action that would leave no sign-in method is refused with 409 unless the user's email is verified, in which case a password-reset link is mailed first (and also afterwards, if a concurrent removal took the last other method). Unlinking doesn't end sessions started with that provider. Both actions are audited and appear in the summary's `actions` when they apply. A custom action that reuses an action id now throws at construction.
- The example backend registers `AccountSecurityApp`.
- `MemberSecurityPanel` in `@terreno/admin-frontend` shows a user's sign-in security (providers, password, passkeys, two-factor, sessions, last sign-in, disabled and email-verified state) and runs the recovery actions the server lists. Actions render from the summary's `actions`, so new server actions get a button without a frontend change; destructive ones confirm first, results and server error titles show inline, and a returned sign-in link is shown once with a copy button. It calls `/orgs/:orgId/members/:userId/security` or, without `orgId`, `/users/:id/security` through the host-bound `adminRequest`.
- `OrgMembersScreen` rows get a **Security** button that opens the panel for active members, and a **Reactivate** button for suspended memberships.
- `useMemberSecurityApi`, `memberSecurityPath`, and `resolveSecurityActionRequest` are exported for custom security screens.
- Each entry of the account security summary's `actions` now carries its route: `method` (`POST` or `DELETE`) and `path` relative to the user's security base, with `:param` placeholders such as `/passkeys/:passkeyId`. Clients can run any listed action, including custom ones, from the summary alone.
- `UserSecurityScreen` in `@terreno/admin-frontend` is the platform staff page for one user's sign-in security: a header with the user's name and email from their admin record, then `MemberSecurityPanel` against `/users/:id/security`, so operators and superadmins can sign a user out everywhere, send a password reset, disable or enable the account, and run every other recovery action the server lists.
- `UserSecurityLink` and `userSecurityRoute` add a **Security** button to an admin user record (for example in `AdminModelForm` `footerContent`) that opens `{routeBase}/users/:id/security`.
- The example app mounts the screen at `/admin/users/[id]/security` and links it from the admin `User` record, both only for staff holding `user:manageSecurity`; the link is hidden on the viewer's own record.
- `@terreno/api`: `BetterAuthConfig` turns auth features on without hand-built plugins:
  `accountLinking: {mode: "verified-email" | "explicit" | "never", trustedProviders?}`,
  `twoFactor: {issuer, backupCodes?, trustDeviceDays?}`, `passkey: {rpID, rpName, origin}`,
  `signUp: {mode: "open" | "closed"}`, `lastLoginMethod`, `multiSession: {maximumSessions?}`,
  `oauthProxy: {productionURL}`, and `nativeApps` (the `@better-auth/expo` server plugin).
  Every feature is off until set; with none set the plugin list stays
  `bearer`, `terreno-methods`, then `config.plugins`. Feature plugins go before
  `config.plugins`, and `options` still overrides what they set.
- `signUp: {mode: "closed"}` stops new accounts through email and password and OAuth: email
  sign-up answers 400, and a social or generic OAuth sign-in for an unknown email fails with
  `signup_disabled`, even with `requestSignUp: true`. Other sign-in plugins added through
  `plugins` (magic link, email OTP, phone number, anonymous) need their own `disableSignUp`.
- `passkey` config is checked at startup: each `origin` must be a bare http(s) origin on
  `rpID` or a subdomain of it.
- `appleOAuth` also accepts `{clientId, teamId, keyId, privateKey, appBundleIdentifier?}` and
  signs Apple's ES256 client secret at startup (valid 180 days).
- `GET {basePath}/terreno/methods` now reports real `twoFactor`, `passkey`, and
  `multiSession` flags.
- With `rateLimit` on, `{basePath}/two-factor/*`, `/passkey/*`, `/link-social`,
  `/unlink-account`, `/multi-session/*`, `/oauth-proxy-callback`, and
  `/expo-authorization-proxy` use the `auth` bucket.
- New dependencies: `@better-auth/passkey` (catalog, api and rtk), `@better-auth/expo` (api),
  `react-native-qrcode-svg` (ui), and `otpauth` (example-frontend dev).
- `@terreno/api`: every Better Auth server now answers `GET {basePath}/terreno/methods`
  (public, no session) with `{emailPassword, signUp, providers, passkey, twoFactor,
  accountLinking, multiSession}`. `providers` lists the configured Google, GitHub, and Apple
  providers and any `genericOAuth` provider ids. `createBetterAuth` adds the `terreno-methods`
  plugin after `bearer()`, before `config.plugins`.
- `@terreno/rtk`: `useAuthMethods(authClient)` returns `{methods, isLoading, error}` from that
  endpoint through the client's `$fetch`, so bearer and cookie modes both work.
- example-frontend: the login screen shows only the social providers the server reports, and
  shows the mock OIDC button when the server lists `mock-oidc`.
  `EXPO_PUBLIC_MOCK_OIDC_SIGN_IN` is no longer read.
- `@terreno/api` serves `POST {basePath}/terreno/set-password` (`{newPassword}`) so a signed-in user without a password, such as one who signed up with a provider, can add one. It needs a fresh session (403 `SESSION_NOT_FRESH` otherwise) read from the database, refuses with 409 `PASSWORD_ALREADY_SET` when a password exists, follows Better Auth's length rules, and sits in the `auth` rate-limit bucket. With a `userModel`, an app User linked by `betterAuthId` that already has a JWT password gets the new one too, and its `tokenEpoch` is bumped; a social-only account does not gain a JWT password. Two concurrent sets leave one password.
- A successful set records the new `password-set` security event, which emails the user "A password was added to your account" (template `securityPasswordSet`) when security notifications are on.
- Two-factor, trusted-device, and passkey sign-in now work for bearer-mode web clients that send no cookies (`createBetterAuthClient({webAuth: "bearer"})`). With `twoFactor` or `passkey` configured, `@terreno/api` copies Better Auth's signed challenge cookies into the `X-Terreno-Auth-Challenge` header for clients that send it and turns the header back into cookies on `/two-factor/*`, `/passkey/*`, and `/sign-in/*`. rtk's bearer mode stores the header beside the bearer token (`${storagePrefix}_auth_challenge`), sends it on those calls, never stores the dead token of a sign-in waiting on a second factor, drops the 2FA challenge after a successful verify and pending challenges on sign-out, and keeps the trusted-device value until it expires. Cookie-mode and native clients are unchanged.
- create-terreno-app: generated apps get the auth suite. `backend/src/utils/betterAuthConfig.ts` turns on `accountLinking` (`AUTH_ACCOUNT_LINKING`, default `verified-email`), `twoFactor` (issuer = the app's display name, 30 trusted days), `passkey` (origin and rpID from `FRONTEND_URL`, or `PASSKEY_RP_ID`; off in production while `FRONTEND_URL` is a loopback URL), `lastLoginMethod`, `multiSession`, `nativeApps`, and `signUp` (`AUTH_SIGN_UP`, default `open`); `getWebOrigins` now includes the `FRONTEND_URL` origin. `server.ts` registers `AuditApp` and `AccountSecurityApp`; the generated User schema now applies `rbacUserPlugin` (`roles`, default `member`), so the seeded admin's `operator` role is saved and reaches the `/users/:id/security` recovery routes; and the seed keeps sign-up open on its own instance. On the frontend, `lib/betterAuth.ts` passes the matching client `features` and exports a `rememberedAccounts` store that keeps only the sign-in method (`rememberIdentity: false`). `app/login.tsx` renders `TerrenoLoginScreen`, and a new `app/settings/security.tsx` renders `TerrenoAccountSecurityScreen`, opened from the Profile tab's **Security** button. The Profile tab's "New Password" field is gone: it sent `password` to `PATCH /auth/me`, which refuses password fields since 57.17.0. Change passwords on the Security screen. The "Current password" field that an email change needs stays. Generated apps set no `sendMail`, so forgot-password, the `send-password-reset` and `issue-sign-in-link` recovery actions (501), and security notification emails do nothing until the app passes `@terreno/comms` `sendMail` and `renderAuthMail` to the Better Auth config. To move an existing generated app over, copy those files (and `models/user.ts`, `types/models/userTypes.ts`) from a freshly generated app and add `FRONTEND_URL` to the backend env.
- example-backend turns on every Better Auth feature: account linking (`AUTH_ACCOUNT_LINKING`, default `verified-email`), sign-up mode (`AUTH_SIGN_UP`, default `open`), two-factor (issuer "Terreno Example"), passkeys (origin from `FRONTEND_URL`, rpID from `PASSKEY_RP_ID` or the `FRONTEND_URL` host; off in production while `FRONTEND_URL` is a loopback URL), last-used method, multi-session, and native sign-in. `GET /api/auth/terreno/methods` reports them. Seeded users (`seedBetterAuthUserInProcess` and the e2e setup) get a verified Better Auth email, and seeding still works with `AUTH_SIGN_UP=closed`. See [Auth features in example-backend](docs/how-to/configure-better-auth.md#auth-features-in-example-backend).
- The e2e mock OIDC provider can sign in any email, verified or not, per browser context with `setMockOidcIdentity(context, {email, emailVerified})` (or a `login_hint`). `playwright.config.ts` lists the cross-site bearer specs in `CROSS_SITE_SPEC_FILES`, and the new `e2e/authMethods.spec.ts` checks the discovery endpoint there.
- `ListDetailLayout`, `ListDetailIndex`, and `useListDetail` in `@terreno/ui`: a route-driven list/detail layout for an Expo Router group's `_layout.tsx`, like a mail inbox. Phones push the detail route; when the layout is at least 768px wide (tablets, wide browsers, inside a sidebar), the list stays in a left pane and the detail opens beside it. The open item lives in the URL, so deep links and back work, and it stays open across rotation and resize. See `docs/how-to/build-list-detail-screens.md`. `SplitPage` is unchanged; its docs now point new screens to `ListDetailLayout`.
- `Box` `accessibilityState.selected`. A clickable row sends it as `aria-current="true"` on web; a selectable `accessibilityRole` (`tab`, `option`, `row`, ...) sends `aria-selected`.
- The demo inbox exports each fixture message (`generateStaticParams`), and the Netlify demo deploy rewrites any other path to `index.html`, so `/demo/list-detail/2` and `/demo/sidebar-navigation/mail/2` load on refresh.
- The example todo browser shows a spinner while a deep-linked todo is still syncing, and “This todo does not exist” only after sync is idle and the row is absent.
- A clickable `Box` with `selected` sends only `aria-current` on web. `selected` is left off the host `accessibilityState`, so react-native-web does not also set `aria-selected` on the button.
- The hosted Terreno MCP server rate limits JSON-RPC calls per client IP (default 120 requests per 60 seconds). Excess calls get HTTP 429 with a JSON-RPC error naming the limit and retry window. Configure with `TERRENO_MCP_RATE_LIMIT_MAX` (`0` disables), `TERRENO_MCP_RATE_LIMIT_WINDOW_MS`, and `TERRENO_MCP_TRUST_PROXY_HOPS`.
- `@terreno/api` MCP OAuth accepts `grant_type=client_credentials` for a confidential client created with `McpOAuthClient.issueConfidential`. The helper binds the client to a user, stores the secret as a SHA-256 hash, and returns the secret once. The token endpoint accepts `client_secret_basic` or `client_secret_post`, whichever method the client was created with, and returns an `mcpat_` access token with no refresh token. The token acts as that user (`credential: "oauth"`). Revoking the client ends every token it holds, and a revoked client is rejected at `/oauth/authorize` and `/oauth/token`. An authorization-code exchange, a refresh, or a client_credentials grant that loses a race with that revoke is discarded. `deleteOne`, `findOneAndDelete`, and `deleteMany` do the same. A query `deleteOne` or `findOneAndDelete` whose filter matches more than one client pins the delete to one document and revokes that client's tokens. Dynamic client registration stays public-only. Discovery advertises `client_credentials`, `client_secret_basic`, and `client_secret_post`.
- `@terreno/api`: with `oauthHandoff`, a bearer-mode web client on another site can link a
  social or generic OAuth provider to the signed-in user. `POST {basePath}/oauth-handoff/link-intent`
  (bearer- or cookie-authenticated, `{provider, callbackURL, errorCallbackURL?}`) returns
  `{token, startURL}`: a single-use, three-minute link token, stored hashed and bound to the
  caller's session. Both URLs must be absolute pages on one of `oauthHandoff.webOrigins` that
  `trustedOrigins` allows (400 otherwise); `callbackPaths` do not apply, since no token travels
  on a link's return. The intent answers 403 `LINKING_DISABLED` when account linking is off. The web app posts the token
  from a hidden form to `POST {basePath}/oauth-handoff/link-start`, which refuses a missing, `null`, or
  foreign `Origin` with 403 (so web origins must not serve `Referrer-Policy: no-referrer` or
  `same-origin`), then uses the token up (400 with no
  redirect when it is unknown, used, or expired), sets only the OAuth state cookie, first-party on the
  API's origin, and redirects to the provider. The provider callback links the account and
  redirects to `callbackURL` with no one-time token, since no session is created. A session
  revoked after the intent comes back with `error=session_expired`. Both routes are in the auth
  rate-limit bucket, and Better Auth's limiter allows three of each per ten seconds per IP.
- `@terreno/rtk`: new `linkSocialWithHandoff({client, provider, callbackURL, errorCallbackURL?})`.
  On web in bearer mode it posts the intent and submits the hidden form; in cookie mode and on
  native it calls `client.linkSocial`. It resolves `{error}` (`null` once the browser is on its
  way to the provider). New type `BetterAuthLinkClient`.
- Org-admins can run account recovery on members of their organization. When the app registers `AccountSecurityApp`, `OrgsApp` mounts the security routes at `/orgs/:orgId/members/:userId/security/*` (`TerrenoApp` passes the registered plugin; pass `accountSecurity` to a hand-registered `OrgsApp`). An org-admin may act on any active member of the org, even one in other orgs. Suspended members and non-members answer `404`; platform staff (`superadmin`, `operator`) and `admin: true` targets answer `403`; disabled orgs answer `403`. Platform staff holding `user:manageSecurity` pass the org checks. Every event records the org.
- New org-only action `suspend-membership` replaces `disable` under the org prefix: it suspends the membership in that org only, so the user still signs in and keeps their other orgs. `disable`, `enable`, and `issue-sign-in-link` stay platform-only. Security route actions can be marked `orgOnly`, mounted only with `mountSecurityRoutes(..., {includeOrgOnly: true})`. `mountSecurityRoutes` also takes `pathPrefix` (such as `/:orgId/members`) so a prefix's params appear in OpenAPI.
- `OrgsApp` takes `orgRecovery: {minMembershipDays}` (default `0`) to refuse org-admin recovery on members who joined too recently.
- The recovery routes' "target holds permissions you lack" check resolves each user in their own context: outside any organization on the platform routes, and under each user's own membership in `:orgId` on the org routes (authorizers return it as `orgScope`). A target is never judged by the acting org-admin's membership grants.
- `OrgsApp` throws `OrgsApp accountSecurity is not registered` when handed an `AccountSecurityApp` that is not registered (`AccountSecurityApp.isRegistered()`), so the org routes never run without the audit check, access control, or user model.
- `suspend-membership` keeps the last-org-admin rule under concurrency (suspend, recount, undo), so two org-admins suspending each other never leave the org without one.
- `oauthProxy` on the production server itself (`productionURL` on the `baseURL` origin) now sets oauth-proxy's `currentURL`, so that server's own sign-ins, including server-side starts such as `GET {basePath}/oauth-handoff/start` and requests on another host name, skip the proxy and keep Better Auth's state-cookie check. Its callback still forwards previews' returns.
- The OAuth one-time-token handoff also runs when oauth-proxy finishes a preview's sign-in (`GET {basePath}/callback/:id/oauth-proxy`, and the deprecated `GET {basePath}/oauth-proxy-callback`), so a bearer-mode web app on a preview gets `#ott=<token>` after the stable deploy forwards the provider's return.
- example-backend turns on `oauthProxy` from `OAUTH_PROXY_PRODUCTION_URL`, reads the Sign in with Apple key form (`APPLE_CLIENT_ID`, `APPLE_TEAM_ID`, `APPLE_KEY_ID`, `APPLE_PRIVATE_KEY`; `APPLE_CLIENT_SECRET` still works), and trusts `https://appleid.apple.com` when Apple is configured.
- The example deploy sends every preview's social sign-in through the stable backend's registered callbacks. `STABLE_BACKEND_URL` and `STABLE_FRONTEND_URL` (defaulting to today's Cloud Run and Netlify hosts) set the stable `BETTER_AUTH_URL`, `FRONTEND_URL`, `OAUTH_PROXY_PRODUCTION_URL`, and, when both are subdomains of one domain, `PASSKEY_RP_ID`. Stable mounts the `GOOGLE_*`, `GITHUB_*` and `APPLE_*` secrets that have a version; previews mount only the `*_CLIENT_ID` ones and configure providers with the placeholder secret `OAUTH_PROXY_PREVIEW_CLIENT_SECRET`, since stable exchanges every code. `STABLE_PASSKEY_RP_ID` overrides the derived rpID, terraform creates the secret containers, and the stable web build defaults to the same untagged Cloud Run URL as the deploy. New guide: [Set up social login](docs/how-to/set-up-social-login.md).
- `OAUTH_CALLBACK_TAG=pr-<n>` makes that example preview own the registered OAuth callbacks: it mounts every provider secret and exchanges codes itself, other previews proxy through it, and stable gets only client IDs. It lets the providers be tried before stable runs a release with this setup. See [Register on a preview first](docs/how-to/set-up-social-login.md#register-on-a-preview-first).
- New `set-up-social-login` skill (planning plugin): the order of work for Google, GitHub, and Sign in with Apple in a Terreno app, from server config and callback URLs to secrets, preview-first registration, and the `/terreno/methods` check. [Set up social login](docs/how-to/set-up-social-login.md) now covers the whole setup end to end: setting the gcloud project, choosing same-site hosts, the server config, a callback URL table for local dev, previews, and stable, and how to check the result.
- **Provisional consent signing.** Staff can record consent on a user's behalf with
  `POST /consent-responses/provisional` and a required note. Pass `accessControl` to
  `ConsentApp` and grant the new `consentResponse:signOnBehalf` RBAC action (the built-in
  `admin` role gets it on the next role seed); without RBAC only `user.admin` may sign. A
  provisional signature counts as consent but leaves the form in the user's consent gate,
  which now shows "Signed on your behalf by <name> on <date>". The user's own answer always
  wins.
- `getConsentStatuses({userId})` (`@terreno/api`) and `GET /consent-responses/status` return
  each form's `pending`, `provisional`, `signed`, or `declined` status. `POST
  /consent-responses/:id/void` voids a provisional signature and keeps the record. With
  `AuditApp`, signing, voiding, and status reads write audit events; audit events gain a
  `read` operation and a `viewed` verb.
- `ProvisionalConsentSigner` and `useProvisionalConsent` (`@terreno/ui`) list a user's forms,
  sign with a note, print, and void. `printConsentHtml` prints consent HTML on native and web,
  and `buildConsentPdfHtml` renders a "Provisional signature" section.
- `ConsentResponseViewer` and `ConsentHistory` (`@terreno/admin-frontend`) show provisional
  signatures and gain Print buttons, and their PDFs include the provisional signature.
- `@terreno/rtk`: `createRememberedAccountsStore({rememberIdentity})` remembers who signed in on
  this device and how, for the login screen's "last used" badge and "Continue as" cards. It stores
  `{userId, method, lastUsedAt}` in SecureStore on native and localStorage on web, keeps the newest
  5, re-reads storage before each change (and follows `storage` events on web) so a stale tab
  cannot bring back a forgotten account, and resets on unreadable data. `rememberIdentity` is
  required: pass `false` to keep only the method. With `true`, the name, a masked email
  (`j***@n***.io`) and an `https://` avatar are stored too, and switching back to `false` scrubs
  them on the next load. `useRememberedAccounts(store)` returns `{accounts, lastUsedMethod,
  isHydrated, forget, clear}`, and `toLoginAccountOptions()` maps accounts to `@terreno/ui`
  `LoginScreen`'s `rememberedAccounts`.
- `@terreno/rtk`: `createBetterAuthClient({features})` adds the Better Auth client plugins for the
  server's auth features: `twoFactor` (`twoFactorClient`, with `onTwoFactorRedirect`), `passkey`
  (`passkeyClient` from `@better-auth/passkey/client`), `multiSession`, `lastLoginMethod` and
  `oneTimeToken`. Each enabled feature's namespace is typed without casts (`client.twoFactor.enable`,
  `client.passkey.addPasskey`, `client.multiSession.listDeviceSessions`, ...), and the plugins run
  after the Expo plugin on native. Without `features` (or with a config whose type does not name
  them) the client and its type are unchanged. In web bearer mode `multiSession` lists no
  sessions, and 2FA and passkey challenges still need cookies. New types:
  `BetterAuthClientFeatures`, `BetterAuthClientWithFeatures`, `BetterAuthClientFor`,
  `BetterAuthHandoffClient`.
  `BetterAuthOAuthProvider` now accepts any generic OAuth provider id, the OAuth handoff helpers
  accept clients with features, and `BetterAuthClientInterface` accepts the stricter session types
  those clients return, so they work with `generateBetterAuthSlice`, which now stores a missing
  user `image` as `null`.
- `AccountSecurityApp` emails the affected user about every security action, admin and
  self-service.
  - Each email says who acted ("you" or "an administrator", never the admin's name), when, and how
    to get help.
  - It names the org only with `notifications.includeOrgName: true` (default `false`), and never
    includes tokens, links, passkey names, or other secrets.
  - Mail goes out only when `sendMail` is configured. `notifications: {enabled: false}` turns it
    off, and `notifications.sendMail` supplies a mailer outside `TerrenoApp`.
  - `notifications.throttleMinutes` (default 10) sends at most one email per user, template,
    origin (self or admin), and org per window, so an admin action is never hidden behind the
    user's own change.
  - A failed delivery is logged and never fails the action.
  - `send-password-reset` sends no extra email, because its reset mail is the notice.
    `issue-sign-in-link` tells the user a link was created, without the link.
  - The newest registered `AccountSecurityApp` owns the emails, so two apps in one process never
    email twice. `unsubscribeNotifications()` stops them.
- `createBetterAuth` records the user's own security changes as security actions with
  `origin: "self"`, written as `AuditEvent`s when `AuditApp` is registered.
  - Recorded: a provider linked or unlinked, a passkey added or removed, two-factor turned on or
    off, a password changed or reset with a link, and other sessions signed out.
  - Two-factor changes are read from the database, not the cookie-cached session.
  - The new action ids are `password-reset` and `other-sessions-revoked`.
- The emails render with a built-in renderer. `BetterAuthConfig.renderAuthMail` is not used for
  them; opt in to a custom renderer with `notifications.render`. `BetterAuthConfig.authMailTemplates`
  accepts the new `security*` ids as overrides.
- `@terreno/comms` `renderAuthMail` renders the `security*` template ids (subject, text, and HTML),
  so it can be passed as `notifications.render`. It takes optional `data`, `token` is now optional,
  and HTML bodies get HTML-escaped values.
- `@terreno/rtk` adds `TerrenoAccountSecurityScreen`, a drop-in account security screen, and `useAccountSecurity`, the hook behind it. It renders `@terreno/ui`'s `AccountSecurityScreen` with the cards the server's `/terreno/methods` turns on: linked providers (linking through the OAuth handoff in bearer mode), the password (change, or set a first one), passkeys (web), two-factor (enrolment returns the backup codes to the card), and signed-in sessions ("Sign out everywhere else" calls `revokeOtherSessions`). Every Better Auth `{error}` becomes the calling card's error, each change reloads only the affected section, the screen never asks the server to remove a user's only sign-in method, `SESSION_NOT_FRESH` reads "Sign in again to manage this.", and a credential row without a password switches the password card to set mode.
- `useAuthMethods` returns `refetch()` for a Try again button and takes `{skip: true}` for callers that already have the methods.
- A link's `?error=`, an error code, or a provider id that matches an `Object.prototype` key (`__proto__`, `constructor`, `toString`) reads as the generic link error or goes unlabelled, instead of crashing the screen with a non-string value.
- `@terreno/rtk` adds `TerrenoLoginScreen`, a drop-in login screen, and `useLoginController`, the hook behind it. They read the server's `/terreno/methods` and skip the screen when a session is live. They offer "Continue as" cards for this device's signed-in sessions (`multiSession`, not in bearer mode) and its remembered accounts, a session card hiding the same user's remembered card. They badge the last used method from the remembered-accounts store, offer passkeys (button and web autofill), and sign in socially through the OAuth handoff in bearer mode or `signIn.social` otherwise. The two-factor step runs inline unless `onTwoFactorRequired` routes to the app's own screen. Each finished sign-in is recorded in the remembered-accounts store.
- `getLoginFeedback` turns server refusals into login guidance: `account_not_linked` worded for the linking mode, `VERIFY_EMAIL_TO_USE_ACCOUNT` as "verify your email", and `signup_disabled` (and the ID-token "signup disabled") as "ask your administrator for access", with the sign-up link hidden. Text from a URL is never shown.
- `getBetterAuthClientWebAuth(client)` reports whether a client is in web bearer mode and the token it holds. `recordRememberedSignIn` records a sign-in finished on an app's own screen.
- `@terreno/ui` `LoginScreen` takes `initialValues`, which prefill form fields; a new object later replaces those fields and keeps what the user typed in the others. With `fields={[]}` it leaves out the form block (fields, Log In, forgot-password, and the email dividers), and `TerrenoLoginScreen` does that when the server has email and password off. `OAuthButtons` takes `dividerPosition: "none"`.
- `TerrenoLoginScreen` takes `onStepChange`, called with each step the screen moves to, so an app that already holds a session can leave a login route the screen could not skip.
- A remembered method or a provider id that matches an `Object.prototype` key (`__proto__`, `constructor`) is named from the id ("Proto", "Constructor") instead of an inherited value.
- `@terreno/ui` adds `LinkedAccountsCard` and `PasswordCard`, the first account security cards.
  `LinkedAccountsCard` shows one row per linked account (so two Google accounts are each
  unlinkable) with its email and linked date, and a Link row for each offered provider without
  one. Unlink asks for confirmation and calls `onUnlink(providerId, account)`; pass `account.id`
  (Better Auth's account row id) to `unlinkAccount({accountId})`. The acting row shows a spinner
  while `onLink` or `onUnlink` runs, and Unlink is disabled with an explanation when it would
  remove the user's last sign-in method (the `credential` password account and
  `otherMethodCount` count; `canUnlinkLast` opts out). `PasswordCard` shows "Change password"
  (current, new, confirm, optional "Sign out of other devices" sent as `revokeOtherSessions`) or
  "Set a password" for provider-only users, with inline length and confirmation errors, focus on
  the first invalid field plus an alert summary, Enter to submit, and a promise-based `onSubmit`.
  Also exported: the `LinkedAccount` (`linkedAt` accepts a `Date` or ISO string),
  `LinkableProvider` and `PasswordCardSubmission` types, `CREDENTIAL_PROVIDER_ID`, and
  `hasPasswordCredential(accounts)`.
  A provider id that matches an `Object.prototype` key (`__proto__`, `constructor`) is labelled
  with its id instead of an inherited value.
- `@terreno/ui` adds `AccountSecurityScreen`, a security settings screen composed from the account
  security cards. Pass each card's props as one object (`linkedAccounts`, `password`, `passkeys`,
  `twoFactor`, `sessions`); a card renders only when its object is given, so a feature the server
  has off hides its card. Cards appear in a fixed order (sign-in methods, then passkeys, two-factor
  and sessions) in one centered column up to `maxWidth` (720px by default), under a "Security"
  heading with optional `description` and `header`. `isLoading` shows a spinner, `error` shows a
  page-level alert with Try again (`onRetry`), and `children` add app-specific content after the
  cards. The screen wraps itself in a scrolling `Page`; pass `withPage={false}` to place it inside
  your own `Page` or `ScrollView`. Also exported: the `AccountSecurityScreenProps` type.

  `Heading` gains an optional `level` (1–6): with it, the heading renders `role="heading"` and
  `aria-level` (an `<h1>`–`<h6>` on web, the header accessibility role on native); without it,
  output is unchanged. The account security cards' titles are now level 2 headings and the screen
  title level 1. Below the desktop floor (`isSupportedDesktopWidth`), `Card` and
  `AccountSecurityScreen` draw edge to edge.
- `@terreno/ui` adds `FormContainer`: a real `<form>` on web (`display: contents`, `noValidate`, page reload always prevented) and a `Box` on native. `ref.requestSubmit()` submits through the form element on web so password managers see a real submit and offer "Save password"; `username` adds a hidden `autocomplete="username"` input for change-password forms. Chrome no longer logs "Password field is not contained in a form" on `LoginScreen`, `SignUpScreen`, `PasswordCard`, the `TwoFactorSettingsCard` password step, `GPTChat`'s API key modal, the admin configuration screen, or the example app's reset-password, profile, and admin password forms.
- `TextField` sends `autoComplete` to native too: React Native's `autoComplete` (Android's autofill hint) and the matching iOS `textContentType` (`username`, `emailAddress`, `password`, `newPassword`, `oneTimeCode`, `none`), so iOS and Android offer saved passwords, strong new passwords, and one-time codes. It also accepts `"one-time-code"`.
- `LoginScreen` and `SignUpScreen` default the email field to `autoComplete="username"`, name each input by its field label, and handle Enter: it moves to the next field and submits from the last one once, only when the submit button is enabled. `PasswordCard` now moves from current to new to confirm on Enter and submits from confirm. `OtpField` gains `onEnter`, and `TwoFactorChallengeScreen` submits a complete code on Enter.
- `PasswordCard` and `TwoFactorSettingsCard` take a `username`, which `useAccountSecurity` fills with the session user's email.
- `LoginScreen` (`@terreno/ui`) gains optional props for returning users: `lastUsedMethod` badges the
  method this device used last and moves a provider or passkey above the form; `currentSessions` and
  `rememberedAccounts` render one-tap "Continue" cards (`onContinue`, `onForget`); `onPasskeyPress`
  adds a "Sign in with a passkey" button and `passkeyAutofill` asks web browsers to offer saved
  passkeys in the email field; `notice` shows guidance such as an `account_not_linked` hint; and
  `genericProviders` renders providers without a branded button (for example a generic OIDC
  provider). `OAuthButtons` accepts `genericProviders`, `lastUsed`, and `dividerPosition`. Without the
  new props the screen renders exactly as before. A method or provider id that matches an
  `Object.prototype` key (`__proto__`, `constructor`) is named by its id, and the new
  `getSocialProviderName(providerId)` returns a branded provider's name or `undefined`.
- `@terreno/ui` adds `PasskeysCard` and `SessionsCard` to the account security cards.
  `PasskeysCard` lists passkeys with their added and last-used dates and a "Synced" badge for
  backed-up ones (an unnamed passkey shows `authenticatorName`, for example from
  `getAuthenticatorName(aaguid)`, else "Unnamed passkey"), and adds (with an optional name, `onAdd(name?)`), renames (`onRename(id, name)`)
  and removes (confirmed, `onRemove(passkey)`) them; `supported={false}` hides Add and explains that
  the device can't create passkeys. `SessionsCard` lists sessions with the browser and OS parsed
  from the user agent, location and IP when known, "Signed in" (`createdAt`) and "Last refreshed"
  (`updatedAt`, which Better Auth moves only once per `session.updateAge`) as Luxon relative times
  that recompute every minute (inject `now` for deterministic output). The current session, matched by `currentSessionId` or
  `currentSessionToken`, comes first, is marked "This device", and can't be revoked on its own;
  other sessions have Sign out (`onRevoke(session)`), and "Sign out everywhere else"
  (`onRevokeOthers()`) asks for confirmation and is disabled when no other session exists. Better
  Auth's `listUserPasskeys()` and `listSessions()` items fit the new `AccountPasskey` and
  `AccountSession` types as is. Also exported: `parseUserAgent` and `describeUserAgent`, a small
  dependency-free user agent parser that also recognizes React Native app clients. The account
  security docs and examples now unwrap Better Auth's `{data, error}` results and throw, since the
  client does not reject and the cards only show errors from rejected callbacks.
- `@terreno/ui` adds `OtpField` and `TwoFactorChallengeScreen`. `OtpField` is a one-time code input
  with a cell per digit: paste or one-time-code autofill fills every cell, backspace steps back a
  cell, each cell is labelled "Digit k of N", and `onComplete(code)` fires when the code is full.
  `TwoFactorChallengeScreen` is the second sign-in step: an authenticator code that submits itself
  once complete, a toggle to a backup code, an optional "Don't ask again on this device for N days"
  checkbox (`trustDeviceDays`), an alert error that clears the code, and
  `onSubmit({code, kind: "totp" | "backup", trustDevice})`. `TextField` accepts
  `accessibilityLabel` to set its input's accessible name.
- `@terreno/ui` adds `TwoFactorSettingsCard` to the account security cards. Turning on two-factor
  authentication walks through four steps: confirm the password (`onStartEnroll(password)` resolves
  `{totpURI, backupCodes}`, narrowed from the TOTP branch of Better Auth's `twoFactor.enable()`
  data, which is `{method: "otp"}` or `{method: "totp", totpURI, backupCodes}`), scan a QR code drawn with
  `react-native-qrcode-svg` or copy the setup key under it, enter a code in `OtpField`
  (`onVerify(code)`), then save the backup codes with Copy and Download (a `.txt` file on web) or
  Share (native), with Finish gated on "I saved these backup codes". Once on, the card offers new
  backup codes (`onRegenerateBackupCodes(password)`, shown with the same gate) and Turn off
  (`onDisable(password)`, after a destructive confirm), and warns when `backupCodesRemaining` drops
  below 3. Better Auth requires the password unless its two-factor plugin sets `allowPasswordless`,
  so `hasPassword={false}` disables the card's actions and asks an OAuth-only user to set a
  password first, and
  `requirePassword={false}` skips the password steps on a passwordless server. Also exported:
  `parseTotpSecret(totpURI)`, `parseTotpDigits(totpURI)` (the code length defaults to it) and the
  `TwoFactorEnrollment` type. Step changes move focus to the step on web and are announced on native.

### Changed

- `@terreno/admin-frontend` renders a nested (non-array) object field that has `items` in its admin config as a titled group with one control per subfield, instead of a JSON text box. Groups recurse to any depth and also render inside array-of-subdocument items. `Mixed`, `Map`, and objects without `items` keep the JSON editor, and a field `widget` still takes precedence. Subfield test IDs use the dotted path (`admin-field-tasks.enabled`, group `admin-field-group-tasks`); inside array items, nested groups are prefixed with the array key and item index (`admin-field-servers.0.media.port`). New array items and create-mode nested objects start from subfield defaults and leave out system fields and enums, refs, dates, and `Mixed` subfields that have no default. Save still sends the whole object for the field.
- The example app's login route is now `TerrenoLoginScreen` with `rememberIdentity: true`. It shows a badge on the last used method and "Continue as" cards after sign-out, offers a passkey button on web, and runs the two-factor challenge inline. Its Better Auth client turns on the `multiSession`, `passkey` and `twoFactor` features. The mock OIDC provider's button is now the login screen's generic provider button, `login-screen-oauth-mock-oidc`, which replaces `login-mock-oidc-button`. The root layout leaves a signed-in user on `/login`, so the screen can record a returning social sign-in before it moves on. The example's `logout` stops syncdb before it dispatches rtk's `logout()`, and the profile screen shows the sign-out in progress on its button, and the error when a sign-out could not reach the server. The root layout shows its loading spinner only while no user is loaded, so a session refresh or a sign-out keeps the current screen.
- e2e: `loginAs` answers the two-factor challenge for a user with a `totpSecret`. `crossSiteChallenges.spec.ts` now runs (its `test.fixme` is removed). New cross-site specs `crossSiteLogin.spec.ts`, `two-factor.spec.ts` and `account-linking.spec.ts` cover the last used method, "Continue as", passkey sign-in, TOTP and backup codes, and email and mock-OAuth sign-ins that end up in one account. `E2E_ACCOUNT_LINKING=explicit` starts the backend in explicit linking mode for that spec's explicit-mode case.
- The example app has a Security screen at `/settings/security` (`TerrenoAccountSecurityScreen`), opened from the profile's **Security** button (`profile-security-link`). It links and unlinks providers, changes the password through Better Auth's `changePassword`, adds and removes passkeys, turns two-factor on with backup codes, and signs out other sessions. The profile's "New Password" field, which sent `password` to `PATCH /auth/me` (refused since 57.17.0), is gone; the "Current password" field an email change needs stays.
- e2e: `account-security.spec.ts` joins the cross-site bearer run. It links the mock OIDC provider and unlinks it (the password still signs in), turns on two-factor and signs in with a saved backup code, adds and removes a passkey through the virtual authenticator, signs out a second browser's session (which then gets 401), and changes the password (the old one is refused, the new one signs in). `profile.spec.ts` opens Security from the profile in the cookie-mode run.
- The hosted Terreno MCP server moves to `https://mcp.terreno.app/mcp`. The README, docs, and `create-terreno-app` now use it. `https://mcp.terreno.flourish.health/mcp` keeps serving for at least one more release; update `.cursor/mcp.json`, `.mcp.json`, and `claude mcp add` registrations as described in `docs/how-to/set-up-terreno-mcp.md`.
- Card, MarkdownEditor, the admin shell, and the admin filter drawer switch to the narrow layout below the desktop floor (1024pt) instead of 768pt. Admin home and the example sync debugger stack their side-by-side panes below that floor. Demo headers and stories read the live window width instead of a one-time viewport check. `isSupportedDesktopWidth` reports that floor. `ADMIN_FILTER_MOBILE_BREAKPOINT` is 1024.
- `useLoginController` maps a cancelled sign-in (`AUTH_CANCELLED`, or a message of "auth cancelled"
  / "authentication cancelled") to an info notice. A wrong email or password
  (`INVALID_EMAIL_OR_PASSWORD`, `INVALID_PASSWORD`, `INVALID_EMAIL`, or those messages on a response)
  is `passwordError` on the login screen instead of the error banner. Continuing a remembered email
  account that has a usable address sets `continuingAccount` and opens the password step.
  Canceling that step, or canceling two-factor, clears `continuingAccount` and sets the form
  password back to empty so the next account does not keep the previous password.
  `account_not_linked` notices name the original method and, when that method is known, offer
  "Sign in with {method}". The two-factor failure message tells the user to enter the code their
  app shows now. `TerrenoLoginScreen` passes the email that started the challenge as
  `accountLabel`. Pass `initialTrustDevice={false}` to start "Trust this device" unchecked;
  otherwise the inline challenge keeps the authenticator default (checked).
- `@terreno/rtk` `generateBetterAuthSlice`: `logout()` no longer clears the session before the server answers. The session stays in the state until `authClient.signOut()` finishes (`signOutTimeoutMs`, default 10 seconds), and then it is cleared. Meanwhile the new `isSigningOut` state (`selectBetterAuthIsSigningOut`) is true; `isLoading` is left alone, so a navigator gated on it keeps its screen. Before, a login screen that opened at once could find the still-live session and sign the user straight back in. A sign-out that fails or times out checks the session first. A session that is still live, or a cookie or native session the server cannot be asked about, stays signed in, and `error` is set to `SIGN_OUT_FAILED_MESSAGE` ("Couldn't sign out. Check your connection and try again."). A web bearer client, which drops its token before the request leaves, ends signed out. The global `auth/logout` action (a refused session) now ends signed out even when the sign-out request fails. With `apisToReset` (57.17.0), `logout()` purges the cache when the session clears, not when it is dispatched: a purge at dispatch refetched every mounted screen mid-sign-out, and a refetch that could not reach the server answered 401 and signed the user out even though the sign-out failed. A failed sign-out keeps both the session and the cache. The global `auth/logout` action still purges at once (only the first of several in flight) and again when the session clears. A sign-in for another user that lands while a sign-out is in flight is kept; a sign-out that started signed out asks `getSession` first, so a restore of the session it revoked is cleared. Show `selectBetterAuthIsSigningOut` on the sign-out control and `selectBetterAuthError` after a failed sign-out.
- `@terreno/ui`: `SyncStatusBanner` no longer flashes "Offline" while the sync socket first connects or during brief drops. The badge appears only after `isOnline` stays false for `offlineGraceMs` (default 3000 ms) and hides as soon as the client reconnects. Pass `offlineGraceMs={0}` to show it immediately, as before.
- `LoginScreen` matches the login redesign. Method pills sit above the email form. Returning users
  see a continue-as list, with other methods behind "Sign in another way". Edit removes a remembered
  account from this device; a signed-in session cannot be removed there. A remembered email opens a
  password step (`continuingAccount`). A wrong password is `passwordError` on the password field.
  `error` is a banner, and one `notice` (info, warning, or error) replaces it. The submit button
  reads "Sign in". `TwoFactorChallengeScreen` titles the authenticator step "Enter your code" and
  the backup step "Use a backup code", checks "Trust this device" by default for an authenticator
  code (`initialTrustDevice={false}` starts it unchecked), and shows the `error` string it was
  given. `OAuthButtons` `appearance="pill"` and
  `SocialLoginButton` `variant="outline"` render the same neutral pill.

### Deprecated

- `installTerrenoDevConsoleLogger` moves to `@terreno/syncdb` (also `@terreno/syncdb/devConsoleLogger`) and takes `{baseUrl}`. The `@terreno/rtk` export is a deprecated wrapper that keeps working with no arguments.
- `terreno-mcp-local` adds `get_client_state`, which inspects either the RTK Query store or a SyncDB client and returns a `layer` field (`rtk`, `syncdb`, `syncdb+rtk`, or `none`). `get_rtk_state` is now a deprecated alias for one release and returns the same wrapped response. `terreno state` uses the new tool.

### Fixed

- `@terreno/admin-frontend`: an admin record no longer stays on its loading spinner when the organization switcher settles on a default organization after the record's request started. `useAdminApi`'s `useListQuery` and `useReadQuery` now carry the organization in the query argument, so the switch fetches the new organization's entry instead of waiting on one that was never requested. A read-only user record's `roles` field also no longer requests `GET /rbac/roles`, which staff without `rbac:read` (such as an operator viewing a user) were refused with 403; it lists the assigned role names instead.
- The admin user security header clears the previous user's name and email while the next user's record loads, so a recovery action is not confirmed under the wrong identity.
- `@terreno/api` answers a malformed JSON request body with 400 `Malformed request body` instead of 500 `Internal server error`. `apiErrorMiddleware` now converts body-parser client errors with the new `bodyParserErrorToAPIError` helper and keeps the parser's status: an oversized body returns 413 `Request body too large`, and an unsupported charset returns 415 `Unsupported request body encoding`. The parser's message is in `detail`. These errors are logged at `warn` and are not sent to Sentry.
- `@terreno/api`: a Better Auth password reset no longer gives a social-only account a JWT password. `onPasswordReset` now copies the new password to the app User's passport hash only when that User already has one (the same rule as `terreno/set-password` and `change-password`), so an account that signed in only with a provider cannot then sign in at `POST /auth/login`, which has no second factor. A dual-enrolled account still gets its JWT password replaced, and every matching app User's `tokenEpoch` is still bumped, so outstanding JWT refresh tokens and MCP credentials stop working after any reset.
- Terreno's Better Auth password reset sync to the app User's JWT password now also reads the new password from the parsed body of the Better Auth endpoint being served, so direct `auth.api.resetPassword` calls and the email-OTP and phone-number resets (which send `password`) update the passport hash and bump `tokenEpoch` the same way `POST {basePath}/reset-password` does.
- OpenAPI specs and model metadata from `@terreno/api` no longer mark a field as required when
  its Mongoose `required` is a function. Such a field is only required on some documents, so
  generated SDKs now type it as optional (for example `ConsentResponse.provisionalNote` and
  `GptHistory.text`). Saving still enforces the condition.
- Apps generated by `create-terreno-app` now send web console errors and warnings to the backend, so `read_logs` and `last_error` with the `browser` source see them. The generated `frontend/app/_layout.tsx` calls `installTerrenoDevConsoleLogger({baseUrl})` from `@terreno/syncdb` at startup, and the generated `backend/.env` sets `NODE_ENV=development` so `TerrenoApp` registers `POST /__terreno/browser-logs`. In an existing app, add both lines; see `docs/how-to/set-up-terreno-mcp.md`.
- `create-terreno-app` MCP configs now start `terreno-mcp-local` with `bunx -p @terreno/mcp terreno-mcp-local`. The old `bunx terreno-mcp-local` entry failed in generated apps because no npm package has that name. Generated apps also get a root `.mcp.json` for Claude Code with the same servers as `.cursor/mcp.json`. In an existing app, add `"-p", "@terreno/mcp"` before `"terreno-mcp-local"` in the `terreno-local` args; see `docs/how-to/set-up-terreno-mcp.md`.
- `installTerrenoDevConsoleLogger` no longer logs `Requiring unknown module "<id>"` on the first lazy component load on web (for example `ConsentNavigator` after login). Metro reports the missing split-bundle module to `ErrorUtils` while Expo's web `import()` probes it, and Expo then catches the rethrown error and loads the bundle. The logger now records an `ErrorUtils` error only after the previous handler consumes it. An error that is rethrown and never caught is still logged by the window listeners, and unhandled rejections now include the `Error` stack.
- `@terreno/api`: with `BetterAuthApp` registered, the JWT recovery routes no longer give an account without a JWT password one. `POST /auth/forgotPassword` mails no legacy reset link to such an account (it still answers 202, so the response does not reveal the account), and `POST /auth/resetPassword` (and the `POST /resetPassword` alias) refuses its token with 400 `legacy-password-reset-unavailable` and issues no tokens. Before, a social-only account could reset through these routes and then sign in at `POST /auth/login`, which has no second factor. That account resets through Better Auth instead. Accounts that already have a JWT password reset here as before, and apps without Better Auth are unchanged.
- `terreno_bootstrap_ai_rules` now returns files that `rulesync generate` accepts with rulesync 9. `rulesync.jsonc` and the root rule target `cursor`, `claudecode`, `copilot`, and `agentsmd` (rulesync 9 has no `windsurf` target; Windsurf reads `AGENTS.md`). The single `.rulesync/rules/00-root.md` root rule now covers Claude Code, so the tool no longer returns the `01-claudecode-root.md` `localRoot` rule that rulesync rejected; delete it if an earlier bootstrap left it behind. The instructions run `bunx rulesync@9 generate` instead of the removed `rulesync sync`. The root rule now includes everything `create-terreno-app` writes to `CLAUDE.md` and `.cursorrules` (including the "Adding Features" steps), and the instructions say to delete the superseded `.cursorrules` and to move hand edits to `CLAUDE.md`, `AGENTS.md`, `.claude/rules/`, `.cursor/rules/`, and `.github/instructions/` into `.rulesync/rules/10-project.md` before generating, because `rulesync generate` overwrites or deletes them.
- The MCP server's `terreno_bootstrap` frontend template drops the profile screen's "New Password" field. It sent `password` to `PATCH /auth/me`, which refuses password fields since 57.17.0; change passwords through Better Auth (`changePassword`, or `TerrenoAccountSecurityScreen` from `@terreno/rtk`). The "Current password" field that an email change needs stays.
- `terreno_generate_form_fields` now emits code that compiles against `@terreno/ui`: fields use `title`, `onChange`, and `errorText` (not `label`, `onChangeText`/`onChangeValue`, `error`), dates use `type` (not `mode`), `NumberField` gets `type="number"` and a string value, passwords use `TextField type="password"`, and required fields declare the `errors` state they read. A test type-checks the output against the `@terreno/ui` declarations so prop drift fails CI. The `terreno://docs/ui` form-field example uses the same props.
- `terreno_validate_model_schema` no longer reports "Missing TypeScript interfaces" when the model imports its `Document` type from `src/types/models/` or `src/modelInterfaces.ts`; it still reports a model with no `Document` type.
- The hosted Terreno MCP image now builds the full `@terreno/ui` props data and the versioned docs search corpus, so `terreno_get_component_docs` knows every component and `terreno_search_docs` searches versioned docs instead of only the bundled resources. The `terreno://docs/patterns` resource now shows SyncDB collection CRUD instead of the deprecated RTK pattern.
- `terreno-mcp-local` CDP tools (`read_logs` source `app`, `last_error`, `get_client_state`, `evaluate`, `navigate`) connect to Metro again on Expo 57. The debugger socket now sends the `Origin` header React Native dev-middleware requires, and when another debugger such as React Native DevTools takes the session the status names Metro's close reason.
- `terreno-mcp-local` `database_schema` and `database_query` work under Bun again. They previously failed with `undefined is not an object (evaluating 'mongoose.connection.readyState')` whenever a Mongo URI was found; each call now uses its own short-lived connection.
- `GET /oauth/authorize` accepts a loopback `redirect_uri` (`localhost`, `127.0.0.1`, or `[::1]`) on any port when a registered URI has the same scheme, host, path, and query (RFC 8252 §7.3). The authorization code is returned to the port the client sent. Those three hosts do not match each other, and every other redirect URI must still match exactly.
- Prevented modelRouter array-item PATCH requests with nested subdocument arrays from failing after the first update.
- The example app's native (Android) sign-in now works with the local mock OIDC provider: Better
  Auth's Expo authorization proxy refuses plain-http provider URLs, so example-backend serves that
  proxy for the mock issuer's origin itself while `MOCK_OIDC_ISSUER` is set. The mock provider takes
  `MOCK_OIDC_PORT`, `MOCK_OIDC_ISSUER` and `MOCK_OIDC_REDIRECT_URI`, and
  `example-frontend/maestro/native-social-login.yaml` drives the sign-in on an emulator. See the new
  "Native" section of `docs/how-to/set-up-social-login.md`.
- The `operator` role can find users in the admin panel and open a user's record, and from there their Security screen, in apps that declare an `adminUser` statement (as the example app does). Seeding gives the operator `adminUser:read` (never `write`), and an operator row seeded earlier gains it once through `appliedGrants`. Before this fix, `/admin/config` left User out for operators and `/admin/User/:id` showed a spinner that never finished.
- `@terreno/api`: `OrgsApp` now clears a user's cached permissions when their membership is added, changed, or removed through `POST` / `PATCH` / `DELETE /orgs/:id/members`. Before, a newly attached org-admin could be refused the admin page (no `admin:access`) for up to the 30-second permission cache TTL, and a demoted, suspended, or removed org-admin kept it as long. Disabling (`PATCH /orgs/:id` with `disabled: true`) or deleting (`DELETE /orgs/:id`) an organization, which suspends all of its memberships, now clears the cached permissions of every member too, so the organization's org-admins lose `admin:access` on their next request.
- A server bundled with `bun build --compile` no longer crashes at startup with "tsyringe requires a reflect polyfill". `@terreno/api` now depends on `reflect-metadata` and loads it before the passkey plugin, whose `@peculiar/x509` dependency needs it.
- `@terreno/api`: the account-security reach check (an org-admin or platform operator acting on another user) and the RBAC user-write guard no longer let an actor through because a permission source was down. A failed source drops its grants from the target's resolved permissions, which made the target look less privileged than it is. Both now resolve the target with the new `access.getPermissions({user, requireComplete: true})`, which answers 503 `Permission source unavailable` when a failed source's grants are unknown (grants served from a `"use-stale"` cache still count).
- `@terreno/api`: the RoleManager target-privilege rule (`access.roles.assign`, `unassign`, `previewAssignment`, and `assertCanModifyUser`, used by `PUT /rbac/users/:id/roles`, `POST /rbac/users/:id/roles/preview`, and `@terreno/admin-backend` user writes) now resolves the target user with `requireComplete`. Before, when an additive permission source was down, the target's grants from it were dropped, so the target looked less privileged and an actor without those permissions could change its roles. The check now answers 503 `Permission source unavailable` in that case. `createRoleManager` takes an optional `getTargetPermissions` for this.
- `SocialLoginButton` now follows later changes to its `loading` prop instead of reading it only on
  the first render, so a parent can start or clear the spinner after mount.
- `@terreno/api`: a recovery action that changes something (such as `suspend-membership` under `/orgs/:orgId/members/:userId/security`) now clears the target's cached permissions, so a suspended org-admin loses `admin:access` at once instead of keeping it for up to the 30-second permission cache TTL.
- @terreno/syncdb no longer sends a stream discovery (`GET /sync/streams`) that a `stop()` overtook while it was reading the token. An app that stops syncdb and then signs out (as the example's `logout` does) used to see that request go out with the revoked session and fail with a 401. `createHttpChannel`'s `fetchStreams` takes an optional `{isSuperseded}` checked before the request is sent; a superseded request rejects with the new exported `RequestSupersededError` and reaches nothing.
- `@terreno/ui`: `TextField` now sets its `autoComplete` prop as the input's `autocomplete`
  attribute on web (it was ignored before). Native rendering is unchanged. The prop also accepts
  `"email"`, `"new-password"`, and `"username webauthn"` (passkey autofill).
- Because the hint now reaches the browser, `autoComplete="off"` takes effect on web and turns
  autofill off for that field. The example app, `create-terreno-app`, and the MCP bootstrap
  templates switch their email fields from `"off"` to `"username"` (login) and `"email"`
  (sign-up).
- `Field type="password"` still defaults to `"current-password"`; pass `autoComplete="new-password"`
  (also through `TapToEdit`) on fields that set a new password. The example admin set-password
  fields now do.
  `SignUpScreen` password fields default to `"new-password"` and `LoginScreen` password fields to
  `"current-password"` unless the field config sets its own.
- `LoginScreen` names each email and password input by its field label for screen readers,
  instead of the generic "Text input field".
- `Avatar` takes keyboard focus only when it is editable (`status="imagePicker"`), so a display
  avatar, such as the one on a remembered-account card, is no longer an empty tab stop.

## [57.19.2] - 2026-10-26

Upgrade note: [`mcp-server/src/docs/upgrades/57.19.2.md`](mcp-server/src/docs/upgrades/57.19.2.md).

57.19.0 and 57.19.1 were tagged but never published to npm (the publish gate failed before the release notes had merged). This release contains everything from both.

### Added

- `@terreno/test` gains the test helpers Flourish built and proved in its own suites:

  - `waitUntil` / `waitForCalls` to poll a condition instead of sleeping, and `freezeTime` to
    freeze `Date.now()`, `new Date()`, and Luxon together.
  - `authWithToken` for a supertest agent with a pre-minted token (no login round-trip),
    `expectAPIError` for `APIError` bodies, and `assertStrictResponseProperties` to fail on any
    response field outside an allowlist.
  - Opt-in `mock.module` registrars for Cloud Tasks (with `drainTasks`), SendGrid, Twilio, Expo
    push, GCS, Google auth, and the `@terreno/api` notifiers, plus `createMockLanguageModel` for
    the AI SDK.
  - `@terreno/test/expo/*`: `registerExpoTestEnvironment`, `renderWithTerreno`, in-memory auth
    token storage, and a module-alias mocker for Bun + Expo tests. `example-frontend` now uses it.
  - `terreno-test-shard` (weighted test sharding) and `terreno-test-hygiene` (AST lint for leaky
    or flaky Bun test patterns, with a baseline) CLIs.
- Testing skills for Terreno apps, installable with the other agent skills: `terreno-test-setup`
  bootstraps backend (Bun + in-memory Mongo), frontend (Bun + React Native Testing Library,
  Playwright), and mobile (Maestro) test setups; `terreno-backend-tests`,
  `terreno-frontend-tests`, and `terreno-mobile-tests` cover writing tests for each. New how-to:
  [Set up tests in a Terreno app](docs/how-to/set-up-app-tests.md).
- `@terreno/ui` loading skeletons: `Box` and the container components (`Card`, `EditableCard`, `ChartCard`, `Scorecard`, `Page`, `SplitPage`, and the charts) take `loading`, `loadingComponent`, `loadingAnimation`, and `loadingLabel` props. New `Skeleton`, `SkeletonText`, `SkeletonCircle`, `SkeletonCard`, `SkeletonList`, and `SkeletonGroup` components support `pulse`, `shimmer`, or no animation and respect reduce-motion. `withLoading(Component, options)` adds the props to custom components. See [Show loading skeletons](docs/how-to/show-loading-skeletons.md). (#1571)
- Published packages now include the repository `CHANGELOG.md` in their tarballs. (#1632)

### Changed

- `@terreno/cli` and `@terreno/mcp` require Bun `>=1.4.4`. 1.4.4 patches the Brotli decoder (CVE-2026-111497). CI, `example-backend`, and `mcp-server` images pin that release. `oven/bun:1` and `oven/bun:1-slim` can still resolve to an affected release, and `bun build --compile` embeds the builder's Bun binary. New apps from `create-terreno-app` get `oven/bun:1.4.4-slim`. Existing apps should set that tag in their Dockerfile and rebuild. See [Upgrade Terreno](docs/how-to/upgrade-terreno.md).

  EAS build profiles stay on Bun 1.3.10. That pin is part of the Expo fingerprint, so changing it forces a native rebuild. Those profiles remain on an affected Bun release until that rebuild is scheduled.

### Fixed

- `create-terreno-app` did nothing when run through its package bin (`bunx create-terreno-app`,
  `npx create-terreno-app`): the entry check compared the module URL with the unresolved
  `node_modules/.bin` symlink. It now resolves the path first.
- `@terreno/test` now installs and imports outside the monorepo. `supertest`,
  `@types/supertest`, and the `mongodb-memory-server` packages moved from
  `devDependencies` to `dependencies` (57.17.0 failed with `Cannot find package
  'supertest'` on import), and the published tarball no longer ships test files.
- `registerSimpleMongoPreload` now passes `TERRENO_TEST_MONGO_LAUNCH_TIMEOUT_MS` (default 60s) to
  `mongodb-memory-server`, so a cold `mongod` start no longer fails at the library's 10s default.

## [57.18.0] - 2026-10-25

### Added

- Vercel hosting: `example-backend` runs on Vercel Functions (exported `http.Server` with Socket.IO, full Bun bundle), and `example-frontend` and `demo` deploy as static Expo exports. CircleCI deploys all three to the `terrenolabs` Vercel team alongside Cloud Run and Netlify. See `docs/how-to/deploy-to-vercel.md` and `docs/how-to/vercel-function-websockets.md`.
- `@terreno/rtk`: `useSocketConnection({transports})` chooses the Socket.IO transports (default unchanged: polling, then websocket). Use `["websocket"]` on hosts without session affinity, such as Vercel Functions.
- `@terreno/syncdb`: `createSyncDb({socketTransports})` does the same for the default socket transport.
- New `deploy-vercel` agent skill.

### Fixed

- `@terreno/syncdb`'s tests now cover the debug-recorder paths (replay failures, retries, rate-limit and auth nacks, batch sends, stream join/leave/skip, cursor migration, tombstone compaction, snapshot-batch fallback, `forceResync`, and subscribe catch-up), so the 95% coverage gate passes again on Bun 1.4.4, which counts the lines of debug event objects that never run without a recorder.

## [57.17.0] - 2026-10-23

Upgrade note: [`mcp-server/src/docs/upgrades/57.17.0.md`](mcp-server/src/docs/upgrades/57.17.0.md).

### Breaking

- `PATCH /auth/me` now requires `currentPassword` when the body changes the email to a different mailbox (casing-only changes and an unchanged email echoed back still need none). A missing or wrong password gets 403 and nothing is saved; a user with no password (for example GitHub-only) gets 400 and must set one through the reset flow first. The password is checked against the passport hash, which counts toward its `limitAttempts` lockout, or against the Better Auth credential when `BetterAuthApp` is registered (new `authOptions.verifyBetterAuthPassword`, wired by TerrenoApp, and `verifyBetterAuthCredentialPassword`). After a change the old address gets a `sensitive: true` notice through `authOptions.sendMail` with the new address partially masked and no links. Clients that let users change their email must collect and send `currentPassword`; the example frontend, `create-terreno-app`, and the MCP bootstrap profile screens now show a "Current password" field when the email is edited. See [Changing the email on PATCH /auth/me](docs/reference/api.md#changing-the-email-on-patch-authme).
- `PermissionSource.failClosedWhenDenyUnknown` now defaults to `true`. When a source's `getGrants` fails for a user this process has no last-known deny posture for (a new instance, or the posture was evicted), permission checks throw 503 `Permission source unavailable` instead of resolving local roles without the source's `deny`. Behavior after a successful fetch is unchanged. Add `failClosedWhenDenyUnknown: false` to app sources that never return `deny` (additive-only role or permission mappings) to keep their old outage behavior. The built-in organization membership source already sets it. See [RBAC permission sources](docs/reference/api.md#rbac-permission-sources).
- With RBAC (`accessControl`), changing another user's `email`, `disabled`, `betterAuthId`, `githubId`, or `emailVerified` now requires the new `user:updateIdentity` permission in addition to `user:update`. This applies to modelRouter, sync, MCP, instance actions, and AdminApp `PATCH` and bulk-patch. Writes without it get 403 `Missing user:updateIdentity permission`. Newly seeded `admin` roles include it and `superadmin` gets it through `*`. `seedDefaults` does not update an `admin` role that is already stored, so existing deployments must add `updateIdentity` to that role's `user` actions (for example with `PATCH /rbac/roles/admin`) to keep RBAC admins able to edit user emails and disable users. Legacy `admin: true` users and self-writes are not affected. See [RBAC user identity writes](docs/reference/api.md#rbac-user-identity-writes).

### Added

- `attach-pr-media` agent skill. It uploads local screenshots and recordings to one shared secret gist with only the `gh` token and posts Markdown that embeds them in the pull request, for sandboxes where `/opt/cursor/artifacts/` is unavailable. `verify-ui-changes` now points to it. Install with `npx skills add TerrenoLabs/terreno --skill attach-pr-media` or from the `terreno` Claude plugin.
- `BetterAuthConfig` takes `options` and `plugins`. `options` passes any other Better Auth option (for example `emailAndPassword.requireEmailVerification`, legacy `password.{hash, verify}`, or `databaseHooks`), deep-merged over Terreno's defaults with arrays replaced and explicit values winning. `plugins` are appended after `bearer()` and mount under `basePath`. Apps no longer need to replace `BetterAuthApp` to reach them. (#1578)
- `BetterAuthConfig.oauthHandoff: {webOrigins, callbackPaths?}` lets a web app on another site finish a social or generic OAuth sign-in in bearer mode without cookies. When the OAuth callback creates a session and redirects to one of `callbackPaths` (exact paths written in normal form, default `["/"]`; the query is free) on one of `webOrigins` (exact `http(s)` origins), the redirect carries `#ott=<token>` in its URL fragment: a single-use token that expires in three minutes and is stored hashed. `POST {basePath}/one-time-token/verify` exchanges it once for the session and the `set-auth-token` header. Neither the handed-off callback redirect nor verify sets a session cookie on the API's origin. App schemes, relative paths, the API's own origin, and origins that only `trustedOrigins` allows get no token. Clients cannot mint one (`GET /one-time-token/generate` is refused), and no response sends a `set-ott` header. Start the sign-in with a top-level navigation to the new `GET {basePath}/oauth-handoff/start?provider=<id>&callbackURL=<url>` (optional `errorCallbackURL`): it sets the OAuth state cookie first-party on the API's origin and redirects to the provider, so the callback works when the browser blocks third-party cookies. It answers 400 when `Sec-Fetch-Dest` is set and is not `document`, so only a page navigation can start a sign-in. It works for social and generic OAuth providers, and answers 400 with no redirect unless `callbackURL` is one of `callbackPaths` on one of `webOrigins`, `errorCallbackURL` (optional) is on one of `webOrigins`, and `trustedOrigins` allows both. With the default `["/"]`, any other return page is refused. An unknown provider or one that cannot start sends the page back with `error=provider_not_found` or `error=sign_in_failed`. Terreno's opt-in `rateLimit` puts `{basePath}/oauth-handoff/*` and `{basePath}/one-time-token/*` in the auth bucket. Unset by default, which adds no `/one-time-token` or `/oauth-handoff` routes.
- `signInSocialWithHandoff({client, provider, callbackURL?, errorCallbackURL?})` starts a social or generic OAuth sign-in for a `createBetterAuthClient({webAuth: "bearer"})` web client. It stores a random nonce in `sessionStorage` and navigates the page to the server's `GET {basePath}/oauth-handoff/start` with `handoff=<nonce>` on the callback URL. It throws on native and in cookie mode.
- `completeBetterAuthOAuthHandoff({client})` finishes that sign-in on the return page. When the URL has `#ott=<token>` and a `handoff` equal to the stored nonce, it removes both from the URL with `history.replaceState`, then exchanges the token at `{basePath}/one-time-token/verify`, and bearer mode stores the `set-auth-token` that comes back. A token without a matching nonce is removed and never sent. Other query and fragment parts stay, and `?error=` is left for the app. It resolves `true` only when a token was stored. Await it at startup before session reads, other query handling, and Sentry. The server needs `oauthHandoff: {webOrigins, callbackPaths?}`. See [Social sign-in in bearer mode](docs/how-to/configure-better-auth.md#social-sign-in-in-bearer-mode).
- `createBetterAuthClient` takes `webAuth: "bearer"` for web apps whose frontend and API are on different sites. On web it stores the `set-auth-token` header from sign-in, sends `Authorization: Bearer` on every Better Auth call including `getSession`, and sends no cookies. `signOut()` clears the token before its request, and a successful `getSession` with no session clears it unless a newer token was stored meanwhile. The token lives in `localStorage` under `${storagePrefix}_bearer_token`, or in the `bearerStorage` you pass (for example `window.sessionStorage` on shared devices). The default stays `"cookie"`, and native is unchanged. The web origin must be in the server's Better Auth `trustedOrigins`. See [Frontend and API on different sites](docs/how-to/configure-better-auth.md#frontend-and-api-on-different-sites).
- `getBetterAuthBearerToken({storagePrefix?, bearerStorage?})` reads that stored token without a network call.
- `GPTChat` takes `showHistory` (default `true`). Pass `false` to leave out the history sidebar so the chat panel uses the full width on narrow and phone layouts.
- modelRouter actions can opt into MCP with `mcp: {name, description?}`. The action becomes a tool on `/mcp` that takes `{id, ...body}` (instance) or the body alone (collection), runs the action's own permission chain including RBAC `access`, and gets `req.isMCPRequest === true`. Actions also accept `unwrapResponse: true` to send the handler's return value as the REST body instead of `{data: …}`. See [modelRouter actions → MCP tools](docs/explanation/model-router-actions.md#mcp-tools).
- `TerrenoApp` `mcpOAuth: {enabled: true}` turns on an OAuth 2.1 authorization server for `/mcp`, so Claude.ai connectors and ChatGPT apps can connect to apps that sign in with Terreno JWTs. It is off by default. It serves RFC 9728 and RFC 8414 discovery, the authorization-code flow with PKCE S256 and an app-hosted consent screen, rotating refresh tokens with reuse detection, and revocation. Revoking a token family writes an `McpOAuthRevokedFamily` tombstone that `McpOAuthToken.issue` honors, so concurrent refreshes and code replays cannot leave a live token. Dynamic client registration (public clients, redirect hosts allowlisted) is a separate opt-in, `dynamicClientRegistration: true`; without it, the app creates `McpOAuthClient` documents itself. With `mcpOAuth` on, `/mcp` answers unauthenticated requests with a `401` `WWW-Authenticate` challenge. See [Enable MCP OAuth for a JWT app](docs/how-to/enable-mcp-oauth.md).
- `getCurrentRequestContext()?.credential` records how the caller authenticated: `"jwt"`, `"better-auth-session"`, `"mcp-service-token"`, or `"oauth"`. Permission functions and hooks can use it to keep broad access (such as an admin bypass) to the user's own session and away from delegated agent tokens. `extractAuthFromHeaders` returns the same `{user, credential}` pair for MCP mounts. See [Request credential](docs/reference/api.md#request-credential).
- `useTerrenoChat` takes a `tokenSource` option. Each chat request reads its `Authorization: Bearer` token from that source, else the one registered with `setTokenSource`, else the built-in JWT source, and sends no `Authorization` header when there is no token. JWT apps behave as before.
- `useMCPTools` takes a `tokenSource` option. The MCP transport reads its `Authorization: Bearer` token from that source, else the one registered with `setTokenSource`, else the built-in JWT source, before every MCP request instead of capturing one token per fetch. When the source has no token as a fetch starts, the hook connects without authentication, as JWT apps do today.
- `createOfflineMiddleware` takes a `tokenSource` option. With a non-JWT source (that option, else the one registered with `setTokenSource`), queued mutations are tagged with the source's `getUserId()` instead of `state.auth.userId`, so the middleware works without an `auth` slice. They replay only while that same user is signed in, with `Authorization: Bearer` from the source's `getToken()` (omitted when there is no token). The offline slice gains an optional `lastUserId` (with `setLastUserId` and `selectLastUserId`): the last user id the source confirmed, refreshed on the first action, on rehydrate, on `onAuthChange` and on reconnect. A session read that fails while offline therefore still tags new mutations, and when the `offline` slice is persisted with redux-persist, mutations made after an offline launch are tagged with the persisted user. Until a read in the running app confirms that persisted id, those mutations carry `userIdConfirmed: false` (new optional `QueuedMutation` field, with the new `resolveUnconfirmedMutations` and `dropUnconfirmedMutations` actions): a read that returns a user keeps them only if it is the same user and no auth change or source swap happened since, and any auth change drops them (even for the same user), so they survive only when the reconnect read confirms them first. syncdb's `betterAuthAdapter` fires `onAuthChange` on the session's first successful load, which after an offline launch happens once the network returns, so that event drops offline-launch writes the reconnect read has not confirmed yet. The one remaining risk needs the signed-in user to change while no running instance of the middleware observes it (for example in another browser tab sharing the persisted `offline` slice) between an unconfirmed write and the next launch's first read. On the token-source path, a sign-out reported by the source, `auth/logout`, or the Better Auth slice's `betterAuth/logout` clears the queue, conflicts and `lastUserId`, and discards writes still waiting on a user id read and any replay in progress. A reconnect with no readable user, or a user switch during a replay, keeps the remaining queue for a later reconnect, and a mutation still waiting on a user id read gets no user (so it never replays) if the user changes first. JWT apps behave as before.
- `useSocketConnection` no longer requires `getAuthToken`. Without it, the hook reads the token source: the new `tokenSource` option, else the one registered with `setTokenSource`, else the built-in JWT source. The handshake re-reads the token on every connect and reconnect, and when the source's `onAuthChange` reports a different token the hook reconnects with it (with no token it disconnects). When the server rejects the handshake token, the hook calls `refresh()` once and reconnects; a second rejection before a successful connect stops reconnecting and calls `onConnectError`. Passing `getAuthToken` keeps the previous behavior.
- `@terreno/rtk` reads request tokens from one registered token source. Call `setTokenSource(authProvider)` once at startup with the same syncdb `AuthProvider` the app builds for `createSyncDb` (for example `betterAuthAdapter(betterAuthClient)`). `getTokenSource()`, `jwtTokenSource`, and `isJwtTokenSource()` are also exported. Without a registered source, rtk keeps using the JWT tokens in storage, so JWT apps change nothing.
- `emptySplitApi` sends the registered source's token.
- `betterAuthAdapter` takes a `getBearerToken` option. When it returns a token, `getToken` uses it without calling `getSession()`; a null, empty or throwing getter falls back to `getSession()` as before. Pair it with `getBetterAuthBearerToken` from `@terreno/rtk` for web apps in Better Auth bearer mode. `getUserId`, `onAuthChange` and `refresh` are unchanged. See [createSyncDb configuration](docs/reference/syncdb.md#createsyncdb-configuration).
- `WhatsNewBanner` in `@terreno/ui` shows non-blocking release notes, such as "What's new
  in 57.16.2", until the viewer opens or dismisses it, then hidden until a newer release. See
  [Show release notes with WhatsNewBanner](docs/how-to/whats-new-banner.md).
- The example app's what's new banner lists the 10 most recent `CHANGELOG.md` releases.
  `bun run whats-new:generate` writes them, `changelog:assemble` refreshes them on each
  release, and CI fails through `bun run check:whats-new` when they are stale.
- `BannerButton` accepts an optional `testID`.

### Changed

- `RealtimeApp` uses the Better Auth instance of a `BetterAuthApp` registered on the same `TerrenoApp`, so Better Auth socket sessions work without building a second instance and passing `betterAuth`. An explicit `betterAuth` option still wins. (#1576)
- An explicit `betterAuth` option without a `userModel` now gets the `RealtimeApp`'s (else the `TerrenoApp`'s), so its sockets resolve to the app user instead of the Better Auth id. (#1576)
- The Better Auth socket handshake creates the app `User` on first contact, as the REST session middleware does, and refuses disabled users. (#1576)
- A `RealtimeApp` registered without its own `userModel` uses the `TerrenoApp`'s, for JWT and Better Auth sockets alike. Socket authorization then reads the user from the database instead of the token's claims, and the revalidation sweep disconnects disabled or deleted users, as `TerrenoApp({realtime})` already did. (#1576)
- create-terreno-app: generated backends no longer build a second Better Auth instance for `RealtimeApp`; it uses the registered `BetterAuthApp`, so `BetterAuthConfig` `options` and `plugins` apply to sockets too. (#1594)
- create-terreno-app: generated frontends register the syncdb Better Auth adapter from `store/syncdb.ts` with `setTokenSource` before the store is built, and the generated SDK uses `@terreno/rtk`'s `emptySplitApi` (`openapi-config.ts` `apiFile: "@terreno/rtk"`). `store/betterAuthApi.ts` and its forked base query are no longer generated. Generated web clients still use Better Auth's session cookie. RTK requests now get rtk's retries, and a 401 that survives one session refresh signs the user out (`auth/logout`); the fork never did. To move an existing generated app over: export `authProvider` from `store/syncdb.ts`, call `setTokenSource(authProvider)` in `store/index.ts`, set `apiFile: "@terreno/rtk"` in `openapi-config.ts`, run `bun run sdk`, delete `store/betterAuthApi.ts`, and import `useGetVersionCheckQuery` from `@terreno/rtk` if the app used it.
- The example backend seeds its staff modal and patient banner announcements as drafts, so a
  fresh database (local dev or a PR preview) no longer interrupts sign-in. Publish them from
  **Admin → Announcements** to try them.
- `@terreno/feature-flags` evaluation diagnostics are off unless `FEATURE_FLAGS_DEBUG=true` (they were on unless set to `"false"`), are written at `debug` level instead of `info`, and no longer include the requesting user's value for a field rule.
- Lifecycle skills now own a PR after every push: Brew, Taste, the planning loop, taste-sweep, and the repository skills that push (fix-conflicts, respond-to-review, update-dependencies, release, track-upstream-expo, implement-ready-for-dev) keep fixing red CI and answer every review-bot comment, then escalate to the human as `BLOCKED` after three failed fix rounds instead of leaving the PR red. See `references/push-ownership.md`.

### Fixed

- `BetterAuthApp` stores Better Auth users, accounts, sessions, and verifications in the mongoose connection's database (the `dbName` passed to `mongoose.connect`) instead of the connection string's default database. Apps that connect with a `dbName` different from the URI's database should copy the `user`, `account`, `session`, and `verification` collections into the `dbName` database when upgrading.
- A Better Auth session whose app `User` has `disabled: true` no longer authenticates on REST: `req.user` stays unset, so protected routes answer 401, matching JWT and MCP. Better Auth's own routes, such as sign-out, still work. (#1577)
- The `TerrenoApp` rate limiter resolves `.`/`..` path segments (including `%2e` forms) before choosing a bucket, so dot-segment variants of Better Auth sign-in, sign-up, and password-reset paths are charged to the auth bucket, and dot-segment paths no longer get the health/openapi/swagger skip.
- Request logging redacts credential fields under any key name and at any depth in request bodies and query strings (for example `currentPassword`, `idToken.token`, `client_secret`, `code_verifier`, and OAuth `code`), not only five top-level keys. `TerrenoApp` now honors `loggingOptions.logRequests: false`, which was previously ignored.
- Better Auth apps are no longer logged out on their first RTK Query request (#1217). With a registered non-JWT token source, `emptySplitApi` sends no `authorization` header when the token is null, and dispatches `auth/logout` only when a 401 survives one `refresh()` and retry.
- `betterAuthAdapter` no longer reports a failed session read as a sign-out. When `getSession()` rejects or returns a non-401 `{error}` envelope, `getUserId()` answers with the user id the server last confirmed instead of null. Before, going offline between a session-atom emission and the syncdb client's follow-up read cleared the client's current user, paused sync, and made `mutate()` throw "requires start() to have resolved an authenticated user" until the next sign-in.
- `betterAuthAdapter` keeps the newest confirmed user id. A session read that started before a sign-out or user switch and resolves after it no longer restores the previous user, and neither does a session-atom emission that repeats the cached session (a refetch start, or the value a new `onAuthChange` subscriber receives on subscribing). A later failed read therefore cannot revive a signed-out identity or report the wrong user.
- `betterAuthAdapter` treats a 401 session-atom emission as a sign-out, the same as a 401 from `getSession()`: it clears the confirmed user id and fires `onAuthChange`. Before, the subscribe path ignored it like a network failure and kept the previous user.

## [57.16.2] - 2026-10-13

### Fixed

- Light-mode primary button labels, icons, and loading indicators are white again,
  including on disabled primary buttons. (#1567)

## [57.16.1] - 2026-10-12

Upgrade note: [`mcp-server/src/docs/upgrades/57.16.1.md`](mcp-server/src/docs/upgrades/57.16.1.md).

### Added

- `terraform/modules/terreno-backend` provisions one Terreno backend on Cloud Run: Artifact Registry, a least-privilege runtime service account, empty Secret Manager secrets, and a websocket-safe service (session affinity, 3600s timeout, one minimum instance). Set `github_deploy` for a keyless GitHub Actions deployer. See [Deploy backend to Cloud Run](docs/how-to/deploy-backend-to-cloud-run.md#manage-with-terraform).

### Changed

- `terraform/` now holds only reusable modules. Terreno's own GCP deployment (example backend, jobs worker, hosted MCP server) moved to `infra/flourish/`, which uses the shared modules through a symlink; CI stages a dereferenced copy for Infra Manager. No infrastructure changes: resource addresses are unchanged.

### Fixed

- `TextField` and `TextArea` on web no longer drop a typo fix made within half a second. The
  oscillation guard used to suppress any change that undid the previous one within 500ms, so
  typing a character and backspacing it right away put the character back. Changes the user
  types, deletes, pastes, drops or undoes (judged by the DOM input event's `inputType`) now
  bypass the guard. Spellcheck replacements, IME composition and changes with no input event
  stay guarded.

## [57.15.0] - 2026-10-11

Upgrade note: [`mcp-server/src/docs/upgrades/57.15.0.md`](mcp-server/src/docs/upgrades/57.15.0.md).

### Changed

- SyncDB bootstraps and reconciles every stream through one `POST /sync/snapshot/batch` request
  per round instead of one `GET /sync/snapshot` per stream. A reconnect with nothing new now costs
  2 requests however many collections the app syncs. The client sends the next round while it
  writes the current one and writes rows in chunks of 500 so the UI keeps responding. Clients fall
  back to per-stream paging against servers without the batch route. The web IndexedDB persister
  no longer serializes the whole store once per transaction: it serializes once per write.

## [57.14.0] - 2026-10-11

Upgrade note: [`mcp-server/src/docs/upgrades/57.14.0.md`](mcp-server/src/docs/upgrades/57.14.0.md).

### Changed

- `@terreno/syncdb` now pages snapshot streams side by side instead of one at a time, so cold
  start no longer costs one sequential round trip per stream. Reconcile, subscribe catch-up,
  `forceResync` and wipe re-bootstrap run up to `snapshotConcurrency` streams at once (new
  `createSyncDb` option, default 6; `1` restores the old behavior). Each stream now runs one pass
  at a time: a subscribe catch-up queues behind a pass that started before the room join, and a
  force resync waits for the stream's in-flight pass before purging it, so a concurrent pass can
  no longer mark a purged stream bootstrapped over rows it never paged. A new how-to,
  [Use syncdb correctly](docs/how-to/use-syncdb-correctly.md), lists the library behavior
  apps have to handle.

## [57.13.0] - 2026-10-10

Upgrade note: [`mcp-server/src/docs/upgrades/57.13.0.md`](mcp-server/src/docs/upgrades/57.13.0.md).

### Added

- Agent UI rich replies: a block document can now hold a `stepper` (− value + that calls a host action and gets the replacement stepper back), a `checklist` (ticks with an "n of m" counter, local or sent to a host action), a `gallery` (2–6 photos), a `list` (titled rows with portrait thumbnails), a card `eyebrow`, and a `copy` button action that writes a block's text to the clipboard on the device. See [Add a stepper callback](docs/how-to/agent-ui-blocks.md#add-a-stepper-callback), [UI blocks](docs/reference/blocks.md), and [Agent UI blocks](docs/explanation/agent-ui-blocks.md).
- `@terreno/blocks` exports the stepper, checklist, gallery, list, and copy action types, `blockPlainText`, `stepperElementIds`, `checklistElementId`, `COPY_TARGET_TYPES`, and the error codes `OUT_OF_RANGE` and `COPY_TARGET_INVALID`. `blocksPromptSection` takes `richBlocks`, `stepperActions`, and `checklistActions`; `validateBlocks` takes the two action lists. The Sunday roast golden document is `blocks/src/fixtures/golden/sunday-roast.yaml`.
- `@terreno/ai` adds the opt-in host actions `scaleStepperHostAction` and `toggleChecklistHostAction`, `findAgentBlock` for reading the block the agent wrote from the stored history, and `runBufferedChatTurn` for one chat turn without HTTP. A host action can set `handles: "stepper" | "checklist"` and `logResponse: false` (the returned block stays out of the `ui_action` log). `uiBlocks.richBlocks` controls which blocks the prompt offers.
- `@terreno/ui` `BlocksView` renders the new blocks with Terreno components. `DataTable` has right-aligned `number` and Luxon `date` cells, and the `table` block uses them. `MarkdownView` tables get theme borders, a bold header, and sideways scroll. `Box` takes `accessibilityState` and `accessibilityLiveRegion`. `Image` uses `alt` as its accessible label.
- The example app generates a stored photo library once (`bun run photos:generate`, Vertex Imagen), gives the agent a `findPhotos` tool, serves `GET /photoLibrary/:id/url`, and registers `scaleStepper` and `toggleChecklist`. `bun run blocks:smoke` checks that a real model writes the roast reply, and skips without a model key.
- `@terreno/api` exports `createRouteRateLimitMiddleware({name, max, windowMs, store?, keyBy?})`, a fixed-window limit for one route that works without `TerrenoApp` `rateLimit`. See [Rate limiting](docs/how-to/rate-limiting.md). (#1499)
- `@terreno/admin-backend` `DocumentStorageApp` takes `access: "authenticated"` to open document storage to every signed-in user. Non-admins only see their own `users/<userId>/` folder under `folderPrefix`; admins keep the whole prefix. `uploadRateLimit` limits uploads per client IP (or `keyBy`). A `folderPrefix` without a trailing slash gets one, and a missing bucket lists as empty. (#1499)
- `@terreno/admin-frontend` `DocumentStorageBrowser` takes `backButton` and shows upload errors inline, including a 429 "Upload limit reached" message. (#1499)
- `@terreno/ui` `SegmentedControl` takes `size="sm"` (28px, sized to its labels). (#1499)

### Changed

- The admin Roles screen shows one row per resource, with that resource's actions as badges, instead of one badge per `resource:action`. Custom permissions list before model permissions. Badges are green for read actions, amber for writes, and red for destructive actions (`delete`, `destroy`, `remove`). Saved role data is unchanged. (#1540)
- Behaviour change: hosts with `uiBlocks` on get the new rich blocks (`checklist`, `gallery`, `list`, card `eyebrow`, and `copy`, plus `stepper` when a host action has `handles: "stepper"`) in the chat system prompt by default. A native build released before them shows an error banner for a reply that uses them. Set `uiBlocks.richBlocks: false` to keep the old catalog until those builds update; the prompt is then unchanged from before, even with a stepper action registered. Validation accepts the new blocks either way. See [Keep the old catalog for shipped native builds](docs/how-to/agent-ui-blocks.md#keep-the-old-catalog-for-shipped-native-builds).
- `DataTable` columns with `columnType: "number"` now right-align their cells and header, and `columnType: "date"` cells format an ISO string or `Date` as Luxon `DATE_MED` (date only, local zone). Values that are already formatted strings show as before. Use `customColumnComponentMap` to keep the old look.
- `Image` with `alt` now sets it as the accessible label and makes the image its own screen-reader element.
- `table` blocks show column names with underscores as spaces, size to their rows, and show at most 10 rows before the body scrolls.
- The `neutral500` theme primitive is now `#949494` (was `#9A9A9A`), so extra-light text meets contrast guidelines. Disabled surfaces, dark borders, the away status, and new `create-terreno-app` projects pick up the new gray. Apps that set their own `neutral500` with `setPrimitives` are unaffected. (#1544)

### Fixed

- On web, an open toast no longer blocks clicks on the rest of the page at the same height.
  The toast's `SafeAreaView` and the `Toast` layout wrapper span the full width (up to 900px)
  around the visible toast and swallowed clicks there. Both now use `pointerEvents: "box-none"`,
  so only the visible toast is interactive.
- `Tooltip` no longer shows up in the top-left corner and blocks the screen when its trigger measures as zero-sized or off-screen. When the trigger measurement is invalid or the ref cannot be measured, the tooltip hides and logs `console.error`. Measurements left over from an earlier show are ignored. (#1490)
- `Tooltip` on web no longer mounts a full-screen layer over the app while it is open.
  The bubble now renders into `document.body` with `position: fixed` instead of through
  the `PortalHost` layer, so nothing covers the page and the content below stays
  clickable. Web tooltips also use `zIndex: 9999`, matching the body-level overlays
  (`Modal`, `DropdownPanel`), so tooltips inside a modal show on top of it. Native keeps
  the `PortalHost` path.

## [57.12.0] - 2026-10-07

Upgrade note: [`mcp-server/src/docs/upgrades/57.12.0.md`](mcp-server/src/docs/upgrades/57.12.0.md).

### Added

- `@terreno/ai` harness: `harness.createTask(def, input, {trace: {scope, tags}, prompts})` writes a scope (tenant, workspace), tags, and prompt versions onto the task's `ObsTrace`; child tasks and subagents share it. `ObsTrace` gains `scope` (indexed with `created`) and `tags`, and the admin trace list filters by `scope`. `rt.runAgent` takes `prompts` and accepts a registry `PromptVersionRef` as `instructions` (its `body` runs, its version is recorded). New subpath exports replace `dist/` deep imports: `@terreno/ai/admin`, `@terreno/ai/harness/{agentLoop,commit,events,internalRuntime}`, and `@terreno/ai/observability/{observabilityApp,localPlugin,promptStore}`. `getProjectModel()` returns the chat `Project` model, and `new AiApp({projects: false})` skips the `/gpt/projects` routes so an app can own a model named `Project`. See [AI harness reference](docs/reference/ai-harness.md#trace-scope-and-prompt-versions). Closes #1533.

### Changed

- Harness task HTTP responses and the task OpenAPI schema omit `lease`. The fencing token stays on the server. Approve, reject, submit, and abort invalidate the same cache tags as the task, approval, and conversation lists (`harnesstasks`, `harnessapprovals`, `harnessconversations`).
- Importing `@terreno/ai` no longer registers the mongoose `Project` model. The `Project` export is a lazy proxy and is deprecated: the first use of `Project` or `getProjectModel()` registers the model. Statics, `new Project(...)`, and `instanceof Project` still work. The proxy is not the model (`Project !== mongoose.models.Project`, `Object.keys(Project)` is empty, and reading `Project.prototype` throws). Use `getProjectModel()`.

### Fixed

- Web `SplitPage` desktop child columns scroll vertically again. The corner radius and clip sit on the pane, so `overflow: hidden` no longer blocks the column `ScrollView`. A child with `height: "100%"` stays within the visible pane and can scroll internally. Narrow web pager pages use the measured pane height, so that same full-height child can scroll internally while the page still clips its rounded corners. Labeled pager previous and next controls sit in fixed slots in a row under the column, and the column uses the height left after that row and its spacing. `desktopChildrenMinWidth` horizontal scrolling, the list column, and native `SplitPage` are unchanged.

## [57.11.0] - 2026-10-05

Upgrade note: [`mcp-server/src/docs/upgrades/57.11.0.md`](mcp-server/src/docs/upgrades/57.11.0.md).

### Added

- `@terreno/ai/harness/jobsRunner`: `JobsRunner` runs durable harness phases as `@terreno/jobs` jobs (`terreno.harness.phase`) on every instance, for multi-instance deploys such as Cloud Run. The task lease decides who commits, so duplicate or late jobs are harmless. `@terreno/jobs` is an optional peer; importing `@terreno/ai` never loads it. Adds `HarnessTask.claims` (default 0, no migration). See [Run the harness on multiple instances](docs/how-to/run-harness-on-multiple-instances.md).
- `@terreno/api` can manage one Slack workspace with `SLACK_BOT_TOKEN`: `createSlackPrivateChannel` creates a private channel, invites member ids, and posts an optional first message; `inviteSlackUsersToChannel` adds staff to a channel the bot already belongs to; `postSlackMessage` posts as the bot; `findSlackChannelByName` resolves a visible channel name to its id.
- `@terreno/syncdb` query windows: `queryCollections` config, `client.queryWindows`, and the `useWindowQuery` hook (plus generated `use{Collection}Window` hooks) run server-filtered, paged list queries (`where`, `sort`, `pageSize`, `fetchNextPage`, `refetch`, `hasMore`, `total`) over a shared, deduplicated entity table. Overlapping windows store each row once and update it once; each window lists only its own members. `fullSync: true` adds windows to a collection that still snapshot-syncs.
- `useQuery` / `useEntityIds` accept the same Mongo-style `where`, string sort specs, and `limit` for local queries.
- Window refetches learn the route's `maxLimit` and pipeline page requests with a `console.warn` instead of silently truncating.
- `modelRouter` list requests that filter on a field missing from `queryFields` now return a 400 naming the field, model, and allowed fields (`meta.allowedQueryFields`), checked before query validation so the filter can never be silently stripped. syncdb raises it as `QueryFieldNotAllowedError`.
- `terreno-prd` interviews the app owner and writes a product PRD with measurable success metrics before Grow. Invoke `/terreno-prd` in Cursor, `/terreno:prd` in Claude Code, or `$terreno-prd` in Codex.

### Changed

- `@terreno/ai/harness`: `InProcessRunner` now runs up to 8 claimed tasks at once (new `concurrency` option, default 8), each under its own task lease, and `stop()` waits for all of them. Expect parallel model calls (watch provider rate limits and cost) and more stream-counter transaction retries. Turns of one conversation stay serial. Pass `new InProcessRunner({concurrency: 1})` to keep the previous one-at-a-time behavior. See [AI harness reference → InProcessRunner](docs/reference/ai-harness.md#inprocessrunner).

### Fixed

- Outline `Button`s match solid buttons in width and height. The border width is subtracted from horizontal padding as well as vertical, at the default and `sm` sizes.
- `@terreno/ui` date and table components import `FontAwesome6` from `@expo/vector-icons/FontAwesome6`, so the named export resolves on iOS. The public component API is unchanged.
- Web `SplitPage` navigation IconButtons use the default variant, and detail child columns get a default `md` corner radius with `overflow: hidden`. Pass `childColumnRounding` to override that radius. The list column is unchanged. Native `SplitPage` is unchanged.

## [57.10.1] - 2026-10-04

Upgrade note: [`mcp-server/src/docs/upgrades/57.10.1.md`](mcp-server/src/docs/upgrades/57.10.1.md).

### Breaking

- Security: `GET /files/*gcsKey` (`addFileRoutes`, `AiApp` with `gcsBucket`) now requires authentication and returns a signed URL only for the caller's own upload. Before, anyone could get a signed URL for any stored key, and keys are guessable (`uploads/<userId>/<ms>-<name>`). Another user's file, including for an admin, returns 404 like a missing file, so keys cannot be probed. Send the user's session token with the request; an unauthenticated request now returns 401.

### Added

- Agent UI Asks: the chat agent can pause a turn and ask the user a typed question, then continue with the exact answer. Turn it on with `asks: true` (or `{kinds, approvals, maxFileSizeBytes}`) on `AiApp` or `addGptRoutes`. Asks are off by default: with `asks` unset, tools, the system prompt, SSE events, and endpoints are unchanged. See `docs/how-to/agent-ui-asks.md`, `docs/reference/agent-ui-asks.md`, and `docs/explanation/agent-ui-asks.md`.
- New package `@terreno/blocks`: the shared Zod contracts for asks (input and answer schemas, `validateAskInput`, `validateAskResponse`, stable error codes, `ASK_LIMITS`), simple cards (`toSimpleCard`, `resolveButtonAnswer`), the compact surface, the headless endpoint bodies, and JSON Schema documents plus fixtures (`@terreno/blocks/schemas/*`, `@terreno/blocks/fixtures/*`) for native clients such as a Swift watch app.
- Five ask kinds, each a client-side `ask_<kind>` tool: `choice` (select one, or select many with an optional Other text answer), `confirm`, `markdown` (edit a draft), `form` (a few typed fields, one submit), and `files` (upload images or documents the model reads in the same turn, as data URLs or `fileId`s from `POST /files/upload`).
- Server-enforced approval: with asks on, a host tool marked `needsApproval: true` runs only after the user approves a server-made `confirm` ask. `asks.approvals` sets that ask's text per tool name. With asks off, such a tool never runs.
- `/gpt/prompt` accepts `askResponse` and `surface: "full" | "compact"`, and streams `{ask}` and `{askResolved}` events plus `pendingAsk` on `{done}`. `GptHistory` stores the pending ask. With `chat` options that turn asks on, `addGptHistoryRoutes` (and `AiApp`) adds `GET /gpt/histories/pendingAsks` and `POST /gpt/histories/:id/turn`, which run a turn to completion and return JSON for clients that do not read server-sent events.
- `@terreno/ui`: `GPTChat` shows asks as an `AskCard` in the transcript (`GPTChatMessage.ask`, `onAskSubmit`, `askErrors`, `resolveAskFiles`). New `AskCard` and `SimpleAskCard` components. `Button` has a new `wrapText` prop that wraps a long label onto centered lines instead of overflowing its container.
- The example app's AI screen answers asks end to end, and the example backend runs a scripted keyless demo agent (`terreno-demo-agent`) when no model is configured, so asks can be tried without an API key.
- Agent UI blocks: a chat reply can be one YAML document of headings, metrics, charts, tables, and actions. Turn it on with `uiBlocks` on `addGptRoutes`. The model is told its whole reply is that document. After the text, the route checks it and sends `{blocks}` before `{done}`. `repair: true` runs one repair call. See `docs/how-to/agent-ui-blocks.md`, `docs/reference/blocks.md`, and `docs/explanation/agent-ui-blocks.md`.
- `@terreno/blocks` adds `parseBlocks`, `validateBlocks`, `blocksJsonSchema`, and `terreno-blocks validate`. Charts and tables read inline rows or a `ref` dataset. `AIService.generateBlocks` returns one validated document at temperature 0.
- `@terreno/ai` stores chart rows on `AIDataset` via `registerAiDataset`. `GET /gpt/datasets/:id` is owner-only and can bucket, downsample, or paginate them. `POST /gpt/actions` runs a named host callback after an owner check and a payload check.
- `@terreno/ui` `BlocksView` paints a document. `GPTChat` `uiBlocks` renders assistant messages through that view, including a spinner while the reply is still streaming.
- The example backend registers `exportDataset` and a `todoStats` tool that stores open and completed todo counts. The example AI tab loads `ref` charts and posts callbacks.
- `html` blocks are opt-in (`uiBlocks.html` on the server, `allowHtml` on `GPTChat` or `BlocksView`). The server strips scripts, event handlers, forms, frames, and links, then stores the cleaned document. The client draws it in a sandboxed frame only after the reply finishes.
- `callout`, `image`, and `details` render as a banner, an image, and an accordion. An `https` image loads only when its host is in `uiBlocks.imageHosts`.
- A reply that omits an actions block `id` gets one before it is stored. A block document written in the same step as a tool call is kept when the turn would otherwise have no text. The chat receives the document after that fill, repair, and HTML sanitizing, so an invalid draft is not shown. `{replace: "text"}` is sent only when text was already streamed and then changed. A validation banner names the field path once the reply has finished.
- Example-backend registers `accessControl: access` on `ObservabilityApp` and seeds optional `aiObservabilityViewer` and `aiObservabilityOperator` RBAC roles that demonstrate read-only and full observability access without auto-assigning them to users.
- `@terreno/ai` ships local prompt versions, nested traces, evaluators, datasets, experiments, and a review queue through `ObservabilityApp`, with the admin screens in `@terreno/admin-frontend`. Prompts, datasets, and experiments have one writer. Traces and scores fan out to every registered sink (local Mongo, Langfuse, or OTLP). Six RBAC resources cover read-only, reviewer, and operator access. See `docs/how-to/observe-llm-calls.md`.
- `@terreno/ai/harness` runs phased tasks on Mongo that survive a process crash. Each checkpoint and its trace span commit in one transaction. Tasks can wait for a person, retry, abort from the bottom up, and stay pinned to the definition version they started with. `defineTask`, `defineAgent`, and `defineTool` describe the work; approvals have their own permissions and an admin inbox. See `docs/how-to/build-a-durable-workflow.md`.

### Fixed

- `GET` and `DELETE /files/*gcsKey` find uploads by their full key. Express 5 passes the wildcard as path segments, so a key with slashes, such as the `uploads/<userId>/<ms>-<name>` key every upload gets, returned 404.

## [57.9.0] - 2026-10-03

Upgrade note: [`mcp-server/src/docs/upgrades/57.9.0.md`](mcp-server/src/docs/upgrades/57.9.0.md).

### Added

- `@terreno/ui` can compose operations dashboards with scorecards, comparison sparklines, multi-series line and area charts, donut center labels, previous-period bar overlays, chart-card headers, and spanning dashboard items.
- File uploads can be turned off with the `file-uploads` feature flag. `POST /files/upload`, document storage uploads, and chat attachments return 403 when the flag is off. The example app hides the upload controls. A missing flag leaves uploads enabled.
- `/gpt/prompt` rejects client-only attachment URLs (`blob:`, `file:`, `content:`, `ph:`) with `400` before streaming. With `fileStorageService` configured, `data:` attachments are uploaded and history stores the storage `url` plus `gcsKey`; later turns send the model signed URLs.
- `/gpt/prompt` saves the turn before streaming, sends a first `{historyId, started: true, streamId}` event, and persists partial reply text about every second with `status: "streaming"`. The finished reply is saved with `status: "complete"`; a failed one keeps its partial text with `status: "error"`.
- New `GET /gpt/histories/:id/stream` re-attaches to an in-flight reply after a reload or remount (`offset` skips text the client already shows). The example app reopens the last chat after a reload and resumes its live reply.
- `store-assets` agent skill for Expo apps. It keeps a simulator/emulator dev client in sync with the native fingerprint (downloading a matching EAS build or starting one), captures App Store and Google Play screenshots on store-sized devices with Maestro flows that log in through the `@terreno/ui` LoginScreen, and renders the Play feature graphic and 512×512 icon from a repo's `storeAssets.config.json`. Install with `npx skills add TerrenoLabs/terreno --skill store-assets` or from the `terreno` Claude plugin.

### Changed

- `GPTChat` history rows move rename and delete into a three-dot overflow menu. Rename uses an outlined pencil in the dark secondary color; titles truncate before the menu trigger at any sidebar width.
- `GPTChat` shows "Scroll to bottom" only when content sits below the viewport, never in an empty chat.
- The `GPTChat` composer grows with long text up to 200px, then scrolls. `TextField` / `TextArea` accept `maxHeight` to cap `grow`.
- Generated images in `GPTChat` offer copy-image and (web) download. Copying an image-only reply copies the image instead of text.
- `FilePickerButton` opens an anchored dropdown instead of a modal. On web, **Document** now opens the file picker, and both options return `data:` URLs instead of `blob:` URLs.

### Fixed

- Web toasts now render above open modals and remain correctly centered in statically exported apps instead of inheriting a zero-width server-rendered viewport.

## [57.8.0] - 2026-10-02

Upgrade note: [`mcp-server/src/docs/upgrades/57.8.0.md`](mcp-server/src/docs/upgrades/57.8.0.md).

### Added

- `@terreno/announcements` imports a versioned release pack (`pack.yaml` plus one Markdown file per announcement) through idempotent `POST /announcements/import-release`. Imports default to drafts; pass `publish: true` to publish on import. Re-importing the same product, release version, channel, and slug updates the existing row, and a matching soft-deleted row is restored. Admin auth or `ANNOUNCEMENTS_UPLOAD_TOKEN` can call the route. Request bodies for the import and for impression and click events are strict Zod schemas.
- `SplitPage` accepts opt-in web layout props. `desktopChildrenMinWidth` keeps one or two desktop children at least that many pixels wide and scrolls horizontally when the row is tighter. `narrowViewportChildLabels`, `narrowViewportSelectionActive`, `narrowViewportSelectionKey`, and `narrowViewportListButtonLabel` replace the dotted narrow swiper with a labeled pager. `narrowBelowWidth` uses the narrow layout at or below that pixel width; omit it to keep `isNarrowViewport()`. Native `SplitPage` ignores these props. `IconButton` accepts `backgroundOpacity` to tint only the button background.

### Changed

- CircleCI `publish-release` compiles every lockstep package once and publishes them in parallel instead of recompiling and retesting each package in turn. Tagged commits already passed CI on master. Releases drop from 25+ minutes to about 4.
- `deploy-demo` runs alongside `publish-release` instead of after it.
- `scripts/ci/netlify-deploy.sh` passes `--no-build`, so Netlify deploys no longer rerun the root `netlify.toml` docs build (about 3.5 minutes per demo and frontend deploy).

### Deprecated

- `isMobileDevice` is deprecated. Call `isNarrowViewport` instead. The old function stays exported and returns the same result until it is removed.

### Fixed

- `DropdownPanel` now anchors to its trigger rather than to the row around it. The measured wrapper stretched to fill its container, so the panel opened at the start of that row — visible whenever the trigger is not at the start edge, such as a right-aligned button or a right-to-left layout, where the panel appeared on the opposite side of the screen.
- `/gpt/prompt` sends each generated image once. Image-output models no longer duplicate the SSE `image` event and saved content part, and image-only responses save empty text instead of the `(image)` placeholder. `GptHistory` prompt `text` is now required only when the prompt has no `content` parts.

## [57.7.0] - 2026-09-28

Upgrade note: [`mcp-server/src/docs/upgrades/57.7.0.md`](mcp-server/src/docs/upgrades/57.7.0.md).

### Changed

- CircleCI is now the only continuous deployer for the Netlify demo, example frontend, and docs sites and for GCP terraform, Cloud Run backend/tasks, and MCP. The GitHub Actions deploy workflows are disabled for rollback only, and CircleCI deploy jobs fail instead of skipping when `terreno-netlify` or `terreno-gcp` is missing a value. CircleCI deploys record GitHub Deployments (same environment names as before, plus `docs` and `mcp-production`) when the `terreno-github-deployments` context holds `GITHUB_DEPLOYMENTS_TOKEN`.
- `@terreno/ui`'s `Filter` is now `DropdownPanel`, reflecting that it is a general compositional dropdown (trigger + anchored panel + optional Apply/Clear/Cancel footer), not a filter-only control. `Filter` and `FilterProps` stay exported as deprecated aliases until Terreno 58; the `FilterSelectMenu` / `FilterBoolean` / `FilterAccordion` / `FilterChangesBadge` controls keep their names.
- `DropdownPanel` no longer runs off screen. The panel right-aligns to its trigger when a left-aligned panel would cross the right viewport edge, clamps to an 8px screen margin, flips above the trigger when there is no usable room below, and scrolls its body (footer pinned) when the content is taller than the space available. `align` and `maxPanelHeight` override the automatic behavior, and `computeDropdownPanelLayout` is exported for callers that position their own panels.
- `DropdownPanel` renders through the `TerrenoProvider` portal host on native, so the panel is no longer clipped inside scroll views or cards. Without a host it falls back to the previous inline overlay.
- `DropdownPanel` triggers are now styleable: `triggerVariant` (any `Button` variant), `applyButtonVariant`, `triggerSize` on labeled triggers, `fullWidth`, and `renderTrigger` for a fully custom trigger.
- `bun run prepush` now runs the local mirror of every CI job the branch triggers, using the CircleCI path-filter mapping. That covers package `test:coverage` plus the new-file LCOV gate, `ui` types, example-backend and example-frontend tests, every `repo-policies` step, rulesync drift, and the typedoc API reference. It runs every step even after a failure and prints a summary. Use `--dry-run` to see the plan and `--all` to run everything.
- New `bun run check:test-isolation` blocks new `mock.module` calls in shared Bun test suites (see `docs/explanation/test-isolation.md`).
- The lifecycle plugin now makes one commit per task after Roast `PASS` with no bookkeeping commits, keeps pushes out of Pick and Roast, has Pick list edge cases before coding, has Roast run the CI-equivalent package gate, and has Taste merge `master` only when the PR conflicts, a failure traces to base drift, or the branch is merge-ready.
- Taste invoked directly by a human now repeats bounded reactions (at most 3 fix pushes and 3 hours of waiting) until `PASS`, `BLOCKED`, or `FAIL` instead of returning `PENDING`, and a directly invoked Brew starts Taste as its next stage.

## [57.6.1] - 2026-09-25

### Fixed

- `modelRouter` array subroutes now return a structured `400` error when the requested field is not an array, after preserving consumer update authorization hooks, instead of throwing an iterable `TypeError`.

## [57.6.0] - 2026-09-24

Upgrade note: [`mcp-server/src/docs/upgrades/57.6.0.md`](mcp-server/src/docs/upgrades/57.6.0.md).

### Added

- `sendToSlack` accepts `mentionUserIds` (Slack member IDs) so incoming webhooks can @-mention people. Names and emails in the message text do not notify anyone. New helpers: `formatSlackUserMention`, `normalizeSlackUserId`, and `lookupSlackUserIdByEmail` (optional `SLACK_BOT_TOKEN` with `users:read.email` to resolve an id from email and store it on the staff/user record).
- Add full SyncDB support to `terreno-mcp-local`: inspect debugger and local-store
  state, capture/compare/merge snapshots, mutate or directly edit local entities,
  flush the outbox, reconcile/resync, resolve conflicts, retry failures, and
  exercise offline transitions. State-changing operations require
  `TERRENO_MCP_EVAL=1`; returned state redacts sensitive fields.
- Add `@terreno/cli` (`terreno`) for docs search, codegen (syncdb, RTK SDK, models, routes, screens, forms, admin), bootstrap, unified backend/browser/Metro/app logs, Redux/RTK state inspection, opt-in CDP evaluation/navigation, Bun 1.4 WebView automation and screenshot proof, read-only database tools, OpenAPI `api list|call|request`, and `generate rest-cli` to scaffold an app CLI from a backend spec.

### Changed

- Terreno moved to the `TerrenoLabs` GitHub organization. The repository is now `TerrenoLabs/terreno`, the roadmap board is `github.com/orgs/TerrenoLabs/projects/1`, and package `repository` URLs, docs links, and plugin/skill install commands (`/plugin marketplace add TerrenoLabs/terreno`, `npx skills add TerrenoLabs/terreno`) point at the new location. Old `FlourishHealth/terreno` URLs redirect.
- Every tsconfig builds on TypeScript 6 without `ignoreDeprecations`. Node packages (`@terreno/api`, `ai`, `admin-backend`, `announcements`, `api-health`, `comms`, `feature-flags`, `jobs`, `test`, and the `admin-spa` server plugin) now compile with `module: nodenext` to ES2023 CommonJS instead of ES5. Their dynamic `import()` stays a real ESM import, so `loadMigrations` can load migration files by `file://` URL from compiled `dist/`. Frontend libraries (`ui`, `admin-frontend`, `rtk`, `syncdb`) emit ES2022 with bundler resolution and ship declaration maps. `@terreno/test` no longer publishes its compiled Bun tests. `create-terreno-app` scaffolds drop `ignoreDeprecations` and `moduleResolution: node`, and the generated backend moves to TypeScript 6. See `docs/explanation/typescript-configuration.md`.

### Fixed

- Framework Mongoose models added in 57.3 and 57.4 now use `Terreno*` model names
  without changing their MongoDB collections, preventing collisions with consumer
  models such as `Notification`, `Membership`, and `Job`. Admin UI keys and
  `admin<ModelName>` RBAC resources keep the pre-namespace names. JWT recovery
  routes can be disabled with `authOptions.passwordReset`, `emailVerification`,
  and `legacyResetPasswordRoute`.

## [57.4.0] - 2026-09-22

Upgrade note: [`mcp-server/src/docs/upgrades/57.4.0.md`](mcp-server/src/docs/upgrades/57.4.0.md).

### Added

- CircleCI Playwright now shards `admin-home`, `admin-form`, `admin-table-search-filter`, `admin-table-bulk-actions`, `admin-custom-screens`, and `admin-comms-back` alongside `admin`.
- CircleCI now runs `admin-backend-ci` and `admin-frontend-ci` (lint, compile, 95% coverage) when those packages change. Use `bun run admin-frontend:test` and `bun run admin-backend:test` from the repo root.
- `@terreno/admin-frontend` now ships `adminRequest`, a native `fetch` helper (timeout, JSON/`FormData`, credentials) for admin RPC that is leaving RTK `injectEndpoints`.
- Example admin Todos now allow admin delete, and Playwright covers Todo create → edit → delete on embedded `/admin` and SPA `/console`.
- Built-in admin String-`_id` model CRUD can now run windowed local-first through
  `@terreno/syncdb`: REST supplies membership, TinyBase supplies live rows,
  create/update/delete use the durable outbox, bulk patch stays server-side, and
  `ConflictSheet` resolves admin-loaded records. The embedded example and
  standalone admin SPA demonstrate Bearer and same-origin cookie hosts.
- `GET /admin/config` model meta includes `adminBroadcast` (always) and `syncCollection` when the app sync registry has `adminBroadcast: true`. `AdminProvider` accepts optional `syncDb`. `AdminModelTable` then uses REST membership + a live TinyBase overlay with a visible Refresh control; hosts that pass only `api` keep the RTK list. Refresh treats RTK `refetch` error envelopes as failures, drops in-flight Refresh when list params change, and toasts rejected `hydrateWindow` calls. Fetch-RPC mutations invalidate mounted comms, scripts, and configuration queries just like their RTK counterparts.
- `BetterAuthConfig.disableRateLimit` turns off Better Auth's built-in limiter on a throwaway in-process seed instance. Preview container seeds that create several users no longer 429 on the fourth signup when `NODE_ENV=production`.
- `@terreno/ui` now ships owned-SVG `LineChart`, `BarChart`, `AreaChart`, and `DonutChart`
  plus an eager `DashboardGrid` for wrapping caller `Card`s. Charts use `react-native-svg`
  and private d3 helpers — not `victory-native`. Each chart sizes itself to its container
  and clips to it, so a chart never widens the card it sits in, and `height` covers the whole
  chart including its tick and tooltip rows. `bun run ui:charts:compare` diffs actually
  rendered gallery PNGs against `demo/rendered-snapshots/` (not JSON snapshots).
  Conditional `DashboardGrid` children no longer reserve blank cells, and an open chart
  tooltip now updates or closes when live data changes.
- `create-terreno-app` — unscoped npm CLI (`bunx create-terreno-app` /
  `npm create terreno-app`) that scaffolds a deployable full-stack Terreno app.
  Published in lockstep with `@terreno/*`; generated scaffolds pin
  `^<create-terreno-app version>` on Terreno dependencies.
- **@terreno/ui `DataTable`**: optional server-side search and column filters emit
  modelRouter-shaped query params via `onQueryChange` and `buildDataTableListQuery`
  (web per-column `Filter` popovers; native Filters sheet).
- **@terreno/admin-frontend `AdminModelTable`**: adopts DataTable filter/search UI;
  list search still uses `q`; choice filters support multi-value `$in`. Admin list
  URLs use `qs` bracket serialization so nested filters work with any RTK base query.
- **@terreno/admin-backend**: `parseAdminListFilters` accepts choice `{$in: string[]}`
  and escaped-literal text `{$regex, $options: "i"}` while rejecting extra operators.
  Optional choice filters auto-enable an **Empty** option (`__empty__` wire sentinel → Mongo
  `null`) when the Mongoose field is not required; explicit `allowEmpty` overrides.
  Empty and Empty-plus-value filters remain normalized when combined with toolbar search.
- **@terreno/api**: OpenAPI query validation accepts choice scalars, `{$in: [...]}`, and
  the empty sentinel alongside enum values. Nested query operators reject extra keys and
  executable regex patterns; `queryFilter` can remove consumed wire keys with `undefined`.
- **@terreno/ui `buildDataTableListQuery`**: single concrete choice values emit scalar
  equality (validator-friendly); empty-only and empty+concrete use `$in` with `__empty__`.
- **@terreno/ui `Filter`**: new `iconOnly` and `triggerSize` props render a compact
  icon trigger for dense chrome; DataTable column headers use it.
- **@terreno/ui `DataTable`**: single-column filter popovers no longer duplicate the
  popover's own Clear with a per-field **Clear filter**; the boolean per-field clear
  now appears only where one surface hosts several filters.
- **@terreno/ui `DataTable`**: date range filters use date inputs, so entering a
  calendar date filters immediately and either bound works on its own. Previously the
  datetime input emitted nothing until an hour and minute were also entered. The **to**
  bound now closes the chosen UTC day instead of landing on midnight, so rows recorded
  later that day stay in range.
- Opt-in append-only `AuditEvent` log. Register `AuditApp` and set `audit: true` (or
  `{redact: ["ssn"]}`) on `modelRouter` so successful HTTP CRUD and array mutations
  persist redacted changed-field diffs. Default redaction includes compound keys such as
  `tokenHash`. AdminApp writes the same collection when the plugin is registered and omits
  each model's `hiddenFields` / `excludeFields`; RBAC uses
  `persistRbacAuditToAuditEvent`. List/read is admin-only at `GET /audit-events` and
  `/admin/audit-events`; create/update/delete over HTTP return 405. Persist is
  fire-and-forget; a non-24-hex `actorId` (including 12-character strings mongoose would
  accept) is dropped from the event instead of dropping the event. Update/delete snapshots
  run only when `audit` is on, and a throwing `toJSON` does not fail the mutation. Set `GCP_TASKS_AUDIT_QUEUE` and `AUDIT_TASKS_URL` to enqueue Cloud Tasks
  instead of writing Mongo on the request. Default retention is forever; `retentionDays`
  adds a Mongo TTL index on `created`. See `docs/how-to/audit-log.md`.
- # GCP durable-jobs worker infrastructure

  Infra Manager now owns the example Cloud Tasks queue `terreno-example-jobs-v2`, the
  private `terreno-backend-example-tasks` Cloud Run service, the
  `terreno-backend-runtime` API identity (sole queue enqueuer / jobs-invoker
  `actAs`), and the `terreno-jobs-invoker` OIDC callback identity. CD deploys
  matching PR tags for the API and tasks services. The example API still uses
  `MongoJobRunner` until a follow-up selects `JOBS_RUNNER=gcp-cloud-tasks`. The
  example image compiles `@terreno/jobs` before `@terreno/admin-backend`.
- `GPTChat` accepts an optional `mascot` React node from the consumer. Terreno does not
  ship a default character. The node renders on an empty chat and hides once messages
  exist. The empty state (mascot plus suggested prompts) stays centered in the chat
  panel inside a scrollable message area, and the composer row centers the
  attachment, tools, and Send controls vertically against the input. The example
  consumer bundles four plant-robot mascots and chooses one on each AI screen mount.
- Unattended agents can claim one unstarted GitHub issue labeled
  `status:ready-for-dev`, Pick ⇄ Roast a posted plan, and Brew a draft PR via the
  `implement-ready-for-dev` skill. Pickup skips open linked PRs via GraphQL (not
  `linked:<number>`) and aborts if an untrusted author edits the issue body after
  the label. Dashboard paste lives in that skill's `references/cursor-automation.md`.
  Interactive `/work-github-issues` still requires chat confirmation.
- `@terreno/jobs` adds durable background work for Terreno backends: MongoDB-persisted jobs
  with retries, dead-lettering, cron schedules (IANA timezones), admin list/detail/retry/requeue/cancel,
  and pluggable runners (`MongoJobRunner`, GCP Cloud Tasks, Vercel Queues, custom). Workers start
  only via explicit `startWorker()` — register `JobsApp` on `TerrenoApp`, define handlers, enqueue
  with `getJobsService()`, and choose in-process or standalone worker processes. Admin UI widgets
  ship in `@terreno/admin-frontend`. See `docs/how-to/background-jobs.md` and
  `docs/reference/jobs.md`.
- MongoDB migrations tooling: `terreno-migrate` (`check` / `generate` / `status` / `up` / `down`), `TerrenoApp` `migrations.runOnStart`, admin **Migrations** page, and `example-backend/migrations/`. Admin HTTP is `modelRouter` collection actions `GET /admin/migrations/status` and `POST /admin/migrations/run` (`{data: ...}`), documented in `/openapi.json` under the `adminMigrations` tag. Production wet apply requires `ALLOW_MIGRATIONS=true`. History lives in `terreno_migrations` and is not wiped by seed `--reset`.
- The in-app notification center adds `NotificationsApp` in `@terreno/api` with
  owner-scoped `Notification` and `NotificationPreference`
    models, `getNotificationService().notify()`, `notificationsBeforeSend`, mark-all-read, and
    optional `retainDays` tombstone sweep. `@terreno/ui` provides presentational
  `NotificationBell`, `NotificationInbox`, and `NotificationPreferences` components.
  The example app demonstrates syncdb collections, a todos-header bell that toggles a
  right-side drawer, a full active and archived history page, notification preferences,
  seeded notification examples, todo activity notifications, and a development notify
  route. Inbox list, mark-read, and dismiss (archive via `archivedAt`) use syncdb only;
  `POST /notifications/dev-notify` remains the development send path. `terreno-syncdb-codegen` now accepts hyphenated collection names such as
  `notification-preferences`. Consumers can replace the bell icon and unread bubble with
  `NotificationBell` render props while retaining its layout and accessibility behavior.
- Optional organization management: `OrgsApp` adds `Organization` / `Membership`, org context, isolation filters, and membership-scoped `org-admin` plus operator RBAC. Existing single-tenant apps stay unchanged. Admin hosts get an operator directory, org switcher, settings, and members screens. Newly bootstrapped apps enable an org by default.
- `terreno-pick-roast-loop` drives an approved plan through all actionable Pick/Roast
  cycles without stopping on ordinary engineering failures. It accumulates task, attempt,
  verification, artifact, docs, and risk evidence into one final report. When a genuine
  human decision is required, it first explains the overall plan state, completed work,
  decisive evidence, options and impact, and its recommendation, then asks one exact
  question. The loop excludes Grow, Brew, Taste, and product-CI monitoring. Cursor,
  Codex, Claude Code, and `npx skills` expose the loop.
- `@terreno/announcements` ships `AnnouncementsApp` for admin-managed modal, banner, and feed product updates. Targeting covers staff, patients, and all users, plus custom `audience` segments. Acknowledgements, impressions, frequency caps, minimum-build gates, and CTA click tracking are first-class. Admin screens include a guided overview with aggregate and per-row analytics. Frontend surfaces are `AnnouncementNavigator`, `AnnouncementBanner`, and `AnnouncementScreen` in `@terreno/ui`. See `docs/how-to/product-announcements.md`.
- CircleCI `publish-release` and the GitHub `publish-on-tag.yml` fallback now publish `@terreno/announcements` in lockstep with the other `@terreno/*` packages.
- `SyncConfig.adminBroadcast` (default `false`) is stored on collection registration. When `true`, change-stream `sync:delta` emission also targets `{collection}|admin`. Admin clients join that stream with `sync:subscribe {mode: "window"}` (`createSyncDb({windowCollections})`) and skip `GET /sync/snapshot` paging for those collections. Window subscribe requires admin panel and model-list access. `hydrateWindow` renders REST rows immediately, then refreshes canonical seq/deleted metadata for every requested id through `GET /sync/entities` (unknown ids ignored). AdminApp list/read permissions and `queryFilter` apply to hydrate and live deltas. `{collection}|admin` deltas apply only to ids already in the local window; Refresh is REST + `hydrateWindow`.
- Admin-window sync writes use an explicit `mutationMode: "adminWindow"` marker on `POST /sync/mutate`, `POST /sync/mutate/batch`, `sync:mutate`, and `sync:mutateBatch`. `createSyncDb({windowCollections})` tags matching outbox rows automatically. The server validates the marker together with `adminBroadcast`, admin-window access, and a registered AdminApp write scope, then runs the shared sync executor with AdminApp pre/post hooks (not product `modelRouter` hooks), applying the same permission, stripping, User admin-flag/role gates, and audit semantics as REST. Product clients without the marker keep existing product sync permissions and hooks.
- `@terreno/syncdb` exports `bridgeBetterAuthReactClient`, which adapts a Better Auth
  **react** client to the session-subscription surface `betterAuthAdapter` watches. Without
  it the adapter cannot see the client's nanostore session atom and falls back to polling
  `getSession()`. The example app and the admin SPA both use it.
- `TextField` with `type="password"` now renders a show/hide eye control so users can check what
  they typed. The value starts masked, a disabled field cannot be revealed, and
  `showVisibilityToggle={false}` removes the control. The toggle is reachable in tests at
  `{testID}.visibility-toggle` (override with `testIDs.visibilityToggle`). `Field`, `LoginScreen`,
  and `SignUpScreen` password fields inherit it.
- Dependency updates go through the daily `update-dependencies` skill: one trusted,
  same-repository rolling PR with a landed/failed ledger, a test that imports each
  bumped package, and a freeze on Expo fingerprint changes until a release.

### Changed

- `AdminProvider` accepts host-injected `credentials` and `getAuthHeaders` for native `adminRequest`. The admin SPA uses cookie `same-origin` credentials; the example app sends a Bearer token.
- Admin RPC hooks dual-run: hosts that inject `credentials` / `getAuthHeaders` on `AdminProvider` use native `adminRequest`; hosts that pass only `api` keep RTK `injectEndpoints`.
- Admin panel HTTP script runs enqueue durable job `admin/script` when `JobsApp` is registered.
  The Scripts UI still polls `BackgroundTask`. If runner enqueue throws, the HTTP handler
  marks that `BackgroundTask` failed and returns 500. CLI script runs stay in-process. See
  `docs/how-to/background-jobs.md`.
- CircleCI starts fewer concurrent jobs: repository policies share one `repo-policies` check, Playwright runs five shards instead of one container per spec, and path filters no longer start example-backend / new-file-coverage for unrelated UI, RTK, or e2e-spec-only changes. `repo-policies` uses Node 22.14 for Knip. Require `repo-policies`; treat `e2e-*` shard names as path-filtered (config-only PRs post `e2e-auth`).
- CircleCI uses smaller Docker classes for Playwright e2e shards, skips empty
  Netlify/GCP contexts before `bun install`, and turns off Docker Layer Caching.
- The `terreno-planning` plugin now includes reusable Terreno backend/API, UI, data,
  schema, SDK, admin, prompt-governance, documentation, upgrade, deployment, and UI
  verification skills alongside the lifecycle. It also ships `pre-commit` and
  `ui-verifier` agents. The redundant `commit` and `create-pr` skills are removed in
  favor of Brew. Conflicting or unused Expo skills (`native-data-fetching`,
  `building-native-ui`, `expo-ui`, App Clip, brownfield, Observe, Tailwind setup,
  EAS update insights, and Expo module authoring) are no longer distributed. Taste's
  pre-push gate runs lint, typecheck, and affected tests for every supported host.
  Rulesync now also generates native stop hooks for Cursor, Claude Code, GitHub Copilot,
  and Devin that run repository lint and typecheck, emit each host's blocking JSON
  protocol, and avoid repeated checks on structured Stop-hook retries. Plugin
  `terreno-planning` is `2.8.0`.
- CircleCI Playwright shards now run only when a changed file can reach them. `e2e-prepare` resolves the affected shards with `bun run check:e2e-affected` (import graph with barrel, lazy-registry, and lockfile resolution) and each shard halts before `bun install` when it is unaffected. The gate fails open on anything it cannot resolve. See [circleci.md](../../docs/how-to/circleci.md#e2e-affected-gate).
- The deployed example backend selects `JOBS_RUNNER=gcp-cloud-tasks`, verifies Cloud
  Tasks OIDC on `POST /jobs/execute`, and points each PR preview at its matching
  tasks-service tag. GitHub Actions and CircleCI both deploy that tag, and production
  deploys overwrite env vars so preview `MONGO_DB_NAME` / `PR_NUMBER` cannot stick.
  The API
  process starts the schedule ticker; the tasks service does not. The compiled Cloud Run binary enqueues through the Cloud Tasks REST
  API (`google-auth-library`) because `@google-cloud/tasks` cannot load its JSON
  config from a `bun build --compile` image. Enqueued HTTP tasks set
  `dispatchDeadline` to protobuf `{seconds: 1800}` (REST JSON `"1800s"`) so Cloud
  Tasks does not retry a still-running 30-minute handler at the 10-minute HTTP
  default. The REST client encodes that Duration; the optional `@google-cloud/tasks`
  peer receives the protobuf object. Queue and worker service resources live in Infra
  Manager.
- Grow now ends with a standalone approval brief instead of a 15-line index. It opens
  with a paragraph on where the repository is and where the change takes it, adds
  background on current state when a reviewer needs it, then lays out the idea and the
  plan (tasks, tracer, verification, out of scope, risks). The Decisions table follows
  the plan and now pairs every settled human decision with the question that prompted
  it, so a reviewer can see what was asked as well as what was chosen; it is still
  omitted when grilling settled none. A reviewer should be able to approve from the
  brief alone, without opening the IP, the ticket, or the interview history.
- `implement-ready-for-dev` now Grow-shapes the claimed issue without a chat pause
  (assume answers unless a genuine human gate), then Pick ⇄ Roast, Brew, and Taste
  to a mergeable PR. Dashboard paste is in that skill's `references/cursor-automation.md`.
  There is no separate `autobot-ready-for-dev` skill.
- `new-file-coverage` no longer reruns a package's full test suite when that package's CI already produced LCOV. The 90% new-file gate runs against the package report instead. Remaining reruns use colocated tests, compile `@terreno/*` dist deps only when imported, and coverage-script unit tests run in a separate `coverage-scripts` job.
- Planning Brew titles are `[ticket] Short feature title`. The ticket uses the attached
  Linear id (`[FH-1632]`) or GitHub issue (`[#412]`); the rest names the feature only.
  Titles must not use `feat:` / `docs:` prefixes or lifecycle labels such as
  `IP Approved` and `Task list`.

  PR bodies now preserve the IP's initial justification and a brief overview of its
  intended outcomes. Verification always includes reproducible testing instructions;
  Brew updates that section as testing changes while keeping the rationale and overview
  stable.
- Planning stages and outer loops now close every wait-for-human or done chat with the
  current PR's GitHub Deployment demo URLs as the last visible section when those URLs
  exist. Plugin `terreno-planning` is `2.11.0`.
- Removed the `terreno_bootstrap_app` MCP tool. The only supported scaffold path
  is `bunx create-terreno-app` / `npm create terreno-app`. MCP still offers
  `terreno_bootstrap_ai_rules` for editor rules after the CLI runs.
- Roast no longer asks two unconstrained subagents to each rediscover the repository
  (full-branch diff plus skill catalog). Pick, Roast, and Brew pass a task-scoped
  briefing (`plugins/terreno-planning/references/subagent-briefing.md`): this task's
  criteria, file list, and patch. Roast may spawn at most one UI/runtime verifier when
  this task lists UI files, and must not spawn a conventions reviewer. Installable
  lifecycle skills copy only the plugin references they link.
- Taste records failed tests from the last product-CI run and re-verifies those exact
  local commands before any GitHub push. `prepush` does not substitute for that
  re-verify. Example-frontend now exposes `test:ci` so root `bun run test` includes it.
  Cursor Cloud test mapping lives in `docs/how-to/run-tests-locally.md`. Plugin
  `terreno-planning` is `2.12.0`.
- Taste now runs a repository root's `prepush` package script, when present, in its fresh
  no-context subagent before pushing. Repositories own the exact local gate; when the
  script is absent, Taste retains its affected-package lint, typecheck, and test fallback.
  Terreno's root `prepush` gate runs workspace lint, TypeScript compilation, and full
  Knip/dependency-cruiser static analysis. Plugin `terreno-planning` is `2.10.0`.
- The component demo and documentation site now use distinct Terreno Garden app
  icons. The demo home screen also shows a Terreno Garden banner that flows inline
  with the component grid, filling the first two card slots.

### Deprecated

- `@terreno/admin-frontend`'s `useAdminApi` RTK `injectEndpoints` path and required
  `api` prop are deprecated. Terreno 57 retains them for ObjectId/API-only
  compatibility; Terreno 58 removes them. New admin RPC uses the host-bound fetch
  client, and eligible String-`_id` model CRUD uses windowed syncdb.

### Removed

- The UI component demo no longer includes announcement or in-app notification
  stories. Exercise those surfaces in `example-frontend` instead.

### Fixed

- The `cloud_run_service` Terraform module no longer ignores `template.revision`.
  Ignoring it pinned the live revision name in state, so any structural change
  failed with Cloud Run 409 `Revision named '<name>' with different configuration
  already exists`. The Cloud Tasks queue now also waits on the IAM module so the
  first apply cannot 403 on `cloudtasks.queues.create`.
- `compile-workspace-deps` uses `tsconfig.server.json` when present so
  `@terreno/admin-spa` emits `src/dist` for example-backend coverage.
- Compiled example-backend images (`bun build --compile`) no longer point admin migrations at `$bunfs`. The Docker image copies `migrations/` to `/app/migrations` and sets `MIGRATIONS_DIR`. A missing directory returns 404 `Migration directory not found` instead of a generic 500.
- `test:coverage` and new-file coverage no longer fail when Bun 1.4.2+ exits 1 for bunfig `coverageThreshold` after every test passed. Isolated LCOV merges still enforce the 95% / 90% gates.
- Terraform preview CI now prints Infra Manager `errorCode` / `errorLogs` when
  `previews create` fails, and `terraform-admin` gains `roles/logging.logWriter`
  so Cloud Build can write regional logs.
- Admin Migrations re-enables Dry run / Apply when task polling fails. `terreno-migrate generate` keeps safe index operations as comments in fail-closed stubs that also include unsafe ops.
- `terreno-pick-roast-loop` resumes only Pick or Roast. A stored `next: brew` finishes
  the loop without launching Brew, Taste, or Grow.
- example-backend listens on `PORT` before connecting to MongoDB and attaching
  the Terreno Express app. If that boot later throws, the process closes the
  holder and exits so Cloud Run does not keep a 503 listener. GitHub Actions
  preview deploys overwrite Cloud Run revision secrets, smoke-test the same
  `JOBS_*` env as the revision, rebuild traffic from Ready revisions (omitting
  failed tags), deploy `--no-traffic` without `--tag`, then tag the new revision.
- RBAC permission resolution now keys the in-memory grant cache by user id and
  sorted role names, so promoting a user (for example e2e `setUserAdmin`) takes
  effect on the next `/auth/me` instead of serving a 30s stale set.
- Conflict resolution with **Keep mine** now preserves the admin-window mutation marker
  when cloning a durable outbox row, so its retry retains AdminApp authorization,
  protected-field stripping, hooks, and audit handling.
- `Tooltip` no longer disappears the instant it opens on web. The portal layer that
  renders overlays (tooltips, modals, toasts) declared `pointerEvents: "box-none"` in an
  inline style, which react-native-web drops, so every mounted portal covered the app with
  a full-screen overlay that swallowed hover and press events. The portal layer now uses a
  registered `StyleSheet` style, and `Tooltip` stays off screen until its trigger has been
  measured instead of flashing in the top-left corner.
- `TextField` on React Native Web no longer enters an update-depth loop when
  browser autocorrect alternates controlled values. Web autocorrect/spellcheck is
  disabled, the input handler stays stable, and rapid synthetic A→B→A reversals
  are suppressed without blocking normal typing or delayed backspace/retype.

## [57.3.0] - 2026-09-02

Upgrade note: [`mcp-server/src/docs/upgrades/57.3.0.md`](mcp-server/src/docs/upgrades/57.3.0.md).

### Added

- The lifecycle stages now ship as a Claude Code plugin. Add the marketplace with
  `/plugin marketplace add TerrenoLabs/terreno`, install with
  `/plugin install terreno@terreno-plugins`, then invoke `/terreno:1-grow`. The marketplace
  name is `terreno-plugins` so it does not collide with the plugin name `terreno` (Claude
  Code's installer breaks when those names match). Claude Code takes a
  plugin skill's command from the frontmatter `name`, so its shortened stage names
  (`1-grow` … `5-taste`) ship as a generated copy at `plugins/terreno-claude/`
  (`bun run skills:sync`). Cursor and `npx skills` are unchanged: plugin
  `terreno-planning`, stages `terreno-1-grow` … `terreno-5-taste`.
- The lifecycle stages now ship as a Codex plugin. Add the marketplace with
  `codex plugin marketplace add TerrenoLabs/terreno`, install with
  `codex plugin install terreno-planning --source terreno-plugins`, then invoke
  `$terreno-1-grow`. Codex uses the canonical `plugins/terreno-planning/` tree
  (`.codex-plugin/plugin.json`) and the repo marketplace at
  `.agents/plugins/marketplace.json`. Stage names match Cursor and `npx skills`.
- `TwilioSmsProvider` at `@terreno/comms/adapters/twilioSms` (optional peer `twilio`). Sends
  prefer a messaging service SID over a from-number, require valid E.164 destinations, classify
  Twilio error codes, and store a console deep link on accepted sends. The example backend
  registers the adapter when Twilio env vars are complete.
- `TwilioVerifyProvider` at `@terreno/comms/adapters/twilioVerify` (optional peer `twilio`).
  Starts and checks SMS/email OTP via a Verify service SID, classifies Twilio errors, redacts
  destinations, never stores codes, and marks verification rows non-retryable. The example
  backend registers the adapter when `TWILIO_VERIFY_SERVICE_SID` is set with account
  credentials.
- Admin comms dashboard: filter and inspect delivery logs, retry failed sends (including bulk retry
  with a cap), and view per-provider failure rates. Created and attempt timestamps print in the
  operator locale. List, stats, and bulk retry share a trailing 7-day window when dates are omitted.
  Editing a filter while that window is implicit keeps both date bounds. Push
  `beforeSend` cancel returns `loggedMessageId`. Retry returns the log row created by that send. Routes live on `@terreno/comms`; screens ship in
  `@terreno/admin-frontend` as the `comms` custom screen.
- `describeModel()` and `describeModelForRouter()` in `@terreno/api` walk Mongoose schemas once and expose a canonical `ModelDescription` field graph. OpenAPI (`getOpenApiSpecForModel`), admin `/admin/config` field metadata, and MCP Zod tool schemas now format that graph instead of independently walking `schema.paths` or mongoose-to-swagger. Map fields take their value kind from Mongoose `of` / `getEmbeddedSchemaType()` (not a date fallback).

  Exports include `modelDescriptionToOpenApiSpec`, `modelDescriptionToAdminFields`, and `fieldDescriptionToZodType`. See `docs/explanation/schema-metadata.md`.
- `ExpoPushProvider` at `@terreno/comms/adapters/expoPush` (optional peer
  `expo-server-sdk`). `sendPush` returns one `SendResult` per token, chunks Expo
  payloads, classifies ticket/receipt errors, and polls receipts. `DeviceNotRegistered`
  deactivates `PushToken` rows via `CommsService.deactivatePushToken`. `MessageTooBig` is
  `errorClass: config` and does not deactivate the token. `expo-server-sdk`
  moved off `@terreno/api`. The example app requests notification permission, registers the device token after
  login, and exposes a profile-screen test send (`POST /comms/dev/testPush`) in
  non-production.
- Added `create-github-issue` and `work-github-issues` skills plus a lifecycle
  work-item GitHub form so agents can file pick-ready issues, confirm a plan,
  post it as the Roast contract, then implement with Pick ⇄ Roast.
- Opt-in HTTP rate limiting on `TerrenoApp` via `rateLimit: {}` (memory default; `redis` or `mongo` for shared buckets). Login and related auth routes use 20 requests / 15 minutes; other framework HTTP uses 600 / 15 minutes. Credential-exchange JWT routes ignore a stale access token. Trailing slashes and Express `req.path` drive the auth/api bucket. `trustProxy` defaults off (set `1` on Cloud Run). Omitted `rateLimit` is a no-op until Terreno 58. 429 is `APIError` `code: "rate-limit-exceeded"`. See `docs/how-to/rate-limiting.md`.
- Inbound webhooks on `WebhooksApp`: raw-body capture, HMAC/Stripe/Twilio/SendGrid
  verifiers (SendGrid ECDSA uses the same 300s timestamp window as Stripe), memory or
  Mongo `webhookReceipts` idempotency. `CommsApp` mounts Twilio status/inbound and
  SendGrid Event Webhook routes when passed the same plugin. `recordDeliveryEvent`
  rethrows a failed `CommsMessage` save so webhook claims release. See
  `docs/how-to/inbound-webhooks.md`.
- `terreno_search_docs` and `terreno_get_component_docs` accept an optional
  `version` so agents can search retained docs snapshots for the consumer's
  `@terreno/*` lockstep version. Snapshot component pages match both hyphenated
  camelCase filenames and concatenated generator slugs.
- Pull requests now fail when a newly added workspace `.ts` or `.tsx` implementation
  file is below 90% function coverage or 90% line coverage. Run
  `bun run check:new-file-coverage --base=origin/master --threshold=90` locally.
  The gate reuses each package's `bun test` file arguments so Playwright `*.spec.ts`
  files are not collected. Glob arguments are expanded before spawn so packages such
  as `example-frontend` still collect `*.test.ts` files. Globs that match no files
  are omitted.
- JWT and Better Auth password reset plus email verification: `POST /auth/forgotPassword` (always 202), `POST /auth/resetPassword`, `POST /auth/sendVerification`, and `POST /auth/verifyEmail`. Opt in with `emailVerificationPlugin`, `tokenEpoch`, `authOptions.publicAppUrl` / `sendMail`, and `@terreno/comms` `renderAuthMail`. Better Auth uses the same `publicAppUrl` and `sendMail`. `LoginScreen` accepts `onForgotPassword`. See `docs/how-to/password-reset.md`.
- The `terreno-planning` Cursor plugin (`2.3.0`) adds two outer-loop skills beside the
  five stages: `terreno-planning-loop` walks the approved task list (default Grow once,
  then Pick once — Pick owns the pick-roast inner loop; pass `phases=` to restrict to
  `grow`, `pick`, `roast`, `brew`, and/or `taste`), and `terreno-taste-sweep` finds the
  author's open non-draft PRs that are conflicting or failing and reinvokes Taste until
  each is mergeable or blocked.
- `Popover` in `@terreno/ui` for previewing a document with loading, loaded, and error
  states, an open action, and optional thumbs up/down feedback.
- CI now fails production TypeScript that uses `function` declarations, `Date`/`Date.now()`, `throw new Error`, `console.log`, Mongoose `findOne`, or unsuppressed `as any`. Run `bun run check:source-rules`.
- Upgrade notes format, 0.21.0–0.30.0 backfill, `terreno_get_upgrade_guide` coverage headers, versioning policy, `upgrading-terreno` skill, and changelog links to `mcp-server/src/docs/upgrades/`.

### Changed

- Brew and Taste now discover and observe product CI on every configured host, including
  CircleCI and Buildkite, not only GitHub check runs. Waits use provider-native hooks such
  as `gh pr checks --watch`, `circleci run watch`, and `bk build watch` where available,
  with bounded polling only as fallback. Plugin `terreno-planning` is `2.4.0`.
- Brew and Taste now sleep until async review bots such as Bugbot and CodeQL finish on
  the current head, then continue so they can react in the same invocation. Ordinary
  product CI still uses Taste `PENDING` and the outer loop. Plugin `terreno-planning` is
  `2.2.0`.
- PR GitHub Actions spend fewer minutes on docs, Playwright, Expo fingerprints,
  Maestro, and the example-backend Docker check. Docs previews build only the
  current version (unminified, no local search index) and reuse generated
  TypeDoc/component MDX when the source hashes match. Docusaurus Faster
  (Rspack) is on for PR and `master`; production still builds every versioned
  tree.

  CI pins Bun `1.4.0` instead of `latest`. Playwright e2e compiles the workspace
  once per run and shares `dist/` with the spec shards. Example-backend CI
  compiles `@terreno/*` deps in one process and watches `api/**`. The backend
  Docker check rebuilds only when the image recipe changes; CD still builds
  preview images from source.

  Backend startup now defers sync index creation until after MongoDB connects.
  This prevents import-time Mongoose buffering timeouts from blocking Cloud Run
  containers before they begin listening. The example backend also avoids the
  OpenTelemetry Mongoose patch that deadlocked index creation in Bun-compiled
  binaries, keeps startup logging on Cloud Run's captured stdout instead of a
  blocking network transport, and lets Better Auth-only realtime run without a
  legacy JWT secret.
- Architectural PR review and Maestro web E2E now run on CircleCI. Matching GitHub
  workflows are retained with `on: []` for rollback. Cursor Approval Agent, Bugbot,
  and Security Agent stay on GitHub (Cursor GitHub App automations, not repo
  workflows).
- CircleCI path filters start Netlify and GCP production and PR preview jobs.
  Those jobs skip (exit 0) until `terreno-netlify` and `terreno-gcp` are filled.
  GitHub Actions remains the live deployer in that window. After CircleCI
  secrets exist and a deploy succeeds, set the GHA deploy workflows back to
  `on: []` so terraform is not applied twice. Fork PRs skip CircleCI previews.
  Preview cleanup on PR close uses GitHub `preview-cleanup.yml`.
- CircleCI provides Netlify and GCP deploy jobs, semver-tag npm releases, and
  manual preview cleanup, preview deploy, EAS development build, and
  single-package publish operations. Automatic production deploy path triggers
  stay paused until the Netlify contexts and GCP OIDC bootstrap pass manual
  verification. Matching GitHub CI/CD workflows are retained with `on: []` for
  rollback. CircleCI uses OIDC for GCP; no service-account JSON key is required.
- `modelRouter` registers collections in one in-memory catalog keyed by route path. MCP, realtime, and sync read shared `ModelRouterOptions` from that catalog; `replaceCollectionOptions` updates every surface at once. Registry `clear*` helpers clear the whole catalog in tests.
- `@terreno/api` RBAC routes now narrow path parameters at runtime instead of
  relying on implicit `any`. `@terreno/ui` Hyperlink props (`linkify`, styles,
  `injectViewProps`) and the Google Maps `window.google` global use concrete
  types instead of `any`.
- Root lint now rejects explicit `any` suppressions without a `noExplicitAny:` rationale.
- `improve-rulesync` now keeps user-facing guidance in `docs/` and agent-facing
  guidance in `.ai/` or rules, with cross-links instead of duplicated architecture.
- Heavy optional `@terreno/ui` screens (`GPTChat`, `MarkdownEditor`, `ConsentFormScreen`, `AIRequestExplorer`, and the other named exports from `lazyBoundaries/heavyOptionalExports`) load through lazy boundaries so a root `@terreno/ui` import stays smaller. Named exports are unchanged.
- MCP create, update, and delete tools run through the same `executeCreate` /
  `executeUpdate` / `executeDelete` pipeline as REST and Sync. Permission denials
  and hook failures use `APIError` titles in the MCP error envelope. User-role
  stripping happens after hooks in the executor (MCP uses the registry model
  name). `loadDocOr404` maps invalid document `_id` values to 404, not populate
  `CastError`s.
- Pick and Roast now run as an automated inner loop: implement one unblocked task, roast
  it, then pick the next until the approved list is done. Roast never invokes Pick; Pick
  owns continuation. Exactly one driver continues after each Roast. Later tasks rediscover
  docs and skills. Brew starts only after every in-scope task has Roast `PASS`. Plugin
  `terreno-planning` is `2.3.0`.
- Planning plugin skills (five stages plus planning-loop and taste-sweep) are model-invocable. The lifecycle checker requires those skills omit `disable-model-invocation`.
- Aligned README, docs landing, docs site tagline, agent context, MCP overview, and npm package descriptions on the canonical "Django/Rails for TypeScript — with universal app support" positioning.
- CircleCI is enabled again for package CI, repo policies, and Playwright e2e
  (`.circleci/config.yml` setup + path-filtering). Config-only PRs run a small
  smoke slice; mixed PRs skip that slice so path-filtered jobs are not doubled.
  E2E shards share one compile + `expo export`. `rulesync-check` runs only when
  rule sources change. CircleCI deploy jobs are available through manual
  parameters while automatic production path triggers remain paused. Matching
  GitHub deploy workflows are retained with `on: []`. See `docs/how-to/circleci.md`.
- Taste waits in-process for product CI with a GitHub CLI or CircleCI CLI watch loop.
  Before any push it always pulls latest `master`, then runs `bun lint` (and affected
  tests) in a fresh subagent with no parent conversation, then pushes and watches CI.
  Plugin `terreno-planning` is `2.5.0`.

### Deprecated

- `modelRouter` `realtime` and `@terreno/rtk` cache-patching helpers (`realtimeList`,
  `realtimeDocument`, `setRealtimeSocket`, `getRealtimeSocket`) are deprecated and will
  be removed in Terreno **58**. Migrate collection live updates to `sync` +
  `@terreno/syncdb`. `RealtimeApp` remains required for sync sockets. See
  [migrate-rtk-to-syncdb.md](docs/how-to/migrate-rtk-to-syncdb.md) and
  [remove-legacy-realtime.md](docs/tasks/remove-legacy-realtime.md).

### Fixed

- Admin custom screens now show a clickable back arrow by default. The shared
  `AdminScreenPage` routes back to admin home reliably on web instead of depending on
  browser history, and `Page` supports an explicit `onBack` handler.
- Better Auth lazy User create no longer sets `oauthProvider: null` on email/password sign-up, so `strict: "throw"` User schemas without that field get `req.user` on the first authenticated request instead of 401.
- CircleCI Playwright chaos e2e no longer force-restarts the sync client after
  flaps. `goOnline` waiting for the Offline banner to hide is the reconnect
  signal; `client.stop()` hung for 30s on the production static export.
- CircleCI automatic Netlify and GCP production path triggers are paused until
  their contexts and OIDC bootstrap pass manual verification. Netlify jobs now
  validate credentials before expensive builds, docs builds avoid minification to
  fit the available executor memory, and the Terraform configuration is formatted.
- CircleCI no longer deploys the production demo from prerelease tags, Zoom
  release notify reports failure when publish fails, Maestro keeps Xvfb alive as
  a background step, and CircleCI OIDC can require the `terreno-gcp` context UUID
  before GCP impersonation.
- Taste can query CircleCI with `CIRCLECI_TOKEN` on the GitHub App project slug. The
  new-file coverage job compiles the same workspace packages as example-backend CI.
  The example profile form no longer resets the name field when `/auth/me` is refetched.
- Example backend Cloud Run images include `expo-server-sdk` in the compiled
  binary by injecting an `Expo` client into `ExpoPushProvider`. Preview deploys
  no longer crash at boot with a missing optional peer.
- GitHub `cd.yml` GCP preview jobs (`terraform-preview`,
  `backend-deploy-preview`) and `preview-cleanup.yml` skip fork pull requests.
  OIDC `id-token` is granted only on jobs that authenticate to GCP, not the
  whole workflow. Fork PRs keep `repository: TerrenoLabs/terreno` on the
  token, so WIF would otherwise accept them.
- Sync mutation date equality now parses date-only ISO strings as UTC and rejects invalid input instead of throwing. The unused datetime NumberPicker stores UTC ISO so Luxon can round-trip the picker value.
- The `maestro-e2e` CI job now exports the example-frontend web bundle before starting the
  example backend. That executor shares its memory with the mongo service container, and
  bundling alongside a running backend got the export OOM-killed (`SIGKILL`) even though the
  same export succeeds in `e2e-prepare`.
- `bun run check:new-file-coverage` now expands the glob arguments it reads from a package's
  `test` script before spawning `bun`, so packages without a `src/` directory (such as
  `example-frontend`) no longer fail with "filters did not match any test files". Expo Router
  route-structural entry files under `app/` (`index`, `_layout`, `+not-found`, and dynamic
  segments) are exempt from the gate; the router mounts them by file path and the screens they
  render are covered in their owning package.
- JWT password reset now updates Better Auth credentials and sessions when both stacks are mounted, Better Auth password reset updates the JWT password and `tokenEpoch`, mailbox changes invalidate unused reset tokens even without `emailVerified`, authenticated verification resend returns 501 without a `publicAppUrl`, and Better Auth recovery hooks refuse to send relative links.
- Select dropdown chevrons stay inside the field border in narrow selects on web. The `am`/`pm`
  and timezone pickers in `DateTimeField` no longer render their chevrons far to the right of
  their boxes.
- Example backend Cloud Run images include `twilio` in the compiled binary by injecting
  a Twilio client into the SMS and Verify adapters. Invalid SMS destinations return a
  permanent `SendResult` instead of throwing, so the facade does not retry them. Partial
  Twilio env in the example backend throws `APIError` at boot.

## [57.2.0] - 2026-08-24

Upgrade note: [`mcp-server/src/docs/upgrades/57.2.0.md`](mcp-server/src/docs/upgrades/57.2.0.md).

### Breaking

- Lifecycle stage handoff YAML is now compact `v: 2` (`v`, `stage`, `status`, `next`,
  `action`; omit empty keys). Outer loops that parse `schema_version` / `recommended_next_stage`
  must switch keys. Chat and PRs keep the YAML in a Details toggle. Grow lists every grilled
  decision in an unbounded table after the 15-line index, or omits that table when there were
  none, and stays on a question until the answer is executable.

### Added

- Admin RBAC is now first-class: `admin:access` is the only permission that opens the admin
  page. Per-model access is `read` / `write` / `writeOwned` (with `isOwned` helpers and custom
  `authorize` callbacks). The shell hides models, custom screens, scripts, and Platform tools
  the caller cannot use; row update/delete follow per-record capabilities; roles use a
  one-select access level; denied forms are read-only.

### Changed

- Upgraded the toolchain to Bun 1.4. The GitHub Actions jobs that pinned an exact
  Bun version now use `1.4.0`, `@types/bun` and `bun-types` move to `^1.4.0`, and
  apps scaffolded by `@terreno/mcp` get `@types/bun@^1.4.0`. Contributors should
  run Bun 1.4 or newer locally. EAS build profiles keep their existing Bun pin:
  `eas.json` is an Expo fingerprint input, so bumping it would change the native
  runtime version and force a rebuild for a toolchain-only change.

## [57.1.0] - 2026-08-23

Upgrade note: [`mcp-server/src/docs/upgrades/57.1.0.md`](mcp-server/src/docs/upgrades/57.1.0.md).

### Added

- Admin configuration can now live beside `modelRouter` registrations or in plugin
  `adminContribution()` metadata. `@terreno/admin-frontend` adds a provider-backed widget registry,
  screen router, filter drawer, bulk actions, autocomplete references, and first-party Feature Flags,
  Consent, Documents, and AI admin integrations.
- `terreno_bootstrap_app` scaffolds Better Auth + `@terreno/syncdb` (replica-set MongoDB,
  `SyncApp`/`RealtimeApp`, `SyncDbProvider`) instead of JWT `generateAuthSlice`
- CircleCI dual-run for package CI, repo policies, and Playwright e2e (`.circleci/`;
  deploys still on GitHub Actions). See `docs/how-to/circleci.md`.
- `@terreno/comms` Phase 1 gap-fill: `beforeSend` mutate/cancel, `recordDeliveryEvent` /
  `recordOptOut`, attempt history on `CommsMessage`, payload retention
  (`retainPayloadDays`, `redactPayload`), and channel-wide transient retry (SMS,
  verification start, per-token push). `onRetry` stays `(context, result)` with
  `context.attempt`. Push prune honors `errorClass: "permanent"` as well as
  `isPermanentFailure`.
- `createCollectionHooks` in `@terreno/syncdb/react` and optional per-mutation
  `maxAttempts` on syncdb writes.
- Model Context Protocol support in `modelRouter` via an `mcp` option: opted-in
  models expose their CRUD operations as MCP tools at `POST /mcp`, reusing the
  same permissions, query filters, population, and lifecycle hooks as REST
  ([#358](https://github.com/TerrenoLabs/terreno/pull/358)). `getMCPTools(user)`
  in `@terreno/ai` returns those tools as Vercel AI SDK objects for in-process
  chat. MCP list filters accept Mongo comparison operators (`$in`, `$gte`, `$ne`,
  and friends) and top-level `$and` / `$or` on `queryFields`; operators that can
  execute code (`$where`, `$expr`, `$function`) are rejected. `@terreno/rtk`
  adds `useMCPTools()` and `useTerrenoChat()`. MCP HTTP/stdio servers use the
  TypeScript SDK v2 (`2026-07-28`) with a how-to guide and structured tool-call
  logs. Lifecycle hooks and REST `responseHandler` receive a stub Express-shaped
  request from `createMCPRequest` (authenticated user, tool args as `body`, empty
  `headers`/`query`/`params`, `isMCPRequest: true`) rather than forwarded HTTP
  headers. `registerMCPTool` adds custom tools alongside modelRouter CRUD. The
  example backend exposes `users_todo_statuses` (admin-only: every user and their
  todo completed flags).
- Example app profiles list every assigned role and link superadmins to role editing. The admin
  script runner includes a guarded `resetDatabase` action, and seed data includes
  `superadmin@example.com`. The admin roles page supports creating and editing roles by selecting
  from the server's available permissions. Admin script execution requires `admin:runScripts` when
  RBAC is configured, and live production resets require `ALLOW_ADMIN_DB_RESET=true`.
- `SendGridMailProvider` at `@terreno/comms/adapters/sendgrid` (optional peer
  `@sendgrid/mail`) with sandbox mode, `errorCode`/`errorClass` taxonomy, Email Activity
  deep links, and one transient retry via `CommsService` hooks (`onError` / `onRetry` /
  `onSend`).
- `terreno-syncdb-codegen` CLI in `@terreno/syncdb` generates typed collection hooks
  (`store/syncDbSdk.ts`) from OpenAPI `x-terreno-sync` list operations. The CLI is a
  bin of `@terreno/syncdb`, not a separate `@terreno/syncdb-codegen` package.
- `@terreno/syncdb` documentation: reference (`docs/reference/syncdb.md`), migration guide
  (`docs/how-to/migrate-rtk-to-syncdb.md`), and local-first explainer
  (`docs/explanation/local-first-data.md`)

### Changed

- User admin forms now load existing RBAC roles into an **Add role** dropdown. Assigned roles
  remain visible and can be removed without entering raw array values. Blank optional enum
  fields no longer block otherwise valid saves, and role-update responses include the new roles.
- The admin sidebar groups Scripts, Roles, Version, Audit Log, Feature Flags, and Configuration
  under a consistently spaced **Platform** section at the bottom. Empty navigation sections are
  hidden, and Audit Log / Feature Flags no longer appear twice under Models.
- The Terreno planning plugin 2.0 is a fresh-invocation loop-engineering lifecycle:
  Grow → Pick → Roast → Brew → Taste. Every bounded stage discovers repository skills,
  reads/writes a shared evidence-oriented result/state contract, and exits. Brew no longer
  executes Taste; Taste reacts once to current CI/mergeability/review state while the outer
  loop owns waiting and reinvocation. Terreno package commands and domain rules remain in
  repo-local skills. Grow retains interactive grilling and a 15-line approval summary; Pick
  retains vertical-slice TDD and independent implementation/test-quality review; Roast is
  the authoritative verifier. The former Grind behavior remains an outer-loop feature
  profile, and static validation enforces names, transitions, portability, and loop bounds.
  Deprecated repo-local routers (`ip`, `implement`, `submit`, `autobot`, `check-watcher`)
  are removed. Quiet package tests (`test:agent`) run with `AGENT=1`. Brew, Taste, and
  repository PR skills now enforce an attention-budgeted GitHub format: only `Why`, `What
  changed`, and `Verification` remain visible; optional detail is expandable; comments are
  reserved for blocked decisions or non-obvious review resolutions.
- Unreleased notes are one file per feature in `changelog/unreleased/` instead of a shared
  `CHANGELOG.md` `## [Unreleased]` section. `docs/implementationPlans/PLAN_INDEX.md` is
  removed for the same reason — status lives on each IP's `**Status:**` header. Parallel
  PRs no longer conflict on those shared files.
- GitHub Actions package CI (API, AI, UI, RTK, comms, syncdb, examples, E2E, Maestro, admin SPA) now runs on `pull_request` with path filters, and on `push` only to `master`. This stops the first push of a new branch from ignoring path filters and running unrelated jobs (the 13 Playwright shards were the main cost). Docs-only and rules-only PRs skip package CI, Rulesync, CD, and frontend/demo deploy workflows. Example Frontend Deploy PR path filters match the frontend build gate (backend-only PRs skip the workflow; mixed PRs still retarget preview `BASE_URL`).
- CircleCI pipelines are disabled (`.circleci/config.yml` no-op). GitHub Actions
  remains the CI of record. Restore with `.circleci/config.setup.yml`. See
  `docs/how-to/circleci.md`.
- Lifecycle stages now follow a documentation contract: read architecture docs before
  acting, update them in the same slice, and fail user-visible or architectural work that
  ships without matching docs. All agent skills are installable with
  `npx skills add TerrenoLabs/terreno`. The committed `skills/` tree is generated from
  `.rulesync/skills/`, the planning plugin stages, and `<package>/.ai/skills/` overlays via
  `bun run skills:sync`.
- Role assignment **preview** no longer writes `RbacAudit` denied-assign rows. Denied
  mutation audits are recorded only for the escalation `403` (`Cannot grant permissions
  you do not hold`); other failures are not stored as denials, and a failed audit write
  does not replace that original `403`.
- When a `PermissionSource` refresh fails with `staleOnFailure: "deny"` (the default),
  last-cached `deny` grants stay in force so IdP/ABAC restrictions do not lift. Additive
  `roles` / `permissions` from that source are still omitted.
- RBAC `createView: "deny"` and unknown field-view names fail closed instead of granting a
  full mask. Nested field omits clone documents; write masks honor dotted paths. Bulk create
  and array mutations apply the same write mask as single-document writes.
- AdminApp model CRUD requires resource actions in addition to `admin:access`. Self-service
  still cannot write User `admin`/`roles`. Without RBAC, admin CRUD may set `admin`.
  With RBAC, `roles` go through `RoleManager.assign`. Changing `admin` requires
  `rbac:assignRoles` plus an actor who already holds the legacy admin flag;
  `rbac:manageRoles` is not a substitute. Unchanged echoed `admin`
  values are allowed. If `assign` fails after an admin User update or bulk-patch,
  non-role fields are restored so the request does not keep a partial write.
  Role update requires the actor to hold the union of current and incoming
  permissions, and delete requires holding the role's current permissions, so
  `manageRoles` cannot empty or remove grants the actor lacks.
  assign/unassign require the actor to already hold the
  target user's current permissions. The seeded `auditor` role no longer receives
  `admin:access` via read-only expansion. Admin CRUD for a resource missing
  from statements fails closed for list/read, search, and writes. Framework statements now
  include `featureFlag`, `consentForm`, and `consentResponse` so superadmin `*`
  can list those admin models; example-backend adds `adminAuditLog` list/read.
  `POST /admin/background-tasks`
  requires `admin:runScripts`; version-config GET/PUT require `configuration:read` /
  `configuration:update`.
- MCP and SyncDB registries use resolved RBAC options (TerrenoApp-injected and the
  documented `access` + `accessControl` path, including pathless `modelRouter`)
  instead of the pre-build legacy permission arrays. Create/update also apply
  `validateAccessWritePayload` (field views / `createView: "deny"`).
  User `roles` on modelRouter writes (HTTP, sync, and MCP) are dropped when
  `accessControl` is set.
  Example-backend `backfillAdmins` is dry-run unless `RBAC_BACKFILL_ADMINS=true`.
- `runActionPermissions` combines legacy `action.permissions` with RBAC instead of replacing
  them. Actions without `access` inherit the router's `access.resource` and the mapped CRUD
  verb (`instance` POST → `update`, `collection` POST → `create`). Example todo
  `bulkComplete` / `markComplete` set `access: {resource: "todo", action: "update"}`
  so they cannot bypass `todo:update`. Empty action permissions and inherited CRUD actions
  mapped to `null` remain disabled. Assignment previews use uncached permission resolution
  on both the current and proposed sets, honor source `staleOnFailure` without writing
  caches, and reject role permissions the actor does not already hold. The admin role
  editor keeps Create/Save in the
  modal footer and scrolls the permission grid so a larger statement vocabulary cannot
  hide the save control. Create/list responses always apply the **read** field
  mask. Per-router `access.scope`
  extra PermissionSets are evaluated on HTTP and realtime reads. Sync and realtime
  serializers accept change-stream BSON post-images (no Mongoose `toObject`) so
  `sync:delta` is not dropped after RBAC wraps `defaultResponseHandler`. Invalid permission sets
  use a stable `APIError.title`.
- Self-service signup and `PATCH /auth/me` strip `organizationIds` alongside `admin` and `roles`,
  preventing callers from assigning themselves tenant membership. Administrative organization
  membership changes must use a privileged server-side path.
- Ordinary RBAC-enabled User modelRouter, sync, and MCP writes strip `admin`, `roles`, and
  `organizationIds`. AdminApp strips `organizationIds` the same way, and marks legacy
  `admin` writes only after `assignRoles` and an existing-admin check succeed.
- `RoleManager` writes `RbacAudit` (with `permissionDelta`) on create, update, remove, assign,
  and unassign. Denied escalation attempts are stored with `denied: true`. HTTP `rbacRouter`
  no longer writes a second audit row. Apps can pass `auditSink` (one function or an array)
  to fan records into a consuming-app log; set `persistAudit: false` to skip the built-in
  collection (at least one sink is then required).
- `RbacRole.seedDefaults` accepts `extraRoles` and shares `upsertSeededRole` with
  `RoleManager.seedDefaults`. `previewRoleChange` reports a real `affectedUserCount`.
- Importing `@terreno/api` no longer registers `RbacRole` / `RbacAudit` on the default
  mongoose connection. Use `createAccess({connection})` or `createRbacRoleModel` /
  `createRbacAuditModel`. The `RbacRoleModel` / `RbacAuditModel` singletons are removed;
  the `RbacRoleModel` type remains.
- The RBAC implementation plan is Complete (phases 1–6 shipped).

### Deprecated

- **`@terreno/rtk` for data synchronization** — deprecated as of **56.0.0**. Still published
  through the current major line; will not ship in the next major. Migrate collection CRUD to
  [`@terreno/syncdb`](docs/reference/syncdb.md) using
  [migrate-rtk-to-syncdb.md](docs/how-to/migrate-rtk-to-syncdb.md). Continue using `@terreno/rtk`
  for the OpenAPI SDK, Better Auth Redux, feature flags, and sockets.

### Fixed

- Admin lists no longer inherit public `queryFilter` scoping, and `adminFilter` Mongo operators
  are not rejected as client filters.
- Admin mutations and responses consistently scrub excluded fields, including populated refs.
- Plugin admin contributions forward `populatePaths`.
- Document Storage clients use the contributed `/documents` API path.
- Admin search applies the same `queryFilter`/`adminFilter` as list CRUD.
- AI Request Explorer multi-type filters use `$in` instead of dropping the filter.
- Admin list search (`q`) is a case-insensitive partial match across `searchFields`.
- The filter drawer can clear all filters and disables Apply when the draft is unchanged.
- Admin config `name` is unique when the same Mongoose model is mounted at more than one
  `routePath`, and list search/bulk-patch metadata is looked up by path.
- Document download failures log a status code only — not storage paths or provider payloads.
- The admin Roles screen scrolls its role cards and the "Available permissions" list instead
  of clipping them, and keeps the heading and "Add role" button pinned above the scroll area.
- `@terreno/ui` no longer triggers the react-native-web warning `"shadow*" style props are
  deprecated. Use "boxShadow".` — `Filter`, `WebDropdownMenu` (select fields, timezone picker,
  address field), and `DraggableList` now use `boxShadow`, and the new `createBoxShadow` /
  `applyColorOpacity` helpers build the shadow value from a color plus opacity.
- Patched `react-native-modalize` and `react-native-actions-sheet` to use `boxShadow` on
  iOS/web and `elevation` only on Android, so the two APIs do not stack. The modalize
  stylesheet ran at import time, so the deprecation warning appeared on every web page that
  imported `@terreno/ui`.
- Android centered dropdowns (`WebDropdownMenu` `presentation="centered"`) keep `elevation` and
  omit `boxShadow`, so the two APIs do not stack.
- Push hooks and retries are per-token; provider results are zipped to token strings
  after `beforeSend`. Mail payloads retain `replyTo` and `dynamicTemplateData`.
  `DeliveryEvent.errorClass` is persisted on the log row. `defaultFrom` is reapplied
  after `beforeSend`. Payload cleanup is best-effort and cannot fail `logSend` /
  `appendAttempt`. Hook exception text is logged only; `metadata.hookErrors` stores
  `hook-threw`, not `String(error)`.
- Conflict `requeue` copies per-mutation `maxAttempts` onto the cloned outbox
  row so `retries: false` stays fail-fast after keepMine.
- Expo native fingerprints for the demo and example frontend now exclude `package.json`
  scripts. Development and test command changes no longer trigger unnecessary native build
  acknowledgements or rebuilds.
- MCP create/update apply REST `validation.excludeFromCreate` /
  `excludeFromUpdate` and MCP `excludeFields` as a write denylist on persist and
  hook request bodies, including nested/dot paths and literal dotted keys
  (`"metadata.nested.token"`). Invalid ObjectIds return a structured not-found
  instead of crashing on `CastError`; mixed-case 24-hex ids still work. List
  returns a structured error when `queryFilter` throws. A throwing
  `responseHandler` / `mcpResponseHandler` becomes a structured tool error instead
  of a protocol crash. List filters ignore queryFields that sit under an
  `excludeFields` parent path, matching tool schema generation. Lifecycle hooks
  that throw `APIError` return `error.title` to the MCP client, matching
  `queryFilter` handling.
- `@terreno/ui` no longer triggers the React Native Web warning
  `props.pointerEvents is deprecated. Use style.pointerEvents`. Every component that set
  `pointerEvents` as a prop (`DateTimeField`, `Filter`, `SidebarNavigation`, `ToastNotifications`,
  `WebDropdownMenu`) now sets it in `style`.
- The `react-native-portalize` dependency, which set the deprecated prop on every screen through
  `TerrenoProvider`, is replaced by an internal portal host. `Host` and `Portal` are now exported
  from `@terreno/ui` with the same API.
- `seedDefaults` no longer overwrites customized unsealed roles on restart; sealed defaults still refresh from code.
  API tests clear `RbacRole` / `RbacAudit` in `setupDb` so leftover unsealed names cannot leak across cases.
- Admin `/bulk-patch` authorizes each target document, so scoped `update` cannot patch out-of-scope ids.
- Admin User CRUD can set the `admin` flag when RBAC is off. With RBAC, changing `admin` requires `rbac:assignRoles`; echoed unchanged `admin` values on create/update do not.
- Permission resolver caches evict expired and overflow entries so distinct identities cannot grow unbounded.
- Clearing a role description in the admin UI sends `null` so PATCH removes the field.
- Admin User create rolls back the new row if `RoleManager.assign` fails after insert.
- `assign` / `unassign` refuse to change a user whose current permissions the actor does not hold.
- MCP model tools pick up TerrenoApp-injected `accessControl` (permissions, query filters, write masks) instead of keeping the pre-build legacy checks.
- Example todos Sync Lab panel starts collapsed so the first list row stays
  above the tab bar on short web viewports.
- `terreno-syncdb-codegen` rejects non-identifier collection/type names and
  JSON-escapes generated strings so a remote OpenAPI document cannot inject
  TypeScript.
- `@terreno/syncdb` no longer misses server changes that land between its startup snapshot
  and the socket joining a stream's room: each `sync:subscribed` confirmation now pages the
  streams it names from their cursor, instead of leaving the client stale until the next
  periodic reconcile

## [57.0.0] - 2026-08-20

Upgrade note: [`mcp-server/src/docs/upgrades/57.0.0.md`](mcp-server/src/docs/upgrades/57.0.0.md).

First stable release of the Expo SDK 57 line, cut from `master` after
[`#1065`](https://github.com/TerrenoLabs/terreno/pull/1065). Publishes to the npm
`latest` dist-tag. Apps on `0.x` should stay pinned until they upgrade Expo.

### Added

- `Filter` and its composable select, boolean, accordion, and change-badge controls in
  `@terreno/ui` for desktop web filtering flows
  ([#972](https://github.com/TerrenoLabs/terreno/pull/972))

### Changed

- Terreno's version major now tracks Expo SDK 57 (`57.x.y`). `npm install @terreno/ui`
  resolves to this line; pin `0.x` if the app has not upgraded Expo yet
  ([#1065](https://github.com/TerrenoLabs/terreno/pull/1065))
- Frontend peer/catalog stack moves to Expo SDK 57 / React Native 0.86.2
  (`expo ~57.0.14`, matching React Native DevTools and Hermes V1 fixes from
  `expo@57.0.9+`). React stays at `19.2.3`. Consuming apps should run
  `npx expo install expo@latest --fix` then rebuild native binaries
  ([#1065](https://github.com/TerrenoLabs/terreno/pull/1065))
- `@terreno/syncdb` bumps `tinybase` to `^9.5.1` for Expo SDK 57 /
  `expo-sqlite` type compatibility   ([#1065](https://github.com/TerrenoLabs/terreno/pull/1065))

## [57.0.0-beta.1] - 2026-08-20

Upgrade note: [`mcp-server/src/docs/upgrades/57.0.0-beta.1.md`](mcp-server/src/docs/upgrades/57.0.0-beta.1.md).

First beta of the Expo SDK 57 line, cut from `master` after merging
[`#1065`](https://github.com/TerrenoLabs/terreno/pull/1065). Publishes under the npm
`beta` dist-tag; `npm install @terreno/ui` still resolves to the stable `0.x` line.

### Added

- `Filter` and its composable select, boolean, accordion, and change-badge controls in
  `@terreno/ui` for desktop web filtering flows
  ([#972](https://github.com/TerrenoLabs/terreno/pull/972))

### Changed

- Terreno's version major now tracks Expo SDK 57 (`57.x.y`). The stable `0.x` packages are
  unaffected; this beta does not move `latest`
  ([#1065](https://github.com/TerrenoLabs/terreno/pull/1065))
- Frontend peer/catalog stack moves to Expo SDK 57 / React Native 0.86.2
  (`expo ~57.0.14`, matching React Native DevTools and Hermes V1 fixes from
  `expo@57.0.9+`). React stays at `19.2.3`. Consuming apps should run
  `npx expo install expo@latest --fix` then rebuild native binaries
  ([#1065](https://github.com/TerrenoLabs/terreno/pull/1065))
- `@terreno/syncdb` bumps `tinybase` to `^9.5.1` for Expo SDK 57 /
  `expo-sqlite` type compatibility ([#1065](https://github.com/TerrenoLabs/terreno/pull/1065))

## [56.0.0-beta.2] - 2026-08-17

Upgrade note: [`mcp-server/src/docs/upgrades/56.0.0-beta.2.md`](mcp-server/src/docs/upgrades/56.0.0-beta.2.md).

Second beta of the Expo SDK 56 line, cut from `master` after merging
[`#976`](https://github.com/TerrenoLabs/terreno/pull/976). Publishes under the npm
`beta` dist-tag; `npm install @terreno/ui` still resolves to the stable `0.x` line.

### Added

- Expo SDK 56 target for frontend packages: `expo ~56.0.12`, `react-native 0.85.3`,
  `react 19.2.3`, TypeScript 6
  ([#976](https://github.com/TerrenoLabs/terreno/pull/976))
- `@terreno/syncdb` local-first data layer (TinyBase MergeableStore, durable outbox,
  websocket delta sync, encrypted web persistence) plus `SyncApp` / sync protocol support
  in `@terreno/api`
  ([#976](https://github.com/TerrenoLabs/terreno/pull/976))
- `SyncStatusBanner` and `ConflictSheet` in `@terreno/ui` for sync UX
  ([#976](https://github.com/TerrenoLabs/terreno/pull/976))
- `@terreno/comms` with pluggable mail, SMS, push, and verification contracts, console
  development providers, delivery logging, owner-scoped push-token routes, an admin delivery
  explorer, and generated RTK Query hooks
  ([#1037](https://github.com/TerrenoLabs/terreno/pull/1037))

### Changed

- Terreno's version major now tracks the Expo SDK major it targets (`56.x.y` for Expo 56).
  The stable `0.x` packages are unaffected; this beta does not move `latest`
  ([#976](https://github.com/TerrenoLabs/terreno/pull/976))
- Frontend peer/catalog stack moves to Expo 56 / React Native 0.85 / React 19.2 /
  TypeScript 6 — consuming apps must upgrade Expo before installing this beta
  ([#976](https://github.com/TerrenoLabs/terreno/pull/976))
- `excludeArchivedPlugin` now filters `findOne` the same way as `find`, matching
  `isDeletedPlugin`
- Sync/REST CRUD executors preserve kebab-case error `code` values
  (`create-not-allowed`, `update-not-allowed`, `delete-not-allowed`,
  `invalid-request-body`) and status-specific error names on hook-rejection paths
- Publish workflow pins `@terreno/ui` to the release version for prerelease
  `admin-frontend` / `admin-spa` publishes (same as `ui` / `rtk`)
- Catalog `@shopify/react-native-skia` bumped to `2.6.5` (drops the postinstall that
  could hang `bun install --frozen-lockfile`); removed unused payment/native deps from
  `example-frontend`
- The `terreno-5-dialin` plugin skill now owns merge conflicts that appear after the
  Pour handoff: it checks PR mergeability each cycle, resolves conflicts by merging the
  base branch without rewriting pushed history, re-runs checks and frontend
  verification, and treats a conflicted PR as broken rather than mergeable
  ([#1039](https://github.com/TerrenoLabs/terreno/pull/1039))

### Fixed

- `generateTokens` in `@terreno/api` now logs and falls back to its default expiration when
  `TOKEN_EXPIRES_IN` or `REFRESH_TOKEN_EXPIRES_IN` is not a valid duration, instead of throwing
  from `jwt.sign`
- Sync seq claims under Mongoose 9: `claimSyncSeqs` passes `updatePipeline: true` for
  its aggregation-pipeline `findOneAndUpdate` (required after the master mongoose 9 merge)
- `RealtimeApp` accepts injectable `SocketServer` / `startChangeStreamWatcher` so setup
  tests no longer use process-wide `mock.module` (which broke socketAuth + sync integration)
- Mongoose 9 `insertMany` probe in `syncFrontier.test.ts` no longer calls removed `next()`
- Sync save error middleware: `throw` instead of `next(error)` under Mongoose 9/Kareem 3,
  and release pending seq claims on any failed claimed save (not only VersionError)
- Drop orphaned `ui` consent-history PDF test left after the move to `admin-frontend`

## [0.31.0] - 2026-08-11

Upgrade note: [`mcp-server/src/docs/upgrades/0.31.0.md`](mcp-server/src/docs/upgrades/0.31.0.md).

### Added

- `EditableCard` in `@terreno/ui`: a summary card with an optional icon, badge,
  description, helper text, edit button, and attention state
  ([#981](https://github.com/TerrenoLabs/terreno/pull/981))
- MIT `LICENSE` file in every published package, plus contribution guide, changelog,
  and GitHub issue/PR templates ([#985](https://github.com/TerrenoLabs/terreno/pull/985))
- Public roadmap generated from `docs/` into GitHub, with `roadmap:generate` /
  `roadmap:check` scripts and roadmap discussion setup
  ([#986](https://github.com/TerrenoLabs/terreno/pull/986), [#991](https://github.com/TerrenoLabs/terreno/pull/991))
- `check:upgrade-docs` release gate that fails a tagged publish when a release
  documents breaking, changed, deprecated, or removed behavior without an
  `mcp-server/src/docs/upgrades/<version>.md` note ([#987](https://github.com/TerrenoLabs/terreno/pull/987))
- Deployment foundation for GCP, deploy guides, and agentic SDLC plugin phase 1
  ([#988](https://github.com/TerrenoLabs/terreno/pull/988))
- Reference documentation for `@terreno/ai`, `@terreno/admin-spa`, and `@terreno/test`,
  plus full READMEs for `admin-backend`, `admin-frontend`, `ai`, and `api-health`
  ([#995](https://github.com/TerrenoLabs/terreno/pull/995))

### Changed

- Mongoose 9 support: the workspace runs on Mongoose 9.7.4 and every published
  package widens its `mongoose` peer dependency to `^8.0.0 || ^9.0.0`, so Mongoose 8
  consumers keep working ([#984](https://github.com/TerrenoLabs/terreno/pull/984))
- All published packages are MIT licensed; they were previously Apache-2.0
  ([#985](https://github.com/TerrenoLabs/terreno/pull/985))
- `modelRouter` accepts a wider Mongoose model generic, so models carrying custom
  query helpers, methods, or virtuals no longer need a cast ([#984](https://github.com/TerrenoLabs/terreno/pull/984))
- `findOneOrNoneFor` takes `ModelQuery<T>` instead of Mongoose's `FilterQuery<T>`
  ([#984](https://github.com/TerrenoLabs/terreno/pull/984))
- `@terreno/admin-backend` reads array field metadata through Mongoose's public
  `getEmbeddedSchemaType()` (falling back to the Mongoose 8 `caster`) and only emits
  `itemEnum` when the embedded enum is an array ([#984](https://github.com/TerrenoLabs/terreno/pull/984))
- Local development requires Node >= 20.19.0 ([#984](https://github.com/TerrenoLabs/terreno/pull/984))
- Positioning copy blocks and an honest framework comparison table
  ([#993](https://github.com/TerrenoLabs/terreno/pull/993))
- Implementation plans and program docs for the infrastructure MCP server, the B2B
  platform program, the IP + roadmap flow, and the RTK-to-syncdb migration strategy,
  with merged plans linked to their roadmap tracking issues
  ([#990](https://github.com/TerrenoLabs/terreno/pull/990), [#996](https://github.com/TerrenoLabs/terreno/pull/996), [#998](https://github.com/TerrenoLabs/terreno/pull/998), [#999](https://github.com/TerrenoLabs/terreno/pull/999), [#1028](https://github.com/TerrenoLabs/terreno/pull/1028))
- Test coverage, rule alignment, and explicit-any remediation across `api`, `ui`, and `rtk`
  ([#946](https://github.com/TerrenoLabs/terreno/pull/946), [#977](https://github.com/TerrenoLabs/terreno/pull/977), [#978](https://github.com/TerrenoLabs/terreno/pull/978), [#979](https://github.com/TerrenoLabs/terreno/pull/979), [#980](https://github.com/TerrenoLabs/terreno/pull/980), [#982](https://github.com/TerrenoLabs/terreno/pull/982), [#983](https://github.com/TerrenoLabs/terreno/pull/983), [#1000](https://github.com/TerrenoLabs/terreno/pull/1000), [#1001](https://github.com/TerrenoLabs/terreno/pull/1001), [#1002](https://github.com/TerrenoLabs/terreno/pull/1002))

### Fixed

- CI queues `terreno-example` EAS native builds only for new fingerprints
  ([#965](https://github.com/TerrenoLabs/terreno/pull/965))
- Keep the Dial In PR loop active through slow or pending CI, and only return
  broken checks when no autonomous action can advance them or user direction is
  required ([#1027](https://github.com/TerrenoLabs/terreno/pull/1027))
- Dial In preserves existing PR descriptions instead of overwriting them
  ([#1030](https://github.com/TerrenoLabs/terreno/pull/1030))

## [0.30.0] - 2026-08-03

Upgrade note: [`mcp-server/src/docs/upgrades/0.30.0.md`](mcp-server/src/docs/upgrades/0.30.0.md) (consolidated 0.21.0 → 0.30.0).

### Added

- `ThumbsUpDownFeedback` UI component ([#948](https://github.com/TerrenoLabs/terreno/pull/948))

### Fixed

- Pass `APIError` context through `modelRouter` without re-wrapping errors raised
  inside hooks or Mongoose middleware ([#967](https://github.com/TerrenoLabs/terreno/pull/967))
- `modelRouter` no longer drops `status`, `title`, `detail`, `code`, and `meta`
  when re-throwing an `APIError` from create/update/delete handlers, populate,
  `queryFilter`, list serialization, or array-operation paths
- Mongoose validation and cast errors from `modelRouter` writes surface per-field
  messages via `meta.fields` again instead of generic wrapper titles
- `queryFilter` wrapper details use readable message extraction instead of
  `String(error)`
- Framework-thrown errors follow the 0.28.0 contract: stable `title`, per-occurrence
  text in `detail`, kebab-case `code`, and status subclasses where applicable
- `apiUnauthorizedMiddleware` only matches plain `Error("Unauthorized")`, so a
  `ForbiddenError` titled `"Unauthorized"` stays 403

### Changed

- Add `errorDetail(error)` helper for nested `APIError` detail in framework wrappers
- Test coverage, rule alignment, and explicit-any remediation commits ([#959](https://github.com/TerrenoLabs/terreno/pull/959), [#963](https://github.com/TerrenoLabs/terreno/pull/963), [#968](https://github.com/TerrenoLabs/terreno/pull/968), [#969](https://github.com/TerrenoLabs/terreno/pull/969))

## [0.29.0] - 2026-07-31

### Added

- Typed and draw/type signature capture fields in `@terreno/ui` ([#958](https://github.com/TerrenoLabs/terreno/pull/958))
- Short-attention-span skill for action-first AI output ([#956](https://github.com/TerrenoLabs/terreno/pull/956))

## [0.28.0] - 2026-07-30

### Added

- Open source launch program: 15 implementation plans, task lists, and the
  `build-terreno-app` dogfooding skill ([#942](https://github.com/TerrenoLabs/terreno/pull/942))

### Changed

- Redesign `APIError` to use standard `Error` fields for Sentry grouping ([#949](https://github.com/TerrenoLabs/terreno/pull/949))
- Rename `SelectField` `searchable` prop to `disableSearch` ([#954](https://github.com/TerrenoLabs/terreno/pull/954))

### Fixed

- Queue only missing platform dev builds on EAS PR slow path ([#955](https://github.com/TerrenoLabs/terreno/pull/955))

## [0.27.0] - 2026-07-29

### Added

- Terreno-native agent skills (`building-terreno-apps`, `terreno-data-fetching`,
  `terreno-backend-api`, `terreno-ui`) ([#941](https://github.com/TerrenoLabs/terreno/pull/941))
- Explicit-any audit script for tracking `any` usage across the monorepo ([#927](https://github.com/TerrenoLabs/terreno/pull/927))
- RBAC permissions API design doc ([#887](https://github.com/TerrenoLabs/terreno/pull/887))

### Changed

- Document custom icon registration in `@terreno/ui` ([#910](https://github.com/TerrenoLabs/terreno/pull/910))
- Change example-backend seed admin user to `admin@example.com` (password
  unchanged) ([#935](https://github.com/TerrenoLabs/terreno/pull/935))
- Require frontend app login, feature exercise, and PR evidence in agent
  workflows ([#915](https://github.com/TerrenoLabs/terreno/pull/915))

### Fixed

- Fix `Modal` Confirm button on native Android tablets ([#952](https://github.com/TerrenoLabs/terreno/pull/952))
- Guard `@terreno/rtk` web tests against `IsWeb` platform mock leakage ([#934](https://github.com/TerrenoLabs/terreno/pull/934))

## [0.26.0] - 2026-07-15

### Added

- `IconButton` gains an `active` interaction state via `state?: "default" | "active"`
  ([#885](https://github.com/TerrenoLabs/terreno/pull/885))

### Changed

- Remove internal barrel imports; ban new internal barrel `index.ts` files via
  Biome lint and `check:no-barrel-imports` ([#907](https://github.com/TerrenoLabs/terreno/pull/907))
- Order Terreno planning skills by workflow step (`terreno-1-blend` through
  `terreno-5-dialin`) ([#900](https://github.com/TerrenoLabs/terreno/pull/900))

### Fixed

- Fix `Table`/`DataTable` preview cards on the demo home page rendering as a
  floating overlay ([#911](https://github.com/TerrenoLabs/terreno/pull/911))
- Fix demo, docs, and example-frontend production Netlify deploys silently
  no-opping on push to `master` ([#903](https://github.com/TerrenoLabs/terreno/pull/903))
- Fix duplicate `if` keys in example-app E2E and Admin SPA integration workflows
  ([#901](https://github.com/TerrenoLabs/terreno/pull/901))
- Stabilize AI and admin frontend test suites ([#902](https://github.com/TerrenoLabs/terreno/pull/902))

## [0.25.0] - 2026-07-12

### Added

- `@terreno/api`: HTTP client layer — `createAuthenticatedClient`,
  `normalizeApiError`, and `withApiErrorHandling` ([#870](https://github.com/TerrenoLabs/terreno/pull/870))
- `SelectField` / `WebDropdownMenu`: type-to-filter searchable dropdown
  ([#615](https://github.com/TerrenoLabs/terreno/pull/615))
- Demo AI palette generator (`/palette`) with WCAG contrast checks ([#863](https://github.com/TerrenoLabs/terreno/pull/863))

### Changed

- Add repo subagents and upgrade rulesync to v9 ([#892](https://github.com/TerrenoLabs/terreno/pull/892))
- Include run evidence (screenshots/videos) in PRs via submit and pour skills
  ([#871](https://github.com/TerrenoLabs/terreno/pull/871))

### Fixed

- `@terreno/api`: return `401` (not `500`) for auth failures in `bun build --compile`
  binaries ([#894](https://github.com/TerrenoLabs/terreno/pull/894))
- Website: prune docs versions correctly so `versions.json` stays valid ([#866](https://github.com/TerrenoLabs/terreno/pull/866))

## [0.24.0] - 2026-07-03

### Added

- `AiSuggestionBox`: `hidden` suggestion status, condensed collapsed states, race-safe
  expansion, and refreshed sparkles/thumbs visuals ([#865](https://github.com/TerrenoLabs/terreno/pull/865))

### Changed

- Test coverage and explicit-any remediation commits ([#852](https://github.com/TerrenoLabs/terreno/pull/852), [#851](https://github.com/TerrenoLabs/terreno/pull/851), [#861](https://github.com/TerrenoLabs/terreno/pull/861), [#862](https://github.com/TerrenoLabs/terreno/pull/862))

## [0.23.1] - 2026-07-02

### Added

- Architectural PR review workflow ([#844](https://github.com/TerrenoLabs/terreno/pull/844))

### Changed

- Document Cursor Cloud dev-environment setup for example-backend MongoDB ([#845](https://github.com/TerrenoLabs/terreno/pull/845))
- Demo Appium CI non-blocking unless a mobile build feature changes ([#846](https://github.com/TerrenoLabs/terreno/pull/846))
- Consolidate shared dependencies into Bun catalog ([#848](https://github.com/TerrenoLabs/terreno/pull/848))
- Align dev API port with docs; clear required on warning ([#842](https://github.com/TerrenoLabs/terreno/pull/842))

### Fixed

- Correct example-backend consent enum snapshot ordering ([#628](https://github.com/TerrenoLabs/terreno/pull/628))
- Fix lint regression and iOS Appium smoke timeout ([#843](https://github.com/TerrenoLabs/terreno/pull/843))
- Fix E2E todos web server startup in CI ([#811](https://github.com/TerrenoLabs/terreno/pull/811))
- Resolve UI and demo formatting CI failures ([#789](https://github.com/TerrenoLabs/terreno/pull/789))
- Stop Expo fingerprint churn forcing a native build on every PR ([#849](https://github.com/TerrenoLabs/terreno/pull/849))
- `Button`: use transparent background for ghost variant ([#858](https://github.com/TerrenoLabs/terreno/pull/858))

## [0.23.0] - 2026-06-26

### Added

- `@terreno/ui` compound components expose predictable dot-suffixed test IDs ([#832](https://github.com/TerrenoLabs/terreno/pull/832), [#840](https://github.com/TerrenoLabs/terreno/pull/840))
- Admin Script Runner CLI (`runScriptCli`, declared `args` on scripts) ([#828](https://github.com/TerrenoLabs/terreno/pull/828))
- Consent response list/read populate `userId`; `ConsentResponseViewer` user section
  ([#833](https://github.com/TerrenoLabs/terreno/pull/833))

### Changed

- Document `GCP_SA_*` service account secrets in cloud agent instructions ([#829](https://github.com/TerrenoLabs/terreno/pull/829))
- Add example-backend Script Runner CI workflow and CLI docs ([#828](https://github.com/TerrenoLabs/terreno/pull/828))

### Fixed

- Equalize `MarkdownEditor` edit and preview pane heights ([#831](https://github.com/TerrenoLabs/terreno/pull/831))

## [0.22.2] - 2026-06-24

### Fixed

- `@terreno/api`: declare `@terreno/test` as a runtime dependency so
  `@terreno/api/testing` resolves under isolated installs ([#827](https://github.com/TerrenoLabs/terreno/pull/827))

### Changed

- Publish `@terreno/feature-flags` for the first time since `0.21.0`; all packages
  move to `0.22.2` to stay in lockstep

## [0.22.1] - 2026-06-24

### Fixed

- `@terreno/test`: pin `qs` to `^6.14.1` instead of a missing `catalog:` entry so
  the publish workflow succeeds ([#824](https://github.com/TerrenoLabs/terreno/pull/824))

### Changed

- Publish `@terreno/test`, `@terreno/ai`, `@terreno/admin-backend`, and
  `@terreno/feature-flags` for the first time at `0.22.1`; all packages move to
  `0.22.1` to stay in lockstep

## [0.22.0] - 2026-06-24

### Added

- New `@terreno/test` package: shared Bun test helpers and in-memory MongoDB fixtures
  ([#822](https://github.com/TerrenoLabs/terreno/pull/822), [#823](https://github.com/TerrenoLabs/terreno/pull/823))
- `Button`: `ghost` variant and `sm` size; fix `outline` button height ([#816](https://github.com/TerrenoLabs/terreno/pull/816))
- `OpenApiMiddlewareBuilder.withOperationId()` for custom OpenAPI `operationId` ([#815](https://github.com/TerrenoLabs/terreno/pull/815))

### Changed

- Add SyncDB local-first data layer plan and tasks ([#739](https://github.com/TerrenoLabs/terreno/pull/739))

## [0.21.0] - 2026-06-22

Upgrade note: [`mcp-server/src/docs/upgrades/0.21.0.md`](mcp-server/src/docs/upgrades/0.21.0.md).

### Changed

- **Breaking:** `setupServer` removed — use `TerrenoApp` instead ([#795](https://github.com/TerrenoLabs/terreno/pull/795))
- **Breaking:** JSON object responses include `requestId` in the body ([#793](https://github.com/TerrenoLabs/terreno/pull/793))

### Added

- Admin UI v2 backend: `schemaVersion: 2` config, bulk-patch, background tasks ([#782](https://github.com/TerrenoLabs/terreno/pull/782))
- Traceable API logging: `createScopedLogger`, `createFeatureFlaggedLogger` ([#799](https://github.com/TerrenoLabs/terreno/pull/799))
- `Card` redesign: `container` and `display` variants ([#375](https://github.com/TerrenoLabs/terreno/pull/375))
- MCP documentation search: `terreno_search_docs`, `terreno_get_component_docs` ([#796](https://github.com/TerrenoLabs/terreno/pull/796))
- `@terreno/rtk` exports `devStore` utilities ([#782](https://github.com/TerrenoLabs/terreno/pull/782))

### Fixed

- Unblock Dependabot by upgrading `@terreno/ai` multer dependency ([#803](https://github.com/TerrenoLabs/terreno/pull/803))
- Fix CI: install workspace deps before Trigger EAS Workflow dispatch ([#805](https://github.com/TerrenoLabs/terreno/pull/805))

## [0.20.2] - 2026-06-17

### Changed

- Normalize `Badge` height to 20px; add Badge vs SelectBadge demo ([#751](https://github.com/TerrenoLabs/terreno/pull/751))

## [0.20.1] - 2026-06-16

### Added

- `@terreno/ui`: support registering custom icons ([#771](https://github.com/TerrenoLabs/terreno/pull/771))
- Expo skills for AI agents ([#777](https://github.com/TerrenoLabs/terreno/pull/777))
- Admin UI v2 IP with Django-style `home.slots` ([#775](https://github.com/TerrenoLabs/terreno/pull/775))
- `@terreno/ai`: export `./parseAiJson` subpath ([#783](https://github.com/TerrenoLabs/terreno/pull/783))

### Changed

- Normalize skill descriptions to single-line UI summaries ([#772](https://github.com/TerrenoLabs/terreno/pull/772))

### Fixed

- Restore demo CI ordering checks ([#770](https://github.com/TerrenoLabs/terreno/pull/770))
- Fix Appium dev-client smoke tests on Android and iOS ([#773](https://github.com/TerrenoLabs/terreno/pull/773))

## [0.16.0] - 2026-06-02

Historical `@terreno/api` release notes preserved from the former
`api/CHANGELOG.md` (packages now version in lockstep from 0.20.0 onward).

### Added

- **`modelRouter` actions** — `instanceActions` and `collectionActions` on
  `ModelRouterOptions` for named operations at `/resource/:id/action` and
  `/resource/action`
- **`loadDocOr404`** — shared document loader used by permission middleware and
  instance actions (soft-delete-aware 404 metadata preserved)

### Changed

- Permission middleware doc loading delegates to `loadDocOr404` (behavior-preserving)

### Dependencies

- Added `@asteasolutions/zod-to-openapi` ^8.5.0
- Added **`zod` ^4.3.6 as a peer dependency** for backends defining action Zod
  schemas

### Migration

- Regenerate frontend SDKs after adding actions; `operationId` values follow
  `{tag}_{actionName}` (e.g. `todos_markComplete`)

## [0.20.0] - 2026-06-14

Upgrade note: [`mcp-server/src/docs/upgrades/0.20.0.md`](mcp-server/src/docs/upgrades/0.20.0.md).

### Changed

- **Breaking:** `@terreno/api` `ConfigurationApp`: `POST {basePath}/list-secrets` is
  now read-only validation/status — it no longer resolves or returns secret values;
  `PATCH {basePath}` strips `secret: true` fields ([#768](https://github.com/TerrenoLabs/terreno/pull/768))
- **`configurationPlugin` no longer adds the `_singleton` unique index by default**
  — opt in via `enforceSingletonIndex: true`
- **`configurationPlugin` singleton semantics are soft-delete aware**
- **`configurationPlugin.updateConfig` applies updates via `findOneAndUpdate({$set})`
  with dotted paths** instead of `Object.assign` + `doc.save()`
- Prefix `terreno-planning` Cursor plugin skills with `terreno-` ([#764](https://github.com/TerrenoLabs/terreno/pull/764))
- Submit skill: merge-first PR body updates ([#765](https://github.com/TerrenoLabs/terreno/pull/765))

### Added

- `@terreno/api` configuration and secret upgrades: `CompositeSecretProvider`,
  `CachingSecretProvider`, pluggable `permissions`, `preUpdate`/`postUpdate` hooks,
  optional `version` on secret resolution ([#768](https://github.com/TerrenoLabs/terreno/pull/768))
- OpenFeature migration for feature flags: `MongoFeatureFlagProvider`,
  `GET …/flagConfiguration`, `useTerrenoFeatureFlags` hook ([#761](https://github.com/TerrenoLabs/terreno/pull/761))
- `SecretProvider.getSecret(secretName, version?)` and `flattenToDotPaths` export

### Deprecated

- Legacy `GET …/evaluate` feature-flag endpoint (sends `Deprecation`/`Sunset` headers)
  ([#761](https://github.com/TerrenoLabs/terreno/pull/761))

[57.0.0]: https://github.com/TerrenoLabs/terreno/releases/tag/57.0.0
[57.0.0-beta.1]: https://github.com/TerrenoLabs/terreno/releases/tag/57.0.0-beta.1
[56.0.0-beta.2]: https://github.com/TerrenoLabs/terreno/releases/tag/56.0.0-beta.2
[0.30.0]: https://github.com/TerrenoLabs/terreno/releases/tag/0.30.0
[0.29.0]: https://github.com/TerrenoLabs/terreno/releases/tag/0.29.0
[0.28.0]: https://github.com/TerrenoLabs/terreno/releases/tag/0.28.0
[0.27.0]: https://github.com/TerrenoLabs/terreno/releases/tag/0.27.0
[0.26.0]: https://github.com/TerrenoLabs/terreno/releases/tag/0.26.0
[0.25.0]: https://github.com/TerrenoLabs/terreno/releases/tag/0.25.0
[0.24.0]: https://github.com/TerrenoLabs/terreno/releases/tag/0.24.0
[0.23.1]: https://github.com/TerrenoLabs/terreno/releases/tag/0.23.1
[0.23.0]: https://github.com/TerrenoLabs/terreno/releases/tag/0.23.0
[0.22.2]: https://github.com/TerrenoLabs/terreno/releases/tag/0.22.2
[0.22.1]: https://github.com/TerrenoLabs/terreno/releases/tag/0.22.1
[0.22.0]: https://github.com/TerrenoLabs/terreno/releases/tag/0.22.0
[0.21.0]: https://github.com/TerrenoLabs/terreno/releases/tag/0.21.0
[0.20.2]: https://github.com/TerrenoLabs/terreno/releases/tag/0.20.2
[0.20.1]: https://github.com/TerrenoLabs/terreno/releases/tag/0.20.1
[0.20.0]: https://github.com/TerrenoLabs/terreno/releases/tag/0.20.0
[0.16.0]: https://github.com/TerrenoLabs/terreno/releases/tag/0.16.0
