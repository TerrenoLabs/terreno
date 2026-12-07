---
category: Changed
---

`create-terreno-app` now runs `bun install` in the app root, `backend/` and `frontend/` after writing the files (`--no-install` skips it), and the generated app has a root `package.json` with `bun run dev` (`terreno dev`), `seed`, and `sdk` scripts. The printed next steps are `cd <name>` and `bun run dev`. `terreno bootstrap app --terreno-path` links `@terreno/cli` into the root package too.
