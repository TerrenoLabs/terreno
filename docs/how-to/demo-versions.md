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
navigates to the chosen major's URL.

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

## Dry-run a deploy

`NETLIFY_DRY_RUN=1` builds the publish directory, writes `versions.json` and `_headers` for a
production demo deploy, and prints the `netlify-cli` command instead of running it. It needs no
Netlify token and creates no GitHub deployment.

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
