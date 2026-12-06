---
category: Changed
---

`sync:delta` fan-out now checks read permission and serializes the payload once per user instead of once per socket, and runs up to 16 users at a time instead of one socket at a time. Sockets are grouped only when every check would see the same user: the same loaded user document, or (without a `userModel`) the same token id, `admin` and `isAnonymous` claims. When the synced model has no modelRouter `responseHandler`, the payload is serialized once per change. The `sync:delta` wire format is unchanged. The `sync:resync-required` hint after change stream history loss is now sent with `io.local.emit`, so an app that attaches its own Socket.IO adapter does not receive it once per instance.
