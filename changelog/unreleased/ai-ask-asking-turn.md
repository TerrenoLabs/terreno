---
category: Fixed
---

`@terreno/ai`: on the durable engine an ask a failed answer puts back names the turn that asked it (`turnTaskId`) on its `{ask}` frame, on `{done}`'s `pendingAsk` and on the headless turn's `pendingAsk`, instead of the failed answering turn, so answering the restored card works. A host-tool approval ask is built for the surface of the turn that asked, as on the legacy engine (`pendingToolCall.surface`).
