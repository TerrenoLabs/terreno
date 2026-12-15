---
category: Fixed
---

`@terreno/syncdb` and the example app: a failed chat request no longer writes its text to the console. The example AI screen logs a failed send, answer, resume, reload, rename, rating or delete as a fixed message with the error's kind and HTTP status only, so a refused answer's field messages (which can quote a file name or a chosen option) and a server title never reach the console or the dev console logger's backend log. `useGptConversation` logs only the error kind when the saved chat cannot be read or a request or read fails, and the sync client logs only the error kind for a corrupt stored row, a failed sync operation or a failed local save, since a parser's message quotes the text it stopped at.
