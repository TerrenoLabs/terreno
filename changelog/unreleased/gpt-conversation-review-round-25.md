---
category: Fixed
---

`@terreno/syncdb` and the example app: a failed chat request no longer writes its text to the console. The example AI screen logs a failed send, answer, resume, reload, rename, rating or delete as a fixed message with the error's kind and HTTP status only, so a refused answer's field messages (which can quote a file name or a chosen option) and a server title never reach the console or the dev console logger's backend log. `useGptConversation` logs only the error kind when the saved chat cannot be read or a request or read fails, and the sync client logs only the error kind for a corrupt stored row, a failed sync operation or a failed local save, since a parser's message quotes the text it stopped at.

`@terreno/syncdb`: each of a view's `downloads` now carries the `streamId` of the turn the hook's stream followed when an idle view first carried it, and the example's `mapViewToChat` shows a download only on that turn's rows. A resumed earlier turn's file no longer disappears or lands on a later turn's result that reused its call id and occurrence.

`@terreno/syncdb`: before an on-screen chat send that lost every frame of its response goes out again, `useGptConversation` reads the saved chat. When the legacy engine saved the send's prompt and failed its turn before the first part (no `conversationId`, the prompt is the chat's last row), the send resolves with `The reply failed before it started` shown, instead of being posted again and run a second time.

`@terreno/syncdb`: a legacy `send-superseded` answer (another request took the send's claim over) resolves the send without an error; on screen it follows the turn under the send's request id, never the chat's latest turn, and off screen the send counts as delivered.
