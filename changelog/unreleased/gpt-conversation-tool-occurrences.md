---
category: Fixed
---

`@terreno/syncdb`: `useGptConversation` pairs and dedupes tool rows by occurrence within a turn, as the server's view does. A later step's call and result that reuse a call id now show while the reply streams, a stopped reply or Send now cancels that call too, and only a frame the run already applied (by event id) or a call still waiting on its result counts as a replay. `answerAsk` takes the ask's `historyId` and refuses, before sending anything, an answer for another chat or for an ask that is no longer the pending one.
