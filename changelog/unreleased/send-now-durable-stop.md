---
category: Fixed
---

`@terreno/ai`: a Send now (`interrupt: true`) on the durable engine records the turn it stops with the queued prompt, in the same write. When the request dies before it stops that turn, a retry with the same `x-request-id` stops it, and otherwise the harness's recovery sweep does after 30 seconds, instead of the prompt waiting for the turn to finish as if it were queued. `HarnessConversationHandle.send` takes `stopRunning: true` (with `whenBusy: "queue"`) for the same behavior.
