---
category: Breaking
---

`modelRouter` scopes `list` to the caller's own rows when `permissions.list` contains `Permissions.IsOwner` and the router has no `queryFilter` or `access`. Admins still see every row. Set `ownerScopedList: false` to keep the old behavior. A model with no `ownerId` path stays unscoped with a warning, and a router whose `read`, `update` or `delete` is owner-gated but whose `list` is open logs a warning naming `queryFilter`.
