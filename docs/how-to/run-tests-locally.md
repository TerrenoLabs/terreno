# Run Terreno tests locally

Every CircleCI test job has a local command. On Cursor Cloud, run the failed tests
from the last CI run with these commands before pushing.

Package unit tests use in-memory Mongo from `@terreno/test`. Playwright, Maestro, and
the example-backend **dev** server need a replica-set `mongod`. `bun run dev` starts one
for you (and the backend and web app) after `bun run bootstrap`; see
[AGENTS.md](https://github.com/TerrenoLabs/terreno/blob/master/AGENTS.md) Cursor Cloud
section for the manual recipe.

## Do now — prepush mirrors CI

```bash
bun run prepush            # compile, lint + typecheck, then every CI job this branch triggers
bun run prepush --dry-run  # print the plan only
bun run prepush --all      # every check, regardless of changed files
```

`prepush` diffs committed, staged, unstaged, and untracked files against the merge-base
with `origin/master`. It applies the CircleCI path-filter mapping in
`.circleci/config.yml`, then runs the local command for each triggered job: package
`test:coverage` plus the 90% new-file LCOV gate, `ui` types, demo typecheck,
example-backend and example-frontend tests, every `repo-policies` step, rulesync drift,
and the typedoc API reference when `api/src` changes. Every step runs even
after a failure, so a single pass lists every problem. Fix them all, then push once.

Jobs that need infrastructure (Playwright e2e, Maestro, admin-spa integration, Docker)
are listed at the end with the command to run by hand. A test in
`scripts/ci/prepush/plan.test.ts` fails when the mapping gains a parameter that
`prepush` neither runs nor lists.

## Only the tests your change affects

`chunk validate test-<package>` runs a package's tests through CircleCI Smarter Testing, which
selects only the test files your change affects. In CI, a package job triggered only by an
upstream package runs `circleci testsuite run "<package>"` with no coverage gate. See
[Smarter Testing and chunk](smarter-testing.md).

## Docs code and package lists

```bash
bun run check:docs-code      # fenced @terreno/* imports name real exports; no removed APIs
bun run check:package-lists  # package lists match the workspace manifests
bun run packages:sync        # regenerate the package lists
```

`check:docs-code` prints `file:line` for each bad import or removed name. Fix the snippet. If
the block is meant to show broken or third-party code, put
`<!-- docs-code: ignore -- <reason> -->` on the line before it. A migration or history page
that must name a removed API gets an entry with a reason in
`scripts/check-docs-code/allow/*.json`. CircleCI runs both checks in `docs-code-check`.

## Typecheck

Every package has a `typecheck` script that runs `tsc` with its
`tsconfig.typecheck.json`. That config extends the build `tsconfig.json`, emits
nothing, and includes the test files the build excludes (`*.test.ts(x)`,
`*.isolated.ts(x)`, `src/tests/**`). Root `bun run lint` ends with `bun run typecheck`.
CircleCI runs it in the `typecheck` job beside `repo-policies`.

```bash
bun run compile                # typecheck reads workspace packages' dist types
bun run typecheck              # every package
cd ui && bun run typecheck     # one package
```

## Package tests

From the repo root after `bun bootstrap`:

```bash
bun run test          # every workspace `test:ci`
bun run test:agent    # same suites; passing cases suppressed
```

Each package's `test`, `test:ci`, `test:agent`, and `test:coverage` scripts split the suite
into concurrent `bun test --shard` processes, half the cores by default. Set
`TERRENO_TEST_SHARDS=1` for one unsplit process. See
[Test sharding](../explanation/test-sharding.md).

Closest package during a red/green cycle:

```bash
bun test --only-failures <path>
```

| CircleCI job | Local command |
| --- | --- |
| `api-tests`, `api-ci` | `bun run api:test` |
| `api-lint` | `cd api && bun run lint` |
| `ai-ci` | `cd ai && bun run test:ci` |
| `blocks-ci` | `bun run blocks:test` |
| `ui-ci` | `bun run ui:test` |
| `syncdb-ci` | `bun run syncdb:test` |
| `comms-ci` | `bun run comms:test` |
| `jobs-ci` / jobs package | `bun run jobs:test` |
| `mcp-server-ci` | `cd mcp-server && bun run test:ci` |
| `create-terreno-app-ci` | `cd create-terreno-app && bun run test:ci` |
| `packages-ci` (`admin-backend`, `admin-frontend`, `api-health`, `feature-flags`, `test`) | `cd <package> && bun run test:ci` |
| `example-backend-ci` | `cd example-backend && bun run test:ci` |
| `smoke` | `bun run smoke` (see [Package smokes](#package-smokes-smoke)) |
| `example-frontend-ci` | `bun run frontend:test` |
| `ui-demo-ci` | `cd demo && bun run test:ci` then `bun run check:demo-coverage` |
| `demo-web-checks` | `bun test scripts/demo/`, `(cd demo && bun run export)`, `bun run demo:web-checks`, then `bun run demo:snapshots:compare` (see [Demo web checks](#demo-web-checks-demo-web-checks)) |
| `demo-android-build` | `bash scripts/ci/build-demo-android-apk.sh` (see [Demo Android checks](#demo-android-checks-demo-android-checks)) |
| `demo-android-checks` | install the demo APK on an emulator, then `bun run demo:android-checks` (`--only=<Component>` for one component; see [Demo Android checks](#demo-android-checks-demo-android-checks)) |
| `demo-story-health` | `bun run demo:story-health` after `demo:web-checks` and `demo:snapshots:compare` (see [Demo story health](../reference/test.md#demo-story-health)) |
| `demo-android-story-health` | `bun run demo:story-health` after `demo:android-checks` (reads `demo/android-checks-output/report*.json`) |
| `new-file-coverage` | `bun run check:new-file-coverage --base=origin/master --threshold=90` |
| `repo-policies` | `bun run prepush` (runs every repo-policies step) |

Coverage gate for a published package: `cd <package> && bun run test:coverage`.

## Package smokes (`smoke`)

The CircleCI `smoke` job runs on any package change. It compiles the workspace, builds
the admin-spa, demo, and example-frontend smoke web exports, installs Playwright Chromium, then runs every
workspace `smoke` script against the job's replica-set Mongo sidecar
(`TERRENO_TEST_MONGODB_URI`). `prepush` lists it with the command below instead of
running it.

`bun run smoke:local` runs every step below in order. Run them yourself to reuse builds:

```bash
bun run compile
(cd admin-spa && bun run build:web) && (cd demo && bun run export)
(cd example-frontend && bun run export:smoke)
bunx playwright install --with-deps chromium   # once
bun run smoke              # every package; prints each one's time, flags any over 30 s
bun run smoke api rtk      # only these workspaces
```

A package over 30 s is flagged, not failed: the CircleCI `smoke` job's table judges the budget
([smoke conventions](../testing/e2e.md#smoke-conventions)). If a browser smoke fails with
`Executable doesn't exist`, the preinstalled Playwright browsers do not match the locked
version; install Chromium with `PLAYWRIGHT_BROWSERS_PATH=$HOME/.cache/ms-playwright` set and run
`bun run smoke` with the same variable.

Without `TERRENO_TEST_MONGODB_URI`, a smoke that needs Mongo starts its own in-memory
replica set. To reuse a local replica-set `mongod`, export
`TERRENO_TEST_MONGODB_URI="mongodb://127.0.0.1:27017/?replicaSet=rs0"` first.

## Demo web checks (`demo-web-checks`)

The CircleCI `demo-web-checks` job runs beside `ui-ci` on every `ui/**`, `demo/**`, or
`scripts/demo/**` change. It opens each stable registered demo story alone in Chromium
(`/dev/<Component>?story=<name>`), runs axe (WCAG 2.0–2.2 A/AA tags) on the story root, then runs the
story's `interactions` steps from its `demo/story-config/*.config.tsx`. Serious and critical
axe violations fail the story. Moderate violations print as `WARN`. Stories with
`stability: "exclude"` print as `SKIP` with their `excludeReason`. A stable story with no
steps fails. CI runs every stable story, split over `parallelism` containers with
`--shard=<i>/<n>`.

```bash
(cd demo && bun run export)              # static web export to demo/dist (about 1 minute)
bun run demo:web-checks                  # every stable story, 4 pages at a time
bun run demo:web-checks --only=Button    # one component
bun run demo:web-checks --shard=2/4      # the second of four CI slices
```

The command reuses a demo that is already serving on `http://127.0.0.1:8085`. If none is
running, it serves `demo/dist` itself. Point it elsewhere with `--base-url=<url>` or
`DEMO_WEB_CHECKS_BASE_URL`. Each failing story leaves a screenshot, and every run leaves a
`report.json` (`report-<i>-of-<n>.json` with `--shard`), in `demo/web-checks-output/`. Merge
the reports into `demo/story-health.json` with `bun run demo:story-health` (see
[Demo story health](../reference/test.md#demo-story-health)). Unit tests for the argument parsing, step
mapping, and axe classification: `bun test scripts/demo/`.

The same job then runs `bun run demo:snapshots:compare` on the same shard, which diffs a cropped
PNG of each stable story against `demo/rendered-snapshots/web/`. See
[Compare demo story snapshots](compare-demo-snapshots.md).

## Demo Android checks (`demo-android-checks`)

The CircleCI `demo-android-build` and `demo-android-checks` jobs run beside `maestro-demo` on
every `ui/**`, `demo/**`, or `scripts/demo/**` change. `demo-android-build` builds a standalone
demo APK once. `demo-android-checks` installs it on a Pixel 6 API 34 emulator in each of its
parallel containers and runs one generated Maestro flow per stable story. Each story must pass
three checks:

1. **Accessibility tree.** Each `expectRole` step before the first press must have the matching
   Android class in `maestro hierarchy`.
2. **Interactions.** The story's `interactions` steps run as Maestro commands.
3. **Cropped PNG.** A screenshot cropped to the story root (`demo-preview-root`) must match
   `demo/rendered-snapshots/android/<Component>/<story-slug>.png`. A missing golden fails.

CI runs the whole stable catalog, split across the job's `parallelism` containers with
`--shard=<i>/<n>` (sorted story ids, dealt round-robin). Each container needs about 5 minutes
of setup and 20 to 35 seconds per story. A container runs about 28 of the 275 flows, so expect
roughly 15 to 20 minutes per container. `demo-android-build` takes 10 to 25 minutes before it,
depending on the Gradle cache. These are estimates, because no Android run of the full catalog
has finished yet. The job does not fit the PR wall-clock target.

A stable story that cannot run on Android carries an `androidExcludeReason` (see
[Android exclusions](../reference/test.md#android-exclusions)). It has no flow, prints as
`SKIP <id>: Android only: <reason>`, and is never in the failure list. The web checks still run
it.

### Run it against an emulator (about 40 minutes cold, 2 minutes warm)

1. Boot a device and connect adb. Use an Android Studio emulator, or the companion emulator in a
   zerg session:

   ```bash
   hive-companion start emulator
   adb connect 127.0.0.1:5555
   ```

2. Build the APK, then install it. The first Gradle build is long because the cache is cold.
   `ANDROID_HOME` must be writable and hold the platform, build-tools, and NDK versions that
   `node_modules/react-native/gradle/libs.versions.toml` pins.

   ```bash
   bash scripts/ci/build-demo-android-apk.sh 2>&1 | tee /tmp/demo-apk.log
   adb -s 127.0.0.1:5555 install -r demo/android/app/build/outputs/apk/release/app-release.apk
   ```

   In a sandbox where `/tmp` is mounted `noexec`, point the JVM temp dir elsewhere first:
   `export JAVA_TOOL_OPTIONS="-Djava.io.tmpdir=$HOME/.tmp-gradle -Dorg.sqlite.tmpdir=$HOME/.tmp-gradle"`.
   Otherwise KSP fails to load sqlite-jdbc.

3. Turn off animations so screenshots are stable:

   ```bash
   for key in window_animation_scale transition_animation_scale animator_duration_scale; do
     adb -s 127.0.0.1:5555 shell settings put global "$key" 0
   done
   ```

4. Run the checks:

   ```bash
   bun run demo:android-checks --only=Button --device=127.0.0.1:5555   # one component
   bun run demo:android-checks --shard=1/10 --device=127.0.0.1:5555    # one CI shard
   ```

   To run one flow by hand, use
   `maestro --device 127.0.0.1:5555 test --test-output-dir /tmp/maestro-out .maestro/flows/demo/generated/Button/variants.yaml`.
   Maestro 2.11 writes the cropped PNG to
   `/tmp/maestro-out/<session>/<flow name with "/" as "_">/takeScreenshot/Button/variants.png`.
   The runner searches its output folder for that file name, so other Maestro layouts also work.

Output goes to `demo/android-checks-output/` (git-ignored): `actual/` and `diff/` PNGs, one
Maestro log per story under `maestro/`, and `report.json`
([schema](../reference/test.md#android-report)).

### Regenerate the flows

The flows in `.maestro/flows/demo/generated/` are committed. They are generated from each
story's `interactions`, so never edit them by hand. The catalog only loads under the Bun test
runner, so the generator runs `demo/generatedMaestroFlows.test.ts` with `MAESTRO_FLOWS_WRITE=1`.
The same test runs in `cd demo && bun run test:ci`. It fails when a committed flow drifts from
its story, when a stable story has no flow, or when a flow is left over from a removed story.

```bash
bun run demo:maestro:generate           # every stable story; deletes flows of removed stories
bun run demo:maestro:generate --check   # fail on drift without writing
```

### Update the Android goldens

CI is the reference device: Pixel 6, API 34, 1080x2400 at 420 dpi. Other devices crop the story
root to a different size, and the matcher then fails on a size mismatch. To update the goldens:

1. Download the `demo-android-checks` artifacts from each container of the CircleCI job into
   one folder. Keep each container's files in its own subfolder, or merge them, since each
   story's PNG comes from only one shard.
2. Copy the PNGs into the goldens. This needs no device:

   ```bash
   bun run demo:android-checks --seed-from="$HOME/Downloads/demo-android-checks"
   ```

   It copies each `actual/<Component>/<story-slug>.png` whose story has a generated flow into
   `demo/rendered-snapshots/android/`. It ignores `diff/` and Maestro's own copies, and it warns
   about PNGs that match no story. You can also point it at the `actual/` folder itself.
3. Review the images and commit them.

A story with no golden fails with `golden ... is missing`. The job uploads
`demo-android-checks/actual/` even when every story fails, so the first CI run of a new story
gives you its PNG. No Android goldens are committed yet, Button's included: the first CI run of
the full catalog provides them.

`--update` writes goldens from the device you are on. Use it only to bootstrap a component, and
then replace those goldens with the CI artifact.

Android uses the same pixel tolerance as web and charts (`scripts/charts/compareChartImages.ts`).
There is no Android-specific tolerance.

## Playwright (example-frontend e2e)

1. Install Chromium once: `cd example-frontend && bunx playwright install --with-deps chromium`
2. Start a replica-set `mongod` on `127.0.0.1:27017` (Cursor Cloud steps in AGENTS.md).
3. Re-run one failed spec. Playwright starts the backend unless one is already on 4000. It
   always builds a fresh web export and serves it on 8082, so stop anything else on 8082
   (`bun run dev`, `bun run web`) first:

```bash
cd example-frontend
MONGO_URI="mongodb://127.0.0.1:27017/terreno-e2e?replicaSet=rs0" \
  bunx playwright test e2e/<spec>.spec.ts --reporter=list
```

The local web server is `e2e/serveLocalWeb.ts`. It runs `expo export` (about 15 s with a warm
cache, about 3 min the first time) and then serves the export, as CI's e2e jobs do. Each run
exports again, so the tests never see stale app code; editing only a spec still re-exports.
Rebuild `@terreno/ui` (`cd ui && bun run compile`) before a run that should see UI changes:
the app loads `ui/dist`.

Do not run the full suite against the Metro dev server. It server-renders every page and keeps
memory for each distinct URL: a full run grew it past 8 GB (12 GB for the whole run with
Chromium), most specs timed out, and 16 GB sandboxes ran out of memory. With the export, a full
run peaks near 6.5 GB during a cold export, stays under 6 GB while the specs run, and takes about
8 minutes plus the export. To debug one spec with hot reload, opt in to
Metro, which also reuses a server already on 8082:

```bash
E2E_WEB_SERVER=metro bunx playwright test e2e/<spec>.spec.ts --headed
```

| CircleCI shard | Specs |
| --- | --- |
| `e2e` `auth` | `login` `signup` `consents` `forgot-password` `reset-password` `verify-email` `two-factor` |
| `e2e` `app` | `todos` `todo-windows` `todo-browser` `profile` `realtime` `ai-chat` `pdf` `notifications` `socket-flags` `mcp-tokens` |
| `e2e` `admin-core` | `admin` `admin-home` `admin-form` `admin-todo-crud` `admin-title-update-depth` `org-admin-security` `admin-user-security` |
| `e2e-cross-site` (not required) | the cross-site specs below, then `account-linking` with `E2E_ACCOUNT_LINKING=explicit` |
| `e2e` `admin-table` | `admin-table-search-filter` `admin-table-bulk-actions` `admin-custom-screens` `admin-comms-back` `harness-approvals` `harness-intake` |
| `e2e` `syncdb` | `syncdb-load-delta` `syncdb-offline` `syncdb-conflicts` `syncdb-storage` `syncdb-chaos` |

Full local suite: `bun run frontend:e2e`. Nightly load (`e2e-load` / `syncdb-loadlab`) is
not PR-blocking; run `bunx playwright test e2e/syncdb-loadlab.spec.ts` only when that job
failed.

The cross-site specs (`CROSS_SITE_SPEC_FILES` in `playwright.config.ts`:
`e2e/crossSiteBearer.spec.ts`, `e2e/crossSiteOAuth.spec.ts`, `e2e/authMethods.spec.ts`,
`e2e/crossSiteChallenges.spec.ts`, `e2e/crossSiteLogin.spec.ts`,
`e2e/account-linking.spec.ts`, `e2e/account-security.spec.ts`) run in CircleCI's `e2e-cross-site` job, which is not a required
check, rather than in an `e2e` shard: they need
a web server built with `EXPO_PUBLIC_API_URL=http://127.0.0.1:4000` and
`EXPO_PUBLIC_BETTER_AUTH_WEB_BEARER=true`, a backend with
`BETTER_AUTH_URL=http://127.0.0.1:4000`, `BETTER_AUTH_OAUTH_HANDOFF=true` and
`MOCK_OIDC_ISSUER` (the login page shows the mock provider's button because
`/api/auth/terreno/methods` then lists `mock-oidc`), and the mock OIDC provider on
`127.0.0.1:4555`. Naming any of those spec files (or
setting `E2E_CROSS_SITE_BEARER=true`) makes `playwright.config.ts` start all three and run only
the cross-site specs, so stop any other backend on 4000 and web server on 8082 first:
`cd example-frontend && E2E_CROSS_SITE_BEARER=true bunx playwright test`. The cross-site export
lives in `dist-e2e-cross-site/` with a Metro cache of its own, so it never picks up the
same-site run's `EXPO_PUBLIC_*` values. To run the specs exactly as `e2e-cross-site` does:

```bash
cd example-frontend
EXPO_PUBLIC_API_URL=http://127.0.0.1:4000 EXPO_PUBLIC_BETTER_AUTH_WEB_BEARER=true \
  bun expo export --platform web --output-dir dist-cross-site --clear
bunx serve dist-cross-site -s -l 8082 &
CI=true E2E_CROSS_SITE_BEARER=true MONGO_URI="mongodb://127.0.0.1:27017/terreno-e2e?replicaSet=rs0" \
  bunx playwright test --config playwright.circleci.config.ts --reporter=list
```

`--clear` matters: Metro's cache keeps the `EXPO_PUBLIC_*` values of an earlier export. A new
spec that needs
the mock provider or cookie-less sessions joins `CROSS_SITE_SPEC_FILES` and the
`cross-site-bearer` shard in `scripts/ci/e2eAffected/shards.ts`.

`e2e/account-linking.spec.ts` has cases for the backend's `explicit` linking mode, which skip
unless the backend reports that mode. `E2E_ACCOUNT_LINKING=explicit` starts the backend with
`AUTH_ACCOUNT_LINKING=explicit`; run that spec alone, because the other specs expect the default
`verified-email` (`e2e-cross-site` does this as its second step):
`cd example-frontend && E2E_ACCOUNT_LINKING=explicit bunx playwright test e2e/account-linking.spec.ts`.

### Deployed bearer smoke (`deploy-frontend-preview`)

`netlify-deploy.sh frontend` builds the web app with `EXPO_PUBLIC_BETTER_AUTH_WEB_BEARER=true`
for production and previews. After the preview deploy, the `deploy-frontend-preview` job's
"Smoke the deployed preview in web bearer mode" step runs `bun run smoke:deployed`
(`playwright.smoke.config.ts`, `e2e/deployedBearer.smoke.ts`) against
`https://pr-<n>--terreno-frontend.netlify.app`. It signs up a new `smoke-*@example.com` user on
the PR's own backend, agrees to the consent forms, reloads, opens the profile, and fails if the
API's origin holds a Better Auth session cookie. It also checks that the Google button's OAuth
handoff start link redirects (to the provider, or back to `/login?error=provider_not_found`)
instead of returning 404; `gcp-deploy.sh` sets `BETTER_AUTH_OAUTH_HANDOFF=true` on both backends.
Only PR revisions opt into `AUTH_SIGN_UP=open` with a per-PR database. They do not seed default accounts.
Production keeps registration closed and never runs this smoke test. To re-run it:

1. Against the PR preview, which takes about 1 minute:

   ```bash
   cd example-frontend
   SMOKE_BASE_URL=https://pr-<n>--terreno-frontend.netlify.app \
     SMOKE_API_URL=https://pr-<n>---<backend-host> \
     bun run smoke:deployed
   ```

2. Against a local cross-site stack, which takes about 5 minutes because of the web export.
   Start the backend with Better Auth on `127.0.0.1:4000`, then build and serve the web app
   with the flag on `localhost:8082` (a different site):

   ```bash
   # Terminal 1, from example-backend/ (the replica-set mongod from step 2 above)
   AUTH_PROVIDER=better-auth AUTH_SIGN_UP=open BETTER_AUTH_URL=http://127.0.0.1:4000 PORT=4000 \
     BETTER_AUTH_OAUTH_HANDOFF=true \
     MONGO_URI="mongodb://127.0.0.1:27017/terreno-smoke?replicaSet=rs0" \
     TOKEN_SECRET=dev TOKEN_ISSUER=dev REFRESH_TOKEN_SECRET=dev SESSION_SECRET=dev \
     bun run src/index.ts
   # Terminal 2, from example-frontend/. --clear: Metro's cache can keep an earlier
   # build's EXPO_PUBLIC_* values.
   EXPO_PUBLIC_API_URL=http://127.0.0.1:4000 EXPO_PUBLIC_BETTER_AUTH_WEB_BEARER=true \
     bun run export --clear && bunx serve dist -s -l 8082
   # Terminal 3, from example-frontend/
   SMOKE_BASE_URL=http://localhost:8082 bun run smoke:deployed
   ```

CircleCI skips a shard no changed file can reach. Ask for the same verdict before
pushing with `bun run check:e2e-affected` (see
[the affected gate](circleci.md#e2e-affected-gate)).

## Admin SPA

```bash
cd admin-spa
bun run test:ci
bunx playwright install --with-deps chromium
bun run test:e2e
# Start an isolated example-backend with ADMIN_SPA_ENABLED=true and AUTH_SIGN_UP=open.
# Run bun src/scripts/seed-admin-spa-admin.ts from example-backend first.
bun run test:integration    # job `admin-spa-integration`
```

For `test:integration`, start example-backend with `ADMIN_SPA_ENABLED=true`,
`AUTH_PROVIDER=better-auth`, and, for the MCP OAuth consent spec, `MCP_OAUTH_ENABLED=true` and
`PUBLIC_API_URL=http://localhost:4000`. Without the last two the consent spec is skipped.

Job `admin-spa-image-smoke` builds `example-backend/Dockerfile` and checks the image's
server-rendered admin SPA. Locally, with Docker, or against any running backend:

```bash
docker build --file example-backend/Dockerfile --tag terreno-example-backend:admin-spa-smoke .
# run it with ADMIN_SPA_ENABLED=true and a Mongo replica set (see the job), then:
ADMIN_SPA_SMOKE_BRAND="Terreno Example" bash scripts/admin-spa-image-smoke.sh http://localhost:4000
```

## Maestro web e2e

Install CLI if missing: `curl -fsSL "https://get.maestro.mobile.dev" | bash`, then put
`$HOME/.maestro/bin` on `PATH`.

```bash
bun run maestro:test
```

Demo-only flows: `bun run demo:maestro:test`. Job `maestro-e2e` uses a static web export
plus replica-set Mongo; local Maestro talks to the running example-frontend on 8082.

## Taste mapping

When CircleCI names a failed test, copy the file/case from the log and run the matching
row above. Record that command in Taste `checks.ev`. Re-run it after the fix and before
`git push`. `bun run prepush` does not replace that re-verify.

Appium Android/iOS is not in CircleCI (Maestro web covers those flows).
