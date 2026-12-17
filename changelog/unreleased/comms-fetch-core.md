---
category: Changed
---

`@terreno/comms` serves its push-token and dashboard routes from the fetch core, so `CommsApp` runs under `toFetch` as well as Express through a new `fetchRoutes()`. Paths, permissions, statuses, and response bodies are unchanged.
