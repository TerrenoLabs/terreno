---
category: Changed
---

`@terreno/ui`: `GPTChat` keeps a new chat's queue when its first id lands after the user sent from it, even when sync already lists that chat in `histories`. A new optional `chatSession` prop, changed by the host whenever it opens another chat by its own means (a picker outside the sidebar), drops the queue, so a chat opened that way before the new chat's id lands never receives the new chat's queue.
