---
category: Added
---

`@terreno/syncdb/errorTracking` exports `initErrorTracking(options?)`, the Expo and web counterpart of the API helper. It starts `@sentry/react` on web and `@sentry/react-native` on native (the SDK import is a platform file, so a web bundle never contains `@sentry/react-native`). Web reads the DSN from the runtime config Pier serves at `/pier-config.js` (`window.__PIER_CONFIG__.public.EXPO_PUBLIC_SENTRY_DSN`) before `EXPO_PUBLIC_SENTRY_DSN`; native reads `EXPO_PUBLIC_SENTRY_DSN` only. It turns personal data and tracing off, redacts credentials from events, and does nothing without a DSN. `captureApiError` and `isExternalTrackingDisabled` honor the server's `disableExternalErrorTracking`, and an unhandled `ApiError` carrying it is dropped. `@sentry/react` and `@sentry/react-native` are optional peer dependencies. See [Track errors with Sentry or GlitchTip](docs/how-to/error-tracking.md).
