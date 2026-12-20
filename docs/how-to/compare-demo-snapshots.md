# Compare demo story snapshots

Each stable demo story has a cropped web PNG golden. `demo:snapshots:compare` renders every
story again and diffs it against that golden with the same pixel matcher the chart harness
uses ([Compare rendered chart snapshots](compare-chart-rendered-snapshots.md)).

1. Build the static demo once (about 1 minute):

   ```bash
   (cd demo && bun run export)
   ```

2. Compare, from the repo root:

   ```bash
   bun run demo:snapshots:compare                 # every stable story, 4 pages at a time
   bun run demo:snapshots:compare --only=Button   # one component
   bun run demo:snapshots:compare --shard=1/4     # one CI slice (sorted story ids, round-robin)
   ```

   The command reuses a demo already serving on `http://127.0.0.1:8085`. If none is running,
   it serves `demo/dist` itself. Point it elsewhere with `--base-url=<url>` or
   `DEMO_WEB_CHECKS_BASE_URL`.

3. On a failure, inspect:

   - `demo/rendered-snapshots/web/<Component>/<story-slug>.png`: the accepted render
   - `demo/demo-snapshots-output/actual/web/<Component>/<story-slug>.png`: this checkout
   - `demo/demo-snapshots-output/diff/web/<Component>/<story-slug>.png`: pixel highlight
     (only for a same-size mismatch)
   - `demo/demo-snapshots-output/report.json` (`report-<i>-of-<n>.json` with `--shard`): every
     story's status and failed ids

4. If the new render is the intended design, rewrite the goldens and commit them:

   ```bash
   bun run demo:snapshots:compare --only=Button --update
   ```

   `--update` rewrites only goldens whose pixels changed, so an unchanged story keeps its
   PNG bytes and does not show up in `git status`.

## What fails

- A story whose pixels differ by more than the chart tolerance (0.4% of the crop).
- A crop whose size changed (`PNG size mismatch`). The crop follows the rendered content,
  so a wider label or an added row changes it.
- A missing golden, unless you pass `--update`.
- A story that does not render, or no stable story at all.

Every stable story needs a golden: a stable story without one fails the command, so a new
story ships with its PNG (run `--update --only=<Component>`). Stories with
`stability: "exclude"` print as `SKIP` with their `excludeReason` and need no golden. A story
whose pixels cannot be made stable (live network images, random data, a running animation
that reduced motion does not stop) must freeze that input or be excluded with that reason. The story slug is the story name in kebab case: `IconPosition` is `icon-position.png`.

## How screenshots stay deterministic

Each story opens alone at `/dev/<Component>?story=<name>&theme=light&reducedMotion=1` on a
fresh page in a 1280x900 context (one context per concurrent lane, reused so the bundle stays
cached) with `deviceScaleFactor: 1`, `reducedMotion: "reduce"`, the light
color scheme, `en-US`, and UTC. The clock is fixed at `2026-01-15T12:00:00Z` (timers still
run). The harness turns off CSS animations, transitions, and the caret, waits for
`document.fonts.ready`, and screenshots before any interaction runs.

Chromium launches with `--font-render-hinting=none`, `--disable-font-subpixel-positioning`,
`--disable-lcd-text`, and `--force-color-profile=srgb`, so text ignores the host's
fontconfig settings. Text that sets no font (react-native `Text`, such as the Button label)
falls back to react-native-web's system stack. The harness pins every family in that stack
to the local Liberation Sans faces that `playwright install --with-deps chromium` installs,
and fails with `install fonts-liberation` when they are missing.

The crop is the padded union of the story's text glyphs and of every element inside the story
root that paints a background, border, SVG, or image. Each of those is first cut to the
ancestors that clip it (any `overflow` other than visible), so content scrolled out of view
inside a fixed-height frame never grows the crop, and the capture waits until those elements
stop moving. The tolerance is 0.4% of the crop area,
so a small story catches a one-word relabel while a large one (for example Button's
`press-animations`, 1280x538, about 2,700 pixels) can miss a relabel that keeps the label
width. A label that changes width changes the crop size and always fails.

## CI and regenerating goldens

The CircleCI `demo-web-checks` job runs `bun run demo:snapshots:compare` after the web
checks, on the container's `--shard=<i>/<n>` slice of the catalog, in the same `cimg/node:22.11-browsers` image with the repo's locked Playwright
Chromium. CI is the reference render. The job stores `demo/demo-snapshots-output/` as the
`demo-snapshots` artifact.

Goldens rendered on another host can differ from CI in text anti-aliasing. When CI fails
on text edges only and the change is not yours:

1. Open the failed `demo-web-checks` job, then **Artifacts**.
2. Download each `demo-snapshots/actual/web/<Component>/<story-slug>.png`.
3. Copy them over `demo/rendered-snapshots/web/<Component>/`, look at them, and commit.

With the CircleCI CLI token (`CIRCLE_TOKEN`) you can list the artifact URLs instead:

```bash
curl -s -H "Circle-Token: $CIRCLE_TOKEN" \
  "https://circleci.com/api/v2/project/<project-slug>/<job-number>/artifacts" \
  | jq -r '.items[] | select(.path | startswith("demo-snapshots/actual/")) | .url'
```

The project slug is in [CircleCI](circleci.md).

Agents reviewing a failure should look at the PNGs, as the `review-chart-visuals` skill
describes for charts, not only at the code diff.

## Android goldens

The Android checks compare a cropped PNG of each stable story with
`demo/rendered-snapshots/android/<Component>/<story-slug>.png`. They use the same matcher and
tolerance as web. Stories with an `androidExcludeReason` have no Android golden. The reference
device is the CircleCI emulator (Pixel 6, API 34, 1080x2400 at 420 dpi). Another device crops
the story root to a different size and fails on the size. No Android goldens are committed
yet. The first `demo-android-checks` run of the full catalog fails every story on
`golden ... is missing` and uploads every PNG for seeding.

1. Open the `demo-android-checks` job and download the **Artifacts** of every parallel
   container into one folder, such as `~/Downloads/demo-android-checks`.
2. Seed the goldens, which needs no device:

   ```bash
   bun run demo:android-checks --seed-from="$HOME/Downloads/demo-android-checks"
   ```

   It copies each `actual/<Component>/<story-slug>.png` whose story has a generated flow, and
   warns about PNGs that match no story.
3. Look at the PNGs (the `review-chart-visuals` skill describes how), then commit them.

To refresh one changed story, copy only that story's PNG. `--seed-from` on a container's
artifact would overwrite every golden in that shard. Download the one file
`actual/<Component>/<story-slug>.png` from the container that ran the story (the job's log
prints `FAIL <id>` in that container), then copy it over its golden:

```bash
cp "$HOME/Downloads/sizes.png" demo/rendered-snapshots/android/Button/sizes.png
```

Look at the new PNG, then commit only that file. Running and debugging the Android checks: [Run Terreno tests locally](run-tests-locally.md#demo-android-checks-demo-android-checks).
Report format: [Android report](../reference/test.md#android-report).
