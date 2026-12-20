# terreno-demo

Interactive Expo app for developing, testing, and showcasing `@terreno/ui` components. Private workspace package — not published to npm.

## Install

From the monorepo root:

```bash
bun bootstrap
```

## Quick start

From the repo root:

```bash
bun run demo:start
```

Or from this directory:

```bash
bun run web
```

The demo serves on **port 8085**. Open the Expo web URL that the CLI prints (typically `http://localhost:8085`).

- **Demo mode** — polished component showcase
- **Dev mode** — raw prop playground (toggle from the header)

## What's included

- `stories/` — one `*.stories.tsx` file per component demo
- `story-config/` — `DemoConfiguration` objects consumed by `demoConfig.tsx`
- `demoConfig.tsx` — registers stories so they appear in the home grid and `[component]` routes
- `app/demo/` — user-facing showcase routes
- `app/dev/` — developer playground routes
- `assets/terreno-garden-banner.png` — two-card-wide banner at the upper-left of the demo grid
- `assets/icon.png`, `adaptive-icon.png`, `favicon.png` — demo checklist branding
- Product announcements (`AnnouncementNavigator`, `AnnouncementBanner`, `AnnouncementScreen`) and in-app notifications (`NotificationBell`, `NotificationInbox`, `NotificationPreferences`) are **not** demoed here — use `example-frontend`
- From the repo root, `bun run check:demo-coverage` fails CI when a `@terreno/ui` export has no story and no allowlist reason
- `bun run --filter terreno-demo test:ci` mounts every registered story with `renderWithTheme`

## Catalog contract

Each story config can set `usageExample` (copyable usage), `related` names that match another
component's `name`, and per-story `showInDemo`, `stability` (`stable` or `exclude` with
`excludeReason`), and `interactions`. Boolean controls without a default use `false`. Number
controls without a default use `0`. Demo mode hides stories with `showInDemo: false`. The home grid and dev index filter by
search text and category. The Form category is the input fields (text, select, checkbox,
address, signature, markdown, and the login and consent screens). There is no separate Data Entry filter. Preview query params are documented in
[preview-demo.md](../docs/how-to/preview-demo.md).

## Story health

Each component page has a Story health section: one row per story, with render, interaction,
accessibility, and visual results on web and Android, each pass, fail, or not-run (testIDs
`demo-health-<story-slug>` and `demo-health-<story-slug>-<platform>-<check>`). It reads
`demo/story-health.json`, bundled into the build. The committed file is an empty stub, so every
check shows not-run until results are written. To see real results locally, from the repo root:

```bash
(cd demo && bun run export)
bun run demo:web-checks --only=Button
bun run demo:snapshots:compare --only=Button
bun run demo:story-health          # writes demo/story-health.json
(cd demo && bun run export)        # rebuild with the results
```

With an emulator, `bun run demo:android-checks --only=Button` before `demo:story-health` fills
the Android cells too. Restore the stub (`{"stories": {}, "version": 1}`) before you commit. CI
writes the web cells in the `demo-story-health` job and the Android cells in
`demo-android-story-health`; the production demo does not include either yet. See
[Demo story health](../docs/reference/test.md#demo-story-health).

## Versions

The navigation header has a version dropdown (`demo-version-select`) on the home, demo, and dev
pages. It reads `versions.json` from the production demo and navigates to another major's
deploy: production for the current major, `v<major>` aliases for frozen majors, and
`<major> preview` for a `preview/<major>` branch. Below 768px it moves into the preview settings modal. It is hidden in `?embed=1` and when the
manifest cannot be fetched. Set `EXPO_PUBLIC_DEMO_VERSIONS_URL` at build time to test against a
local manifest. See [demo-versions.md](../docs/how-to/demo-versions.md).

## Public catalog JSON

`demo-catalog.json` is the machine-readable catalog that `@terreno/mcp` ships as
`terreno_list_demo_stories` and `terreno_get_demo_story`. It lists every registered component,
hidden ones included with `hidden: true`: name, `categories`, short description, `route`
(`/demo/<Name>`, built by `relatedDemoHref`), `usageExample`, and story ids (`<Component> / <story>`,
the same ids as `collectRegisteredStoryRenders`) with `stability`, `excludeReason`, and
`showInDemo`. The top-level `versionsUrl` is the production `versions.json`.

`DemoConfig` only loads under the Bun test preload, so the generator is a test:
`bun run demo:catalog` (from the repo root) runs `demoCatalog.test.tsx` with
`DEMO_CATALOG_WRITE=1` and rewrites the file. Without the flag the same test is the drift check:
`bun run test:ci` (CI's demo job) fails, naming the component, when a registered component is
missing from the JSON, stale, or no longer registered. Run `bun run demo:catalog` after changing a
story config and commit the result.

## Add a story

1. Create `stories/MyComponent.stories.tsx` with a `React.FC` demo using `@terreno/ui`.
2. Add a `story-config/MyComponent.config.tsx` export (`name`, `interfaceName`, category).
3. Import that config in `demoConfig.tsx` and add it to the exported list.
4. Run `bun run demo:catalog` to add it to `demo-catalog.json`.

## Home grid cards must not nest pressables

The home grid renders every story preview inside a card, and the card's press target is an
absolutely positioned sibling that covers the card rather than a wrapper around it. A wrapper
would put one pressable inside another, which on web means `<button>` inside `<button>`. The
HTML parser repairs that by closing the outer button early, so the static-rendered page loses
the rest of the grid out of `#root` and onto `<body>`. `components/DemoCard.test.tsx`
renders every configured card and fails if any pressable ends up inside another.

## Documentation

UI reference: [docs/reference/ui.md](https://github.com/TerrenoLabs/terreno/blob/master/docs/reference/ui.md)

## License and Contributing

Licensed under the [MIT License](https://github.com/TerrenoLabs/terreno/blob/master/LICENSE). See [CONTRIBUTING.md](https://github.com/TerrenoLabs/terreno/blob/master/CONTRIBUTING.md) for contribution guidelines.
