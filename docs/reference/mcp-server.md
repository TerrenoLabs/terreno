# @terreno/mcp

Published npm package for the Terreno Model Context Protocol (MCP) server. The monorepo directory is still `mcp-server/`. The package exposes:

- **`terreno-mcp`** — HTTP server used in Cloud Run and local debugging (`src/index.ts`)
- **`terreno-mcp-local`** — stdio server for project runtime tools (`src/local/index.ts`): 16 tools for app/database/log/browser diagnostics, SyncDB state/action/snapshot, dev storage, dev commands, and client dispatch (the Redux `get_rtk_state` and `get_client_state` tools were removed in Terreno 58; use `get_syncdb_state`). `evaluate`, `navigate`, and SyncDB state changes are gated by `TERRENO_MCP_EVAL`. Metro URL defaults from `frontend/package.json` `--port` or `TERRENO_METRO_URL`. `application_info` reads bootstrap `backend/` + `frontend/`, or this monorepo's `example-backend/` + `example-frontend/` (bootstrap names win when both exist).

It provides AI coding assistants with documentation access, code generation tools, and workflow prompts.
For editor configuration and runtime prerequisites, see
[Set up Terreno MCP](../how-to/set-up-terreno-mcp.md). For the end-to-end diagnostic workflow, see
[Debug a Terreno app with MCP](../how-to/debug-with-mcp.md).

Both HTTP MCP surfaces (`@terreno/mcp` and the `modelRouter` endpoint in
`@terreno/api`) use the MCP TypeScript SDK v2 and speak the stateless
`2026-07-28` protocol revision. The HTTP handlers retain the SDK's stateless
legacy fallback for 2025-era clients. `terreno-mcp-local` uses v2 `serveStdio`,
which negotiates the connection era and pins one server instance for that
connection.

## Table of Contents

- [Overview](#overview)
- [Installation](#installation)
- [Resources](#resources)
- [Tools](#tools)
- [Local tools](#local-tools)
- [Prompts](#prompts)
- [Environment Variables](#environment-variables)
- [Development](#development)

## Overview

The MCP server exposes Terreno's documentation and code generation capabilities through the Model Context Protocol, enabling AI assistants (like Claude in Cursor or Claude Desktop) to:

- Access up-to-date documentation for all Terreno packages
- Generate boilerplate code following Terreno conventions
- Provide multi-step workflows for common development tasks

**Key concepts:**

- **Resources**: Read-only documentation from `docs/` directory
- **Tools**: Code generators that return text (AI writes files), documentation search (`terreno_search_docs`, `terreno_get_component_docs`), the public demo catalog (`terreno_list_demo_stories`, `terreno_get_demo_story`), upgrade notes (`terreno_get_upgrade_guide`), plus local-only tools when using `terreno-mcp-local`
- **Prompts**: Pre-built multi-step instructions for complex workflows

## Installation

### With Claude Desktop

Add to `~/Library/Application Support/Claude/claude_desktop_config.json`:

``````json
{
  "mcpServers": {
    "terreno": {
      "command": "bun",
      "args": ["/absolute/path/to/terreno/mcp-server/dist/index.js"]
    }
  }
}
``````

### With Claude Code CLI

Add to your project's `.claude/settings.json`:

``````json
{
  "mcpServers": {
    "terreno": {
      "command": "bun",
      "args": ["./mcp-server/dist/index.js"]
    }
  }
}
``````

### Building from Source

``````bash
# From monorepo root
bun install
bun run mcp:build

# Or from mcp-server directory
cd mcp-server
bun run build
``````

## Resources

Documentation resources accessible via `terreno://` protocol:

| URI | Description |
|-----|-------------|
| `terreno://docs/overview` | Monorepo overview and architecture |
| `terreno://docs/api` | @terreno/api reference documentation |
| `terreno://docs/ui` | @terreno/ui reference documentation |
| `terreno://docs/syncdb` | @terreno/syncdb: synced collections, request client + generated API hooks, auth session, config, flags |
| `terreno://docs/patterns` | Common patterns and best practices |

**How it works:**

- Resources are loaded from markdown files in `docs/` directory
- Content is transformed and served via MCP protocol
- AI assistants cache resources for fast lookup
- Updates require MCP server restart

**Custom docs directory:**

Set `TERRENO_MCP_DOCS_DIR` environment variable to override default path.

## Resource scaffold (`@terreno/mcp/scaffold`)

`planResource({spec, project})` turns a `ResourceSpec` (`name`, `fields`, optional `skip`) into a
typed `ResourcePlan` of `PlanEntry` items (`create`, `edit`, `skip`, `conflict`, `manual`) plus
`postSteps` and `warnings`. It writes nothing. `applyResourcePlan({plan, root, force})` writes
`create` and `edit` entries, writes `conflict` entries only with `force`, and writes nothing and
throws `Refusing to overwrite <n> file(s): <paths>` when a conflict exists without `force`.

The model part plans `<backend>/src/types/models/<name>Types.ts` and
`<backend>/src/models/<name>.ts` (String `_id`, `ownerId`, `strict: "throw"`, a `description` on
every field, `syncPlugin` unless `skip` includes `sync`), plus one export line in each
`index.ts` that exists. Planning again over its own output yields only `skip` entries. Invalid
specs throw: non-PascalCase name, `User`, no fields, reserved or duplicate field names, unknown
field types, non-camelCase field names, and `ref` on a non-ObjectId field.

### Local tool `scaffold_resource`

Plans, and optionally writes, a synced, admin-visible resource in the project the local server
runs in (root from `TERRENO_PROJECT_ROOT` or the nearest Terreno layout; `backend/` or
`example-backend/`, `frontend/` or `example-frontend/`).

| Input | Type | Required | Description |
| --- | --- | --- | --- |
| `name` | `string` | yes | PascalCase resource name |
| `fields` | `ResourceField[]` | yes | `{name, type, required?, unique?, ref?, default?}` |
| `skip` | `string[]` | no | Any of `sync`, `admin`, `test`, `screens` |
| `dryRun` | `boolean` | no | Default `true`: return the plan and write nothing |
| `force` | `boolean` | no | Default `false`: refuse to overwrite files that differ |

The result is `{applied, written, plan}`, returned as `structuredContent` (declared by the
tool's `outputSchema`) and as JSON text. Errors come back as tool results with `isError: true`:
validation messages, `Refusing to overwrite <n> file(s): <paths>`, and
`Could not find a backend/ and frontend/ directory from <root>`. Call it with the default
first, show the plan, then call with `dryRun: false`, then run the plan's `postSteps`. It writes
source files and is not gated by `TERRENO_MCP_EVAL`.

## Tools

### CLI equivalents

Every tool on both servers is also a [`terreno` CLI](cli.md) command that calls the same
handler. The CLI needs no MCP configuration, so prefer it for agents that have a shell.
`terreno tool list` prints this mapping's left column with input schemas (`--json`), and
`terreno tool call <name> --args '<json>'` calls any tool by name.

| Server | Tool | CLI |
| --- | --- | --- |
| local | `application_info` | `terreno info` |
| local | `read_logs` / `last_error` | `terreno logs` / `terreno logs last-error` |
| local | `database_schema` / `database_query` | `terreno db schema` / `terreno db query` |
| local | `get_syncdb_state` | `terreno state` |
| local | `syncdb_snapshot` | `terreno syncdb snapshot <action>` |
| local | `syncdb_action` | `terreno syncdb action <action>` |
| local | `read_local_storage` / `write_local_storage` | `terreno storage read` / `terreno storage write` |
| local | `list_dev_commands` / `invoke_dev_command` | `terreno dev list` / `terreno dev run <name>` |
| local | `dispatch_client_action` | `terreno dispatch <type>` |
| local | `navigate` / `evaluate` | `terreno navigate <path>` / `terreno eval --code <js>` |
| local | `browser` | `terreno browser <action>` or `terreno web` |
| local | `scaffold_resource` | `terreno generate resource` |
| hosted | `terreno_search_docs` / `terreno_get_component_docs` | `terreno docs search` / `terreno docs component` |
| hosted | `terreno_list_demo_stories` / `terreno_get_demo_story` | `terreno tool call terreno_list_demo_stories --args '{"category":"Form"}'` / `terreno tool call terreno_get_demo_story --args '{"name":"Button"}'` |
| hosted | `terreno_get_upgrade_guide` | `terreno docs upgrade --from --to` |
| hosted | `terreno_search_update_notes` / `terreno_get_update_note` / `terreno_ask_update_help` | `terreno docs notes search` / `get` / `ask` |
| hosted | `terreno_generate_model` / `_route` / `_screen` / `_form_fields` | `terreno generate model` / `route` / `screen` / `form` |
| hosted | `terreno_install_admin` | `terreno generate admin` |
| hosted | `terreno_scaffold_resource` | `terreno generate resource` |
| hosted | `terreno_validate_model_schema` / `terreno_validate_ui_blocks` | `terreno validate schema` / `terreno validate blocks` |
| hosted | `terreno_bootstrap_ai_rules` | `terreno bootstrap rules` |

Prompts and resources have no CLI command: prompts are covered by the installable skills, and
resources by `terreno docs search`.

Code generation tools return TypeScript/JavaScript code as text. **Code generation tools do not
write files** — the AI assistant receives the code and writes it to appropriate locations. Scaffold
a new app with [`create-terreno-app`](create-terreno-app.md) (`bunx create-terreno-app`), not an MCP
tool.

The local `browser` tool is the exception: its `screenshot` action writes an image file. See
[`browser`](#browser).

### SyncDB runtime tools

Create the app client with `debug: true` so it registers by its configured
`name`. The local MCP uses the in-process registry when available and Hermes CDP
for a separately running app.

| Tool | Purpose |
| --- | --- |
| `get_syncdb_state` | Read status, entities/tombstones, outbox, conflicts, cursors, streams, repair markers, values, and debugger events |
| `syncdb_snapshot` | Capture, list, get, compare, or delete snapshots held by this MCP process |
| `syncdb_action` | Mutate or directly edit local state, flush, reconcile/resync, resolve/retry, toggle offline, clear debug events, or merge a snapshot |

State and snapshot responses redact fields containing `password`, `token`,
`secret`, `authorization`, or `cookie`. Snapshot merge payloads are retained
privately and are not returned. Start the local MCP with
`TERRENO_MCP_EVAL=1` before calling `syncdb_action`.

See [Debug a Terreno app with MCP](../how-to/debug-with-mcp.md) for examples and
safety guidance.

### Dev client hooks (`@terreno/syncdb`)

| Tool | EVAL | Registration |
| --- | --- | --- |
| `read_logs` / `last_error` | no | sources include **network** and **native** |
| `dispatch_client_action` | yes | `registerTerrenoDevClientDispatch` |
| `read_local_storage` / `write_local_storage` | write | `registerTerrenoDevStorage` (reads redact auth-like keys) |
| `list_dev_commands` / `invoke_dev_command` | invoke | `registerTerrenoDevCommand` |

Network capture redacts `Authorization`, `Cookie`, `Set-Cookie`, and `Set-Auth-Token`.
Failed requests include the URL from the matching `requestWillBeSent` `requestId`.

### terreno_search_docs

BM25-style keyword search over markdown bundled with the MCP server: `docs/resources/*.md`, synced Diátaxis docs under `docs/versioned/`, and per-component excerpts derived from `ui-types-documentation.json`. **Prefer this tool before guessing** Terreno APIs (same posture as Laravel Boost `search-docs`).

**Parameters:**

``````typescript
{
  queries: string[];       // Required — one or more search phrases
  packages?: string[];     // Optional — filter by package id or scope, e.g. ["api", "@terreno/ui"]
  tokenLimit?: number;      // Approximate max tokens of markdown (default 3000)
  version?: string;         // Optional @terreno/* lockstep version (e.g. 57.2.0). Omit for current `next` docs.
}
``````

Unmatched versions fall back to the nearest retained snapshot (`website/versioned_docs/`, copied into `docs/versioned/` at MCP build). The response names the resolved version and includes a note when a fallback happened. Pass the consumer app's `@terreno/*` version from `application_info` or `package.json`. Range prefixes such as `^57.2.0` are stripped before matching.

### terreno_get_component_docs

Returns the full props table for a single `@terreno/ui` component from `ui-types-documentation.json`, plus short related markdown excerpts when the search index finds matches.

**Parameters:**

``````typescript
{
  component: string;        // e.g. "Button", "TextField"
  version?: string;         // Optional @terreno/* lockstep version. Omit for current TypeDoc props.
}
``````

When `version` matches a retained docs snapshot, the tool returns that version's generated component page (MDX chrome stripped). Snapshot filenames may be hyphenated (`text-field.mdx`) or concatenated (`userinactivity.mdx`); lookup tries both. Otherwise it uses current `ui-types-documentation.json` and notes the fallback.

### terreno_list_demo_stories

Lists the `@terreno/ui` components in the public demo catalog: name, categories, short
description, demo route (`/demo/<Name>`), and story count, plus the production `versionsUrl`.
Hidden diagnostics pages are left out unless `includeHidden` is true.

**Parameters:**

``````typescript
{
  category?: string;        // Optional, case-insensitive: "Foundation" | "Component" | "Pattern" | "Form"
  query?: string;           // Optional text matched against names, descriptions, and story names
  includeHidden?: boolean;  // Optional, default false
}
``````

### terreno_get_demo_story

Returns one demo component: its copyable `usageExample`, `route` and absolute `demoUrl`,
`categories`, and every story id (`<Component> / <story>`, including the top `<Component> / demo`
render) with `stability` (`stable` or `exclude`), `excludeReason`, and `showInDemo`. `versionsUrl`
is the production demo `versions.json`, which lists every published major and preview; read it to
link a reader to the demo for their `@terreno/*` major. Name matching ignores case, spaces, hyphens, and underscores. An
unknown name returns `Unknown demo component "<name>"` with up to five near matches.

**Parameters:**

``````typescript
{
  name: string;             // Required, e.g. "Button", "Email field"
}
``````

Both tools read `demo-catalog.json` from the package's bundled docs. It is generated from the
demo's registered `DemoConfig` (`bun run demo:catalog`, committed as `demo/demo-catalog.json`)
and copied in by `bun run sync-demo-catalog`, which `build` and the Docker image run, so the
server never reads the demo workspace at runtime. See [demo/README.md](../../demo/README.md).

### terreno_get_upgrade_guide

Return bundled Terreno lockstep upgrade notes between two semver versions (markdown). Use before major bumps to `@terreno/*` packages. The response always lists which versions in the range **have** notes. If some or all versions have none, it names those gaps — an empty concatenation would look like “nothing changed,” which is usually false. `fromVersion` must be less than or equal to `toVersion`. Note format: `mcp-server/src/docs/upgrades/README.md`.

**Parameters:**

``````typescript
{
  fromVersion: string;      // Installed @terreno/* semver (e.g. 0.19.0)
  toVersion: string;        // Target semver to upgrade to (e.g. 0.20.0)
}
``````

### terreno_search_update_notes

Search Terreno update notes before answering what changed in a release. It always searches the
bundled `@terreno/*` upgrade markdown. When `TERRENO_HELP_API_URL` is set (optional
`TERRENO_HELP_API_TOKEN`), it also searches product announcements from a Terreno backend help API.
Announcement requests send the app's version as `appVersion`, so notes for releases the app has
not reached stay hidden: `TERRENO_HELP_APP_VERSION` when set, else `expo.version` from the
project's frontend `app.json`. With neither, the API answers as if the app runs the latest release.

| Input | Type | Required | Description |
| --- | --- | --- | --- |
| `queries` | `string[]` | no | Keyword phrases, e.g. `["billing", "syncdb offline"]` |
| `question` | `string` | no | Natural-language question; treated as an extra search phrase |
| `source` | `"auto"` \| `"bundled"` \| `"announcement"` | no | Where to search (default `auto`: bundled, plus announcements when the help API is configured) |
| `limit` | `number` | no | Maximum matches to return (default 10) |
| `includeArchived` | `boolean` | no | Include archived announcements (published-only by default) |

**Returns:** JSON text `{hits, sources}`. Each hit is `{id, kind, title, excerpt, version?,
status?, publishedAt?, archivedAt?}`, where `kind` is `upgrade` or `announcement` and `id` is
`upgrade:<semver>` or `announcement:<mongoId>`. `sources` lists what was searched
(`bundled-upgrades`, `announcements-api`, or `announcements-api-error:<message>` when the help
API call failed).

``````json
{"queries": ["syncdb offline"], "source": "bundled", "limit": 5}
``````

CLI: `terreno docs notes search syncdb offline --source bundled --limit 5`

### terreno_get_update_note

Return the full text of one update note by the `id` from `terreno_search_update_notes`.

| Input | Type | Required | Description |
| --- | --- | --- | --- |
| `id` | `string` | yes | `upgrade:<semver>` (e.g. `upgrade:57.3.0`), `announcement:<mongoId>`, or a bare upgrade semver |
| `includeArchived` | `boolean` | no | Allow archived announcements when fetching from the help API |

**Returns:** JSON text `{id, kind, title, body, version?, status?, platforms?, publishedAt?,
archivedAt?, expiresAt?}`. An upgrade `body` is that version's upgrade-guide markdown. An
announcement id fails unless `TERRENO_HELP_API_URL` is set.

``````json
{"id": "upgrade:57.3.0"}
``````

CLI: `terreno docs notes get upgrade:57.3.0`

### terreno_ask_update_help

Ask a natural-language question against update notes. It runs the same search as
`terreno_search_update_notes` (source `auto`) and formats the top matches.

| Input | Type | Required | Description |
| --- | --- | --- | --- |
| `question` | `string` | yes | Question about what changed, e.g. "How do I migrate billing webhooks?" |
| `limit` | `number` | no | Maximum matches to include (default 5) |
| `includeArchived` | `boolean` | no | Include archived announcements when the help API is configured |

**Returns:** Plain text: `Question:`, `Sources:`, then one `- [kind] title (id) — status` line
per match with its excerpt beneath. Fetch a full note with `terreno_get_update_note`. With no
match it names the sources searched.

``````json
{"question": "How do I migrate from RTK to syncdb?", "limit": 3}
``````

CLI: `terreno docs notes ask How do I migrate from RTK to syncdb --limit 3`

### terreno_generate_model

Generate a Mongoose model with Terreno conventions, built from the same templates as `terreno generate resource`: plugins imported from `./modelPlugins`, `strict: "throw"`, a `description` on every field, and the types file appended under a `// --- src/types/models/<name>Types.ts ---` divider. `ownerId` is emitted only when `hasOwner` is true. The model is never synced (no String `_id`, no `syncPlugin`). `softDelete` is accepted and ignored because `addDefaultPlugins` already applies `isDeletedPlugin`.

**Parameters:**

``````typescript
{
  name: string;              // Model name (PascalCase)
  fields: Array<{
    name: string;            // Field name (camelCase)
    type: string;            // "String" | "Number" | "Boolean" | "Date" | "ObjectId"
    required?: boolean;
    default?: string;        // Default value as string
    ref?: string;            // Referenced model name (for ObjectId)
    description?: string;    // Field description (recommended)
  }>;
  hasOwner?: boolean;        // Add ownerId field (default: false)
  softDelete?: boolean;      // Add deleted field (default: false)
  timestamps?: boolean;      // Add created/updated fields (default: true)
}
``````

**Example:**

``````json
{
  "name": "Product",
  "fields": [
    {"name": "title", "type": "String", "required": true, "description": "Product title"},
    {"name": "price", "type": "Number", "required": true, "description": "Price in cents"},
    {"name": "active", "type": "Boolean", "default": "true", "description": "Is product active"}
  ],
  "hasOwner": true,
  "softDelete": true
}
``````

**Returns:**

- Model schema code with proper type definitions
- Methods and statics structure
- Plugin configuration
- Export statements

### terreno_generate_route

Generate a `modelRouter("<routePath>", Model, {...})` registration (three-argument form) with permissions and query options. The owner filter and `preCreate` appear only when `ownerFiltered` is true. Sync and admin config are left out; use `terreno generate resource` for those.

**Parameters:**

``````typescript
{
  modelName: string;         // Model name (PascalCase)
  routePath: string;         // API path (e.g., "/products")
  permissions?: {
    create?: "any" | "authenticated" | "admin" | "owner";
    list?: "any" | "authenticated" | "admin" | "owner";
    read?: "any" | "authenticated" | "admin" | "owner";
    update?: "any" | "authenticated" | "admin" | "owner";
    delete?: "any" | "authenticated" | "admin" | "owner";
  };
  queryFields?: string[];    // Allowed query parameters
  ownerFiltered?: boolean;   // Apply OwnerQueryFilter (default: false)
  sort?: string;             // Default sort order (e.g., "-created")
  populate?: Array<{path: string; fields?: string[]}>;
}
``````

**Example:**

``````json
{
  "modelName": "Product",
  "routePath": "/products",
  "permissions": {
    "create": "authenticated",
    "list": "any",
    "read": "any",
    "update": "owner",
    "delete": "admin"
  },
  "queryFields": ["active", "category"],
  "ownerFiltered": true,
  "sort": "-created"
}
``````

**Returns:**

- Router setup code with modelRouter configuration
- Permission mapping
- Lifecycle hooks structure
- Instructions for registering route

### terreno_generate_screen

Generate React Native screen component with Terreno UI components. `list`, `detail` and `form` screens come from the same templates as `terreno generate resource` (generated `@/store/syncDbSdk` hooks) and start with a comment that the screen needs a synced collection, created with `terreno generate resource <Name>`. `empty` is unchanged.

**Parameters:**

``````typescript
{
  name: string;              // Screen name (PascalCase)
  type: "list" | "detail" | "form" | "empty";
  modelName?: string;        // Model name for CRUD screens
  fields?: string[];         // Fields to display/edit
  collection?: string;       // Synced collection (default: kebab-case plural of modelName)
}
``````

**Example:**

``````json
{
  "name": "ProductList",
  "type": "list",
  "modelName": "Product",
  "fields": ["title", "price", "active"]
}
``````

**Returns:**

- React Native functional component
- `@terreno/syncdb/react` hooks against the synced collection: `useQuery` + `useSyncStatus` (list), `useEntity` (detail), `useMutate().create` (form). For a model that is not synced, swap them for the generated `@/store/apiSdk` hooks
- @terreno/ui components (Box, Text, Button, Page, etc.)
- Empty and not-found states

### terreno_generate_form_fields

Generate form field components for a model.

**Parameters:**

``````typescript
{
  modelName: string;         // Model name (PascalCase)
  fields: Array<{
    name: string;
    type: "text" | "number" | "boolean" | "date" | "select";
    required?: boolean;
    options?: string[];      // For select fields
  }>;
}
``````

**Example:**

``````json
{
  "modelName": "Product",
  "fields": [
    {"name": "title", "type": "text", "required": true},
    {"name": "price", "type": "number", "required": true},
    {"name": "category", "type": "select", "options": ["electronics", "books", "clothing"]}
  ]
}
``````

**Returns:**

- TextField, NumberField, SelectField components
- Validation logic structure
- Form state management pattern

### terreno_validate_model_schema

Validate a Mongoose schema against Terreno conventions.

**Parameters:**

``````typescript
{
  schemaCode: string;        // Full schema code to validate
}
``````

**Returns:**

- List of convention violations
- Recommendations for fixes
- Severity levels (error, warning, info)

### terreno_validate_ui_blocks

Check one whole-reply YAML or JSON document. The text is the same report `terreno-blocks validate` prints: each problem is `path  CODE  message — fix`. A valid document with no warnings returns an empty string.

**Parameters:**

``````typescript
{
  document: string; // Required — the YAML or JSON document
}
``````

**Returns:**

- The CLI report, including a trailing newline when there is at least one line
- An empty string when the document is valid and has no warnings

### terreno_bootstrap_ai_rules

Scaffold AI coding assistant rules (AGENTS.md, Cursor/Windsurf rules, Copilot instructions, rulesync config).

**Parameters:**

``````typescript
{
  appName: string;
  appDisplayName: string;
  description?: string;
  /** Optional — which @terreno/* packages to merge into rules. Use ids like `api`, `ui`, `syncdb`, `admin-backend`, `admin-frontend`, or `@terreno/api`. Omit or pass only what the app uses so admin guidelines stay out of projects without the admin panel. */
  packages?: string[];
}
``````

Guideline bodies are composed from per-package `.ai/guidelines/core.md` files, copied into this package at build time (`bun run sync-package-guidelines` in `mcp-server/`).

**Returns:** Rules files and instructions for installing/syncing with rulesync.

### terreno_install_admin

Generate admin panel integration for `@terreno/admin-backend` and `@terreno/admin-frontend`.

**Parameters:** Model configurations with `modelName`, `routePath`, `displayName`, `listFields`, etc.

**Returns:** Frontend screen files and backend/frontend setup snippets. The generated
`admin/_layout.tsx` wraps the routes in `AdminProvider` with `apiOrigin={baseUrl}` (from
`@terreno/syncdb/config`) and `getAuthHeaders` reading `authProvider.getToken()` from the
scaffold's `frontend/store/syncdb.ts`.

### terreno_scaffold_resource

Plan every file a new resource needs (model, types, route, backend test, synced screens) as typed
entries. It writes nothing: the hosted server cannot see your files, so the plan carries the
warning "Plan only" and files listed as `create` may already exist.

**Parameters:** `name` (PascalCase), `fields` (`name`, `type`, `required`, `unique`, `ref`),
optional `skip`, `backendDir`, `frontendDir`, and `existingFiles` (a map of project-relative path
to current contents). Pass `backend/src/buildApp.ts` and `frontend/app/(tabs)/_layout.tsx` in
`existingFiles` to turn their `manual` entries into exact `edit` entries.

**Returns:** `{plan}` as text and `structuredContent`. To apply it, use the local tool
`scaffold_resource` or run `terreno generate resource`.

## Local tools

`terreno-mcp-local` serves one tool per name in `LOCAL_TOOL_NAMES`
(`mcp-server/src/local/localToolNames.ts`). Every tool returns one text content block. The
**EVAL** line says whether the tool refuses to run unless the local server's environment sets
`TERRENO_MCP_EVAL=1` (or `true`); a refused call returns a `Refused: set TERRENO_MCP_EVAL=1 …`
message instead of acting.

Tools that reach the running app use the in-process registry when the app runs in the same
process (tests), and otherwise Metro's Hermes Chrome DevTools Protocol (CDP) target: the server
reads `<metro>/json/list` and connects to the target's `webSocketDebuggerUrl`. Hermes allows one
debugger connection, so close React Native DevTools first. CDP-backed responses carry a `status`
string describing the connection.

### application_info

Report the project root and key dependency versions: `@terreno/*` packages, Expo, React, React
Native, Mongoose, and Bun. Reads bootstrap `backend/` + `frontend/`, or this monorepo's
`example-backend/` + `example-frontend/`. Call it at the start of a chat and write
version-specific code.

**Inputs:** none.

**Returns:** Markdown: `# Application info` with `projectRoot`, root package name and version,
whether `bun.lock` exists, root `@terreno/*` dependencies, then one section per backend and
frontend package with its name, version, and dependency versions.

``````json
{}
``````

CLI: `terreno info` · EVAL: no

### database_schema

List Mongo collections with indexes and estimated counts, plus static excerpts from
`backend/src/models/*.ts`. Uses `MONGO_URI` from `backend/.env` or the environment.

| Input | Type | Required | Description |
| --- | --- | --- | --- |
| `collectionFilter` | `string` | no | Substring filter for collection names |
| `summary` | `boolean` | no | When true, print only the model file count instead of excerpts |

**Returns:** Markdown: a "Declared models" section, then a "Live MongoDB" section with
`estimatedCount` and `indexes` per collection. Without a Mongo URI the live section says how to
set one.

``````json
{"collectionFilter": "todo", "summary": true}
``````

CLI: `terreno db schema --collection-filter todo --summary` · EVAL: no

### database_query

Run a read-only Mongo query. Aggregation pipelines reject `$out`, `$merge`, and `$function`.

| Input | Type | Required | Description |
| --- | --- | --- | --- |
| `collection` | `string` | yes | Collection name |
| `operation` | `"find"` \| `"aggregate"` \| `"countDocuments"` \| `"distinct"` | yes | Query kind |
| `filter` | `object` | no | Filter for `find`, `countDocuments`, and `distinct` |
| `pipeline` | `object[]` | no | Stages for `aggregate` |
| `field` | `string` | no | Field for `distinct` |
| `limit` | `number` | no | Result cap (default 50, max 200) |

**Returns:** JSON text. `find` / `aggregate`: `{collection, count, rows}`. `countDocuments`:
`{collection, count}`. `distinct`: `{collection, field, truncated, values}`.

``````json
{"collection": "todos", "operation": "find", "filter": {"completed": false}, "limit": 10}
``````

CLI: `terreno db query --collection todos --operation find --filter '{"completed":false}' --limit 10` · EVAL: no

### read_logs

Merged log tail: backend JSONL (`.terreno/logs/app.log`), browser JSONL
(`.terreno/logs/browser.log`), Metro `/events`, Hermes console (`app`), CDP network requests
(`network`), and optional platform logs (`native`, through adb or simctl).

| Input | Type | Required | Description |
| --- | --- | --- | --- |
| `sources` | `string[]` | no | Any of `backend`, `browser`, `metro`, `app`, `network`, `native` (default: all but `native`) |
| `entries` | `number` | no | Entries to return (default 200, max 2000) |
| `level` | `string` | no | Keep only entries at this level (case-insensitive) |
| `since` | `string` | no | ISO-8601 timestamp; drops timestamped entries before it |

**Returns:** JSON text `{connection, entries, metroHint, projectRoot}`, with `entries` merged in
timestamp order.

``````json
{"sources": ["backend", "network"], "level": "error", "entries": 50}
``````

CLI: `terreno logs --sources backend,network --level error --entries 50` · EVAL: no

### last_error

Return the most recent error-level entry across the selected log sources.

| Input | Type | Required | Description |
| --- | --- | --- | --- |
| `sources` | `string[]` | no | Same values as `read_logs` (default: all six, including `native`) |

**Returns:** The raw log line of the latest error, or a "No recent error-level entries" message
naming the sources and the CDP connection status.

``````json
{"sources": ["backend"]}
``````

CLI: `terreno logs last-error --sources backend` · EVAL: no

### get_syncdb_state

Inspect a live SyncDB client created with `createSyncDb({debug: true})`: status, entities
(including tombstones and pending metadata), decoded outbox, conflicts, cursors, streams, repair
markers, values, and debugger events.

| Input | Type | Required | Description |
| --- | --- | --- | --- |
| `name` | `string` | no | Client name; defaults to the first registered client |
| `collection` | `string` | no | Collection filter |
| `entityId` | `string` | no | Entity id filter |
| `limit` | `number` | no | Entities per collection (default 500, max 2000) |
| `includeDebugEvents` | `boolean` | no | `false` returns debug stats without event bodies |

**Returns:** JSON text of the client's inspect state. Fields whose names contain `password`,
`token`, `secret`, `authorization`, or `cookie` are redacted. When no client is reachable, the
reason as text.

``````json
{"collection": "todos", "includeDebugEvents": false}
``````

CLI: `terreno state --collection todos --no-events` · EVAL: no

### syncdb_action

Change a live SyncDB client.

| Input | Type | Required | Description |
| --- | --- | --- | --- |
| `action` | `string` | yes | `mutate`, `setLocalEntity`, `deleteLocalEntity`, `flush`, `reconcile`, `forceResync`, `resolveConflict`, `retryFailed`, `goOffline`, `goOnline`, `clearDebug`, or `mergeSnapshot` |
| `name` | `string` | no | Client name |
| `collection`, `id` | `string` | no | Target row for `mutate`, `setLocalEntity`, `deleteLocalEntity` |
| `data` | `object` | no | Row data for `mutate` and `setLocalEntity` |
| `operation` | `"create"` \| `"update"` \| `"delete"` | no | `mutate` operation |
| `maxAttempts` | `number` | no | `mutate` retry cap |
| `deleted`, `seq`, `stream` | `boolean`, `number`, `string` | no | `setLocalEntity` tombstone flag, sequence, and stream |
| `mutationId`, `strategy` | `string`, `"useServer"` \| `"keepMine"` | no | `resolveConflict` target and strategy |
| `entityId` | `string` | no | `retryFailed` target |
| `snapshotId` | `string` | no | `mergeSnapshot` source (from `syncdb_snapshot` capture) |

**Returns:** JSON text `{action, client, result, state}`, where `state` is the client's state
after the action (redacted, without debug events). Errors return as text.

``````json
{"action": "flush"}
``````

CLI: `terreno syncdb action flush` · EVAL: yes

### syncdb_snapshot

Capture, list, read, compare, or delete SyncDB snapshots. Snapshots live in the memory of the
MCP process (or the CLI session) and are gone when it stops. A capture keeps the full mergeable
TinyBase content for a later `syncdb_action` `mergeSnapshot`; returned state is redacted.

| Input | Type | Required | Description |
| --- | --- | --- | --- |
| `action` | `"capture"` \| `"list"` \| `"get"` \| `"compare"` \| `"delete"` | yes | Snapshot operation |
| `name` | `string` | no | Client name for `capture` |
| `collection`, `entityId`, `limit`, `includeDebugEvents` | | no | Same filters as `get_syncdb_state`, for `capture` |
| `snapshotId` | `string` | no | Snapshot for `get`, `delete`, and the left side of `compare` |
| `otherSnapshotId` | `string` | no | Right side of `compare` |

**Returns:** JSON text. `capture` / `get`: `{id, capturedAt, clientName, state}`. `list`: an
array of `{id, capturedAt, clientName}`. `compare`: `{diffCount, diffs, left, right, truncated}`
with each diff `{path, before, after}`. `delete`: `{deleted, snapshotId}`.

``````json
{"action": "compare", "snapshotId": "syncdb-20261130120000000-1", "otherSnapshotId": "syncdb-20261130120500000-2"}
``````

CLI: `terreno syncdb snapshot compare --snapshot-id <id> --other-snapshot-id <id>` · EVAL: no

### evaluate

Run JavaScript in the app runtime with Hermes `Runtime.evaluate` over Metro CDP.

| Input | Type | Required | Description |
| --- | --- | --- | --- |
| `code` | `string` | yes | JavaScript expression |

**Returns:** JSON text `{result, status}`, or `{error, status}` when evaluation fails.

``````json
{"code": "globalThis.location?.pathname"}
``````

CLI: `terreno eval --code 'globalThis.location?.pathname'` · EVAL: yes

### navigate

Navigate an Expo Router app (`router.navigate` / `push`) over the same Hermes CDP connection.

| Input | Type | Required | Description |
| --- | --- | --- | --- |
| `path` | `string` | yes | Route path, e.g. `/todos` |

**Returns:** JSON text `{result, status}`, or `{error, status}`.

``````json
{"path": "/profile"}
``````

CLI: `terreno navigate /profile` · EVAL: yes

### dispatch_client_action

Dispatch a dev client action on `globalThis.__TERRENO_DEV_CLIENT_DISPATCH__`, registered with
`registerTerrenoDevClientDispatch` from `@terreno/syncdb` in `__DEV__`. Prefer `syncdb_action` for
synced collection writes.

| Input | Type | Required | Description |
| --- | --- | --- | --- |
| `type` | `string` | yes | Action type string |
| `payload` | any JSON | no | Action payload |

**Returns:** JSON text: `{ok, result, status}` in process, or `{result, status}` /
`{error, status}` over CDP.

``````json
{"type": "app/resetOnboarding", "payload": {"step": 0}}
``````

CLI: `terreno dispatch app/resetOnboarding --payload '{"step":0}'` · EVAL: yes

### read_local_storage

Read AsyncStorage keys registered through `registerTerrenoDevStorage()` in the running app.
Values of auth-like keys are redacted, and long values are truncated.

| Input | Type | Required | Description |
| --- | --- | --- | --- |
| `keys` | `string[]` | no | Keys to read |
| `prefix` | `string` | no | Read keys starting with this prefix |

**Returns:** JSON text: `{count, entries, status}` in process, or `{result, status}` over CDP.

``````json
{"prefix": "theme"}
``````

CLI: `terreno storage read --prefix theme` · EVAL: no

### write_local_storage

Write one AsyncStorage key through the dev storage adapter.

| Input | Type | Required | Description |
| --- | --- | --- | --- |
| `key` | `string` | yes | Storage key |
| `value` | `string` | yes | String value |

**Returns:** JSON text: `{key, ok, status}` in process (`{error, ok: false}` for a key that is
not writable), or `{result, status}` over CDP.

``````json
{"key": "themePreference", "value": "dark"}
``````

CLI: `terreno storage write --key themePreference --value dark` · EVAL: yes

### list_dev_commands

List dev commands registered with `registerTerrenoDevCommand()` in the running app.

**Inputs:** none.

**Returns:** JSON text `{commands, status}`.

``````json
{}
``````

CLI: `terreno dev list` · EVAL: no

### invoke_dev_command

Invoke one dev command by name. Call `list_dev_commands` first.

| Input | Type | Required | Description |
| --- | --- | --- | --- |
| `name` | `string` | yes | Registered command name |
| `arguments` | `object` | no | Arguments passed to the command |

**Returns:** JSON text: `{ok, result, status}` in process, or `{result, status}` /
`{error, status}` over CDP.

``````json
{"name": "seedTodos", "arguments": {"count": 5}}
``````

CLI: `terreno dev run seedTodos --args '{"count":5}'` · EVAL: yes

### browser

Drive the web app with Bun 1.4's built-in headless WebView, one step per call.

| Input | Type | Required | Description |
| --- | --- | --- | --- |
| `action` | `string` | yes | `open`, `click`, `type`, `press`, `scroll`, `evaluate`, `snapshot`, `screenshot`, `back`, `forward`, `reload`, `wait`, or `close` |
| `url` | `string` | no | URL for `open` (`http:` or `https:` only) |
| `width`, `height` | `number` | no | Viewport size for `open` |
| `dataDir` | `string` | no | Persistent browser-profile directory for `open` |
| `selector` | `string` | no | CSS selector for `click`, `type`, or `scroll` |
| `text` | `string` | no | Text inserted by `type` |
| `key`, `modifiers` | `string`, `("Shift" \| "Control" \| "Alt" \| "Meta")[]` | no | Key and modifiers for `press` |
| `x`, `y` | `number` | no | Pixel deltas for `scroll` |
| `code` | `string` | no | JavaScript expression for `evaluate` |
| `output`, `quality` | `string`, `number` | no | Screenshot path (`.png`, `.jpg`, `.webp`) and JPEG/WebP quality 0–100 |
| `timeout` | `number` | no | Selector wait in milliseconds |

**Returns:** JSON text `{action, ok, title, url}` plus the action's own field: `selector`, `key`,
`result` (`evaluate`), `snapshot` (`snapshot`), `output` (`screenshot`), or `milliseconds`
(`wait`). `close` returns `{action, ok}`.

CLI: `terreno browser <action>` (step by step) or `terreno web` (one sequence) · EVAL: only the
`evaluate` action

Its `screenshot` action writes the requested image path so an
agent can attach the rendered result as verification evidence. It keeps one headless session alive
for the MCP connection. Call `open` first, perform interactions, call `snapshot` and `screenshot` to
prove the final state, then call `close`.

`open` accepts only `http:` and `https:` URLs. Snapshots redact password input values; use them for
page structure and visible state, not credential inspection.

``````json
{"name":"browser","arguments":{"action":"open","url":"http://localhost:8082","width":1280,"height":720}}
{"name":"browser","arguments":{"action":"wait","timeout":1000}}
{"name":"browser","arguments":{"action":"click","selector":"button[type=submit]"}}
{"name":"browser","arguments":{"action":"snapshot"}}
{"name":"browser","arguments":{"action":"screenshot","output":"/opt/cursor/artifacts/app.png"}}
{"name":"browser","arguments":{"action":"close"}}
``````

`browser` requires Bun 1.4 or newer. macOS uses system WebKit; Linux and Windows use an installed
Chrome, Chromium, or Edge through the Chrome DevTools Protocol. Browser storage is ephemeral unless
`open` receives `dataDir`. Set `TERRENO_MCP_EVAL=1` to enable its arbitrary-JavaScript `evaluate`
action. Screenshot paths must stay under the project root or `/opt/cursor/artifacts`; persistent
browser data must stay under the project root. Calls are serialized around the one session owned by
the local MCP process.

## Prompts

Multi-step workflow prompts that guide AI assistants through complex tasks.

### terreno_bootstrap

Workflow prompt for scaffolding a new Terreno app. Instructs the assistant to run `bunx create-terreno-app`, then `terreno_bootstrap_ai_rules`.

**Arguments:**

- `appName` (string) — Application name in kebab-case
- `appDisplayName` (string) — Human-readable display name

### terreno_upgrade

Lockstep Terreno upgrade workflow: read bundled upgrade notes, bump `@terreno/*` packages, run tests, and delegate Expo SDK steps to the official upgrading-expo skill.

**Arguments:** `targetVersion` (optional) — target `@terreno/*` semver; omit to mean latest stable.

### terreno_create_crud_feature

Generate complete CRUD feature: backend model + routes + frontend screens.

**Arguments:**

- `name` (string) — Feature name (e.g., "Product")
- `fields` (string) — Comma-separated fields: `title:string,price:number,active:boolean`
- `hasOwner` (string) — "yes" or "no" (default: "no")

**Workflow:**

1. Generate Mongoose model with type definitions
2. Generate API routes with permissions
3. Generate list screen with DataTable
4. Generate detail screen
5. Generate form screen with validation
6. Provide instructions for:
   - Registering routes in `server.ts`
   - Regenerating SDK: `bun run sdk`
   - Adding navigation

### terreno_create_api_endpoint

Generate custom (non-CRUD) API endpoint with OpenAPI documentation.

**Arguments:**

- `path` (string) — Endpoint path (e.g., "/stats/summary")
- `method` (string) — HTTP method ("get", "post", "patch", "delete")
- `description` (string) — What the endpoint does

**Workflow:**

1. Generate route handler with asyncHandler
2. Generate OpenAPI builder configuration
3. Generate response types
4. Provide authentication setup instructions
5. Provide SDK regeneration instructions

### terreno_create_ui_component

Generate reusable UI component following @terreno/ui patterns.

**Arguments:**

- `name` (string) — Component name (PascalCase)
- `type` (string) — "display" | "interactive" | "form" | "layout"
- `description` (string) — Component purpose

**Workflow:**

1. Generate component structure with TypeScript types
2. Include @terreno/ui imports (Box, Text, Button, etc.)
3. Add prop definitions with JSDoc
4. Include usage example
5. Provide testing setup

### terreno_create_form_screen

Generate form screen with validation and error handling.

**Arguments:**

- `name` (string) — Screen name (e.g., "CreateProduct")
- `modelName` (string) — Model being created/edited
- `fields` (string) — Comma-separated: `title:text,price:number,active:boolean`

**Workflow:**

1. Generate screen component with Page layout
2. Add form fields from @terreno/ui
3. Include validation logic
4. Add generated `store/apiSdk.ts` mutation hooks (or syncdb `useMutate` for synced collections)
5. Add loading/error/success states
6. Provide navigation setup

### terreno_add_authentication

Generate authentication setup for new projects.

**Arguments:**

- `strategies` (string) — Comma-separated: "email", "github", "google"
- `includeRefreshToken` (string) — "yes" or "no" (default: "yes")

**Workflow:**

1. Configure User model with passport-local-mongoose
2. Set up auth routes in backend
3. Wire `SessionProvider` / `useSession` from `@terreno/syncdb/auth` in the frontend
4. Generate login screen
5. Generate signup screen
6. Set up token storage
7. Provide environment variable list

### terreno_migrate_to_terreno_app

Guide for migrating from `setupServer` to the `TerrenoApp` fluent API pattern.

**Arguments:**

- `serverFile` (string, optional) — Path to server file to migrate (e.g., `src/server.ts`)

### terreno_style_guide

Returns comprehensive code style guide from project documentation.

**No arguments required.**

**Returns:**

- TypeScript conventions
- React/React Native patterns
- Backend API conventions
- Testing practices
- Logging guidelines

## Environment Variables

### Server Configuration

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `8080` | HTTP server port |
| `MCP_HOST` or `HOST` | `0.0.0.0` | Server host address |
| `TERRENO_MCP_DOCS_DIR` | `../docs` | Path to documentation directory (relative to dist/) |
| `TERRENO_PROJECT_ROOT` | nearest Terreno project root | Override local package, database, and log discovery |
| `TERRENO_METRO_URL` | Frontend script port or `http://localhost:8082` | Metro origin used for `/events` and CDP discovery |
| `TERRENO_MCP_EVAL` | Disabled | Set to `1` to enable local MCP `evaluate`, `navigate`, and SyncDB state-changing actions |
| `TERRENO_BROWSER_LOGS` | Enabled only when `NODE_ENV=development` | Set to `true` to opt in in another non-production environment or `false` to disable; production rejects the route, and non-loopback clients must authenticate |

**Example:**

``````bash
PORT=3001 HOST=localhost bun run start
``````

## Development

``````bash
# Install dependencies
bun install

# Build
bun run build

# (Build runs sync-ui-docs, sync-versioned-docs, and sync-package-guidelines before tsc.)
# To refresh only bundled package AI guidelines from the monorepo:
# bun run sync-package-guidelines

# Watch mode (rebuilds on changes)
bun run dev

# Start server
bun run start

# Lint
bun run lint

# Fix lint issues
bun run lint:fix
``````

### Docker

``````bash
# Build image
docker build -t terreno-mcp-server ./mcp-server

# Run container
docker run --rm -p 8080:8080 terreno-mcp-server
``````

### Testing with MCP Inspector

``````bash
# Start server
bun run start

# In another terminal, use MCP inspector
npx @modelcontextprotocol/inspector bun run ./mcp-server/dist/index.js
``````

## Architecture

``````
mcp-server/
├── src/
│   ├── index.ts          # Express server + JSON-RPC handlers
│   ├── resources.ts      # Documentation resource loader
│   ├── tools.ts          # Code generation tools
│   ├── demoCatalog.ts    # Demo catalog tools (reads docs/demo-catalog.json)
│   ├── prompts.ts        # Workflow prompts
│   └── docs/             # Inline documentation content
├── dist/                 # Compiled output
└── Dockerfile            # Container image
``````

**JSON-RPC 2.0 handlers:**

- `resources/list` — List available documentation
- `resources/read` — Read documentation content
- `tools/list` — List available tools
- `tools/call` — Execute a tool
- `prompts/list` — List available prompts
- `prompts/get` — Get prompt details

## Deployment

See [mcp-server/README.md](../../mcp-server/README.md#cicd) for:

- GitHub Actions workflows
- Google Cloud Run deployment
- Required secrets configuration
- Workload Identity Federation setup
