---
category: Fixed
---

`@terreno/syncdb`, `@terreno/ui`: an ask is matched by its chat, asking turn, call id and occurrence (`GptConversationAskIdentity`, `askOccurrenceAt`, `ChatAsk.occurrence`, `AskSubmission.occurrence`). `answerAsk` refuses an answer when no ask is pending or the answer names another ask, and the new `isPendingAsk(identity)` lets a screen check before it changes anything. An `{askResolved}` frame changes only the pending ask's own row. `GPTChatMessage.isUnsaved` hides the rating controls of a row the server has not saved, such as a reply left on screen after its resumes ran out.
