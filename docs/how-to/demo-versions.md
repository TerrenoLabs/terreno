# Switch between demo versions

The UI demo at <https://terreno-demo.netlify.app> always serves the current major of
`@terreno/ui`. Older majors stay online on frozen Netlify aliases, and the next major shows up
as a preview while its `preview/<major>` branch exists. A version dropdown in the navigation
header (home, demo, and dev pages) jumps between them. In windows narrower than 768px it moves
into the preview settings modal (sliders icon) with the other preview controls. `?embed=1` hides
it with the rest of the header.

| Entry | Example label | URL |
| --- | --- | --- |
| Current major (production) | `58` | `https://terreno-demo.netlify.app` |
| Frozen major | `57`, `56` | `https://v57--terreno-demo.netlify.app` |
| Next-major preview | `59 preview` | `https://v59--terreno-demo.netlify.app` |

Feature-branch aliases (`pr-*`) never appear in the dropdown.

## How the dropdown finds the versions

Each major is a separate deploy, so the dropdown does not switch code inside one bundle. It
navigates to the chosen major's URL. On web it keeps the current path, query, and hash, so the
reader lands on the same story in the other major.

1. The production demo deploy (`scripts/ci/netlify-deploy.sh demo production`, CircleCI job
   `deploy-demo` on master) runs `scripts/demo/publishDemoVersions.ts`. It writes
   `demo/dist/versions.json` and a `_headers` file that serves it with
   `Access-Control-Allow-Origin: *`, so every alias can read it cross-origin.
2. Every bundle, including the frozen ones, fetches
   `https://terreno-demo.netlify.app/versions.json` after it loads. A frozen major learns about a
   new preview without a rebuild.
3. The selected entry is the major this bundle was built from (the `@terreno/ui` package major).
   If the manifest does not list it, as on a `pr-*` preview, the selection falls back to
   `currentMajor`.
4. If the fetch fails or the file is malformed, the dropdown stays hidden.

The manifest shape:

```typescript
interface DemoVersionManifest {
  currentMajor: number; // highest entry with released && !preview
  versions: {
    major: number;
    label: string; // "58", or "59 preview"
    url: string;
    preview: boolean;
    released: boolean;
  }[]; // newest first
}
```

## What goes into the manifest

`publishDemoVersions.ts` builds the manifest from three inputs:

- **Production major**: the major in `ui/package.json`, served at the production URL.
- **Frozen majors**: with `--probe`, the script requests each `v<major>` alias from 56 up to the
  production major minus one and lists those that answer. A frozen major that has not been
  deployed yet is left out, so the dropdown never links to a dead alias. Set
  `DEMO_VERSION_ALIASES=v57,v56` on the deploy to list aliases explicitly as well.
- **Preview branches**: with `--discover-branches`, the script runs
  `git ls-remote --heads origin 'refs/heads/preview/*'`. A `preview/<major>` above the production
  major becomes `<major> preview`. A preview at or below production is dropped, because that
  major has been released. With `--probe`, a preview whose `v<major>` alias does not answer yet
  is left out too.

The manifest is only rebuilt by a production demo deploy. A new `preview/59` branch appears in
the dropdown after the next master demo deploy, or after you rerun `deploy-demo` by hand.

Print a manifest locally without deploying:

```bash
bun scripts/demo/publishDemoVersions.ts --probe --discover-branches
bun scripts/demo/publishDemoVersions.ts --production-major 58 --aliases v57,v56 --branches preview/59
```

## Deploy a next-major preview

Push a branch named `preview/<major>`, for example `preview/59`. When demo, ui, or blocks files
changed, the CircleCI workflow `deploy-demo-major-preview` deploys it to alias `v59`. The next
production demo deploy then lists it as `59 preview`.

## Freeze the previous major

Production redeploys on every master demo deploy while the major stays the same. When master moves
to a new major, the production deploy first freezes the old one:

1. `scripts/ci/netlify-deploy.sh demo production` runs
   `bun scripts/demo/publishDemoVersions.ts freeze` before it builds anything.
2. The freeze compares the major in `ui/package.json` at `HEAD` with production's live
   `versions.json` `currentMajor` (the previous production deploy). If production's manifest
   cannot be read, it falls back to the major at `HEAD^1`.
3. If the new major is higher, it finds the last master commit of the old major, builds that
   commit's demo in a temp worktree, and deploys it to alias `v<old major>`. Majors that stay the
   same or go down freeze nothing.
4. The production deploy then adds the frozen alias to `versions.json`. If the freeze fails, the
   production deploy stops, so production never replaces a major that has no alias yet. Rerun
   `deploy-demo`, or run the backfill below by hand.

The last master commit of major N is the first parent of the first-parent commit that moved
`ui/package.json` above N. Before 57 the ui package was versioned `0.x` while releases were
tagged `56.0.0-beta.*`, so a jump from `0.x` straight to N+1 also ends major N. That is how 56
resolves. Both boundary commits already contain the next Expo SDK upgrade, because the upgrade
merged before the version bump. To deploy the tagged 56 release (`cbe77c94`) instead, pass
`--commit`: `bun scripts/demo/publishDemoVersions.ts backfill --major 56 --commit 56.0.0-beta.2`.

Preview the decision without building or deploying:

```bash
bun scripts/demo/publishDemoVersions.ts freeze --plan-only
bun scripts/demo/publishDemoVersions.ts freeze --plan-only --previous-major 57   # pretend production was 57
```

`DEMO_FREEZE_PLAN_ONLY=1` (or `NETLIFY_DRY_RUN=1`) passes `--plan-only` through
`netlify-deploy.sh`. A plan-only freeze deploys nothing, so the script prints the alias it would
freeze on stderr and leaves it out of `versions.json`.

## Backfill a frozen major

`backfill` deploys alias `v<major>` from the last master commit of that major. It resolves the
revision on `origin/master` (use `--ref` to change that), checks it out in a temp worktree, runs
`bun install --frozen-lockfile`, compiles `@terreno/ui` (and `@terreno/blocks` when it exists),
exports the demo with that commit's own toolchain, and deploys the result through
`netlify-deploy.sh demo preview v<major>` with `NETLIFY_PREBUILT_DIR`. It prints the deployed
revision on stdout. `--commit <rev>` deploys that revision instead of resolving one.

```bash
git fetch origin master
bun scripts/demo/publishDemoVersions.ts backfill --major 57 --plan-only   # print the revision only
NETLIFY_DRY_RUN=1 bun scripts/demo/publishDemoVersions.ts backfill --major 57   # build, print the deploy
```

### One-time 57 and 56 aliases

Master was already on 58 when this tooling shipped, so 57 was never frozen. Neither alias exists
yet. A person with Netlify credentials runs these once from an up-to-date checkout:

```bash
export NETLIFY_AUTH_TOKEN=... NETLIFY_DEMO_SITE_ID=...
bun scripts/demo/publishDemoVersions.ts backfill --major 57
bun scripts/demo/publishDemoVersions.ts backfill --major 56
```

The plan-only runs on 2026-11-30 resolved these revisions on `origin/master`:

| Alias | Revision | Commit |
| --- | --- | --- |
| `v57` | `32404d62cdec3f457b48f10d2726c05e6d8eeb94` | 2026-11-06 "Assemble Terreno 58.0.0 release notes (#1684)", `ui` 57.22.0 |
| `v56` | `3811a7e57afa95c1c35a23faa1fb950ba1f7ce4b` | 2026-08-19 "feat: upgrade Expo SDK to 57 (React Native 0.86.2) (#1065)", `ui` 0.31.0 |

After the deploys, the next production demo deploy probes and lists both aliases. To list them
right away, rerun `deploy-demo` on master.

Bundles built from commits before the version dropdown existed, including both backfills, do not
show the dropdown. They are still listed in production's `versions.json`, so the dropdown on
production and on newer majors links to them.

## Docs embeds follow the demo major

Each docs version's live component previews (`<ComponentDemo>` iframes, `?embed=1`) and their
"Open in playground" links use the demo of the major those docs document:

| Docs build | Docs major | Embeds |
| --- | --- | --- |
| Archived docs of the current major, such as a future `/58.4.0/` | 58 | Production until master moves to 59, then `https://v58--terreno-demo.netlify.app` once `versions.json` lists `58` |
| `/` from master (`ui/package.json` 58) | 58 | Production |
| A docs preview built from `preview/59` (`ui/package.json` 59) | 59 | `https://v59--terreno-demo.netlify.app` while `versions.json` lists `59 preview`, otherwise production |

The rule is one lookup: embed the `versions.json` entry whose `major` is the docs major, and fall
back to production when there is none or the manifest cannot be read. The docs major is the
major of `DOCS_ARCHIVE_VERSION` for an archived build, and the `ui/package.json` major for the
root build. The code is `website/src/demoEmbedUrl.ts`.

The choice runs twice:

1. **Build time.** The `demo-embed` plugin in `website/docusaurus.config.ts` fetches
   `versions.json` (5 second timeout), resolves the URL, and hands it to pages as plugin global
   data (`usePluginData("demo-embed")`). The static HTML embeds
   that URL, so the page works without any request to the demo origin.
2. **View time.** `ComponentDemo` fetches `versions.json` again after it mounts and switches the
   iframe if the answer changed. Archived docs are built once at release and never rebuilt, so
   without this check a 58 archive would embed production, and with it the 59 demo, after master
   moves to 59. The live check moves it to `v58` once that alias is frozen. If the fetch fails,
   the build-time URL stays. `versions.json` is served with `Access-Control-Allow-Origin: *`.

Only archives built from this code onward have the live check. The 58.0.0 through 58.3.0
archives are prebuilt tarballs on immutable GitHub releases from the older `ComponentDemo`,
which always embedded production. They keep doing that, so they show the 59 demo after 59 ships.

`DEMO_URL` still sets the production origin (and the navbar "Component Demo" link).
`DEMO_VERSIONS_URL` points both checks at another manifest. To check the choice locally, serve a
fake manifest and build:

```bash
DEMO_VERSIONS_URL=http://localhost:8099/versions.json DOCS_PREVIEW=true bun run website:build
grep -o 'https://[a-z0-9-]*terreno-demo[^"]*embed=1' website/build/reference/components/button/index.html
```

The demo site (production and every alias) serves `/demo/*` with
`Content-Security-Policy: frame-ancestors 'self' https://terreno-docs.netlify.app https://*.netlify.app`
from the root `netlify.toml`, so the docs site and its previews can frame any alias.

## Dry-run a deploy

`NETLIFY_DRY_RUN=1` builds the publish directory, writes `versions.json` and `_headers` for a
production demo deploy, and prints the `netlify-cli` command instead of running it. It needs no
Netlify token and creates no GitHub deployment. A production dry run runs the freeze with
`--plan-only`, so a major bump prints the frozen revision instead of building it.

```bash
NETLIFY_DRY_RUN=1 scripts/ci/netlify-deploy.sh demo production
cat demo/dist/versions.json demo/dist/_headers
```

## Try the dropdown against a local manifest

Point the bundle at a local file with `EXPO_PUBLIC_DEMO_VERSIONS_URL` (read at build time):

```bash
EXPO_PUBLIC_DEMO_VERSIONS_URL=http://localhost:8085/versions-fake.json bun run --cwd demo export
cp my-fake-versions.json demo/dist/versions-fake.json
bunx serve -s demo/dist -l 8085
```

Open <http://localhost:8085/demo> and check the `demo-version-select` dropdown in the header.

## Related

- [Preview a component demo](preview-demo.md): the theme, viewport, and locale controls that share the header
