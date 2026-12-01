import {initErrorTracking} from "@terreno/syncdb/errorTracking";

// Starts Sentry or GlitchTip when a DSN is configured: on web from /pier-config.js, then
// EXPO_PUBLIC_SENTRY_DSN; on native from EXPO_PUBLIC_SENTRY_DSN. Without one this does nothing.
initErrorTracking();
