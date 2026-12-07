/**
 * Neutral fallback for Node, Bun and static rendering, where there is no Sentry SDK to start.
 * Metro resolves `errorTrackingSdk.web.ts` (`@sentry/react`) on web and
 * `errorTrackingSdk.native.ts` (`@sentry/react-native`) on iOS and Android, so a web bundle never
 * imports `@sentry/react-native` and a native bundle never imports `@sentry/react`.
 */
import type {ErrorTrackingSdk} from "./errorTrackingTypes";

export const errorTrackingSdk: ErrorTrackingSdk | undefined = undefined;
export const errorTrackingPlatform: "native" | "web" = "web";
