---
category: Added
---

`bun run demo:snapshots:compare [--only=<Component>] [--update]` screenshots each stable demo story in Chromium, crops it to the rendered content, and diffs it against `demo/rendered-snapshots/web/<Component>/<story-slug>.png` with the chart pixel matcher. A missing golden fails unless `--update` writes it. The CircleCI `demo-web-checks` job runs it for Button and stores actual and diff PNGs as the `demo-snapshots` artifact.
