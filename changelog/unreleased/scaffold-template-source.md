---
category: Changed
---

`create-terreno-app` now generates the scaffold backend from typechecked, linted source files in `create-terreno-app/template/backend` instead of template literals. Generated backends no longer carry `models/index.ts` or `types/**/index.ts` barrels, the backend `dev` script no longer hardcodes `PORT=4000` (`backend/.env` sets it), and `@types/express` is the Express 5 version.
