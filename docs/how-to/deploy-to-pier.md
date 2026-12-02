# Deploy to Pier: environments, releases and source maps

[Pier](https://github.com/joshgachnang/pier) builds a `pier.toml` repo and runs it as staging and production. The app skeleton and the first deploy are in [Create a Terreno app](create-a-terreno-app.md#deploy-to-pier). This page covers what error tracking needs from `pier.toml`: an environment name per deploy, a release per build, and readable stack traces. For the SDK helpers themselves, see [Error tracking](error-tracking.md).

## Name the environment

Pier gives a backend no environment name. Staging and production both run with `NODE_ENV=production`, so `initErrorTracking` would tag every event `production`. Set `ERROR_TRACKING_ENVIRONMENT` for each environment in `env_by_env`:

```toml
[services.backend.env_by_env.staging]
ERROR_TRACKING_ENVIRONMENT = "staging"

[services.backend.env_by_env.production]
ERROR_TRACKING_ENVIRONMENT = "production"
```

The web side needs nothing: `/pier-config.js` carries the environment name, and the web helper reads it.

## Stub `@sentry/react-native` on web-only apps

`@terreno/syncdb/errorTracking` imports `@sentry/react-native` from its native entry. An app that does not install the native SDK fails to bundle unless Metro resolves it to an empty module, which the helper treats as "no SDK". Add this to the `resolveRequest` in `metro.config.js`:

```js
const upstreamResolveRequest = config.resolver.resolveRequest;
config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (moduleName === "@sentry/react-native" || moduleName.startsWith("@sentry/react-native/")) {
    return {type: "empty"};
  }
  const resolve = upstreamResolveRequest ?? context.resolveRequest;
  return resolve(context, moduleName, platform);
};
```

If the app already sets `resolveRequest` (for example to pin singleton packages), add the `if` to it instead of wrapping it twice.

## Releases and source maps

Without maps, a minified stack trace names `index.js:1:48213`. With them, GlitchTip shows the original file and line. Pier uploads the maps at build time and ties them to a release, so the app code only needs the helpers it already calls.

1. **Create the GlitchTip project.** The upload fails for a project that does not exist. Create it with `glitchtip-ctl ensure <app> <backend|web> <env...>`.
2. **Build with maps on.** For a Bun backend, add `--sourcemap=external` to the `bun build` in the service's `build` command. For an Expo web export, add `--source-maps` to `expo export`.
3. **Name the project in `pier.toml`.** Set `sourcemaps` on each `[services.*]` or `[static.*]` section that builds maps:

   ```toml
   [services.backend]
   build = "bun build src/index.ts --target bun --sourcemap=external --outdir dist"
   sourcemaps = "myapp-backend"

   [static.web]
   build = "NODE_ENV=production bunx expo export --platform web --source-maps"
   sourcemaps = "myapp-web"
   ```

4. **Deploy.** The builder uploads the `*.map` files to that GlitchTip project, using the build id as the release, then deletes them. Pier packs the release without them, and a static site never serves a `.map` file.

Pier hands the release to the running app, so no app change is needed:

| Surface | Variable | Read by |
| --- | --- | --- |
| Backend | `RELEASE=<build id>` in the unit environment | `initErrorTracking` from `@terreno/api/sentry` |
| Web | `EXPO_PUBLIC_SENTRY_RELEASE=<build id>` in `/pier-config.js` | `initErrorTracking` from `@terreno/syncdb/errorTracking` |

Both are written at deploy time, so they name the build that is running.

A promoted build keeps its release. `promote` deploys staging's build to production, so production events carry the same release and find the maps staging's build uploaded. There is no second upload.

### Large maps

The GlitchTip server symbolicates in a build with a memory cap. Maps over about 64 MB need `GLITCHTIP_SYMBOLICATION_BUILD_MEMORY_MB` raised on the GlitchTip server. The symptom is a stack that stays minified even though the upload succeeded.
