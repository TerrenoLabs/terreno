---
category: Changed
---

`TerrenoApp` now runs the HTTP rate limiter before the JSON and urlencoded body parsers, so requests with oversized or malformed bodies count against the limit. `setupAuth` takes a third `{skipUrlencodedParser}` argument that `TerrenoApp` uses to mount the urlencoded parser after the limiter.
