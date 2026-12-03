---
category: Deprecated
---

`RealtimeApp`'s `adapter` and `redisUrl` options, and `ChangeStreamConfig.additionalCollections`, are deprecated and have no effect; they are removed in the next major version. `adapter: "redis"` never attached an adapter, but it logged "Redis adapter configured", which read as if it had. It now logs one warning saying the option does nothing: Terreno sync needs no Socket.IO adapter, because every instance runs its own change stream, and an app that wants an adapter for its own rooms attaches it with `realtimeApp.getIo().adapter(...)`. Apps that set the options keep compiling.
