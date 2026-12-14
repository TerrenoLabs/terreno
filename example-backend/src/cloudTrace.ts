const serviceName = process.env.FLOURISH_SERVICE || "flourish-backend";
const serviceVersion = process.env.npm_package_version || "1.0.0";

// Initialize OpenTelemetry before other application imports. Mongoose instrumentation is
// deliberately omitted: explicitly patching the already-loaded Mongoose 9 module deadlocks
// createIndex in Bun-compiled binaries, preventing Cloud Run from ever opening its port.
import {TraceExporter} from "@google-cloud/opentelemetry-cloud-trace-exporter";
import {start as startTrace} from "@google-cloud/trace-agent";
import {ExpressInstrumentation} from "@opentelemetry/instrumentation-express";
import {HttpInstrumentation} from "@opentelemetry/instrumentation-http";
import {resourceFromAttributes} from "@opentelemetry/resources";
import {NodeSDK} from "@opentelemetry/sdk-node";
import {SemanticResourceAttributes} from "@opentelemetry/semantic-conventions";

export const startCloudTrace = (): void => {
  const sdk = new NodeSDK({
    instrumentations: [
      new HttpInstrumentation({
        ignoreIncomingRequestHook: (req): boolean => {
          return (
            req.url?.includes("/health") ||
            req.url?.includes("/socket.io/") ||
            req.url?.includes("/openapi.json") ||
            false
          );
        },
      }),
      new ExpressInstrumentation(),
    ],
    resource: resourceFromAttributes({
      [SemanticResourceAttributes.SERVICE_NAME]: serviceName,
      [SemanticResourceAttributes.SERVICE_VERSION]: serviceVersion,
      [SemanticResourceAttributes.DEPLOYMENT_ENVIRONMENT]: process.env.APP_ENV || "production",
    }),
    traceExporter: new TraceExporter({}),
  });

  sdk.start();
  startTrace({
    bufferSize: 1000,
    enabled: false,
    ignoreUrls: ["/health", "/health/", "/socket.io/", "/openapi.json"],
    samplingRate: process.env.TRACE_SAMPLING_RATE
      ? Number.parseFloat(process.env.TRACE_SAMPLING_RATE)
      : 0.1,
  });
};
