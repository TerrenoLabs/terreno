---
category: Fixed
---

`@terreno/ai`: on the durable engine a turn keeps the per-request key requirement its prompt had when it was accepted, so a keyed Send now that starts ahead of an earlier queued prompt sent without a key no longer fails that prompt with `per-request-api-key-missing`. The conversation's `requiresApiKey` stays the default for later requests. A turn finalizer gets the turn's `requiresApiKey`.
