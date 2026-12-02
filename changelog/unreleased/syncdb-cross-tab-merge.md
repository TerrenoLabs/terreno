---
category: Fixed
---

`@terreno/syncdb` on the web no longer loses writes queued offline in one browser tab when another tab of the same app saves. Each save now runs under a Web Lock (`terreno-syncdb:<database>`), checks a `writeToken` record stored beside the encrypted store, and merges another tab's newer write into memory before writing. It merges only when the stored record belongs to the same signed-in user and schema version; otherwise the save overwrites as before. Wipes never merge. The encrypted record keeps its format and key, so older builds still read the data and a rollback needs no migration.
