---
category: Changed
---

`@terreno/ai`: every failure the package logs (the harness runner, recovery, phase retries and commits, abort handlers, delta writes, event streams, chat turn saves, trace and score sink exports, model listing) is logged with fixed text, the error's name and an opaque `errorRef`, never the error's text, which can quote a prompt or a stored document. A sensitive call's `AIRequest.metadata` now keeps only content-free keys (`finishReason`, `rawModelTextCaptured`, token counts), so a failed sensitive structured call no longer stores its system prompt.
