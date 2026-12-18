# create-terreno-app

Unscoped npm CLI that writes a deployable Terreno backend + Expo frontend to disk.

Operator walkthrough (Mongo replica set, seed, SDK, web, deploy): [Create a Terreno app](../how-to/create-a-terreno-app.md). First-run tutorial: [Getting started](../tutorials/getting-started.md).

## Install

```bash
bunx create-terreno-app my-app --display-name "My App"
```

npm (note the `--` before flags):

```bash
npm create terreno-app my-app -- --display-name "My App"
```

The published package name is `create-terreno-app`. Generated `@terreno/*`
dependencies pin `^<create-terreno-app version>`.

## CLI

```bash
bunx create-terreno-app <appName> --display-name <string> [--description <string>] [--mcp-server-url <url>] [--minimal] [--no-install] [--yes]
  [--bundle-id <id>] [--expo [--expo-account <name>] [--expo-platform <ios|android|all>]]
```

| Flag | Required | Default |
| --- | --- | --- |
| `appName` (positional) | yes | kebab-case (`^[a-z][a-z0-9-]*$`) |
| `--display-name` | unless `--yes` | derived from `appName` when `--yes` |
| `--description` | no | empty |
| `--mcp-server-url` | no | hosted Terreno MCP URL |
| `--minimal` | no | omit the `Todo` example (no Todo files, empty `SYNC_COLLECTIONS`, no `sync-sdk` script, welcome home tab) |
| `--no-install` | no | off. Skips the `bun install` runs described below |
| `--yes` | no | off |
| `--bundle-id` | no | unset. Written as `ios.bundleIdentifier` and `android.package` in `frontend/app.json`. Dot-separated letters and digits, each part starting with a letter |
| `--expo` | no | off. Runs the [Expo setup](#expo-setup) after writing files |
| `--expo-account` | no (needs `--expo`) | the signed-in Expo account |
| `--expo-platform` | no (needs `--expo`) | `all`. Platforms that get build credentials: `ios`, `android`, or `all` |

Writes `<cwd>/<appName>/`. Refuses a non-empty target except `.git` / `.gitignore`. It runs `bun install` in the app root, `backend/` and `frontend/` (in that order, output streamed), unless `--no-install` is given; it never runs Mongo or seed, and it never prompts. A failed install exits `1`, prints which directory failed and the command to retry, and keeps the files. The app root `package.json` is private, depends on `@terreno/cli`, and has the scripts `dev` (`terreno dev`), `seed`, and `sdk`; `backend/` and `frontend/` stay separate installs. `--mcp` does not install.

`frontend/eas.json` is always written, with `development`, `preview`, and `production` build profiles.

## Expo setup

`--expo` connects the new frontend to Expo Application Services with `bunx eas-cli@27`, run in `frontend/`. The generated `eas.json` requires eas-cli 27 or newer. Steps run in this order, and the CLI prints the status of each:

| Step | Command | Notes |
| --- | --- | --- |
| `dependencies` | `bun install` | Skipped when `node_modules/expo` exists. eas-cli reads the app config through the installed `expo` package |
| `login` | `eas whoami`, then `eas login` | With `EXPO_TOKEN` set, no command runs. Without a terminal and without `EXPO_TOKEN`, the step fails |
| `project` | `eas init` | Creates or links the EAS project `@<account>/<appName>` and writes `extra.eas.projectId` to `app.json`. Without a terminal it adds `--non-interactive --force` |
| `credentials:android`, `credentials:ios` | `eas credentials:configure-build --platform <platform> --profile production` | Needs a terminal (the iOS step signs in to an Apple Developer account). Without one, the step is `skipped` and the command to run later is printed |

A failed `dependencies`, `login`, or `project` step stops the setup and the CLI exits `1`; the app files stay on disk, and the summary prints the command to rerun. A failed credentials step is reported and does not change the exit code.

`--expo` creates a real project on the Expo account. Leave it off in tests and CI smoke runs.

Printed next steps are `cd <appName>` and `bun run dev`. With `--no-install` the three `bun install` lines come first.

The generated Profile tab uses `@terreno/ui` `TapToEdit` with `PATCH /auth/me` for name and email. Changing the email there does not change the Better Auth sign-in email. Passwords are changed on the Security screen. Fonts come from `@terreno/ui`. `app.json` leaves icon/splash/favicon unset. `metro.config.js` pins `jspdf` so Metro can bundle admin PDF export. Generated tsconfigs use no TypeScript 6 deprecated options and no `ignoreDeprecations` (see [TypeScript configuration](../explanation/typescript-configuration.md)). Auth routes use `<Stack.Protected>`.

Generated apps turn on the auth suite: account linking, two-factor, passkeys, last sign-in method, multi-session, and native apps in `backend/src/utils/betterAuthConfig.ts`, plus `AuditApp` and `AccountSecurityApp` in `server.ts`. `app/login.tsx` renders `TerrenoLoginScreen` (remembering only the sign-in method), and `app/settings/security.tsx` renders `TerrenoAccountSecurityScreen`, opened from the Profile tab. Generated apps set no `sendMail`, so forgot-password, recovery emails, and security notifications do nothing until the app wires `@terreno/comms`. Env vars and details: [Auth features in generated apps](../how-to/configure-better-auth.md#auth-features-in-generated-apps).

The generated backend has no `as unknown as` cast. `backend/src/types/terrenoRegister.ts` augments `TerrenoRegister` with `user: UserDocument`, so `@terreno/api` callbacks and Better Auth helpers see the app's user type, and `User` is passed to `modelRouter` and `userModel` options as is.

## Library

`generateAllFiles` returns the file list; `writeScaffold` writes it to disk. The CLI is the only supported way to scaffold an app. MCP `terreno_bootstrap_ai_rules` can add editor rules after the CLI runs.

The repo's [bootstrap loop](bootstrap-loop.md) scaffolds with this CLI for every released version and scores the app that results.

## Template source

The scaffold is three trees under `create-terreno-app/template/`: `backend` and `frontend` are real
packages (`@terreno-template-app/backend`, `@terreno-template-app/frontend`) and root workspaces;
`root` holds the repository-level files (README, CLAUDE.md, `.cursorrules`, Dockerfile, CI
workflows, `pier.toml`, `.mcp.json`). The root `lint`, `typecheck`,
`check:no-barrel-imports`, `check:source-rules` and `check:knip` cover it like any other package,
so a template file that does not compile or lint fails CI. The generator holds no backend source
as a template literal.

`bun run compile` runs `scripts/buildTemplate.ts` first. It bundles every file under `template/`
into `src/template.generated.json` (git-ignored) and skips `node_modules`, `dist`, `.expo`,
`.terreno` and `bun.lock` by an explicit list, not by git state. In a `package.json` it resolves
`workspace:*` to `^<create-terreno-app version>` and `catalog:` to the root catalog's version, and
drops `private`.

In `frontend/package.json`, `catalog:` entries resolve to the root catalog, so the generated app
uses the versions the monorepo tests. `generateAllFiles` then writes each file from the template and replaces three literal
tokens everywhere: `Terreno Template App` (display name), `terreno_template_app` (database name)
and `terreno-template-app` (app name). A display name is escaped as a source string literal.
`generateMcpServerFiles` reuses the same files and rewrites only what the MCP scaffold changes.

The generator edits only what depends on the caller: the MCP server URL in `root/`, the Pier app
name in `pier.toml`, and the bundle id in `frontend/app.json`. Display names are written as typed
in Markdown and escaped as a string literal everywhere else. `.cursor/mcp.json` is a copy of
`.mcp.json`.

To change the generated backend or frontend, edit the file under `template/backend/` or
`template/frontend/`, run `bun run compile`
in `create-terreno-app`, and update the output hashes in `src/__tests__/fixtures/` that the
fixture test names. The dev-only `.env` and `.env.example` in the template are tracked on purpose
(the root `.gitignore` carries a negation for them). Generated apps have no `models/index.ts` or
`types/**/index.ts` barrel: import the concrete file.

## Better Auth only

The full and minimal scaffolds generate a random development signing secret and
start with registration closed. Set `AUTH_SIGN_UP=open` to enable it. A signup has
no roles until an operator grants one. Only the development seed grants the demo
user Todo access, and that seed refuses to run in production. Use a separate
production secret. App MCP requests require credentials, and OpenAPI requires an
admin outside development and test. The MCP-only scaffold keeps its runtime signup
switch off and requires an admin for OpenAPI even locally.

The generated backend passes `legacyAuth: false` to `TerrenoApp`, so it mounts no Passport strategies or legacy `/auth/*` routes. Its user model has no `passport-local-mongoose` plugin, `backend/package.json` does not list it, and `.env` / `.env.example` carry no `TOKEN_SECRET`, `TOKEN_ISSUER`, `REFRESH_TOKEN_SECRET` or `SESSION_SECRET`. The seed creates the admin through Better Auth.
