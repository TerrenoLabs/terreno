## Properties

### dsn?

> `optional` **dsn?**: `string`

DSN. Defaults to `SENTRY_DSN`. A blank value leaves error tracking off.

***

### environment?

> `optional` **environment?**: `string`

Defaults to `SENTRY_ENVIRONMENT`, then `ERROR_TRACKING_ENVIRONMENT`, then `NODE_ENV`.

***

### release?

> `optional` **release?**: `string`

Defaults to `SENTRY_RELEASE`, then `RELEASE`.

***

### sentryOptions?

> `optional` **sentryOptions?**: `Omit`\<`BunOptions`, `"dsn"` \| `"release"` \| `"environment"` \| `"beforeSendLog"` \| `"beforeSend"` \| `"beforeSendSpan"` \| `"beforeSendTransaction"`\>

Extra `@sentry/bun` init options, for example `defaultIntegrations: false` on Vercel. They
override the defaults below, except the options set by the other fields and the `beforeSend*`
hooks, which always redact errors, transactions, spans and logs.
