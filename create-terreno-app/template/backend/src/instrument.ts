// Starts Sentry or GlitchTip when SENTRY_DSN is set; does nothing (and never throws) without it.
// Import it from the @terreno/api/sentry subpath, never the package root: the root loads Express
// and Mongoose, which must not load before Sentry starts. The environment comes from NODE_ENV
// (Pier sets it to production or staging); set SENTRY_ENVIRONMENT to override it.
import {initErrorTracking} from "@terreno/api/sentry";

initErrorTracking();
