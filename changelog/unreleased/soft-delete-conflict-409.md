---
category: Fixed
---

`@terreno/api`: a soft delete that loses an optimistic-concurrency race to another write now answers 409 `delete-conflict` (over REST and sync) instead of 500, so a delete racing a write no longer fails as a server error.
