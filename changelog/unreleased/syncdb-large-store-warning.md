---
category: Added
---

`createSyncDb` accepts `saveDebounceMs` (default 500) to set how long the web persister waits before writing changes to IndexedDB. It has no effect on native or with a custom `persisterFactory`. The web persister now logs one `console.warn` the first time a save is larger than 5 MiB, naming the size and the remedies: move large collections to `queryCollections` with `useWindowQuery`, or raise `saveDebounceMs`. Set `largeStoreWarnBytes` on `createEncryptedIndexedDbPersister` to change the threshold, or to `0` to turn the warning off. Its new `getLastSaveStats()` returns the size and duration of the last write.
