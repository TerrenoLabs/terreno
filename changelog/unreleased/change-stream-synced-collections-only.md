---
category: Changed
---

The realtime change stream now matches only the synced collections (minus `DEFAULT_IGNORED_COLLECTIONS` and `changeStream.ignoredCollections`) instead of every collection in the database, so writes to jobs, audit, session or log collections no longer cost MongoDB a full-document lookup. With no synced collection registered, `RealtimeApp` opens no change stream. Delta behaviour is unchanged.
