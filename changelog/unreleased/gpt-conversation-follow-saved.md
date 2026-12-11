---
category: Fixed
---

`@terreno/syncdb`: `useGptConversation` follows an idle chat more reliably. A `reconnect()` whose first read is lost or answered with a 5xx is retried within the usual budget (a 401 still stops it). The followed version is tracked with its chat, so a chat opened at the same version as the last one follows its next change. The new `followSaved` option (`{messageCount, pendingAsk?}` of the synced row) re-reads the chat only when the row holds something the view lacks, so the hook's own turn no longer causes a second read after it ends. A reply the hook finished itself after its resumes ran out is confirmed by the next save of the chat, even one with as many rows as the view shows.
