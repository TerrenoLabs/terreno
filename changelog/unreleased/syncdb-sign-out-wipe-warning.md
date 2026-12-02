---
category: Changed
---

- **@terreno/syncdb:** `client.signOut()` with a signed-in user and `wipeOnSignOut` unset still keeps local data, but now logs one `console.warn` per client saying so. `wipeOnSignOut` defaults to `true` in Terreno 59; set it explicitly to silence the warning. The docs now state that native local data is not encrypted by the library.
