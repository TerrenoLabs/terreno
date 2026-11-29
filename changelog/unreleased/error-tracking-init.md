---
category: Added
---

`@terreno/api` exports `initErrorTracking(options?)` (import it from `@terreno/api/sentry`, which loads neither Express nor Mongoose), an opt-in helper that starts `@sentry/bun` for Sentry or any Sentry-protocol server such as a self-hosted GlitchTip. It does nothing without a DSN (`SENTRY_DSN`), tags events with an environment (`SENTRY_ENVIRONMENT`, `ERROR_TRACKING_ENVIRONMENT` or `NODE_ENV`) and a release (`SENTRY_RELEASE` or `RELEASE`), turns tracing off, collects no user data, and redacts the `Authorization`, `Cookie` and `Set-Cookie` headers and any field named like `token`, `secret` or `password` before an event leaves the process. `redactSensitiveEvent` is exported for apps with their own `beforeSend`. Existing `Sentry.init` calls are unaffected. See [Track errors with Sentry or GlitchTip](docs/how-to/error-tracking.md).
