---
category: Changed
---

`@terreno/ai` serves its chat, history, file, skill, MCP, project, dataset, host-action, AI request explorer, and harness routes from the fetch core, so they run under `toFetch` as well as Express. Registrar signatures and SSE frames are unchanged. `runBufferedChatTurn` takes `ctx` in place of `req`, and per-request callbacks receive a `HookContext`. `@terreno/api` adds `stream(..., {format: "sse-raw"})`, accepts `*name` wildcard route segments under `toFetch`, treats an empty upload body as "no file", and exports `zodToJsonSchema`, `flattenZodFieldErrors`, and `RawExpress`.
