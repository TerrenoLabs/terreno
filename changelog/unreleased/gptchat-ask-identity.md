---
category: Fixed
---

`@terreno/ui`: `ChatAsk` and `AskSubmission` take optional `historyId` and `turnTaskId`. `GPTChat` keys each ask card by chat, asking turn and call, and fills both fields on every submission, so a `files` answer still being prepared when the user switches chats can be refused instead of answering the other chat's ask. An ask's result row stays hidden even when no call row before it pairs it, while an approved tool's own result after its approval's answer still shows.
