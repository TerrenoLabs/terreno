---
category: Added
---

`@terreno/blocks` and `@terreno/ai`: `turnTaskId` is an optional field on `askResponse`, on the headless turn body next to `buttonId`, on `pendingAsks` items, on `GptHistory.pendingAsk` and on the `{view}` pending ask. It names the turn that asked, and an answer or button press that names another turn's ask answers 409 instead of resolving the wrong ask.
