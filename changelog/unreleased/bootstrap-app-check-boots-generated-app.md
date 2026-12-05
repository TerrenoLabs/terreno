---
category: Changed
---

The bootstrap check now boots a generated app with `bun run dev` and no MongoDB. It checks health, the web app, sign-in, a todo round trip, the backend tests, the todos Playwright spec and a clean shutdown, then repeats the typecheck and tests for `--minimal`. It also runs against the published packages on tags and on macOS weekly.
