---
category: Changed
---

`@terreno/api` accepts ioredis 6 for the Redis rate-limit store: the optional peer range is now `^5.11.0 || ^6.0.0`. The example backend no longer depends on ioredis or the Socket.IO adapter packages.
