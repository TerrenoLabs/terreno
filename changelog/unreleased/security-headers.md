---
category: Breaking
---

`TerrenoApp` sends `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` and `X-Frame-Options: SAMEORIGIN` on every response, plus `Strict-Transport-Security: max-age=15552000` in production, and never sends `X-Powered-By`. Pages the backend serves can no longer be framed cross-origin. Tune with `securityHeaders: {frameOptions, referrerPolicy, hsts, contentTypeOptions}` or turn off with `securityHeaders: false`.
