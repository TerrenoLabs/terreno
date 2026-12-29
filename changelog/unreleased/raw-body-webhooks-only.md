---
category: Changed
---

`req.rawBody` is captured only for `WebhooksApp` routes and paths in `bodyParser.rawBodyPaths`. In `warn` mode it is still set everywhere, and reading it on any other path logs a `raw-body` warning once per first path segment. In `enforce` mode it is `undefined` elsewhere. The default becomes `enforce` in Terreno 59.
