import {defineRoutes, z} from "@terreno/api";
import type express from "express";
import type mongoose from "mongoose";
import {runTestMultiStageWorkflow} from "../testMultiStageWorkflow";
import type {
  ObservabilityGenerateClient,
  ObservabilityRequestAiServiceFactory,
  TraceRecord,
} from "../types";
import {
  mountObservabilityRoutes,
  type ObservabilityRouteAccessOptions,
  observabilityPermission,
} from "./observabilityRouteAccess";
import {resolveRequestAiService} from "./requestAiService";

const BASE_PATH = "/ai/observability";

export interface ObservabilityTestMultiStageRouteOptions extends ObservabilityRouteAccessOptions {
  aiService?: ObservabilityGenerateClient;
  exportTrace: (trace: TraceRecord) => Promise<string | undefined>;
  requestAiServiceFactory?: ObservabilityRequestAiServiceFactory;
}

const bodySchema = z.object({input: z.unknown().optional()}).passthrough().default({});

export const addObservabilityTestMultiStageRoutes = (
  router: express.Application,
  options: ObservabilityTestMultiStageRouteOptions
): void => {
  const table = defineRoutes(BASE_PATH, {
    "POST /traces/test-multi-stage": {
      body: bodySchema,
      handler: async ({body, headers, user}) => {
        const aiService = resolveRequestAiService({
          aiService: options.aiService,
          headers,
          requestAiServiceFactory: options.requestAiServiceFactory,
        });
        const input =
          typeof body.input === "string" && body.input.length > 0
            ? body.input
            : "Terreno observability multi-stage smoke test.";
        const userId = (user as {_id?: mongoose.Types.ObjectId} | undefined)?._id;
        return runTestMultiStageWorkflow({
          aiService,
          exportTrace: options.exportTrace,
          input,
          userId,
        });
      },
      permissions: [
        observabilityPermission(options.accessControl, {action: "read", resource: "aiTrace"}),
      ],
    },
  });
  mountObservabilityRoutes(router, table);
};
