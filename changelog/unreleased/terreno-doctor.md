---
category: Added
---

`terreno doctor` and `runDoctor(app)` list every boot problem at once, each as `{code, message, fix}` with a severity; the codes are error catalog keys. `TerrenoApp` logs the same report at start and takes `doctor: {ignoredModels, syncSdkPath}`. Under Express the report never fails a boot. Under `toFetch` an Express-only piece (realtime, `configureApp`, `addMiddleware`, `endpoints`, an Express-only plugin) answers every request with 500 "Boot failed" and the whole list. Under `toFetch` a missing legacy auth env var also fails the boot. `legacyAuth: true` fails a `toFetch` boot with `legacy-auth-node-only`; an app that leaves `legacyAuth` unset gets it as a warning and boots without the legacy login routes. Hooks that read `ctx.raw` are reported by name (`todos.preCreate`), and `ctx.raw.req` / `ctx.raw.res` work in hooks under Express.
