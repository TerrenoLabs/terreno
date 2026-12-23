---
category: Breaking
---

`TerrenoApp` JSON bodies are bounded by `bodyParser.jsonLimit` (default `1mb` with `secureDefaults: "enforce"`). In `warn` mode the limit stays `50mb` and the first JSON body over 1 MB under each path logs a `json-limit` warning. Raise a single route with `bodyParser.routeJsonLimits`, for example `{"/uploads": "10mb"}`.
