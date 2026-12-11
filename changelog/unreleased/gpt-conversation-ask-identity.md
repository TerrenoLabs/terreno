---
category: Fixed
---

`@terreno/syncdb`: `useGptConversation` knows an ask by its call id and the turn that asked. A replayed `{ask}` frame of an older turn no longer supplies the card, input or row controls of a newer ask that reuses its call id, and a pending ask built from an `{ask}` frame keeps that frame's `turnTaskId`, so `answerAsk` names the turn that asked.
