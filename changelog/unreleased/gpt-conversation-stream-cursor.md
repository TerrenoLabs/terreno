---
category: Fixed
---

`@terreno/syncdb`: `useGptConversation` keeps one stream cursor, the highest numbered frame id it applied. A replayed or older numbered frame no longer repeats text, moves `Last-Event-ID` back or resets the retry budget, while a resent `{done}` still ends the stream. A resume (including `reconnect()`) whose body opens and sends nothing is retried within the budget and then let go instead of hanging. A stalled send in one chat no longer delays sends in another, and a stop that fails after a chat switch or account change no longer shows its error in the chat now open.
