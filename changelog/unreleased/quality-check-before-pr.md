---
category: Changed
---

Agent hooks no longer run lint, compile and static analysis every time an agent stops. `bun run prepush` now runs once, before a PR is opened (`gh pr create` or `brewery forge pr create`), and blocks the command if it fails.
