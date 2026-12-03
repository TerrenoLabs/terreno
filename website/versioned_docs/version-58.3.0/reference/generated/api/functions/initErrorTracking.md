> **initErrorTracking**(`options?`): `boolean`

Starts `@sentry/bun` for an app that reports to Sentry or any Sentry-protocol server such as
GlitchTip. Opt in: call it once before the app is built. Returns `false` and does nothing when
there is no DSN, so it is safe to call in every environment.

Defaults: no default PII (`@sentry/bun` v11 replaced `sendDefaultPii` with `dataCollection`; the
shared `SENTRY_V10_DATA_COLLECTION` collects no user info, cookies or bodies), no tracing, and a `beforeSend` that redacts credentials. Pass
`sentryOptions` to add integrations or change a default.

## Parameters

### options?

[`ErrorTrackingOptions`](../interfaces/ErrorTrackingOptions.md) = `{}`

## Returns

`boolean`
