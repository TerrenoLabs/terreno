# Track errors with Sentry or GlitchTip

Terreno reports server errors through `@sentry/bun` and client errors through `@sentry/react` (web) or `@sentry/react-native` (native). `initErrorTracking` starts each with
privacy-safe defaults. It speaks the Sentry protocol, so one DSN can point at Sentry or at a
self-hosted GlitchTip. It is opt-in: an app that already calls `Sentry.init` keeps doing so, and
nothing changes until you call the helper.

## Backend (`@terreno/api`)

Call it once, before the app is built (for example first in `instrument.ts`). Import it from the
`@terreno/api/sentry` subpath, not the package root: the root loads Express and Mongoose, and
Sentry can only patch them if it starts first. The subpath loads neither (a test checks this).

```typescript
import {initErrorTracking} from "@terreno/api/sentry";

initErrorTracking();
```

It returns `true` when error tracking started and `false` when there is no DSN. With no DSN it
does nothing and never throws, so the same code runs in every environment.

The API uses `@sentry/core` for request context, logging and event capture.
Without a DSN, the helper leaves the Bun SDK unloaded. Initialize tracking before
building `TerrenoApp` so it can register the Express error handler for the active
client. Keep the core and Bun SDK versions aligned when upgrading.

The API error middleware, `APIError`'s `disableExternalErrorTracking` and the `USE_SENTRY_LOGGING`
mirror keep working as before: they send to whatever DSN is active.

### What it sets

| Setting | Value |
| --- | --- |
| DSN | `options.dsn`, else `SENTRY_DSN`. A blank value counts as none. |
| `environment` | `options.environment`, else `SENTRY_ENVIRONMENT`, else `ERROR_TRACKING_ENVIRONMENT`, else `NODE_ENV`. |
| `release` | `options.release`, else `SENTRY_RELEASE`, else `RELEASE`. Unset leaves the SDK default. |
| Personal data | None collected automatically. `@sentry/bun` v11 replaced `sendDefaultPii` with `dataCollection`; the helper uses `SENTRY_V10_DATA_COLLECTION` (no user info, cookies, or request bodies). |
| `tracesSampleRate` | `0`. Performance monitoring is off. |
| `beforeSend`, `beforeSendTransaction`, `beforeSendSpan`, `beforeSendLog` | Redact credentials (below). They cannot be replaced. |

`SENTRY_ENVIRONMENT` and `SENTRY_RELEASE` are the SDK's own variable names and win over the
Terreno names, so an app that already sets them behaves the same after adopting the helper.
Use `RELEASE` for the build id and `ERROR_TRACKING_ENVIRONMENT` when `NODE_ENV` is not the
deploy environment.

### Redaction

Before an event, span or log leaves the process, `redactSensitiveEvent` replaces with `[Filtered]`:

- the `Authorization`, `Proxy-Authorization`, `Cookie` and `Set-Cookie` headers and request cookies;
- any header, request body, `extra`, context, breadcrumb or log attribute whose name contains
  `token`, `secret`, `password`, `api-key`, `jwt` or `credential`, or that is exactly `ott` or
  `handoff` (the OAuth bearer handoff), down to 12 levels (anything deeper is dropped);
- the value of such a parameter in any string, such as a URL, query string or message
  (`?resetToken=abc`, `#ott=abc`, `?handoff=abc`).

A field name that merely contains one of those words, such as `tokenizer`, is filtered too.
Redaction works on field names and `name=value` parameters. A secret inside a free-text message or an unnamed value is not
found, so never put credentials in error messages. If the app handles protected health
information, review what a request body, breadcrumb or exception message can carry before
pointing the DSN at a server that is not covered by your compliance agreements.

### Options

```typescript
initErrorTracking({
  environment: "staging",
  release: process.env.RELEASE,
  sentryOptions: {
    // @sentry/bun's default integrations call Bun.serve, which Vercel's Node runtime lacks.
    defaultIntegrations: false,
    ignoreErrors: [/ECONNRESET/],
  },
});
```

`sentryOptions` is passed to `Sentry.init` and may change the defaults above (for example
`tracesSampleRate`) except the redaction hooks, `dsn`, `environment` and `release`. Hooks you
need beyond redaction belong in your own `Sentry.init`.

### Logs

`USE_SENTRY_LOGGING=true` still mirrors `logger` lines to the same DSN. See
[Backend logging and tracing](../reference/api.md#logging--tracing).

### Verify

Point `SENTRY_DSN` at the target and throw from a test route, or run the package integration
test, which starts a local Sentry-protocol receiver and checks the envelope it gets:

```bash
cd api && bun test src/errorTracking.test.ts
```

## Expo and web (`@terreno/syncdb/errorTracking`)

The client helper lives in `@terreno/syncdb`, which owns the frontend's cross-cutting setup
(request client `onError`, config, upgrade check). `@terreno/rtk` was removed in Terreno 58, and
`@terreno/ui` is components and theming only. It is its own subpath, never re-exported from the
`@terreno/syncdb` root or `/app`, so apps that do not use it never pull in a Sentry SDK.

Install the SDK your app uses (both are optional peers): `@sentry/react` for web,
`@sentry/react-native` for native. Then call it once at the top of the entry file, before the
router starts:

```typescript
// index.js -> lib/errorTracking.ts
import {initErrorTracking} from "@terreno/syncdb/errorTracking";

initErrorTracking();
```

If the app returns from a social sign-in with a one-time token in the URL (`?handoff=`,
`#ott=`), strip it before error tracking starts, so no breadcrumb or `location.href` ever holds
it. The example app's `index.js` imports `lib/oauthHandoffUrl` first, then `lib/errorTracking`.
The redactor also filters `ott` and `handoff` as a second line of defense.

It returns `true` when the SDK is running and `false` when there is no DSN or no usable SDK
(Expo Go with `@sentry/react-native` stubbed out, Node, static rendering). Calling it after the
app already ran `Sentry.init` leaves that setup alone.

### Where the values come from

| Value | Web | Native |
| --- | --- | --- |
| DSN | `window.__PIER_CONFIG__.public.EXPO_PUBLIC_SENTRY_DSN` (Pier serves it at `/pier-config.js`), then `EXPO_PUBLIC_SENTRY_DSN` | `EXPO_PUBLIC_SENTRY_DSN` only |
| `environment` | `options.environment`, the runtime `EXPO_PUBLIC_SENTRY_ENVIRONMENT`, `__PIER_CONFIG__.env`, the build-time `EXPO_PUBLIC_SENTRY_ENVIRONMENT`, `NODE_ENV` | `options.environment`, `EXPO_PUBLIC_SENTRY_ENVIRONMENT`, `NODE_ENV` |
| `release` | `options.release`, the runtime `EXPO_PUBLIC_SENTRY_RELEASE`, then the build-time one | `options.release`, `EXPO_PUBLIC_SENTRY_RELEASE` |

Runtime values come first on web because Pier promotes one build from staging to production: a
value baked into the build would tag production events with the staging name. A web DSN is public
by design. Put it in `pier.toml` `public_env` for each environment:

```toml
public_env = { staging = { EXPO_PUBLIC_SENTRY_DSN = "https://key@errors.example.com/3" }, production = { EXPO_PUBLIC_SENTRY_DSN = "https://key@errors.example.com/4" } }
```

Defaults match the backend: `sendDefaultPii: false`, `tracesSampleRate: 0`, and the same
credential redaction (`redactSensitiveEvent`, a copy of the API one; `scripts/ci/errorTrackingRedactionParity.test.ts` fails when the two differ) on every event and
transaction, including breadcrumb routes such as `/resetPassword?token=...`. `sentryOptions`
passes extra SDK options through; the redaction hooks, `dsn`, `environment` and `release` cannot
be replaced.

### Platform files and bundles

The SDK import sits in `errorTrackingSdk.web.ts` and `errorTrackingSdk.native.ts`; Metro picks
one per platform, so a web bundle never contains `@sentry/react-native` and a native bundle never
contains `@sentry/react`. Apps that stub `@sentry/react-native` in `metro.config.js` (to keep Expo
Go working) stay valid: the helper treats the empty module as "no SDK".

### API errors the server marked

The server sets `disableExternalErrorTracking` on expected failures. The helper honors it in two
places: `beforeSend` drops an unhandled `ApiError` that carries the flag, and
`captureApiError(error)` (for the request client's `onError`) does not report one. `isExternalTrackingDisabled(error)`
is the same check for your own filtering.

```typescript
import {captureApiError} from "@terreno/syncdb/errorTracking";

createApiClient({baseUrl, onError: (error) => captureApiError(error)});
```

### Verify

`example-frontend/e2e/error-tracking.spec.ts` sets a runtime config, throws an error in the page,
and checks that a stub receiver gets the event with the environment and no credentials.
