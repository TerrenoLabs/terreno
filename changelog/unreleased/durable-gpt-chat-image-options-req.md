---
category: Breaking
---

`@terreno/ai`: `ImageGenerationOptions.model` and a `stylePrompt` function now receive `{modelId, userId?, req?, apiKey?}` / `{req?, userId?}`, with `req` optional. A turn on the durable engine passes no request, and passes the chat's held `x-ai-api-key` as `apiKey`. **Upgrade note:** a host function typed with a required `req` no longer type-checks. Make `req` optional and handle its absence: read the user from `userId` and the per-request key from `apiKey` instead of `req.user` and `req.headers["x-ai-api-key"]`. The legacy engine still passes `req`. Steps: [Upgrade Terreno: `ImageGenerationOptions` callbacks take an optional `req`](docs/how-to/upgrade-terreno.md#6-imagegenerationoptions-callbacks-take-an-optional-req-terrenoai).
