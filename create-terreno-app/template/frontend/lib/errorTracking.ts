import {initErrorTracking} from "@terreno/syncdb/errorTracking";

// Starts Sentry or GlitchTip when a DSN is configured: on web from /pier-config.js (pier.toml
// public_env), then EXPO_PUBLIC_SENTRY_DSN; on native from EXPO_PUBLIC_SENTRY_DSN. Native also
// needs @sentry/react-native installed. Without a DSN this does nothing.
initErrorTracking();
