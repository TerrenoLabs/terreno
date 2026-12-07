---
category: Added
---

Every stable demo story now has interaction steps, an axe run, and a cropped web PNG golden; the rest are `stability: "exclude"` with a specific `excludeReason`. A stable story with no steps fails `bun run demo:web-checks` and `catalogIssues`, and a stable story with no golden fails `bun run demo:snapshots:compare`. Both commands take `--shard=<i>/<n>` (sorted story ids, dealt round-robin) and `--concurrency=<n>` (pages checked at once, default 4), time out a hung story after 90 seconds, and the CircleCI `demo-web-checks` job runs the whole catalog across `parallelism: 6` containers. Steps gain an `expectVisible` action for content with no text or role.
