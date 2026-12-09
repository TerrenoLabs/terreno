---
category: Changed
---

`terreno generate model`, `route` and `screen` (and the `terreno_generate_*` MCP tools) now emit the same templates as `terreno generate resource`. Output text changes for anyone scripting them:

- Models import `addDefaultPlugins` from `./modelPlugins`, give every field a `description`, and append the types file under a `// --- src/types/models/<name>Types.ts ---` divider.
- Routes use the three-argument `modelRouter("/path", Model, {...})` form instead of `router.use(...)`.
- List, detail and form screens use the generated `@/store/syncDbSdk` hooks and start with a comment that they need a synced collection.
- `softDelete` is accepted and ignored; accepted inputs do not change.
