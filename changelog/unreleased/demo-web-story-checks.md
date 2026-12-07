---
category: Added
---

`bun run demo:web-checks [--only=<Component>]` opens registered demo stories alone in Chromium, runs each story's `interactions` steps, and runs axe on the story. Serious and critical axe violations fail; moderate ones warn; excluded stories are skipped with their reason. The CircleCI `demo-web-checks` job runs it for Button on `ui/**` and `demo/**` pull requests.
