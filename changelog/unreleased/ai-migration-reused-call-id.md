---
category: Fixed
---

`@terreno/ai`: `migrateGptHistory` keeps a pending legacy host-tool approval whose call reuses the provider id of a call an earlier turn finished; it reads the paused turn's own occurrence of the call.
