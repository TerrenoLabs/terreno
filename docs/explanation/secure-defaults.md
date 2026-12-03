# Secure defaults

`TerrenoApp` can report or refuse unsafe defaults at `build()`. The mode is set with the `secureDefaults` option or the `TERRENO_SECURE_DEFAULTS` environment variable. The option wins over the variable; an unknown variable value throws at `build()`.

| Mode | Behaviour |
| --- | --- |
| `warn` (default) | Logs `[secure-defaults] <code>: <message>` once per code and key. Behaviour does not change. |
| `enforce` | Applies the strict default, or throws an `APIError` 500 titled `[secure-defaults] <code>: <message>`. |

`enforce` becomes the default in Terreno 59. `build()` stores the reporter on `app.locals.secureDefaults`.

## Secret strength

In production (`NODE_ENV=production`), `build()` checks each of `TOKEN_SECRET`, `REFRESH_TOKEN_SECRET`, `SESSION_SECRET` and `BETTER_AUTH_SECRET` that is set. A value with fewer than 32 characters, or equal to a known example value (for example `changeme` or the placeholders in `.env.example`), is reported with code `weak-secret` and the variable name as key. The value itself is never logged or put in an error. Outside production nothing is checked, and an unset variable is skipped.

## Rollout

Terreno 58.x reports each unsafe default and keeps running. Terreno 59 flips the default mode to `enforce`. New apps from `create-terreno-app` start in `enforce`. To adopt the strict behaviour now, set `secureDefaults: "enforce"` (or `TERRENO_SECURE_DEFAULTS=enforce`) and fix what it names.

| Code | Reported when | Fix | Terreno 59 |
| --- | --- | --- | --- |
| `weak-secret` | Production, and a secret is under 32 characters or a known example value | Set a random value of 32 or more characters | Throws at `build()` |
| `json-limit` | A JSON body over 1 MB reaches a path prefix (limit is still `50mb`) | Set `bodyParser.jsonLimit`, or `bodyParser.routeJsonLimits` for one prefix | Default limit is `1mb`; larger bodies get 413 |
| `raw-body` | `req.rawBody` is read outside a webhook route | Add the path to `bodyParser.rawBodyPaths`, or verify signatures in a `WebhooksApp` | `req.rawBody` is `undefined` outside webhook routes |
| `profile-writable-fields` | `PATCH /auth/me` or `POST /auth/signup` accepts a user field other than `name` and `email` | Set `authOptions.profileWritableFields` (and `signupWritableFields` if signup differs) | Only the allowlist is writable |
| `cors-wildcard` | Production, and `corsOrigin` is unset, `true` or `"*"` | Set `corsOrigin` to an origin, an array or a RegExp | Throws at `build()` |
| `rate-limit-memory-store` | Production, and `rateLimit.store` is unset | Set `rateLimit.store` to `"mongo"` or `"redis"` | Mongo store is used |
| `populate-without-fields` | A `populatePaths` entry has no `fields`, or only `-` fields | Add a `fields` allowlist, for example `fields: ["name"]` | Throws at `build()` |

## Changes that are not behind the switch

These apply on upgrade in both modes. Each has its own opt-out.

| Change | Opt-out |
| --- | --- |
| `modelRouter` scopes `list` to the caller's rows when `permissions.list` has `Permissions.IsOwner` and the router has no `queryFilter` or `access`. Admins see every row. | `ownerScopedList: false`, or a `queryFilter` |
| Request logs end with ` Body: <n> bytes` instead of the body. | `loggingOptions.logRequestBodies: true` |
| `X-Content-Type-Options`, `Referrer-Policy` and `X-Frame-Options: SAMEORIGIN` on every response, `Strict-Transport-Security` in production, no `X-Powered-By`. | `securityHeaders: false`, or tune with `securityHeaders: {frameOptions, referrerPolicy, hsts, contentTypeOptions}` |
| Express `trust proxy` is `1` on Cloud Run (`K_SERVICE`) and Vercel (`VERCEL`) when `rateLimit.trustProxy` is unset. | `rateLimit.trustProxy`, including `false` |
| The rate limiter runs before the body parsers, so oversized or malformed bodies count against the limit. | `rateLimit: false` |
| The local MCP `database_query` tool refuses remote Mongo URIs and sensitive collections, and redacts credential-like values. | `TERRENO_MCP_ALLOW_REMOTE_DB=1`, `TERRENO_MCP_ALLOW_SENSITIVE_DATA=1` |
| `@terreno/syncdb` logs one warning when `signOut()` keeps local data because `wipeOnSignOut` is unset. | Set `wipeOnSignOut` explicitly; it defaults to `true` in Terreno 59 |

## Why a switch, not new defaults

Each strict default can take a running app down or silently drop writes on a routine upgrade: a 1 MB body limit rejects a large import, an allowlist drops profile fields, a short secret refuses to boot. One switch lets an app opt in at its own pace, and each warning names the option that fixes it. The cost is that `secureDefaults` and `TERRENO_SECURE_DEFAULTS` are permanent public API, and an existing app keeps the old limits until it sets them or enables `enforce`.

## Not covered here

Field-level read and write control beyond the populate `fields` allowlist, encryption of native local data (native relies on the app sandbox), refresh-token rotation and password length rules are tracked as follow-up plans. Web local data is encrypted by the library; native local data is not.
