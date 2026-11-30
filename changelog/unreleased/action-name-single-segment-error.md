---
category: Changed
---

`modelRouter` now rejects an action name that contains `/` with an error explaining that action names are a single path segment and suggesting a kebab-case name such as `review-queue-next`. The rule was already enforced; only the message changed.
