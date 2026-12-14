// Add our custom DateOnly type to mongoose as early as possible
import {DateOnly} from "@terreno/api";
import mongoose from "mongoose";

(mongoose.Schema.Types as typeof mongoose.Schema.Types & {DateOnly: typeof DateOnly}).DateOnly =
  DateOnly;

// Vercel Functions run on Node without GCP credentials, so Cloud Trace stays a Cloud Run feature.
const isVercel = Boolean(process.env.VERCEL);
const isTracingEnabled = process.env.NODE_ENV === "production" && !isVercel;
if (isTracingEnabled) {
  const {startCloudTrace} = await import("./cloudTrace");
  startCloudTrace();
}

// Initialize Sentry after trace agent. `@terreno/api/sentry` loads neither express nor mongoose,
// so they are still unloaded when Sentry starts and it can patch them.
import {initErrorTracking} from "@terreno/api/sentry";

const IGNORE_TRACES = ["health"];

if (!process.env.SENTRY_DSN && process.env.NODE_ENV === "production") {
  process.stderr.write("SENTRY_DSN is not set; Sentry initialization skipped.\n");
}

initErrorTracking({
  environment: process.env.APP_ENV ?? "development",
  sentryOptions: {
    // @sentry/bun's default integrations call Bun.serve, which does not exist on Vercel's Node runtime.
    defaultIntegrations: isVercel ? false : undefined,
    ignoreErrors: [/^.*ECONNRESET*$/, /^.*socket hang up*$/],
    integrations: [],
    tracesSampler: (samplingContext) => {
      const transactionName = samplingContext.name.toLowerCase();
      if (IGNORE_TRACES.some((trace) => transactionName.includes(trace.toLowerCase()))) {
        return 0.0;
      }
      return process.env.SENTRY_TRACES_SAMPLE_RATE
        ? Number.parseFloat(process.env.SENTRY_TRACES_SAMPLE_RATE)
        : 0.1;
    },
  },
});
