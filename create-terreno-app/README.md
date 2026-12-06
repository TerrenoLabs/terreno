# create-terreno-app

Generates a full-stack Terreno application scaffold (backend, frontend, CI, MCP
config, consumer Dockerfile, `pier.toml`, and env examples).

## Install

```bash
bunx create-terreno-app my-app --display-name "My App"
```

npm equivalent:

```bash
npm create terreno-app my-app -- --display-name "My App"
```

Docs: [Create a Terreno app](https://github.com/TerrenoLabs/terreno/blob/master/docs/how-to/create-a-terreno-app.md)
and [CLI reference](https://github.com/TerrenoLabs/terreno/blob/master/docs/reference/create-terreno-app.md).

## Error tracking

The scaffold starts error tracking with the Terreno helpers, and they do nothing until a DSN is
set (Sentry or GlitchTip):

- Backend: `backend/src/instrument.ts` calls `initErrorTracking` from `@terreno/api/sentry`, and
  `backend/src/index.ts` imports it before the server. Set `SENTRY_DSN` (see `backend/.env.example`).
- Web: `frontend/lib/errorTracking.ts` calls `initErrorTracking` from
  `@terreno/syncdb/errorTracking`. Put the web DSN in `pier.toml` `public_env`
  (`EXPO_PUBLIC_SENTRY_DSN`, per environment); Pier serves it at `/pier-config.js`.
- Native: the scaffold installs `@sentry/react` only and `metro.config.js` stubs `@sentry/react-native`. To report from native, install it and delete that branch of `metro.config.js`.

See [Track errors with Sentry or GlitchTip](https://github.com/TerrenoLabs/terreno/blob/master/docs/how-to/error-tracking.md).

## CLI

| Flag | Required | Default |
| --- | --- | --- |
| `appName` (positional) | yes | kebab-case directory and package name |
| `--display-name` | unless `--yes` | derived from `appName` when `--yes` |
| `--description` | no | empty |
| `--minimal` | no | omit the `Todo` example: no Todo files, `SYNC_COLLECTIONS` empty, no `sync-sdk` script, welcome home tab |
| `--mcp` | no | write a backend-only MCP server (no frontend); see `docs/how-to/create-an-mcp-server.md` |
| `--mcp-server-url` | no | hosted Terreno MCP URL |
| `--no-install` | no | off. Skip `bun install` in the app root, `backend/` and `frontend/` |
| `--yes` | no | off |

The CLI writes `<cwd>/<appName>/` and refuses to overwrite a target that already
contains anything other than `.git` or `.gitignore`. It runs `bun install` in the
app root, `backend/` and `frontend/` unless you pass `--no-install`, and never runs
seed scripts. Then `cd <appName> && bun run dev` starts MongoDB, the API and the web app.

## Library exports

- `generateAllFiles` — returns the scaffold file list
- `writeScaffold` — writes the scaffold to disk (used by the CLI)
