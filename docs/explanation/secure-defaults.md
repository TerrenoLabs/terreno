# Secure defaults

`TerrenoApp` can report or refuse unsafe defaults at `build()`. The mode is set with the `secureDefaults` option or the `TERRENO_SECURE_DEFAULTS` environment variable. The option wins over the variable; an unknown variable value throws at `build()`.

| Mode | Behaviour |
| --- | --- |
| `warn` (default) | Logs `[secure-defaults] <code>: <message>` once per code and key. Behaviour does not change. |
| `enforce` | Applies the strict default, or throws an `APIError` 500 titled `[secure-defaults] <code>: <message>`. |

`enforce` becomes the default in Terreno 59. `build()` stores the reporter on `app.locals.secureDefaults`.

## Secret strength

In production (`NODE_ENV=production`), `build()` checks each of `TOKEN_SECRET`, `REFRESH_TOKEN_SECRET`, `SESSION_SECRET` and `BETTER_AUTH_SECRET` that is set. A value with fewer than 32 characters, or equal to a known example value (for example `changeme` or the placeholders in `.env.example`), is reported with code `weak-secret` and the variable name as key. The value itself is never logged or put in an error. Outside production nothing is checked, and an unset variable is skipped.
