---
category: Changed
---

`modelRouter` gives a clearer error for an action name that contains `/`: it says action names are a single path segment and suggests a kebab-case name such as `review-queue-next`. Such names were already rejected; only the message is new.
