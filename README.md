<p align="center">
  <img src="website/static/img/terreno-docs-icon.png" alt="Terreno sprout logo" width="120" />
</p>

<h1 align="center">Terreno</h1>

<p align="center">
  <strong>Django/Rails for TypeScript — one codebase for iOS, Android, and web.</strong>
</p>

<p align="center">
  <a href="https://terreno-docs.netlify.app">Docs</a> ·
  <a href="https://terreno-demo.netlify.app">Component demo</a> ·
  <a href="https://terreno-frontend.netlify.app">Example app</a> ·
  <a href="docs/tutorials/getting-started.md">Getting started</a> ·
  <a href="ROADMAP.md">Roadmap</a> ·
  <a href="https://github.com/TerrenoLabs/terreno/discussions">Discussions</a>
</p>

<p align="center">
  <a href="https://dl.circleci.com/status-badge/redirect/circleci/6UHiK7pThPXbhnNi3umQNe/LdjghuhydHjFMyFjcEXMA2/tree/master"><img src="https://dl.circleci.com/status-badge/img/circleci/6UHiK7pThPXbhnNi3umQNe/LdjghuhydHjFMyFjcEXMA2/tree/master.svg?style=svg" alt="CircleCI" /></a>
  <a href="https://www.npmjs.com/package/@terreno/api"><img src="https://img.shields.io/npm/v/@terreno/api?label=%40terreno%2Fapi" alt="@terreno/api on npm" /></a>
  <a href="https://www.npmjs.com/package/@terreno/ui"><img src="https://img.shields.io/npm/v/@terreno/ui?label=%40terreno%2Fui" alt="@terreno/ui on npm" /></a>
  <a href="https://www.npmjs.com/package/@terreno/api"><img src="https://img.shields.io/npm/dm/@terreno/api?label=downloads" alt="npm downloads" /></a>
  <a href="https://codecov.io/gh/TerrenoLabs/terreno"><img src="https://codecov.io/gh/TerrenoLabs/terreno/graph/badge.svg" alt="codecov" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
  <a href="CONTRIBUTING.md"><img src="https://img.shields.io/badge/PRs-welcome-brightgreen.svg" alt="PRs welcome" /></a>
  <a href="https://github.com/TerrenoLabs/terreno/discussions"><img src="https://img.shields.io/github/discussions/TerrenoLabs/terreno" alt="GitHub Discussions" /></a>
</p>

---

Terreno is Django/Rails for TypeScript — a batteries-included, full-stack
framework where the undifferentiated 80% of an app is already written. On the
backend you get Mongoose models, auto-generated REST APIs, permissions, an admin
panel, authentication, and an AI service. On the frontend you get one universal
app — a single React Native codebase that ships to iOS, Android, and web. It is
built to be driven by AI coding agents from the first prompt to a production
deploy.

- Batteries included — auth, CRUD APIs, admin, permissions, AI, realtime,
  feature flags, and consent are already built, so your code is business logic.
- Universal by default — one React Native codebase ships to iOS, Android, and
  web. Not a web framework with a mobile bolt-on.
- AI-native — agents are a first-class client of the framework, not an
  afterthought.

Terreno's AI-native story has two layers. The tool layer is a Model Context
Protocol (MCP) server that gives coding agents codegen, documentation search,
and component reference for the framework's conventions. The process layer is the
`/terreno-*` SDLC pipeline — plan, implement test-first, verify in a fresh
context, submit with evidence, then own the review loop — which today runs inside
the Terreno repository while its consumer-installable packaging is finished.
Django gives you `manage.py startapp`; Terreno is building a reviewed path from a
request to a mergeable pull request.

Canonical wording, language rules, and an honest Django/Rails comparison live in
[docs/explanation/positioning.md](docs/explanation/positioning.md).

## Quickstart

Start a new app — backend, Expo frontend, auth, and admin already wired up:

```bash
bunx create-terreno-app my-app --display-name "My App"
```

The [getting started tutorial](docs/tutorials/getting-started.md) walks you from
there to a running app in your browser. Then [build a todo app](docs/tutorials/build-a-todo-app.md)
to add your first synced model, its API, and a screen that uses it.

### Work on Terreno itself

```bash
git clone https://github.com/TerrenoLabs/terreno.git
cd terreno
bun run bootstrap
```

Then run the example full stack ([getting started](docs/tutorials/getting-started.md)):

```bash
# Terminal 1 — backend
bun run backend:dev

# Terminal 2 — frontend
bun run frontend:web
```

Local development, linking packages, and release steps: [CONTRIBUTING.md](CONTRIBUTING.md).

## Packages

Generated from each workspace `package.json` by `bun run packages:sync`. Workspaces not marked `private` are published together from [`.github/workflows/publish-on-tag.yml`](.github/workflows/publish-on-tag.yml).

<!-- terreno:package-bullets:start -->
- **admin-backend/** — Admin panel backend plugin for @terreno/api (`@terreno/admin-backend`)
- **admin-frontend/** — Admin panel frontend screens for @terreno/api backends (`@terreno/admin-frontend`)
- **admin-spa/** — Standalone admin SPA (Expo Router web) plus Express serve plugin (`@terreno/admin-spa`)
- **ai/** — Provider-agnostic AI service with streaming chat, request logging, and admin tools (`@terreno/ai`)
- **announcements/** — In-app product update announcements plugin for @terreno/api (`@terreno/announcements`)
- **api/** — REST API framework for Express/Mongoose (modelRouter, auth, OpenAPI) (`@terreno/api`)
- **api-health/** — Health check plugin for @terreno/api (`@terreno/api-health`)
- **blocks/** — Shared contracts for agent-driven UI: ask schemas, simple cards, and whole-reply block documents (`@terreno/blocks`)
- **cli/** — Terreno CLI for docs, codegen, app scaffolding, and OpenAPI-driven REST clients (`@terreno/cli`)
- **comms/** — Pluggable mail, SMS, push, and verification providers (`@terreno/comms`)
- **create-terreno-app/** — Scaffold a deployable Terreno full-stack app (`create-terreno-app`)
- **demo/** — Demo app for showcasing and testing UI components (`terreno-demo`)
- **example-backend/** — Example Express backend using @terreno/api (`@terreno/example-backend`)
- **example-frontend/** — Example Expo app demonstrating full stack usage (`@terreno/example-frontend`)
- **feature-flags/** — Feature flags and A/B testing plugin for @terreno/api (`@terreno/feature-flags`)
- **jobs/** — Durable background jobs plugin for @terreno/api (`@terreno/jobs`)
- **mcp-gateway/** — Scoped read/write MCP proxy for TerrenoApp (`@terreno/mcp-gateway`)
- **mcp-server/** — MCP server that gives coding agents Terreno docs, codegen tools, and prompts (`@terreno/mcp`)
- **syncdb/** — Local-first data layer with TinyBase, durable outbox, and delta sync (`@terreno/syncdb`)
- **test/** — Shared Bun test helpers, MongoDB preload utilities, and HTTP fixtures (`@terreno/test`)
- **ui/** — React Native UI component library for iOS, Android, and web (`@terreno/ui`)
<!-- terreno:package-bullets:end -->

## Architecture

```
                           BACKEND
  @terreno/api
  - Mongoose models with modelRouter -> CRUD + sync endpoints
  - Better Auth (default) + legacy JWT/Passport
  - Automatic OpenAPI spec generation
                              |
              +---------------+---------------+
              |                               |
     /openapi.json                    sync protocol
              |                               |
     terreno-syncdb-codegen            terreno-syncdb-codegen
     --api-out (non-synced routes)    --out (synced collections)
              |                               |
                           FRONTEND
                       @terreno/syncdb
  - Request client + generated hooks   - useQuery / useMutate (local-first)
  - SessionProvider / useSession       - Offline outbox + conflict UI
  - Feature flags on the sync socket
                              +
  @terreno/ui
  - React Native components (Box, Button, TextField, etc.)
  - TerrenoProvider for theming
```

`@terreno/syncdb` is the only frontend data layer. Terreno 58 removed `@terreno/rtk` and Redux; upgrade with [migrate-rtk-to-syncdb.md](docs/how-to/migrate-rtk-to-syncdb.md).

## Live examples

Public hosted copies of the example apps (not infrastructure you own):

### [Example app](https://terreno-frontend.netlify.app)

<a href="https://terreno-frontend.netlify.app"><img src="website/static/img/terreno-docs-icon.png" alt="Terreno example app" width="96" /></a>

A full-stack todo app built on `@terreno/api`, `@terreno/syncdb`, and
`@terreno/ui` — auth, local-first sync, admin, and AI chat. Source:
[example-frontend/](example-frontend/) and [example-backend/](example-backend/).

### [Terreno Garden — component demo](https://terreno-demo.netlify.app)

<a href="https://terreno-demo.netlify.app"><img src="demo/assets/terreno-garden-banner.png" alt="Terreno Garden: demo and docs" width="600" /></a>

Every `@terreno/ui` component, live, with its variants and states. Source:
[demo/](demo/).

### More

- [Docs](https://terreno-docs.netlify.app)
- MCP server: `https://mcp.terreno.app/mcp`

To deploy your own apps, follow [Deploy to GCP](docs/how-to/deploy-to-gcp.md).

## MCP server

Terreno's MCP server is the **tool** layer of the AI-native pillar: codegen, documentation search, and component reference. Pair it with the `/terreno-*` SDLC pipeline described in [positioning.md](docs/explanation/positioning.md) (the **process** layer; consumer packaging is still in progress).

A second server, `terreno-mcp-local`, runs inside your app repository and adds what the hosted server cannot see: merged backend and client logs, `last_error`, client state, and read-only database inspection. [Set up Terreno MCP](docs/how-to/set-up-terreno-mcp.md) configures both servers; the snippets below cover only the hosted one.

### Cursor

Add this to `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "terreno": {
      "type": "http",
      "url": "https://mcp.terreno.app/mcp"
    }
  }
}
```

### Claude Code / Claude Desktop

```json
{
  "mcpServers": {
    "terreno": {
      "type": "http",
      "url": "https://mcp.terreno.app/mcp"
    }
  }
}
```

If `mcp.terreno.app` does not resolve on your network yet, use
`https://mcp.terreno.flourish.health/mcp`, which serves the same server.

Claude Desktop config paths: macOS `~/Library/Application Support/Claude/claude_desktop_config.json`; Windows `%APPDATA%\Claude\claude_desktop_config.json`.

Restart the assistant after saving.

## Upgrading

`@terreno/*` packages version in lockstep. Fetch notes for your range with the MCP tool `terreno_get_upgrade_guide`, or read `mcp-server/src/docs/upgrades/`. Format: `mcp-server/src/docs/upgrades/README.md`.

If you still call `GET …/feature-flags/evaluate`, migrate using [Add feature flags](docs/how-to/add-feature-flags.md#migrating-from-get-evaluate-openfeature).

## Roadmap

Shipped vs planned work is tracked in [ROADMAP.md](ROADMAP.md). Web SSR and
consumer-installable `/terreno-*` packaging are not shipped yet.

## How to contribute

1. **Talk first.** Quick questions and half-formed ideas go in Slack `#terreno`. Anything worth tracking moves to GitHub.
2. **Need something for an upcoming feature?** Open an [Idea discussion](https://github.com/TerrenoLabs/terreno/discussions/new?category=ideas) with the problem, the feature it unblocks, and when you need it. If it changes a public API or package, open an [RFC](https://github.com/TerrenoLabs/terreno/discussions/new?category=rfcs) instead.
3. **Check what's coming.** [ROADMAP.md](ROADMAP.md) is generated from the [roadmap board](https://github.com/orgs/TerrenoLabs/projects/1). Comment on the existing tracking issue instead of starting a new thread.
4. **Bigger changes get an IP first.** A new package, new public API, cross-package change, or breaking change needs an [implementation plan](docs/implementationPlans/README.md) that's reviewed before coding starts. Discuss it on the IP's PR.
5. **Small, clear work goes straight to code.** File a [work item](https://github.com/TerrenoLabs/terreno/issues/new?template=work_item.yml) or open a draft PR from `master`. Include tests (the coverage gate is 95%) and a `changelog/unreleased/<feature>.md` file.
6. **Bugs** go in a [bug report](https://github.com/TerrenoLabs/terreno/issues/new?template=bug_report.yml). **Security issues** follow [SECURITY.md](SECURITY.md) and never go in a public issue.
7. **Agent pipeline.** `npx skills add TerrenoLabs/terreno-skills` installs Grow → Pick ⇄ Roast → Brew → Taste. Changes to those skills go in [terreno-skills](https://github.com/TerrenoLabs/terreno-skills).

Setup, commands, and conventions are in [CONTRIBUTING.md](CONTRIBUTING.md). Please follow our [Code of Conduct](CODE_OF_CONDUCT.md).

## License

Terreno is [MIT licensed](LICENSE).

<p align="center">
  <a href="https://www.netlify.com"><img src="https://www.netlify.com/assets/badges/netlify-badge-color-accent.svg" alt="Deploys by Netlify" /></a>
</p>
