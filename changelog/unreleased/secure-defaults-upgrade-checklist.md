---
category: Breaking
---

Secure defaults: check these when upgrading (the release's upgrade note carries this list):

1. Find routers that use `list: [Permissions.IsOwner]` with no `queryFilter`: `rg "list: \[Permissions.IsOwner\]"`. Confirm each should be owner-scoped, or set `ownerScopedList: false`.
2. Start the app with `NODE_ENV=production` and read the first boot log for `[secure-defaults]` lines. Each one names the option that fixes it. The codes are `weak-secret`, `json-limit`, `raw-body`, `profile-writable-fields`, `cors-wildcard`, `rate-limit-memory-store` and `populate-without-fields`. On 58.x they are warnings; under `secureDefaults: "enforce"` they are errors.
3. Check `rateLimit.skip` functions that read `req.body`. The limiter now runs before body parsing, so `req.body` is `undefined` there.
4. Check for backend-served pages that another origin frames. `X-Frame-Options: SAMEORIGIN` is now sent. Set `securityHeaders: {frameOptions: false}` or `securityHeaders: false` to change it.
5. On Cloud Run and Vercel, check code that reads `req.ip`, `req.protocol`, `req.secure` or `req.hostname`. When `rateLimit.trustProxy` is unset, Express `trust proxy` is now `1` on those platforms, so these values follow the forwarded headers. Build links from a configured base URL, not `req.hostname`.
