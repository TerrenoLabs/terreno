# Versioning policy

All published `@terreno/*` packages share one version. Upgrade them together. Mixing versions is unsupported.

## Lockstep

A git tag `X.Y.Z` (no `v` prefix) is the version for every package that `.github/workflows/publish-on-tag.yml` publishes. Publish jobs read that tag; they do not pick per-package versions. The published packages are:

<!-- terreno:lockstep-names:start -->
`@terreno/admin-backend`, `@terreno/admin-frontend`, `@terreno/admin-spa`, `@terreno/ai`, `@terreno/announcements`, `@terreno/api`, `@terreno/api-health`, `@terreno/blocks`, `@terreno/cli`, `@terreno/comms`, `@terreno/feature-flags`, `@terreno/jobs`, `@terreno/mcp`, `@terreno/mcp-gateway`, `@terreno/syncdb`, `@terreno/test`, `@terreno/ui`, `create-terreno-app`
<!-- terreno:lockstep-names:end -->

Inside the monorepo, packages depend on each other with `workspace:*` (for example `@terreno/admin-frontend` → `@terreno/ui`). On npm they are released at the same number. `@terreno/ui` also pins Expo-line peers (`react-native` `0.88.0` on the 58 line). Installing `@terreno/ui@58` next to Expo 57 is outside support, same as mixing `@terreno/api@58` with `@terreno/ui@57`.

## Majors and minors

While the public API is still moving, a **minor** may include breaking changes. Those land only with an upgrade note in `mcp-server/src/docs/upgrades/<version>.md`. The changelog `### Breaking` / `### Changed` / `### Deprecated` / `### Removed` headings require that file (`bun run check:upgrade-docs`).

From 56 onward the **major** tracks the Expo SDK major (`56.x`, `57.x`). That is not a 1.0 stability promise. It is a peer-stack label.

## Deprecation window

A public API marked deprecated stays available for **at least three minor releases** on the current major (example: deprecated in `57.1.0` → still present in `57.2.0` and `57.3.0`). Removal happens in a later minor or the next major, always with an upgrade note.

Worked example: `@terreno/rtk` collection CRUD was deprecated in `56.0.0` (restated in `57.1.0`). The package published through 57.x and was removed in `58.0.0`, with `@terreno/syncdb` taking over its request client, session, flags, and app utilities. Upgrading across 58 follows [migrate-rtk-to-syncdb.md](../how-to/migrate-rtk-to-syncdb.md).

## Where to read changes

| Source | Use |
| --- | --- |
| [`CHANGELOG.md`](../../CHANGELOG.md) | What shipped |
| [`mcp-server/src/docs/upgrades/`](../../mcp-server/src/docs/upgrades/) | What you must do |
| MCP `terreno_get_upgrade_guide` | Concatenated notes for `fromVersion` → `toVersion` |

Note format: [`mcp-server/src/docs/upgrades/README.md`](../../mcp-server/src/docs/upgrades/README.md).

## What 1.0 will mean

OSS launch question P9 ([oss-launch-program.md](../implementationPlans/oss-launch-program.md)): 1.0 is an API-stability audit after syncdb has settled — not the Expo-aligned 57 line. Until that audit, treat minors as able to break with a note.
