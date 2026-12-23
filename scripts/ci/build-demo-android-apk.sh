#!/usr/bin/env bash
# Builds the standalone demo APK the Android story checks install
# (`bun run demo:android-checks`, CircleCI job `demo-android-checks`).
#
# APPIUM_CI=true makes demo/app.config.ts exclude expo-dev-client, disable expo-updates, and embed
# the JS bundle, so the APK opens `terreno://dev/...` deep links with no Metro or update server.
# A release build keeps LogBox overlays out of the screenshots; the Expo template signs it with
# the debug keystore. ABIS defaults to x86_64 (emulators); set ABIS=arm64-v8a for an ARM device.
#
# Needs ANDROID_HOME with the platform, build-tools, and NDK versions react-native pins
# (node_modules/react-native/gradle/libs.versions.toml) and a JDK 17+.
# --build-cache replays unchanged task outputs from ~/.gradle/caches/build-cache-1 (CircleCI saves
# that directory); expo prebuild regenerates android/ every run, so up-to-date checks alone never hit.
# --profile writes a per-task timing report to demo/android/build/reports/profile.
# Prints the APK path on the last line.
set -euo pipefail

repo_root="$(cd "$(dirname "$0")/../.." && pwd)"
abis="${ABIS:-x86_64}"

if [ -z "${ANDROID_HOME:-}" ]; then
  echo "::error::ANDROID_HOME is not set" >&2
  exit 1
fi

cd "$repo_root/demo"
# demoConfig.tsx requires this gitignored typedoc output, so Metro cannot bundle without it.
test -f ui-types-documentation.json || bun run generate-types
APPIUM_CI=true CI=1 bunx expo prebuild --platform android --no-install
cd android
# Lint-vital and R8 are skipped: @stripe/stripe-react-native references push-provisioning classes
# from play-services-tapandpay, which is not on any public Maven repository, so its release lint
# classpath and R8's missing-class check both fail. A test APK does not need shrinking.
NODE_ENV=production ./gradlew assembleRelease \
  -PreactNativeArchitectures="$abis" \
  -Pandroid.enableMinifyInReleaseBuilds=false \
  -Pandroid.enableShrinkResourcesInReleaseBuilds=false \
  -x lintVitalAnalyzeRelease \
  --no-daemon \
  --build-cache \
  --profile \
  --console=plain

echo "$repo_root/demo/android/app/build/outputs/apk/release/app-release.apk"
