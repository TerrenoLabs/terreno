# create-terreno-app e2e tests

Run the create-terreno-app smoke after a compile:

```bash
bun run compile && bun run --cwd create-terreno-app smoke   # or, from the root: bun run smoke create-terreno-app
```

## Test tiers

| Tier | What it covers | Command |
| --- | --- | --- |
| Unit and integration | Argument parsing, `--yes` defaults, the overwrite guard, and the content of every generated file, through `runCli`, `writeScaffold`, and `generateAllFiles`, plus the CLI's exit codes as a subprocess (`src/__tests__/*.test.ts`). None of them builds the generated app | `bun run --cwd create-terreno-app test:ci` |
| Doc snippets | Every how-to, tutorial, and reference page and package README with a `backend/`-titled code block: those blocks are written over a freshly generated app and `tsc --noEmit -p backend` must exit 0 (`src/__tests__/docSnippets.compile.test.ts`; skips with a printed reason until the workspace is compiled). `frontend/`-titled blocks are not compiled: they need the generated `store/syncDbSdk.ts`, which only exists after codegen against a running backend, so `bun run check:docs-code` (imports name real exports) is their only check | `bun run compile && bun test create-terreno-app/src/__tests__/docSnippets.compile.test.ts` |
| Smoke | The compiled binary generates an app, and the generated backend bundles against the workspace packages | `bun run --cwd create-terreno-app smoke` |
| E2E | The template's Todos spec (`template/frontend/e2e/todos.spec.ts`): a logged-in user adds a todo and still sees it after a reload. It runs against the template packages inside the monorepo, not a generated app | `bun run --cwd create-terreno-app e2e:template` |
| Bootstrap check | A generated app boots with `bun run dev` and no MongoDB: health, web, login, a todo round trip, `terreno generate resource Note` with type-checks of both packages and the generated route test, the generated backend tests and the todos and notes Playwright specs (`create-terreno-app/e2e/generated/notes.spec.ts`, copied into `frontend/e2e/`), a clean SIGINT shutdown, then the same generate, typecheck and test for `--minimal` | `bash scripts/ci/check-bootstrap-app.sh` |
| Manual regression | Cases in `docs/regression/` | none |

## The smoke

The smoke also runs the compiled `terreno generate resource Note --dry-run --json` in the full and the `--minimal` scaffold; every entry must be `create` or `edit` and `warnings` must be empty.

[`create-terreno-app/e2e/smoke.ts`](https://github.com/TerrenoLabs/terreno/blob/master/create-terreno-app/e2e/smoke.ts)
runs at the `process` layer. It never imports the package's source. It finds the compiled CLI
through the `create-terreno-app` entry in the package's `bin`, the way `bunx` does, and runs it
with `runBin`. Then it:

1. Runs `create-terreno-app smoke-app --yes --no-install` in a new, empty temp directory. `runBin` gives the
   CLI end-of-input on stdin, so it must finish on its flags alone: a prompt would get no answer
   and the CLI would not print `Created <dir>`. The CLI must exit 0, print `Created <dir>`, and
   write the backend and frontend entry files (`backend/src/index.ts`, `backend/src/server.ts`,
   `frontend/app/_layout.tsx`, both `package.json` files, and `README.md`).
2. Reads the runtime imports of every `backend/src/**/*.ts` file with `Bun.Transpiler`
   (type-only imports are dropped) and checks that each package they name, other than Node
   built-ins, is in the generated `backend/package.json` `dependencies`. Step 3 links the whole
   monorepo `node_modules`, so the build alone would not catch an undeclared import that a
   scaffolded app's `bun install` would leave out.
3. Links the generated `backend/node_modules` to the monorepo's `node_modules`, and checks that
   each `@terreno/*` dependency in the generated `backend/package.json` (`admin-backend`, `api`,
   `api-health`) resolves to a workspace package inside the repo, not a hoisted copy under
   `node_modules`, and that the workspace version satisfies the declared range. Nothing is
   installed, so the smoke needs no network.
4. Runs the generated backend's own `build` script (`bun build src/index.ts --outdir ./dist
   --target node`) and checks that it exits 0 and writes `dist/index.js`. From the `// <path>`
   comments Bun writes above each bundled module, it checks that the bundle holds modules from
   each of those workspace packages' `dist/`.

5. MCP section (`runMcp`, the `http` layer): runs `create-terreno-app smoke-mcp --mcp --yes`, checks no
   `frontend/` directory exists, seeds the admin with `bun run seed` while sign-up is closed, boots the
   generated backend (`bun src/index.ts`) on a free port against `smokeMongoUri()`, and drives the
   console's control path over HTTP: `/health`, `/console` (503 means `bun run --cwd admin-spa
   build:web` has not run), the anonymous `/mcp` OAuth challenge, admin sign-in, `/admin/config`
   MCP models, an admin-minted service token calling `whoami`, and the `PATCH /configuration`
   switches for OAuth, sign-up, and Claude identity (each takes effect without a restart; a
   non-admin gets 403). It needs a built `@terreno/test` and admin-spa web export, and Mongo.

It prints one `✅` line per check, exits 1 on the first failure, and deletes the temp directory
either way. The build fails when the generated backend imports a module or a package path that
does not exist. The workspace packages compile to CommonJS, so Bun does not check named imports
from them: a generated import of a removed `@terreno/api` export still builds. The generated
backend's own `tsc` (`bun run compile` in a scaffolded app) catches that; the smoke skips `tsc`
because it takes about 30 s on its own. The smoke runs the CLI and packages from `dist/`, so
compile first: against a stale `dist/` it tests the old output.

**Measured time:** 3.5–11 s on an idle container, and 15–21 s while other builds ran,
excluding the compile. Generating and the import check take under 1 s; bundling the backend
(about 3,300 modules) takes most of the rest. Budget: 30 s.

## Add an e2e test

- **New flag, default, or generated file content:** add a unit test in
  `create-terreno-app/src/__tests__/`. The smoke stays one happy path; do not add edge cases to
  it.
- **The generated backend gains a `@terreno/*` dependency:** the smoke checks it with no edit,
  because it reads the dependency list from the generated `backend/package.json`. The
  dependency must be a workspace package.
- **The generated backend's entry or `build` script changes:** update `EXPECTED_FILES` or the
  build step in `create-terreno-app/e2e/smoke.ts`, and keep it within 30 s.

See [the create-terreno-app reference](../../reference/create-terreno-app.md) for the CLI flags,
[Create a Terreno app](../../how-to/create-a-terreno-app.md) for the user guide, and
[the `@terreno/test` reference](../../reference/test.md#smoke-helpers) for `runBin`.

## The template e2e

`bun run --cwd create-terreno-app e2e:template` runs
[`e2e/template.ts`](https://github.com/TerrenoLabs/terreno/blob/master/create-terreno-app/e2e/template.ts).
It starts `terreno dev --backend template/backend --frontend template/frontend --data-dir <tmp>`,
waits for the web app on `http://localhost:8082`, runs `playwright test` in
`template/frontend` (the seeded user is `test@example.com`), and stops the stack. It needs
Playwright's Chromium (`bunx playwright install chromium`) and no network beyond that.

## The bootstrap check

`bash scripts/ci/check-bootstrap-app.sh` (workflow `.github/workflows/bootstrap-app-check.yml`,
GitHub Actions only) proves the two-command path: generate, then `bun run dev`. It needs ports
4000, 8082 and 27017 free and fails at once with `Port 4000 is in use` otherwise.

- `BOOTSTRAP_SOURCE=checkout` (default) generates with `terreno bootstrap app --terreno-path`.
  `BOOTSTRAP_SOURCE=npm BOOTSTRAP_VERSION=<tag>` generates with `bunx create-terreno-app@<tag>`
  and installs from the registry, with no `--terreno-path`.
- Within 180 s of `bun run dev`: `/health` is healthy, `:8082/` answers 200, the seeded user
  signs in, and `POST /todos` (201) is listed by `GET /todos` with the two seeded todos.
- It runs `bun test` in `backend/` and `frontend/e2e/todos.spec.ts`, sends SIGINT, and asserts
  exit within 15 s with ports 4000, 8082 and 27017 closed.
- It repeats generate, typecheck and backend test for `--minimal` and asserts the tree has no
  `todo` outside `node_modules`.
- On failure it prints the failing step and the last 50 lines of `terreno dev` output.

The workflow runs on pull requests touching `create-terreno-app/**`, `cli/src/dev/**`,
`cli/src/commands/dev.ts` or the script, weekly, and on tags. It caches
`~/.cache/mongodb-binaries`. On a tag a second job waits up to 30 minutes for
`create-terreno-app@<tag>` and `@terreno/cli@<tag>` on npm, then runs the npm source. A macOS
job runs weekly and on tags with no mongod cache, so the first-run download is proven there.

**Budget:** 10 minutes on the Linux job. The measured time is not recorded yet: the first
workflow run on this branch sets it, and this page states it then.
