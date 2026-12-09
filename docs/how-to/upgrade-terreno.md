# Upgrade Terreno

Bump every `@terreno/*` package together. Mixing versions is unsupported ([versioning policy](../explanation/versioning-policy.md)).

`@terreno/cli` and `@terreno/mcp` require Bun `>=1.4.4`. Install that before upgrading those packages. Bun 1.4.0–1.4.3 is affected by CVE-2026-111497 (Brotli decoder out-of-bounds write); 1.4.4 patches the decoder. Apps scaffolded earlier should set `FROM oven/bun:1.4.4-slim` and rebuild. A `bun build --compile` binary embeds the builder's Bun and stays on the old decoder until that rebuild.

EAS build profiles in this repository stay on Bun 1.3.10. That pin is part of the Expo fingerprint, so changing it forces a native rebuild. Those profiles remain on an affected Bun release until that rebuild is scheduled.

## 1. Check current versions

From the app root:

```bash
bun pm ls --all | rg '@terreno/'
```

Or call MCP `application_info` (`terreno-mcp-local`) and read each `package.json`. Record the lowest `@terreno/*` version as `fromVersion` and the target as `toVersion` (usually the latest tag on [GitHub Releases](https://github.com/TerrenoLabs/terreno/releases)).

## 2. Fetch notes for the range

```text
terreno_get_upgrade_guide({ fromVersion, toVersion })
```

Or browse [`mcp-server/src/docs/upgrades/`](../../mcp-server/src/docs/upgrades/). The tool lists recorded notes and names same-major minors with no file — a gap is not “nothing changed.”

## 3. Order (do not skip)

| Step | Why |
| --- | --- |
| Clean git tree, work on a branch | Rollback is `git checkout -- .` / `git reset --hard` on that branch. |
| Backend `@terreno/*` first | `/openapi.json` is the contract the frontend typed client is generated from. Regenerating against an old backend omits new routes; screens fail at compile. |
| Backend compile + tests | Catch API breaks before touching Expo or UI. |
| Expo SDK (if the Terreno major tracks a new Expo) | `@terreno/ui` pins `react-native` (for example `0.88.0-rc.1` on the 58 line in `ui/package.json` `peerDependencies`). Installing Terreno frontend packages before Expo leaves unmet peers. |
| Frontend `@terreno/*` | UI, syncdb, admin-frontend, admin-spa. |
| Regenerate typed client | Only after the **upgraded** backend is running. |
| Compile, lint, tests | Whole app. |
| Run the app | UI verification. |

Use the `upgrading-expo` skill at the Expo step. Do not copy Expo’s checklist into a Terreno-only bump.
Maintainers watching the next SDK beta use `track-upstream-expo` / [`track-upstream-expo.md`](track-upstream-expo.md) instead of mixing native bumps onto master.

### Backend vs frontend packages

From `publish-on-tag.yml`: **backend** `api`, `test`, `admin-backend`, `blocks`, `ai`, `api-health`, `comms`, `feature-flags`, `mcp`. **frontend** `ui`, `syncdb`, `admin-frontend`, `admin-spa`. `blocks` holds contracts that both `ai` and `ui` depend on, so it moves with the backend step.

## 4. Crossing 58 removes `@terreno/rtk`

If the range crosses `58.0.0`, the app must drop `@terreno/rtk` and Redux: there is no 58 release of `@terreno/rtk`. Follow [How to upgrade from @terreno/rtk to @terreno/syncdb (Terreno 58)](migrate-rtk-to-syncdb.md) as part of the upgrade. Run the 58 data migrations before deploying 58 frontends.

## 5. Langfuse is removed from `@terreno/ai`

If the range includes the release that removes Langfuse, move off it before or with the bump:

1. Register `ObservabilityApp` with `createLocalObservabilityPlugin()` for prompts, traces, and review. See [observe-llm-calls.md](observe-llm-calls.md).
2. Recreate the prompts you kept in Langfuse in the built-in prompt registry.
3. Replace `addGptRoutes({langfuseSystemPromptName})` with `systemPromptName` (and optionally `systemPromptLabel`).
4. Remove imports of the deleted exports (`LangfuseApp`, `getPrompt`, `compilePrompt`, `initTracing`, and the rest listed in the release notes) and of the `@terreno/ai/langfuseApp` and `@terreno/ai/langfuseClient` subpaths. `ControlPrimary` is now only `"local"`.
5. Drop the `LANGFUSE_*` environment variables. Deploy a backend revision that no longer mounts the Langfuse secrets **before** deleting those secrets (for example with `terraform apply`), or the running revision fails to start.

## 6. Set `legacyAuth` before Terreno 60

`TerrenoApp` keeps Passport and JWT auth on when `legacyAuth` is omitted, and logs one warning at boot. The default becomes `false` in Terreno 60. Before crossing 60:

1. Decide per app: does any client still use `POST /auth/login`, `POST /auth/refresh_token`, or a `TOKEN_SECRET` JWT on sockets or `/mcp`?
2. If yes, set `legacyAuth: true` in `new TerrenoApp({...})`. Nothing changes at 60.
3. If no, set `legacyAuth: false` and register `BetterAuthApp`. Confirm `POST /auth/login` returns 404 and a protected route without a session returns 401.
4. Drop `TOKEN_SECRET` and `REFRESH_TOKEN_SECRET` from `legacyAuth: false` environments.

See [authentication](../explanation/authentication.md#turning-legacy-auth-off-legacyauth-false).

## 6. Release packs gate notes on `release.version`

Imported release packs now set each note's `minAppVersion` from `release.version` when it is semver. Pending, feed, and the event routes hide a gated note from clients that send no `appVersion`, an invalid one, or a lower one. This happens on the next import, including a re-import of a pack that is already published.

1. Upgrade the app's `@terreno/ui` first, so clients send `appVersion` (`expo.version`).
2. If `expo.version` does not follow the same scheme as `release.version`, set `defaults.minAppVersion` in `pack.yaml` (for example `"1.0.0"`) before re-importing.
3. After the import, open the feed on the current app build and confirm the notes still show.

See [Release packs](../reference/announcement-release-packs.md) and [Query `appVersion`](../reference/announcements.md#query-appversion).

## 6. `ImageGenerationOptions` callbacks take an optional `req` (`@terreno/ai`)

If the range includes the durable chat engine, `ImageGenerationOptions.model` now receives `{modelId, userId?, req?, apiKey?}` and a `stylePrompt` function receives `{req?, userId?}`. A turn on the durable engine (`addGptRoutes({harness})`) runs with no HTTP request, so it passes no `req`. A host function typed with a required `req` no longer type-checks.

1. Find the callbacks: `grep -rn "imageGeneration" src/` and look at `model` and `stylePrompt`.
2. Make `req` optional in each signature.
3. Read the user from `userId` instead of `req.user`.
4. Read the per-request key from `apiKey` instead of `req.headers["x-ai-api-key"]`.
5. Keep a `req` branch only for what has no replacement; the legacy engine still passes `req`.

Verify: `bun run typecheck` passes, and an image request on a chat with `harness` set uses the model and style your callbacks return.

## 6. `POST /gpt/prompt` creates a chat for an unknown `historyId` (`@terreno/ai`)

If the range includes the durable chat engine, `POST /gpt/prompt` on both engines answers a well-formed 24-hex `historyId` that names no history by starting a new chat under that id, owned by the caller. It used to answer 404. An id another user owns is still 403, a soft-deleted id 404 and a malformed id 400.

1. Find clients that send `historyId`: `grep -rn "historyId" <frontend>/ --include=*.ts --include=*.tsx`.
2. For each one that treated a 404 as "this chat is gone", check the id first (`GET /gpt/histories/:id`) and only send when it exists, or accept that the send now starts a chat under that id.
3. Server code that called `/gpt/prompt` to probe whether a history exists must read `GptHistory` instead.

Verify: a send with a made-up 24-hex id answers 200 and creates a history with that `_id`; a send with an id you deleted still answers 404.

## 6. Manual steps

1. Branch from a clean tree. Confirm tests pass on HEAD so later failures are from the upgrade.
2. Print `fromVersion`, `toVersion`, notes, affected packages, and this order. **Stop until the human confirms.**
3. Bump backend packages to `toVersion`. `bun install`. `bun run compile` and backend tests.
4. If Expo must move, run `upgrading-expo`, then rebuild native binaries.
5. Bump frontend packages. `bun install`.
6. Start the upgraded backend. `cd <frontend> && bun run sdk`.
7. `bun run compile`, `bun run lint`, and the app test suite.
8. Log in and exercise the screens that use changed APIs.

Stop at the first failed compile or test. Do not continue. Compile is a typecheck (`tsc --noEmit`); a bundler that ignores types is not enough.

## 7. Verification

- Every `@terreno/*` version in the lockfile is `toVersion`.
- `terreno_get_upgrade_guide` verification sections for notes in the range all pass.
- App boots; auth and one write path work.

## 8. Rollback

On the upgrade branch, with no extra uncommitted work you need:

```bash
git status --short   # only upgrade edits
git reset --hard HEAD
# or restore the previous lockfile commit:
git checkout <pre-upgrade-sha> -- package.json bun.lock
bun install
```

If you already committed, `git revert` the upgrade commit or reset the branch to the pre-upgrade SHA before it was pushed. Do not leave a half-upgraded lockfile on `master`.

## 8. Automate it

To have an agent open the upgrade pull request on a schedule, see [Automate Terreno upgrades](automate-terreno-upgrades.md).

## 9. GPTChat selectors and labels (`@terreno/ui`)

`GPTChat` changed its transcript and Tools controls. Update app code and e2e suites that select them:

| Before | After |
| --- | --- |
| `gpt-copy-image` (image copy control) | `gpt-copy-msg-<index>`. It copies the image for an image-only reply and the text when a reply has both. |
| Tool row labeled `Result: <name>` | `Tool: <name>` |
| **Tools** button always shown | Shown only when `mcpTools` has entries |

A message with no text, content parts, or blocks renders nothing, including its action row. Arguments in the **Tools** modal stay hidden until **Show arguments** is checked, and reset when the modal closes.

Migration: replace the selectors and label strings in your tests and any accessibility tooling. Pass `mcpTools` only when the app has tools to show.
