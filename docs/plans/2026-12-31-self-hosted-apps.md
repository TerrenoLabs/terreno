# Sell a Terreno app as a self-hosted container

A Terreno app deploys today as two things: an API container and a separately hosted website whose API address is fixed at build time. That works for one company running its own app, but not for selling the app to people who run it on their own server. This plan makes the Terreno API able to serve an app's full web frontend, in every app, and adds a `--self-host` option to the app generator that produces everything needed to sell it: one image, an install bundle with MongoDB and HTTPS, and a release workflow that pushes to a private registry. [Self-Host Pro](https://selfhostpro.com) is the first store it targets. It takes the payment, controls who can pull the image, and gives the buyer a one-line installer. App authors who want to sell their app feel the difference first; every Terreno app gets the simpler one-process deployment.

## The idea

**Serving the frontend.** `TerrenoApp` gains a `web` option, `{distDir}`, which defaults to the `WEB_DIST_DIR` environment variable. When set, the API serves the Expo web export from its own origin. Web pages and API routes can share a path (`/admin/users` is both a page in the example app and an API route), so the rule is by request kind: a browser navigation (a `GET` or `HEAD` whose `Accept` names `text/html`) to a page the export contains gets the page; everything else reaches the API as today. A navigation that no page and no API route answers gets the app's own not-found page. The API also adds a small tag to each page it serves, and the web app then talks to the address the page came from, whatever address was built in. So any existing export works unchanged, and one image works on any domain.

**The install bundle.** `create-terreno-app my-app --self-host` adds a `selfhost/` directory: a compose file (app, official MongoDB, Caddy for HTTPS), a Caddyfile, an example `.env`, and a guide for buyers. The buyer sets one address, `APP_URL`, which Self-Host Pro's installer asks for and writes itself. The app derives its auth and CORS settings from it, creates its signing secret on first boot, and runs pending migrations before it accepts traffic, so an update is `docker compose pull && docker compose up -d`. The first person to open the app sees a setup page, where a one-time code from the server's log lets them create the admin account. A bundled command adds more people.

**The release.** A generated GitHub Actions workflow builds and pushes the image when a release is published. The image name is a repository variable, so another registry is a settings change.

### What Self-Host Pro does and does not do

Read from its public docs, and its pricing and changelog pages, on 2026-12-31.

| Topic | Fact | Effect here |
| --- | --- | --- |
| Registry | `shpcr.io/<team>/<product>:<tag>`; log in with an email and access token | Workflow variable and two secrets |
| Compose | The product's image line must be `${SELFHOST_PRO_VERSION}` | Used as the variable name; Compose reads it from `.env` for any other registry |
| Address | The "Prompt for install domain" option writes `APP_URL` and `APP_DOMAIN` to `.env`, defaulting to `https://<server IP>` | `APP_URL` is the only required setting, and HTTPS must work on a bare IP |
| Making it sellable | A product goes live only with a pushed image, image tag rules, a linked payment product and a compose file; its **Default image** setting picks the tag the buyer's compose file names | The seller guide sets the default image to `latest`, or updates would never arrive |
| Config files | The same file goes to every buyer; it can be opened in an editor during install | A shared secret must never ship in `.env` |
| Init commands | Run without prompts, before the app starts; a failure stops the install | None needed: first boot does the work |
| Access | Cancelling, refunding or expiry stops image pulls | Installed copies keep running (D2) |
| Seller API, webhooks, licence check | None documented | Nothing to integrate; setup in its dashboard is manual |
| Price | $39/mo billed annually ($468), no revenue share stated | None |

### Proven by a spike

Before writing this plan, a generated app was bundled, its web export served by the API process, and driven in Chromium in production mode.

| Check | Result |
| --- | --- |
| Pages, API and admin panel on one origin | Works, no browser errors, about 206 MB of memory |
| A to-do added by the first admin | Rejected by the server while the browser kept showing it, because an admin's `operator` role does not cover the app's own data. With the app's default role added as well, it is saved. T6 gives the first admin both |
| `/admin` as a page and `/admin/config` as an API route | Page returned; API answered JSON 401 when signed out |
| Same bundle at a server IP over plain HTTP | Signs in and opens the live connection, but local data cannot be saved: browsers withhold encryption on insecure pages |
| Same bundle at a server IP over self-signed HTTPS | Everything works, no errors |
| Bundle with a deliberately wrong API address built in, pages carrying the API's tag | Signs in, saves a to-do and opens Admin; every request goes to the page's own address. Without the tag, sign-in fails |

Not proven: the `docker build` and `docker compose up` steps (no Docker in the sandbox), and a real Self-Host Pro purchase.

Rejected: a separate web container beside the API. It needs path routing between overlapping page and API paths in every proxy a buyer might use. Rejected: choosing the address with a build variable. Expo does not put `EXPO_PUBLIC_*` values into installed packages, and a generated app installs `@terreno/syncdb`, so the setting would be ignored there while passing in this repository. Rejected: a plugin instead of a `TerrenoApp` option. The page rule must run before every route, including ones mounted before plugins, and the not-found rule after every route; a plugin would work only when registered in the right place.

## The plan

| # | Task | Depends on | Lands in | Proves it |
| --- | --- | --- | --- | --- |
| T1 | Tracer: `TerrenoApp` serves the full web export | none | api | Supertest over a fixture export |
| T2 | The web app follows the page's own address when the API serves it | none | syncdb | Unit tests |
| T3 | Example app served by its own API, every page | T1, T2 | example-frontend smoke | Browser smoke |
| T4 | Every generated app builds one image with web and API | T1, T2 | create-terreno-app template | Browser sign-in to a generated app, no Docker needed |
| T5 | Self-host settings from `APP_URL`, with a generated secret | none | api | Unit tests on a temp directory |
| T6 | First-run setup and accounts for a closed install | T1 | api | Tests against Mongo |
| T7 | `--self-host` flag and file overlay | T4 | create-terreno-app | Generator tests |
| T8 | Self-host image, start-up, setup page and account command | T5, T6, T7, T12, T14 | create-terreno-app template | A fresh generated app is set up in the browser, then migrates and restarts |
| T9 | Compose bundle and buyer guide | T8 | create-terreno-app template | Compose stack installs and updates over HTTPS in CI |
| T10 | Release workflow | T7 | create-terreno-app template | Tag and validation tests |
| T11 | `terreno bootstrap app --self-host` | T7 | cli | CLI tests |
| T12 | Migrations that finish before the port opens | T1 | api | Real-process tests |
| T13 | Seller guide and purchase regression case | T9, T10, T11 | docs | Docs checks |
| T14 | Setup screen | T2, T6 | syncdb, ui | Component tests |

Tracer: a browser navigation and an API call to the same path on one `TerrenoApp`.
The longest chain is T1 → T4 → T7 → T8 → T9 → T13: T4 builds an image around what T1 serves, T7 extends the generator T4 edits, T8 fills the overlay T7 creates, T9 packages the image T8 builds, T13 documents the finished commands. T1, T2 and T5 start at once; T3, T4, T6 and T12 follow, then T14 beside T7; T10 and T11 need only T7.
E2E: 5 rows (4 browser, 1 http).
Regression: 1 case, `SELFHOST-new-1` → `docs/regression/self-host.md`.
User guide: None — the example app's screens do not change; buyers get a guide inside the bundle (T9).
Design: 1 screen, the setup page, from local design files.
Out of scope: mobile apps for buyers, SQLite, licence keys, retrofitting existing apps, managing people in Admin (see Expansions).
Open risks: Self-Host Pro publishes no terms page or seller API, and its changelog stops in March 2026, so the bundle works with any registry; its docs do not say whether it accepts multi-platform images; MongoDB 5 and later needs a CPU with AVX (or ARMv8.2-A), which some cheap servers lack; generated apps send no email, so buyers have no password-reset mail.
Elephant: only the web app is sold this way. A buyer's server has its own address, and a mobile app from the App Store has no way to be told what it is, so "universal" stops at the browser for buyers until the app can ask for a server address.

## E2E tests

| ID | Spec or flow | Layer | Proves | Written in |
| --- | --- | --- | --- | --- |
| E1 | `example-frontend/e2e/smoke.spec.ts` | browser | With the API as the only server, and a wrong API address built into the bundle, a user signs in, creates a todo, and reloads a page whose path is also an API route; every exported page loads | T3 |
| E2 | `create-terreno-app/template/frontend/e2e/servedByApi.spec.ts`, run by `scripts/ci/check-app-image.sh` | browser | A generated app with Terreno installed as packages serves its own website: a user signs in, adds a todo and reloads, and every request stays on one address | T4 |
| E5 | `create-terreno-app/template/selfHost/frontend/e2e/setup.spec.ts`, run by `scripts/ci/check-app-image.sh` | browser | A fresh install opens on the setup page; a wrong code is refused; the right code creates the admin, who lands in the app and saves data; setup is then closed | T8 |
| E3 | `create-terreno-app/template/selfHost/frontend/e2e/selfHost.spec.ts` | browser | Over HTTPS, the first admin is created with the code from the container's log, opens Admin and reloads; a second person added by command signs in and adds a todo; local data is saved without errors | T9 |
| E4 | `scripts/ci/check-self-host-stack.sh` | http | `docker compose up` gives a healthy HTTPS app; a restart keeps the session and data; a newer image applies its migration once and keeps the data | T9 |

E3 and E4 need Docker. Where it is missing they are `deferred`, with the command `bash scripts/ci/check-self-host-stack.sh`; the `Bootstrap app check` GitHub Actions workflow runs it.

## Regression cases

Destination: SELFHOST → docs/regression/self-host.md

| ID | Case | Steps | Expected | Platforms | Automated by | Added |
| --- | --- | --- | --- | --- | --- | --- |
| SELFHOST-new-1 | A buyer purchases and installs through Self-Host Pro | An app generated with `--self-host`, released to `shpcr.io`, and set up as a product as the seller guide says, with Stripe in test mode. On a fresh Ubuntu server with 2 CPUs and 2 GB of memory: buy the product with a test card, open the emailed link, generate the install command, run it over SSH, accept the detected address, open the address, run the log command the page shows in `/srv/<product>`, and create the admin with the code. Add a person with the command in the buyer guide. Publish a new release and run `docker compose pull && docker compose up -d` in `/srv/<product>` | The installer finishes without an error. The address shows the setup page over HTTPS (a certificate warning on a bare IP). The code from the log creates the admin, who lands in the app. After the update the same account and data are still there | Web | manual (E4 covers the stack without the store) | self-hosted-apps |

## User guide

None — the example app's screens do not change. The buyer guide ships in the generated bundle as `selfhost/CUSTOMER.md` (T9).

## Design

Canvas: none — local design files
Snapshot: docs/specs/self-hosted-apps/design/

The page is the existing sign-up screen with a code field, an explanation and its own button label. The mockups were drawn over a real capture of the generated app (`current-signup.png`).

| File | States and flows | Tasks | Notes |
| --- | --- | --- | --- |
| `setup.png` | first open, before anything is typed | T14, T8 | copy as shown |
| `setup-wrong-code.png` | wrong or old code, with all four values kept | T14, T8 | copy as shown |
| `setup-phone.png` | phone width | T14 | same content, full width |

Not drawn: while saving, the button shows its usual spinner; once an admin exists the page sends people to sign-in.

## Tasks

- [ ] **T1** — Serve an app's full web export from TerrenoApp
  - Depends on: none
  - Files: api/src/webApp.ts, api/src/webApp.test.ts, api/src/terrenoApp.ts, api/src/index.ts, docs/reference/api.md, changelog/unreleased/serve-web-from-api.md
  - Criteria:
    - `TerrenoAppOptions.web?: {distDir: string} | false`. Unset uses `process.env.WEB_DIST_DIR`; `false`, or unset with no variable, changes nothing.
    - Page and asset handlers mount after security headers and CORS and before the rate limiter, so page loads never use up a visitor's API allowance. The not-found handler mounts after every route and before the error handlers. Both exist under `build()`, not only `start()`.
    - Pages come from the export's `.html` files. Route groups such as `(tabs)` are dropped from the path, `[id]` matches one segment, `[...rest]` one or more. When two files give the same path, the one outside a group wins. Exact pages win over dynamic ones. A dynamic page whose first segment is a parameter is matched only after API routes, so it cannot hide `/console` or `/health`.
    - An export with only `index.html` (Expo `single` output) answers unmatched navigations with it and 200.
    - Every page it serves carries `<meta name="terreno-api-origin" content="same-origin">` in its `<head>`; files on disk are not changed.
    - Boot fails with a clear message when the directory is missing, has no `index.html`, or is an Expo `server` export.
  - Verification: `cd api && bun test src/webApp.test.ts src/terrenoApp.test.ts`
  - Seam: `TerrenoApp.build()` driven with supertest
  - Interface: `new TerrenoApp({userModel, web: {distDir}}).build()`. HTML responses carry `Cache-Control: no-cache` and `Vary: Accept`; files under `/_expo/` and `/assets/` carry `public, max-age=31536000, immutable`
  - Cases (fixture export: `index.html`, `login.html`, `(tabs)/index.html`, `(tabs)/settings.html`, `admin/index.html`, `admin/[model]/index.html`, `[slug].html`, `+not-found.html`, `_expo/a.js`; an API route `GET /admin/users` returning `{data: []}` and `GET /ping` returning `{ok: true}`):
    - with `Accept: text/html`: `GET /` → 200 `index.html` (not `(tabs)/index.html`); `/login` and `/login/` → `login.html`; `/admin` → `admin/index.html`; `/settings` → `(tabs)/settings.html`
    - `GET /admin/users` with `Accept: text/html` → 200, `admin/[model]/index.html`; with `Accept: application/json` or `*/*` → 200 `{data: []}`
    - each of those bodies, the 404 `+not-found.html` body and the `single` fallback contain the `terreno-api-origin` tag exactly once; the fixture files do not
    - `HEAD /login` with `Accept: text/html` → 200, empty body; `POST /login` with `Accept: text/html` → not the page
    - `GET /ping` with `Accept: text/html` → `{ok: true}` (the API wins over `[slug].html`); `GET /hello` with `Accept: text/html` → `[slug].html`
    - `GET /a/b/c` with `Accept: text/html` → 404, `+not-found.html`; with `Accept: application/json` → the same 404 as without `web`
    - `GET /_expo/a.js` → 200, immutable header; `GET /_expo/missing.js` → 404
    - `GET /..%2f..%2fpackage.json` → 404, never file content
    - `single` export (only `index.html`): `GET /anything` with `Accept: text/html` → 200 `index.html`
    - 1 allowed request per window, then three `GET /login` navigations → all 200
    - `WEB_DIST_DIR` set and `web: false` → `GET /login` is not a page; `distDir` missing → throws, message contains the path; directory with `client/` and `server/` → throws, message contains `server`
  - Blast radius: every route's `GET` in apps that turn it on → existing `terrenoApp.*.test.ts` stay green with it off, plus the API-versus-page cases above
  - Test skills: terreno-backend-tests, backend-test-env
- [ ] **T2** — Follow the page's address when the API served the page
  - Depends on: none
  - Files: syncdb/src/config/resolveBaseUrls.ts, syncdb/src/config/resolveBaseUrls.test.ts, syncdb/src/config/baseUrl.ts, docs/reference/syncdb.md, changelog/unreleased/page-origin-api-url.md
  - Criteria: a page carrying `<meta name="terreno-api-origin" content="same-origin">` makes the API address the page's origin, ahead of `EXPO_PUBLIC_API_URL` and `extra.BASE_URL`. Without the tag, and on iOS and Android, nothing changes. Split web and API deployments have no tag. This path returns before the branch that swaps `api.` for `ws.` and `tasks.` in the host name, as the existing same-origin setting does.
  - Verification: `cd syncdb && bun test src/config`
  - Seam: `resolveBaseUrls`; `isServedByApi` with an injected document
  - Interface: `resolveBaseUrls({envApiUrl, expoConstants, isDev, isServedByApi, windowOrigin})` → `{baseUrl, baseWebsocketsUrl, baseTasksUrl}`; `isServedByApi(doc?: Pick<Document, "querySelector">): boolean`
  - Cases:
    - `isServedByApi: true`, `windowOrigin: "https://203.0.113.5"`, `envApiUrl: "http://wrong.invalid"`, `extra.BASE_URL: "https://api.x.com"` → `https://203.0.113.5`, `wss://203.0.113.5/`, `https://203.0.113.5/tasks`
    - `windowOrigin: "https://api.acme.com"` → `https://api.acme.com`, `wss://api.acme.com/`, `https://api.acme.com/tasks`
    - the first case with `isDev: true` → the same three URLs
    - `isServedByApi: true`, no `windowOrigin`, `envApiUrl: "https://api.x.com"` → `https://api.x.com`
    - `isServedByApi` false or absent, `envApiUrl: "https://api.x.com"` → `https://api.x.com`, as today
    - `isServedByApi(undefined)` → false; a document with the tag → true; with the tag and `content="other"` → false
  - Blast radius: every client URL → the existing `resolveBaseUrls` and `baseUrl` tests stay green
  - Test skills: terreno-frontend-tests
- [ ] **T3** — Serve the example app from its own API in the smoke
  - Depends on: T1, T2
  - Files: example-frontend/e2e/smoke.spec.ts, example-frontend/e2e/helpers/webExport.ts, example-frontend/tests/webExport.test.ts, docs/testing/e2e/example-frontend.md, docs/how-to/build-for-web.md, docs/reference/environment-variables.md
  - Criteria:
    - The smoke starts example-backend with `WEB_DIST_DIR` set to the export and runs no separate web server. `export:smoke` keeps building with the unreachable `http://smoke-api.invalid`, so the smoke passes only if the page's own address is used. `rewriteApiUrl` and the `transform` option, now unused, are deleted. Separate addresses stay covered by the main Playwright suite.
    - The driver requests every page file in the export as a navigation and gets that page. A page added later is covered with no edit.
    - The how-to gains "Serve it from the API"; the environment reference lists `WEB_DIST_DIR`.
  - Verification: `bun run --cwd example-frontend export:smoke && bun run --cwd example-frontend smoke`; `cd example-frontend && bun test tests/webExport.test.ts`
  - Seam: a running example-backend on one port
  - Interface: `http://localhost:<port>` serves pages, REST and the sync socket
  - Cases:
    - each exported static page → 200 and `text/html`
    - `/admin/users` as a navigation → 200 `text/html`; as a JSON request signed out → 401
    - browser: sign in, create a todo, see it listed by the API; as an admin open `/admin/users`, reload, the users list is visible; no request goes to `smoke-api.invalid`
  - Blast radius: none (test and docs only)
  - Test skills: terreno-frontend-tests
- [ ] **T4** — Build one image with web and API in every generated app
  - Depends on: T1, T2
  - Files: create-terreno-app/template/root/Dockerfile, create-terreno-app/template/root/.dockerignore, create-terreno-app/template/root/README.md, create-terreno-app/template/mcp/Dockerfile, create-terreno-app/template/backend/migrations/README.md, create-terreno-app/template/backend/src/utils/betterAuthConfig.ts, create-terreno-app/template/backend/src/utils/betterAuthConfig.test.ts, create-terreno-app/template/frontend/package.json, create-terreno-app/template/frontend/e2e/servedByApi.spec.ts, create-terreno-app/template/example.json, create-terreno-app/src/generate.ts, create-terreno-app/src/generateMcp.ts, create-terreno-app/src/__tests__/generate.test.ts, create-terreno-app/src/__tests__/generateMcp.test.ts, create-terreno-app/src/__tests__/fixtures/generateAllFiles.fixture.json, create-terreno-app/src/__tests__/fixtures/generateAllFiles.punctuation.fixture.json, scripts/ci/check-app-image.sh, .github/workflows/bootstrap-app-check.yml, docs/reference/create-terreno-app.md, docs/testing/e2e/create-terreno-app.md, docs/explanation/deployment-baseline.md, docs/how-to/deploy-backend-to-cloud-run.md, changelog/unreleased/generated-app-full-image.md
  - Criteria:
    - The Dockerfile gains a web stage that runs the frontend script `export:web` (`expo export --platform web`), and copies the result into the image with `WEB_DIST_DIR` set. The web stage runs on the build machine's platform and has a real Node, which Expo's exporter needs. The server still runs from source with `bun run start`, as today, so stack traces and error tracking do not change.
    - No `frontend/` source or `.env` file ends up in the image. It still runs as uid 1001.
    - Split deployments keep working: with `WEB_DIST_DIR` empty the image is API-only.
    - `--mcp` apps have no frontend, so they get their own `template/mcp/Dockerfile`, with today's content.
    - Passkeys are off when the web address is an IP address, as they already are for `localhost`: browsers refuse them there, so the sign-in page must not offer them.
    - `servedByApi.spec.ts` is skipped unless `SERVED_BY_API_URL` is set, and `--minimal` leaves it out.
    - `check-app-image.sh` generates an app from packed Terreno packages, exports it, boots the backend with `NODE_ENV=production` and `WEB_DIST_DIR`, and runs the spec. It seeds its own database first without `NODE_ENV=production`, because the seed script refuses production. With Docker present it also builds the image. The packages come from a `vendor/` folder a real app does not have, so the check adds the line that copies it to its own copy of the Dockerfile.
  - Verification: `bash scripts/ci/check-app-image.sh`; `cd create-terreno-app && bun test src/__tests__/generate.test.ts src/__tests__/generateMcp.test.ts src/__tests__/generateAllFiles.fixture.test.ts`. The Docker build is deferred to the workflow
  - Seam: generated files; the running app's port
  - Interface: `docker build -t my-app .` from the app root, then `docker run -p 8080:8080` with the existing backend variables
  - Cases:
    - generated Dockerfile contains `export:web`, `WEB_DIST_DIR`, `USER appuser` and `"start"`; full and `--minimal`
    - `--mcp` Dockerfile equals the current one and contains neither `frontend` nor `export:web`
    - running app: `/health` → `healthy: true`; `/login` as a navigation → 200 `text/html`; `/todos` signed out → 401 JSON
    - browser: sign in, add a todo, `GET /todos` on the server lists it, reload, the todo is there; no request leaves the app's address
    - `WEB_DIST_DIR=` → `/login` as a navigation is not a page
    - production with `FRONTEND_URL` `https://203.0.113.5` or `https://[2001:db8::1]` → no passkey config; `https://app.example.com` → passkey `rpID` `app.example.com`
    - image file list has no `.env` and no `frontend/app`
  - Blast radius: how new apps deploy → the Cloud Run guide and README are updated here; `pier.toml` is unchanged; MCP apps keep their image
  - Test skills: terreno-backend-tests, terreno-frontend-tests
- [ ] **T5** — Derive self-host settings from APP_URL and keep a generated secret
  - Depends on: none
  - Files: api/src/selfHost.ts, api/src/selfHost.test.ts, api/package.json, docs/reference/self-host.md, docs/reference/README.md, changelog/unreleased/self-host-settings.md
  - Criteria:
    - New subpath `@terreno/api/selfHost`, which loads neither Express nor Mongoose, so an app can call it before error tracking starts.
    - `APP_URL` fills `BETTER_AUTH_URL` and `FRONTEND_URL` when they are unset; explicit values win.
    - An unset `BETTER_AUTH_SECRET` is read from `<dataDir>/secrets.json`, or created there (32 random bytes, file mode 600) once. Two processes starting together end up with the same secret. The secret is never logged.
    - An address that is not HTTPS is refused unless the host is `localhost` or a loopback IP, with a message saying the app cannot save data in the browser without HTTPS.
  - Verification: `cd api && bun test src/selfHost.test.ts`
  - Seam: the exported function, with an env object and a temp directory
  - Interface: `loadSelfHostEnv({dataDir, env = process.env}): {appUrl: string}`; writes into `env`; throws `Error`
  - Cases:
    - `APP_URL=https://app.example.com/` → returns `https://app.example.com`; both URLs set to it; a 64-character hex secret; file mode `600`
    - second call with a fresh env and the same directory → the same secret
    - `BETTER_AUTH_SECRET` preset → unchanged, no file written; `FRONTEND_URL` preset → unchanged
    - `https://203.0.113.5` and `https://[2001:db8::1]` → accepted; `http://localhost:8080` → accepted
    - `http://203.0.113.5` → throws, message contains `HTTPS`; missing, empty or `app.example.com` → throws, message contains `APP_URL`
    - `secrets.json` that is not valid JSON → throws, message contains the path, file left untouched
    - unwritable directory → throws, message contains the path
    - two concurrent child processes on an empty directory → the same secret
  - Blast radius: sessions and two-factor data depend on the secret → the stability cases above
  - Test skills: backend-test-env
- [ ] **T6** — Add first-run setup and accounts for a closed install
  - Depends on: T1
  - Files: api/src/provisionUser.ts, api/src/provisionUser.test.ts, api/src/betterAuthFirstRunSetup.ts, api/src/betterAuthFirstRunSetup.test.ts, api/src/betterAuth.ts, api/src/betterAuthSetup.ts, api/src/rateLimit/policies.ts, api/src/rateLimit/policies.test.ts, api/src/index.ts, docs/reference/api.md, docs/how-to/configure-better-auth.md, changelog/unreleased/first-run-setup.md
  - Criteria:
    - `provisionUser` creates a login and its app user with the given roles while public sign-up stays closed. It never changes an existing user.
    - `BetterAuthConfig.firstRunSetup: {adminRoles}` (off by default) adds two routes. While no user has `admin: true`, the app holds a random 12-character code and logs it once at start, marked `Setup code`. The right code creates the first admin with `adminRoles` and signs them in. Afterwards the code is gone and the route refuses everyone.
    - The generated app closes sign-up with `signupEnabled: false`, which refuses every new Better Auth user, not only the public route. So both create the login on a separate internal Better Auth instance with sign-up open and `firstRunSetup` off, as the template's seed script does; the session comes from the app's own instance.
    - If a later step fails, everything created so far is removed, so the same email and code work on a retry.
    - Whether an admin exists is read from the database on every request, because `createUser` runs in another process.
    - Two people submitting the right code at the same moment create one admin.
    - The code is compared in constant time, kept only in memory and replaced on restart. It never appears in a response. Passwords are never logged.
    - `POST` attempts count against the sign-in rate limit; the `GET` status check does not, because every sign-in page load makes one.
  - Verification: `cd api && bun test src/provisionUser.test.ts src/betterAuthFirstRunSetup.test.ts src/rateLimit/policies.test.ts`
  - Seam: a `TerrenoApp` with `BetterAuthApp` against test Mongo, driven with supertest; the exported function
  - Interface: `provisionUser({betterAuthConfig, userModel, email, password, name?, admin?, roles?}): Promise<{userId: string}>`; `GET /api/auth/terreno/setup` → `{needsSetup: boolean}`; `POST /api/auth/terreno/setup` with `{code, email, name, password}` → 200 and a session, like sign-in; log line `Setup code: XXXX-XXXX-XXXX`
  - Cases (every setup case runs with `new TerrenoApp({signupEnabled: false, …})`):
    - `provisionUser` with `pat@example.com`, `a-long-password`, `roles: ["todoUser"]` → that login works; `admin` is false; roles are `["todoUser"]`
    - an email that already has a user → rejects with `APIError` 409; password, roles and `admin` unchanged; a 7-character password → `APIError` 400, nothing created
    - empty database: `GET` → `{needsSetup: true}`, body has no code; one `Setup code` log line
    - `POST` with the logged code, also in lower case or without dashes, and `adminRoles: ["operator", "todoUser"]` → 200; the returned session works; `admin` is true; both roles set; `GET` → `{needsSetup: false}`
    - `POST` again with the same code → 403; one admin
    - wrong, empty or missing code → 403, nothing created; a 7-character password with the right code → 400, nothing created, the code still works
    - two simultaneous `POST`s with the right code and different emails → one 200, one 403; one admin, one login
    - an existing non-admin's email with the right code → 409; still not an admin
    - an admin exists at start → no `Setup code` line; `GET` → `{needsSetup: false}`; `POST` → 403
    - empty at start, then an admin added with `provisionUser` → `GET` → `{needsSetup: false}`; `POST` with the logged code → 403
    - the app user cannot be saved (a schema that rejects it) → an error, no login and no user left; with that fixed, the same email and code → 200
    - `firstRunSetup` unset → both routes 404
    - 21 attempts from one address within 15 minutes → the last is 429
    - 25 `GET`s, then `POST /api/auth/sign-in/email` with a valid login → 200
    - after setup, `POST /api/auth/sign-up/email` with sign-up closed → still refused
  - Blast radius: who holds admin → the never-promotes, single-use and simultaneous cases; other Better Auth apps → routes absent unless configured
  - Test skills: terreno-backend-tests
- [ ] **T7** — Add --self-host to create-terreno-app
  - Depends on: T4
  - Files: create-terreno-app/src/generate.ts, create-terreno-app/src/template.ts, create-terreno-app/src/minimal.ts, create-terreno-app/src/writeScaffold.ts, create-terreno-app/src/cli.ts, create-terreno-app/template/selfHost/selfhost/README.md, create-terreno-app/template/selfHost/selfhost/.gitignore, create-terreno-app/src/__tests__/generateSelfHost.test.ts, create-terreno-app/README.md, docs/reference/create-terreno-app.md, changelog/unreleased/create-app-self-host.md
  - Criteria:
    - `BootstrapArgs.selfHost?: boolean`, set by `--self-host`. Works with `--minimal`; with `--mcp` it is an error. Without it the output is unchanged from T4, byte for byte.
    - With the flag, `template/selfHost/` is laid over the app root: new paths are added and a matching path is replaced. Later tasks add files there without touching the generator. `example.json` can leave an overlay file out of `--minimal`, as it does for other files.
    - Self-host lines inside shared files sit in `terreno:self-host-start` / `-end` markers, resolved like the existing `example` marker. Between JSX tags, where `//` is not a comment, the marker is `{/* terreno:self-host-start */}`.
    - `selfhost/.gitignore` covers `selfhost/.env`, which holds one server's own settings.
  - Verification: `cd create-terreno-app && bun run compile && bun test src/__tests__/generateSelfHost.test.ts src/__tests__/generate.test.ts src/__tests__/generateAllFiles.fixture.test.ts`
  - Seam: `generateAllFiles`, `parseCliArgs`
  - Interface: `create-terreno-app my-app --yes --self-host`; `generateAllFiles({appName, appDisplayName, selfHost: true})`
  - Cases:
    - without the flag: no path starts with `selfhost/`; no content contains `terreno:self-host`; the two fixtures match
    - with it: `selfhost/README.md` is present; no path appears twice; no marker text remains
    - `resolveMarkers` on a JSX block with the `{/* … */}` form → lines kept with the flag, dropped without it, marker lines gone in both
    - `selfhost/.gitignore` contains the line `.env`
    - `--self-host --minimal`: no path or content mentions `todo`
    - `--self-host --mcp` → exit 1, message names both flags
  - Blast radius: every generated app uses this generator → the fixtures and the byte-for-byte case
  - Test skills: terreno-backend-tests
- [ ] **T8** — Build the self-host image and its start-up
  - Depends on: T5, T6, T7, T12, T14
  - Files: create-terreno-app/template/selfHost/Dockerfile, create-terreno-app/template/selfHost/backend/src/selfHostEnv.ts, create-terreno-app/template/selfHost/backend/src/scripts/createUser.ts, create-terreno-app/template/selfHost/frontend/app/setup.tsx, create-terreno-app/template/selfHost/frontend/e2e/setup.spec.ts, create-terreno-app/template/frontend/app/_layout.tsx, create-terreno-app/template/frontend/app/login.tsx, create-terreno-app/template/backend/src/server.ts, create-terreno-app/template/backend/src/utils/betterAuthConfig.ts, create-terreno-app/template/example.json, create-terreno-app/src/__tests__/generateSelfHost.test.ts, scripts/ci/check-app-image.sh, .github/workflows/bootstrap-app-check.yml, docs/reference/self-host.md, changelog/unreleased/self-host-image.md
  - Criteria:
    - The overlay Dockerfile replaces the default one. The image holds the server and `createUser` as minified bundles (`bun build --target bun --packages external --minify`), production `node_modules`, `migrations/` and the web export. It holds no `backend/src` and no source maps, and has a writable `/data`.
    - CI builds `linux/amd64` and `linux/arm64` on an Intel/AMD runner with `docker buildx` and emulation, the setup the release workflow (T10) also uses, then boots each image on a runner of its own type.
    - `selfHostEnv.ts` is its own bundle, loaded before everything else through `BUN_OPTIONS=--preload` in the image, for both the server and `createUser`. Importing it first is not enough: `bun build` with external packages moves their imports above bundled code, so packages would load before the settings exist (checked with bun 1.4.4). It calls `loadSelfHostEnv` with `DATA_DIR` (default `/data`) in production only, so `bun run dev` is unchanged.
    - Migrations use `runOnStart: "beforeListen"` (T12). A failed start exits 1 so the container restarts.
    - `firstRunSetup` is on, with `operator` and the app's default role, so the app itself works for the first admin and not only the admin panel. The sign-in page sends people to `/setup` while setup is needed; `/setup` sends them back once it is done.
    - `setup.spec.ts` is skipped unless `SETUP_URL` is set. It checks saving with a todo, so `--minimal` leaves it out.
    - `bun dist/scripts/createUser.js <email> [--admin]` creates a person with the app's default role (an admin gets both roles) and prints a random password once. They can change it on the existing Security screen. It is also the way back in for an owner who is locked out: create a second admin.
  - Verification: `cd create-terreno-app && bun run compile && bun test src/__tests__/generateSelfHost.test.ts`; `SELF_HOST=1 bash scripts/ci/check-app-image.sh` (bundles and boots without Docker; the image builds are deferred to the workflow)
  - Seam: generated files and the running generated app
  - Interface: environment `APP_URL`, `MONGO_URI`, `DATA_DIR`, `ALLOW_MIGRATIONS`; the pages `/setup` and `/login`; the command above
  - Design: `setup.png`, `setup-wrong-code.png` (wired into the generated app)
  - Cases:
    - generated with the flag: one `Dockerfile` entry, containing `--minify`; the Dockerfile sets `BUN_OPTIONS` to preload `selfHostEnv.js`; without the flag nothing contains `loadSelfHostEnv`, `createUser`, `firstRunSetup`, `useSetupStatus` or `/setup`, and there is no `setup.tsx`
    - running with only `APP_URL=http://localhost:<port>`, `MONGO_URI`, `ALLOW_MIGRATIONS=true` and `DATA_DIR=<temp>`: healthy, and the log has a `Setup code` line
    - browser: open `/` → `/setup`; a wrong code shows "That code is not right. Use the newest one in the app's log."; the logged code → the todos screen; add a todo, `GET /todos` lists it; sign out, open `/setup` → `/login`
    - after a restart: the earlier session still works, no `Setup code` line
    - `createUser.js pat@example.com` from a shell without `BETTER_AUTH_SECRET` → exit 0, one password printed, that login works and `POST /todos` → 201; the same email again → exit 1, message contains `already exists`
    - `createUser.js owner2@example.com --admin` while an admin exists → exit 0, that login can open the admin config route
    - restart with one added migration that sets a field on every user → applied once, users keep their logins; a second restart applies nothing
    - restart with a migration that throws → exit 1, log names the file, users still in the database
    - `ALLOW_MIGRATIONS` unset, or `MONGO_URI` unreachable → exit 1
  - Blast radius: buyers' data on update → the migration cases; default apps share `server.ts`, `login.tsx` and `_layout.tsx` → the unchanged-output fixtures from T7
  - Test skills: terreno-backend-tests, terreno-frontend-tests, mongoose-schema-safety
- [ ] **T9** — Ship the compose bundle and buyer guide
  - Depends on: T8
  - Files: create-terreno-app/template/selfHost/selfhost/docker-compose.yml, create-terreno-app/template/selfHost/selfhost/Caddyfile, create-terreno-app/template/selfHost/selfhost/.env.example, create-terreno-app/template/selfHost/selfhost/CUSTOMER.md, create-terreno-app/template/selfHost/frontend/e2e/selfHost.spec.ts, create-terreno-app/src/__tests__/selfHostBundle.test.ts, create-terreno-app/template/example.json, scripts/ci/check-self-host-stack.sh, .github/workflows/bootstrap-app-check.yml, docs/testing/e2e/create-terreno-app.md
  - Criteria:
    - Compose services: `app` (`image: ${SELFHOST_PRO_VERSION}`, `env_file: .env`, `ALLOW_MIGRATIONS=true`, `/data` volume, waits for healthy Mongo), `mongo` (`mongo:8`, `--replSet rs0`, a health check that initiates the set as `mongo:27017` and passes only when it is primary, data volume), `caddy` (ports 80 and 443, certificate volume). Only Caddy publishes ports. All restart unless stopped.
    - Caddy's site address is `APP_URL`, with `default_sni` set to `APP_DOMAIN` so a bare IP works, and proxies to the app. Public names get a trusted certificate; an IP or `localhost` gets a self-signed one.
    - `.env.example` holds `APP_URL`, `APP_DOMAIN`, `AUTH_SIGN_UP=closed` and `SELFHOST_PRO_VERSION`, and no secret or error-tracking address.
    - `CUSTOMER.md` covers: CPU needs (AVX or ARMv8.2-A), install, creating the first admin with the code from `docker compose logs app`, run in the install folder (`/srv/<product>` for a Self-Host Pro install), getting back in when locked out (`createUser.js <other email> --admin`), the certificate warning on an IP, adding people (`docker compose exec app bun dist/scripts/createUser.js pat@example.com`), backing up the database and `/data` before each update, going back after a failed update (restore the backup, set the previous version in `docker-compose.yml`), using an existing proxy, and what stops when access ends.
    - `selfHost.spec.ts` is skipped unless `SELF_HOST_URL` is set, and `--minimal` leaves it out.
    - The check covers its own cleanup: only containers and volumes in its own compose project are removed.
  - Verification: `cd create-terreno-app && bun test src/__tests__/selfHostBundle.test.ts src/__tests__/generateSelfHost.test.ts src/__tests__/generateAllFiles.fixture.test.ts`; `bash scripts/ci/check-self-host-stack.sh` (deferred without Docker)
  - Seam: parsed compose file; the running stack at `https://localhost`
  - Interface: in `selfhost/`: `cp .env.example .env`, edit, `docker compose up -d`
  - Cases:
    - parsed compose: exactly `app`, `mongo`, `caddy`; only `caddy` has `ports`; `app.image` is the literal `${SELFHOST_PRO_VERSION}`; `app` sets `ALLOW_MIGRATIONS` to `true`; `MONGO_URI` host equals the replica-set member host
    - `.env.example` has no `SECRET`, `PASSWORD` or `SENTRY` key
    - `docker compose logs app`, run in `selfhost/`, shows the `Setup code` line
    - the same stack with `APP_URL=https://127.0.0.1` and `APP_DOMAIN=127.0.0.1` → healthy over HTTPS at that address
    - stack: `https://localhost/health` → healthy within 120 s; `http://localhost` → redirect to HTTPS; ports 8080 and 27017 closed on the host
    - `docker compose down && docker compose up -d` → the earlier session token still answers `/auth/me` with 200
    - an image rebuilt with one more migration, then `docker compose up -d` → migration recorded once, the admin and their data still there
    - `CUSTOMER.md`'s backup and restore commands, run as written → a todo deleted after the backup is back
    - browser: the first admin is created with that code, opens Admin, reloads, sees it again; `pat@example.com`, added with the documented command, signs in and adds a todo; no console error mentions `SubtleCrypto`
  - Blast radius: none outside self-host apps
  - Test skills: terreno-frontend-tests
- [ ] **T10** — Generate the image release workflow
  - Depends on: T7
  - Files: create-terreno-app/template/selfHost/.github/workflows/self-host-release.yml, create-terreno-app/src/__tests__/selfHostRelease.test.ts
  - Criteria:
    - `.github/workflows/self-host-release.yml` exists only with the flag. Runs on `release: [released, prereleased]`.
    - First step fails and lists every missing value among the variable `SELF_HOST_IMAGE` and the secrets `SELF_HOST_REGISTRY_USERNAME` and `SELF_HOST_REGISTRY_PASSWORD`. The registry host is the part of the image name before the first `/`.
    - Pushes for the platforms in `SELF_HOST_PLATFORMS`, default `linux/amd64,linux/arm64`. Third-party actions are pinned. The release tag reaches shell only through an environment variable.
    - Tags: `v1.2.3` as the highest version → `latest`, `1.2.3`, `1`; a prerelease `v1.3.0-beta.1` → `prerelease`, `prerelease-1.3.0-beta.1`, never `latest`. A tag that is not semver fails. `latest` moves only when the release is the highest stable version in the repository, and the major tag only when it is the highest in that major, so a patch to an old version never sends buyers back to old code on a newer database.
  - Verification: `cd create-terreno-app && bun test src/__tests__/selfHostRelease.test.ts` (parses the YAML and runs its shell steps with `bash`)
  - Seam: the workflow's validation and tag steps, run as shell with a temp `GITHUB_OUTPUT`
  - Interface: repository settings named above; publish a GitHub release
  - Cases:
    - image `shpcr.io/acme/app`, tag `v1.2.3`, no other tags → the three tags on that image; registry `shpcr.io`
    - prerelease `v1.3.0-beta.1` → exactly the two prerelease tags
    - tag `v1.2.4` when `v2.0.0` exists → `1.2.4` and `1`, not `latest`; when `v1.3.0` also exists → `1.2.4` only
    - tag `banana` or `v1.2.3;echo x` → exit 1, no output written
    - no settings → exit 1, output names all three; one missing → names only that one
    - without `--self-host` the file is absent
  - Blast radius: none
  - Test skills: terreno-backend-tests
- [ ] **T11** — Accept --self-host in terreno bootstrap app
  - Depends on: T7
  - Files: cli/src/commands/bootstrap.ts, cli/src/commands/bootstrap.test.ts, cli/src/help.ts, docs/reference/cli.md, changelog/unreleased/cli-bootstrap-self-host.md
  - Criteria: `terreno bootstrap app --self-host` writes the same files as the generator; `bootstrap mcp --self-host` is refused like the other app-only flags.
  - Verification: `cd cli && bun test src/commands/bootstrap.test.ts`
  - Seam: `runBootstrapCommand`
  - Interface: `terreno bootstrap app --name my-app --display-name "My App" --self-host [--json]`
  - Cases:
    - with the flag → exit 0; JSON `files` includes `selfhost/docker-compose.yml`-style paths under `selfhost/`; without it → none
    - `bootstrap mcp … --self-host` → exit 1, stderr contains `--self-host` and `only apply to bootstrap app`
  - Blast radius: none
  - Test skills: terreno-backend-tests
- [ ] **T12** — Finish migrations before the port opens
  - Depends on: T1
  - Files: api/src/terrenoApp.ts, api/src/terrenoApp.migrationsBeforeListen.test.ts, api/src/migrations/runner.ts, docs/how-to/run-mongodb-migrations.md, changelog/unreleased/migrations-before-listen.md
  - Criteria:
    - `migrations.runOnStart` also accepts `"beforeListen"`. Startup migrations then finish before the server listens or accepts sockets, so new code never serves old data. `true` keeps today's order, which Cloud Run needs because it probes the port at once.
    - A failed migration means the port never opens and the process exits 1.
    - Combined with a caller-owned `httpServer`, which may already be listening, `start()` fails with a message naming both options.
  - Verification: `cd api && bun test src/terrenoApp.migrationsBeforeListen.test.ts src/migrations`
  - Seam: a `TerrenoApp` in a child process, with a temp migrations directory and test Mongo
  - Interface: `new TerrenoApp({userModel, migrations: {dir, runOnStart: "beforeListen"}}).start()`
  - Cases:
    - a migration that waits 2 s → connections refused until it is recorded as applied, then `/health` → 200
    - a migration that throws → no connection ever accepted, exit code 1, log names the file
    - no pending migrations → listens
    - `runOnStart: true` with the 2 s migration → the port accepts connections before it finishes, as today
    - `"beforeListen"` with `httpServer` → throws, message contains `beforeListen` and `httpServer`
  - Blast radius: the start order of every app → the `runOnStart: true` case and the existing migration tests
  - Test skills: terreno-backend-tests, backend-test-env
- [ ] **T13** — Write the seller guide and the purchase regression case
  - Depends on: T9, T10, T11
  - Files: docs/how-to/sell-a-self-hosted-app.md, docs/how-to/README.md, docs/how-to/create-a-terreno-app.md, docs/regression/self-host.md, docs/regression/README.md, create-terreno-app/template/selfHost/selfhost/README.md
  - Criteria:
    - The guide goes from an empty directory to a sellable product: generate, set the three repository settings, publish a release, then the Self-Host Pro form field by field (compose, `.env` with "Prompt to edit", Caddyfile, "Prompt for install domain" on, auto-start on, no init commands, minimum 2 CPUs and 2 GB, image tag rule **All tags**, default image `latest`, a linked payment product). It says why a fixed default tag would stop updates. A short section covers any other registry.
    - It states plainly: ended access stops updates, not running copies; migration files are readable in the image and must never be edited after release; server code is minified, not secret; leave error-tracking addresses out of the build so buyers' errors are not sent to the seller; the seller's own support contact is required; mobile apps are not included.
    - `SELFHOST-new-1` is written to the new suite file, which declares `Area: SELFHOST`.
  - Verification: `bun run check:regression-suites`; `bun run check:docs-code`; every command in the guide run once against a generated app, except store steps
  - Seam: none
  - Interface: none
  - Cases: none (untestable: prose; the commands it quotes are covered by T7–T11)
  - Blast radius: none
  - Test skills: update-docs
- [ ] **T14** — Add the setup screen
  - Depends on: T2, T6
  - Files: syncdb/src/auth/TerrenoSetupScreen.tsx, syncdb/src/auth/TerrenoSetupScreen.test.tsx, syncdb/src/auth/useSetupStatus.ts, syncdb/src/auth/useSetupStatus.test.ts, syncdb/src/auth/auth.ts, ui/src/signUp/SignUpScreen.tsx, ui/src/signUp/SignUpScreen.test.tsx, ui/src/signUp/signUpTypes.ts, docs/reference/syncdb.md, docs/reference/ui.md, changelog/unreleased/setup-screen.md
  - Criteria:
    - `SignUpScreen` gains optional `description` and `submitText`. Without them it is unchanged.
    - `TerrenoSetupScreen` builds the page from it: code, name, email and password, with the 8-character minimum the server enforces. An error keeps what was typed.
    - `useSetupStatus` asks the server whether setup is needed. If the request fails it reports an error and does not claim setup is needed, so sign-in stays reachable.
  - Verification: `cd syncdb && bun test src/auth/TerrenoSetupScreen.test.tsx src/auth/useSetupStatus.test.ts`; `cd ui && bun test src/signUp`
  - Seam: rendered components with a fake auth client
  - Interface: `<TerrenoSetupScreen client onSignedIn logCommand="docker compose logs app" />`; `useSetupStatus(client): {needsSetup: boolean | undefined, isLoading: boolean, error: string | undefined}`; test IDs `setup-screen`, `setup-screen-code-input`, `setup-screen-name-input`, `setup-screen-email-input`, `setup-screen-password-input`, `setup-screen-error`, `setup-screen-submit-button`
  - Design: `setup.png`, `setup-wrong-code.png`, `setup-phone.png`
  - Cases:
    - first render: title `Set up your app`, the text `To see the setup code, run this on your server, in the folder where you installed the app:`, the log command, button `Create admin account` disabled; no sign-in link
    - all four fields filled, password `12345678` → one `POST /terreno/setup` with those values, then `onSignedIn` once; password `1234567` → button stays disabled
    - server answers 403 → `That code is not right. Use the newest one in the app's log.`; the four values are still there; `onSignedIn` not called
    - 409 → `That email already has an account.`; 429 → `Too many attempts. Wait a few minutes and try again.`; no response → `Could not reach the server. Try again.`
    - `useSetupStatus`: `{needsSetup: true}` → true; `{needsSetup: false}` → false; 404 → false; network failure → `undefined` with an error
    - `SignUpScreen` without the new props → button `Sign Up`, no description
  - Blast radius: every app using `SignUpScreen` → its existing tests stay green
  - Test skills: terreno-frontend-tests, terreno-ui

## Assumptions

- The app shares one origin with its API, so no cross-origin cookies are needed and `CORS_ORIGINS` stays unset.
- `rateLimit: {trustProxy: 1}`, already in the template, is right with exactly one proxy (Caddy). A buyer who adds another in front follows the "existing proxy" section.
- `APP_DOMAIN` is the bare host of `APP_URL`. Self-Host Pro's docs imply it (they map it to an allowed-hosts list) but do not state it; the regression case checks a real install.
- Mongo has no password. It is reachable only on the compose network, and adding one to a replica set needs a key file.
- `mongo:8` matches the 8.2 server the test suites run on.
- The API runs as one instance per buyer. The setup code lives in that one process.
- Anyone who can read the server's log can already control the server, so the log is a safe place for the code.
- The generated app is the example for self-hosting. `example-backend` needs no code for `WEB_DIST_DIR`.
- The tag in the page is not a security control. It only names the origin the browser already loaded the page from.
- The plugin contract plan (2026-11-13) also edits `terrenoApp.ts`. This plan adds an option, not a plugin hook, so the two can land in either order.

## Open questions (recommendation assumed)

| ID | Question | Recommendation | Why | If answered differently | Tasks affected |
| --- | --- | --- | --- | --- | --- |
| Q3 | Should the API also serve Expo `server` exports (server-rendered pages)? | Not yet; refuse at boot with a clear message | Generated and example apps use `static`; only the admin SPA uses `server`, with its own handler | Reuse the admin SPA's Expo handler in a new task | T1 |
| Q4 | Include Caddy for HTTPS, and refuse plain HTTP? | Yes | The spike showed the browser cannot save data over HTTP | Allow HTTP and turn off local saving there, a SyncDB change | T5, T9 |
| Q5 | Build for ARM servers as well as Intel/AMD? | Yes, both | ARM servers are common; one variable turns it off if Self-Host Pro rejects it | Default to `linux/amd64` | T8, T10 |
| Q6 | How does a buyer add more people? | A command on their server that prints a password | Sign-up is closed, there is no email, and the generated app's Admin has no page for creating users | Add user management pages to the generated Admin (needs a design), or let buyers open sign-up; people who sign up get no role until an admin gives one | T6, T8, T9 |

## Expansions (follow up later)

| ID | Idea | Why it came up | Rough size | Depends on |
| --- | --- | --- | --- | --- |
| X1 | Mobile apps that ask for the buyer's server address | A store app cannot know it | L | T5 |
| X2 | One container with no database, on SQLite | Smaller servers, no CPU limit | L | SQLite driver plan approved and built |
| X3 | Signed licence keys | Running copies outlive a cancelled subscription | M | A way to issue keys |
| X4 | `terreno add self-host` for existing apps | The flag covers new apps only | M | T9, T10 |
| X5 | "Update available" notice in the admin panel | Buyers must know to pull | S | T10 |
| X6 | Email settings for buyers | Password reset needs mail | M | Email adapters plan |
| X7 | One-command backup and restore | The guide documents manual commands | S | T9 |
| X8 | `--self-host` for MCP-only apps | The flag is refused with `--mcp` | S | T9 |
| X9 | Add and manage people in the generated app's Admin | Buyers use a command today | M | T6 |

## Decisions

| ID | Question asked | Answer | What it changes |
| --- | --- | --- | --- |
| D1 (durable) | How tied to Self-Host Pro should Terreno be? | Any registry, Self-Host Pro first | Image name and credentials are settings; the seller guide targets Self-Host Pro |
| D2 | A buyer who cancels loses updates but keeps a working copy. Enough for the first version? | Yes, gate updates only | No licence code; X3 parked |
| D3 | What should a buyer's install run? | App image plus MongoDB in compose | T9; X2 parked |
| D4 (durable) | Added by the requester during planning: "we also need to make sure we can always serve the full frontend from the terreno api" | Accepted as a requirement for every Terreno app | T1 is a `TerrenoApp` option, T3 proves every example page, T4 applies it to every generated app |
| D5 | How should a buyer create the first admin and add more people? | A first-run setup page | A one-time code from the server's log, a new screen (T6, T14, T8). More people are still added by command (Q6). Replaces admin settings in `.env` |
| D6 (durable) | Should every new app build one image with the website and API, or only `--self-host` apps? | Every new app | T4 changes the default Dockerfile. Only the self-host image hides the server's source |

## Sign-off

Status: approved 2026-12-31
Cut: 2 rounds. Round 1: 10 findings (3 blocking), all fixed in the plan. Round 2: 10 findings (2 blocking), all fixed in the plan. Round 3, after the setup page was chosen: 8 findings (1 blocking), all fixed in the plan, plus the load-order problem it could not check. None rebutted or left open.
