---
category: Changed
---

modelRouter's create, list, read, patch, delete, array, and bulk routes now run on the fetch
core, so `toFetch(registration)` serves them as well as Express. Array operations go through
`executeUpdate`. `PUT /:id` answers 405 (the `put-not-supported` catalog status) instead of 500.
Bodies served by `toFetch` now carry `requestId`, as they do under TerrenoApp's Express stack.
