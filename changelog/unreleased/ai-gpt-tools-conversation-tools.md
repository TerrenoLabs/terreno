---
category: Fixed
---

`@terreno/ai`: with a harness, `GET /gpt/tools` lists the `createConversationTools` tools of the signed-in user (built with an empty `historyId` and no key or session) instead of `createRequestTools`, matching what a durable chat offers.
