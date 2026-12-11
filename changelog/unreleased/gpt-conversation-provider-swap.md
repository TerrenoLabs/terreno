---
category: Fixed
---

`@terreno/syncdb`: `useGptConversation` checks the account when the screen passes a new `authProvider`, not only on the provider's own auth change. A provider for another account (or signed out) drops the previous account's transcript and stream and stops its sends; a new provider for the same account keeps them.
