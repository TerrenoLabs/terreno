# @terreno/website

Docusaurus site for Terreno documentation. Private workspace package — not published to npm. Docs content lives in `../docs` (the monorepo `docs/` tree), not inside this package.

## Install

From the monorepo root:

```bash
bun bootstrap
```

## Quick start

From the repo root:

```bash
bun run --filter '@terreno/website' start
```

Or from this directory:

```bash
bun run start
```

The site runs on **port 3001**. Generated API and component pages are produced by `bun run generate` before start/build.

## What's included

- `docusaurus.config.ts` — site config; `docs.path` is `../docs`
- `sidebars.ts` — navigation
- `scripts/generate-component-docs.ts` / `generate-api-reference.ts` — generated reference
- `scripts/generate-llms-txt.ts` — writes `static/llms.txt` (an [llmstxt.org](https://llmstxt.org) index of the tutorials, how-to, reference, and explanation pages) and `static/llms-full.txt` (every one of those pages in full). `bun run generate` runs it (alone: `bun run generate:llms`); both files are git-ignored, served at `/llms.txt` and `/llms-full.txt`, and skipped for archive builds (`DOCS_ARCHIVE_VERSION` set). Internal folders (`implementationPlans/`, `tasks/`, `plans/`, `superpowers/`, `audits/`, `scans/`, `regression/`, `reference/legacy/`, `user-guide/`) are left out
- `scripts/docs-audit.ts` — drift checks for READMEs, reference pages, and leakage
- `static/img/terreno-docs-icon.png` and `favicon.png` — docs sprout branding
- `versioned_docs/` — frozen markdown for published versions. The MCP server's versioned doc search reads it, and each version's archived site is built from it

`docs/implementationPlans/` and `docs/tasks/` are excluded from the site (`exclude` in `docusaurus.config.ts`).

## Versioning and deploys

Every build holds one docs tree. Building all versions together put ~4,300 pages in
one bundle and needed more than 8 GB.

- `/` is the current docs from `master`. Old `/next/*` URLs redirect there.
- `/<version>/` is a prebuilt site for each release in `versions.json`. The navbar
  "Versions" dropdown lists them.
- On each `X.Y.0` tag, the CircleCI `archive-docs-version` job snapshots the docs,
  builds that version once with `baseUrl: /<version>/`, uploads it as
  `docs-site.tar.gz` on the **draft** GitHub release, publishes the release, and
  then commits the snapshot to `master`. The commit runs even when the upload
  fails, and comes last so the docs deploy it starts can download the archive.
  The repo has immutable releases on, so assets can only be added while the
  release is a draft. The release keeps the newest four versions
  (`bun run prune-versions`).
- The production deploy builds `/`, then `scripts/ci/docs-archive.sh fetch` unpacks
  every listed version's archive. A missing archive logs a warning, and that
  version's URL 404s.
- Rebuild one version's archive while its release is still a draft (needs
  `GITHUB_TOKEN` with release write). `upload` refuses a published release,
  because immutable releases cannot take new assets. Publish afterwards with
  `scripts/ci/github-release.sh publish <version>`:

  ```bash
  scripts/ci/docs-archive.sh build 57.2.0 /tmp/docs-site.tar.gz
  scripts/ci/docs-archive.sh upload 57.2.0 /tmp/docs-site.tar.gz
  ```

- Preview one archived version locally: `DOCS_ARCHIVE_VERSION=57.2.0 bunx docusaurus build`
- Production build: `bun run build` or root `bun run website:build`
- Hosting is Netlify (see the site's Netlify config in the repo). Set `DOCS_PREVIEW=true` for PR preview builds that skip the search index.

## Component demo embeds

Generated component pages render `<ComponentDemo name="Button" />`
(`src/components/ComponentDemo/index.tsx`). It frames `<demo>/demo/<name>?embed=1` and links to
`<demo>/demo/<name>` as the playground. `<demo>` is the demo deploy for the major these docs
document: production, a frozen `v<major>` alias, or a `preview/<major>` alias, read from the
demo's `versions.json` at build time and again when the page loads. See
[Switch between demo versions](https://github.com/TerrenoLabs/terreno/blob/master/docs/how-to/demo-versions.md#docs-embeds-follow-the-demo-major).

| Variable | Default | Effect |
| --- | --- | --- |
| `DEMO_URL` | `https://terreno-demo.netlify.app` | Production demo origin: the fallback embed and the navbar link |
| `DEMO_VERSIONS_URL` | `https://terreno-demo.netlify.app/versions.json` | Manifest used to pick the embed |

Unit tests: `bun run test:ci` (runs `scripts/` and `src/`). CircleCI runs them in `repo-policies`.

## Documentation

Docs index: [docs/README.md](https://github.com/TerrenoLabs/terreno/blob/master/docs/README.md)

## License and Contributing

Licensed under the [MIT License](https://github.com/TerrenoLabs/terreno/blob/master/LICENSE). See [CONTRIBUTING.md](https://github.com/TerrenoLabs/terreno/blob/master/CONTRIBUTING.md) for contribution guidelines.
