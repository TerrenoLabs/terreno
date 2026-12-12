# Create a Terreno app

Scaffold a deployable full-stack Terreno app (backend, Expo frontend, seed script, consumer `Dockerfile`, CI, MCP config) with one non-interactive command.

The CLI writes files only — it does not run `bun install`, start MongoDB, or seed data. The one exception is the opt-in `--expo` flag ([Set up Expo](#set-up-expo-optional)).

## Prerequisites

- [Bun](https://bun.sh/) (or Node/npm for `npm create`)
- An empty target directory (see [Non-empty targets](#non-empty-targets))
- MongoDB as a **replica set** before running the backend (see [Start MongoDB](#3-start-mongodb-replica-set))

## 1. Scaffold the app

From the parent directory where you want `<appName>/`:

```bash
bunx create-terreno-app my-app --display-name "My App"
```

npm alternative (note the `--` before flags):

```bash
npm create terreno-app my-app -- --display-name "My App"
```

Derive the display name from `appName` when you do not need a custom title:

```bash
bunx create-terreno-app my-app --yes
```

Optional flags:

| Flag | Required | Default |
| --- | --- | --- |
| `appName` (positional) | yes | — kebab-case directory and package name (`^[a-z][a-z0-9-]*$`) |
| `--display-name` | unless `--yes` | derived from `appName` when `--yes` |
| `--description` | no | empty |
| `--mcp` | no | Write a backend-only MCP server (no `frontend/`) with the `/console` operator panel. Different from `--mcp-server-url`, which only points editors at the hosted docs MCP. See [create an MCP server](create-an-mcp-server.md). |
| `--mcp-server-url` | no | `https://mcp.terreno.app` (base URL; the CLI appends `/mcp`) |
| `--yes` | no | off |
| `--bundle-id` | no | unset — iOS bundle identifier and Android package (`com.example.myapp`) |
| `--expo` | no | off — sign in to Expo, create the EAS project, set up build credentials |
| `--expo-account` | no | the signed-in Expo account (needs `--expo`) |
| `--expo-platform` | no | `all` — `ios`, `android`, or `all` (needs `--expo`) |

The CLI creates `<cwd>/<appName>/`. Package source: [`create-terreno-app/`](https://github.com/TerrenoLabs/terreno/tree/master/create-terreno-app) in the Terreno monorepo.

## Set up Expo (optional)

Add `--expo` to connect the app to Expo Application Services in the same command. Run it from a terminal so it can prompt:

```bash
bunx create-terreno-app my-app --display-name "My App" --expo --bundle-id com.example.myapp
```

After writing the files it runs, in `frontend/`:

1. `bun install`, so eas-cli can read the app config.
2. `eas login`, unless you are already signed in or `EXPO_TOKEN` is set.
3. `eas init`, which creates the EAS project and writes its id into `app.json`. Pass `--expo-account <name>` to create it under an organization.
4. `eas credentials:configure-build` for Android (keystore) and iOS (Apple Developer sign-in, distribution certificate, provisioning profile). Limit it with `--expo-platform ios` or `android`.

The CLI prints each step's status and, for any step that was skipped or failed, the command to run later. Commit the changed `frontend/app.json`.

In CI or an agent session with no terminal, set `EXPO_TOKEN` (and `--expo-account` when the token can reach more than one account). The project is created without prompts and the credentials steps are skipped. Step details: [create-terreno-app reference](../reference/create-terreno-app.md#expo-setup).

To set up Expo on an app that already exists, run the same eas-cli commands by hand from `frontend/`.

## Non-empty targets

The CLI refuses to write when the target already contains anything other than `.git` or `.gitignore`. It exits non-zero and leaves existing files unchanged.

Initializing git first is fine:

```bash
mkdir my-app && cd my-app && git init
cd .. && bunx create-terreno-app my-app --yes
```

## Generated layout

| Path | Purpose |
| --- | --- |
| `backend/` | Express/Mongoose API (`@terreno/api`, Better Auth, admin, sync) |
| `frontend/eas.json` | EAS Build profiles: `development` (dev client), `preview`, `production` |
| `frontend/` | Expo universal app (`@terreno/ui`, `@terreno/syncdb`). No Redux: session from `@terreno/syncdb/auth`, requests through `store/apiClient.ts`, generated hooks in `store/apiSdk.ts` |
| `Dockerfile` | Consumer backend image (`backend/` only — not the Terreno monorepo) |
| `.dockerignore` | Excludes local env secrets, dependencies, and build output from the image context |
| `backend/.env`, `frontend/.env` | Gitignored local-dev defaults (written on scaffold). `backend/.env` sets `NODE_ENV=development`, which turns on the dev-only `POST /__terreno/browser-logs` route |
| `backend/.env.example`, `frontend/.env.example` | Committed templates for production and export |
| `pier.toml` | [Pier](https://github.com/joshgachnang/pier) manifest: the `api` service, the `web` static site, Mongo, and a `public_env` stanza for the web error-tracking DSN |
| `backend/src/instrument.ts`, `frontend/lib/errorTracking.ts` | Start Sentry or GlitchTip when a DSN is set ([Track errors](error-tracking.md)) |
| `.github/workflows/` | Backend and frontend CI |
| `.cursor/mcp.json`, `.mcp.json`, `.cursorrules`, `CLAUDE.md` | Agent tooling ([Set up Terreno MCP](set-up-terreno-mcp.md)) |
| `README.md` | App-specific next steps, deploy links, and a link to [Set up Terreno MCP](set-up-terreno-mcp.md) |

Generated `@terreno/*` dependencies pin to `^<create-terreno-app version>` at scaffold time.

### Frontend data and session wiring

| File | What it does |
| --- | --- |
| `frontend/lib/betterAuth.ts` | `createBetterAuthClient` from `@terreno/syncdb/auth`, pointed at `baseUrl` from `@terreno/syncdb/config` |
| `frontend/store/syncdb.ts` | `authProvider` (Better Auth session token) and the `syncDb` client for synced collections |
| `frontend/store/apiClient.ts` | `createApiClient` from `@terreno/syncdb/api` with the same `authProvider`, `App-Version` / `App-Platform` headers, and `getAdminAuthHeaders` for `AdminProvider` |
| `frontend/store/apiSdk.ts` | Typed hooks for non-synced routes (`useGetAuthMeQuery`, `usePatchAuthMeMutation`, ...). The scaffold ships the `/auth/me` hooks; `bun run sdk` regenerates the file for every route |
| `frontend/app/_layout.tsx` | `ApiClientProvider` + `SessionProvider` (`useSession()` gives `userId`, `isLoading`, `refresh`, `logout`) + `SyncDbProvider`; starts `syncDb` after login |

`bun run sdk` runs the `api-sdk` script: `terreno-syncdb-codegen --schema $OPENAPI_URL --api-out ./store/apiSdk.ts` (default schema `http://localhost:4000/openapi.json`). Never edit `apiSdk.ts` by hand.

## 2. Start the app

`create-terreno-app` already ran `bun install` in the app root, `backend/` and `frontend/`. (With `--no-install` it skips that; run the three installs yourself.) From the app root:

```bash
cd my-app
bun run dev
```

`bun run dev` is `terreno dev`: it starts a local MongoDB replica set (sync and realtime need one; see the [deployment baseline](../explanation/deployment-baseline.md)), seeds the logins, then runs the API on port `4000` and the web UI on port `8082`. Data lives in `.terreno/dev/mongo`, which is git-ignored.

Health check: `curl http://localhost:4000/health` → `"healthy":true`.

The scaffold sets `MONGO_URI` in `backend/.env` to `mongodb://127.0.0.1:27017/<app_name>?replicaSet=rs0` (hyphens in `appName` become underscores in the database name). To use your own MongoDB, set `MONGO_URI` there and run `(cd backend && bun run seed && bun run dev)` and `(cd frontend && bun run web)` yourself. Copy from `backend/.env.example` when you need production values.

## 3. Seed login users

`bun run dev` seeds these for you. To seed again by hand with MongoDB running as a replica set, run `bun run seed` in the app root.

Creates:

| Email | Password | Notes |
| --- | --- | --- |
| `test@example.com` | `testpassword123` | Standard user |
| `admin@example.com` | `testpassword123` | Admin user |

Seed behavior and flags: [Seed a database](seed-a-database.md). Better Auth setup: [Configure Better Auth](configure-better-auth.md).

## 4. Regenerate the API hooks

After backend route changes, with the backend running: `bun run sdk` in the app root regenerates `frontend/store/apiSdk.ts`.

## 5. Add your first resource

With the backend running, from the app root:

```bash
bunx terreno generate resource Note --field title:String:required --field body:String --field done:Boolean
```

This writes the model, its types, an owner-scoped synced route, a route test, and list, create, edit and detail screens plus a `notes` tab, then regenerates the SDK. Add `--dry-run` to preview the plan, or `--skip sdk` when no backend is running (then run `bun run sdk` in the app root). Each signed-in user sees only their own notes, and users with `admin: true` can read and change every user's notes. Decide that per model before it holds sensitive data.

`scripts/ci/check-bootstrap-app.sh` runs this command on a fresh scaffold, type-checks both packages, runs the generated test, and drives the screens in a browser.

Open `http://localhost:8082` and sign in as `test@example.com` / `testpassword123`.

`frontend/.env` defaults `EXPO_PUBLIC_API_URL` to `http://localhost:4000`. For production web builds, set it **before** export — see [Build for web](build-for-web.md).

In development, `frontend/app/_layout.tsx` calls `installTerrenoDevConsoleLogger({baseUrl})` from `@terreno/syncdb` at startup. It sends console errors, warnings, and uncaught errors to the backend's `POST /__terreno/browser-logs`, which writes `backend/.terreno/logs/browser.log`. `terreno-mcp-local` reads that file for `read_logs` and `last_error` with the `browser` source. The call does nothing in production builds. See [Set up Terreno MCP](set-up-terreno-mcp.md).

## Deploy

Read the [deployment baseline](../explanation/deployment-baseline.md) first.

**Backend:** the root `Dockerfile` builds only `backend/` on `oven/bun:1.4.4-slim`, listens on `PORT` (default `8080` in the image), binds `0.0.0.0`, and exposes `GET /health`. It does not copy Terreno monorepo packages.

```bash
docker build -t my-app-backend .
docker run --rm -p 8080:8080 \
  -e MONGO_URI='mongodb+srv://...' \
  -e BETTER_AUTH_SECRET='...' \
  -e BETTER_AUTH_URL='https://api.example.com' \
  -e FRONTEND_URL='https://app.example.com' \
  my-app-backend
```

Cloud Run concepts and commands: [Deploy backend to Cloud Run](deploy-backend-to-cloud-run.md). That guide targets Terreno's monorepo example; for a generated app, keep the root `Dockerfile`, port `8080`, and Better Auth variables shown here. The generated backend throws if `BETTER_AUTH_SECRET` is unset. Set `FRONTEND_URL` to the web app's URL: until it is set, a production backend leaves passkeys off (see [Auth features in generated apps](configure-better-auth.md#auth-features-in-generated-apps)). `GET /users` list and read require an admin.

**Frontend:** [Build for web](build-for-web.md) — set `EXPO_PUBLIC_API_URL` at export time.

### Error tracking

The scaffold wires both [error-tracking helpers](error-tracking.md). They do nothing until a DSN is set, so a fresh app runs without a Sentry or GlitchTip project.

- **Backend:** `backend/src/index.ts` imports `./instrument` before `./server`, and `instrument.ts` calls `initErrorTracking()` from `@terreno/api/sentry`. Set `SENTRY_DSN` (documented in `backend/.env.example`): as a secret on Pier or Cloud Run, never in the repo. The environment tag comes from `NODE_ENV`; set `SENTRY_ENVIRONMENT` to override it.
- **Web:** `frontend/app/_layout.tsx` imports `lib/errorTracking.ts` first, which calls `initErrorTracking()` from `@terreno/syncdb/errorTracking`. A web DSN is public, so on Pier it goes in the generated `pier.toml` `public_env`, one value per environment. Pier serves it at `/pier-config.js` and the helper reads it before `EXPO_PUBLIC_SENTRY_DSN`, so one build serves staging and production:

  ```toml
  public_env = { staging = { EXPO_PUBLIC_SENTRY_DSN = "https://key@errors.example.com/3" }, production = { EXPO_PUBLIC_SENTRY_DSN = "https://key@errors.example.com/4" } }
  ```

  Without Pier, set `EXPO_PUBLIC_SENTRY_DSN` before the web export.
- **Native:** the scaffold installs `@sentry/react` (web) only, and `metro.config.js` stubs `@sentry/react-native` so native bundles resolve and error tracking stays off. To report from iOS and Android, install `@sentry/react-native`, delete that branch of `metro.config.js`, and set `EXPO_PUBLIC_SENTRY_DSN` at build time.

The scaffold's `@sentry/react` range matches the one `@terreno/syncdb` is built against; keep it in step when you upgrade Terreno, and do not add a `@sentry/bun` pin to the backend, which gets it from `@terreno/api`.

### Deploy to Pier

`pier.toml` is a starting point: replace the example `domains` with hostnames in your Pier's Cloudflare account, then deploy. The backend runs as a bundle (`bun build ... --target bun`) with health check `/health`; The web build bakes `EXPO_PUBLIC_API_URL` in at export time (`@terreno/syncdb` reads it at build time, not from `/pier-config.js`), so `pier.toml` sets it inline in the `build` command: change it to your API hostname, and note a staging build promoted to production keeps that URL. The backend is one bundled file, so Sentry's automatic Express and Mongoose patching may not apply; captured exceptions and the API error middleware still report. `[database] mongo = true` asks Pier for the Mongo database, and the Better Auth and `SENTRY_DSN` variables from `backend/.env.example` are set through Pier's `env_set`.

## Monorepo examples (secondary)

To explore Terreno itself without scaffolding a new app, clone the [Terreno monorepo](https://github.com/TerrenoLabs/terreno) and use `example-backend` / `example-frontend`. See [Getting started](../tutorials/getting-started.md#explore-the-terreno-monorepo-examples).
