---
category: Added
---

`modelRouter` takes a `transformError` option: a function that rewrites an error the router raised (a permission or loader failure, a write's validation failure) just before the router's error middleware logs, captures and answers it, so a router can keep request content out of the log and error tracking.
