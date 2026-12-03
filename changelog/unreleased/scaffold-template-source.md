---
category: Changed
---

`create-terreno-app` now generates the scaffold backend from typechecked, linted source files in `create-terreno-app/template/backend` instead of template literals. Generated backends no longer carry `models/index.ts` or `types/**/index.ts` barrels, the backend `dev` script no longer hardcodes `PORT=4000` (`backend/.env` sets it), and `@types/express` is the Express 5 version.

It now generates the scaffold frontend and the repository-level files (README, CLAUDE.md, Dockerfile, CI workflows, `pier.toml`, MCP config) the same way, from `create-terreno-app/template/frontend` and `create-terreno-app/template/root`. `generate.ts` holds no file body. The generated frontend's `utils/index.ts` barrel is now `utils/errorReporting.ts`, and its `better-auth` packages follow the repository catalog (`^1.7.7`).
