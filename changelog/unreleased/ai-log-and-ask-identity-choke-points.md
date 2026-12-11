---
category: Changed
---

`@terreno/ai`: every log line goes through `aiLog` or `logFailureRef`, whose types refuse an error object and content keys, and lint bans importing `logger` elsewhere in the package. A failed `/gpt/prompt` no longer logs an `APIError`'s title or stack. The server names every ask it streams by the exported `AskIdentity` (`AskIdentityFrame` on the wire): `{askResolved}` now carries the asking `turnTaskId`, and a resumed stream's `{done}` keeps the `pendingAsk.turnTaskId` the original stream sent.
