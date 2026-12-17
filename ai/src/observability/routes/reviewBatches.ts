import {APIError, createOpenApiBuilder, defineRoutes, reply, z} from "@terreno/api";
import type express from "express";

import type {LocalReviewBatchStore} from "../local/reviewBatchStore";
import type {ObservabilityGenerateClient, ObservabilityRequestAiServiceFactory} from "../types";
import {
  mountObservabilityRoutes,
  type ObservabilityRouteAccessOptions,
  observabilityPermission,
} from "./observabilityRouteAccess";
import {resolveRequestAiService} from "./requestAiService";

const BASE_PATH = "/ai/observability";

export interface ObservabilityReviewBatchRouteOptions extends ObservabilityRouteAccessOptions {
  aiService?: ObservabilityGenerateClient;
  requestAiServiceFactory?: ObservabilityRequestAiServiceFactory;
  store: LocalReviewBatchStore;
}

const bodyRecord = z.record(z.string(), z.unknown()).default({});

/** `/review/batches` mounts before `/review/:id` however the keys are ordered. */
export const addObservabilityReviewBatchRoutes = (
  router: express.Application,
  options: ObservabilityReviewBatchRouteOptions
): void => {
  const allow = (action: string) => [
    observabilityPermission(options.accessControl, {action, resource: "aiReview"}),
  ];

  const openApiOptions = options.openApi ? {openApi: options.openApi} : {};
  const builder = (): ReturnType<typeof createOpenApiBuilder> => {
    return createOpenApiBuilder(openApiOptions as Parameters<typeof createOpenApiBuilder>[0]);
  };
  const docs: Record<string, express.RequestHandler> = {
    [`GET ${BASE_PATH}/review/batches`]: builder()
      .withTags(["observability"])
      .withSummary("List human review batches with judge agreement")
      .withResponse(200, {data: {type: "array"}})
      .build(),
    [`GET ${BASE_PATH}/review/batches/:id`]: builder()
      .withTags(["observability"])
      .withSummary("Get a review batch with human answers and judge agreement")
      .withPathParameter("id", {type: "string"})
      .withResponse(200, {data: {type: "object"}})
      .build(),
    [`POST ${BASE_PATH}/review/batches`]: builder()
      .withTags(["observability"])
      .withSummary(
        "Create a review batch from traces, the most recent traces, or a dataset's unanswered items"
      )
      .withResponse(201, {data: {type: "object"}})
      .build(),
    [`POST ${BASE_PATH}/review/batches/:id/judgeRuns`]: builder()
      .withTags(["observability"])
      .withSummary("Run an LLM judge over a review batch")
      .withPathParameter("id", {type: "string"})
      .withResponse(201, {data: {type: "object"}})
      .build(),
  };

  const table = defineRoutes(BASE_PATH, {
    "GET /review/batches": {
      handler: async () => reply(200, {data: await options.store.list(), more: false}),
      permissions: allow("list"),
    },
    "GET /review/batches/:id": {
      handler: async ({params}) => options.store.get(params.id),
      permissions: allow("read"),
    },
    "POST /review/batches": {
      body: bodyRecord,
      handler: async ({body: raw}) => {
        const body = raw as {
          datasetId?: string;
          description?: string;
          evaluatorId?: string;
          limit?: number;
          name?: string;
          promptName?: string;
          traceIds?: string[];
        };
        if (!body.evaluatorId) {
          throw new APIError({status: 400, title: "evaluatorId is required"});
        }
        if (body.traceIds !== undefined && !Array.isArray(body.traceIds)) {
          throw new APIError({status: 400, title: "traceIds must be an array"});
        }
        if (body.datasetId !== undefined && typeof body.datasetId !== "string") {
          throw new APIError({status: 400, title: "datasetId must be a string"});
        }
        return options.store.create({
          datasetId: body.datasetId || undefined,
          description: body.description,
          evaluatorId: body.evaluatorId,
          limit: body.limit,
          name: body.name,
          promptName: body.promptName || undefined,
          traceIds: body.traceIds,
        });
      },
      permissions: allow("assign"),
      status: 201,
    },
    "POST /review/batches/:id/judgeRuns": {
      body: bodyRecord,
      handler: async ({body, headers, params}) => {
        const evaluatorId = (body as {evaluatorId?: string}).evaluatorId;
        if (!evaluatorId) {
          throw new APIError({status: 400, title: "evaluatorId is required"});
        }
        const ai = resolveRequestAiService({
          aiService: options.aiService,
          headers,
          requestAiServiceFactory: options.requestAiServiceFactory,
        });
        return options.store.runJudge({ai, batchId: params.id, evaluatorId});
      },
      permissions: allow("assign"),
      status: 201,
    },
  });
  mountObservabilityRoutes(router, table, [], docs);
};
