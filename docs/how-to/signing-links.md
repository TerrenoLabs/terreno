# Open signing links in the iOS and Android app

Signing invitations are `https://<host>/sign#<invitation>` links. With the host association
files below, iOS and Android open the installed app on those links instead of the browser. The
invitation stays in the fragment, so it never reaches a server path or log line. Without the
files the link opens the web page, which signs the same way.

The example app declares host `app.terreno.example` in `example-frontend/app.json`: an iOS
`associatedDomains` entry (`applinks:<host>`) and an Android `intentFilters` entry for `/sign`
with `autoVerify`. Replace the host with your own in both places; they must match. These are
native config changes, so ship them in a new binary, not an over-the-air update.

## iOS: apple-app-site-association

Serve `https://<host>/.well-known/apple-app-site-association` with content type
`application/json`, no redirect and no `.json` extension:

```json
{
  "applinks": {
    "details": [
      {"appIDs": ["<TEAMID>.com.terreno.todo"], "components": [{"/": "/sign*"}]}
    ]
  }
}
```

`<TEAMID>` is the Apple Developer team that signs the build.

## Android: assetlinks.json

Serve `https://<host>/.well-known/assetlinks.json`:

```json
[
  {
    "relation": ["delegate_permission/common.handle_all_urls"],
    "target": {
      "namespace": "android_app",
      "package_name": "com.terreno.todo",
      "sha256_cert_fingerprints": ["<SHA256 OF THE SIGNING CERTIFICATE>"]
    }
  }
]
```

List the SHA256 fingerprint of every certificate that signs a build you distribute. Get the
Play App Signing fingerprint from Play Console under App integrity, and add your upload or
debug certificate fingerprint for internal builds:

```bash
keytool -list -v -keystore <keystore> -alias <alias> | grep SHA256
```

## Check it

- iOS: open the link from Notes or Messages. Typing it into the browser address
  bar does not trigger universal links.
- Android: `adb shell pm get-app-links com.terreno.todo` must show the host as `verified`.
- Run the device flow and the manual case NATIVE-006 in `docs/regression/ui-native.md`.
