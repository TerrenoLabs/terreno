---
category: Changed
---

`@terreno/syncdb` on the web now flushes a pending debounced save when the page is hidden (`visibilitychange` to `hidden`) or unloaded (`pagehide`), instead of waiting out the save debounce. This is best effort: the write is asynchronous, and a browser that discards the page at once can still lose a write made in the last moments. A failure is reported through `onSaveFailure`, as for any save.
