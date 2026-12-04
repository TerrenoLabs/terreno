---
category: Added
---

`@terreno/ai` takes a `canUseServerModel` option on the GPT route options. When it returns false and the request has no `x-ai-api-key`, `/gpt/prompt` and `/gpt/remix` answer `403` instead of using the server's own models. `resolveAiService(req, options)` is now exported so app-added routes apply the same key-first order and gate; it is async.
