import {APIError, createOpenApiBuilder, defineRoutes, reply, z} from "@terreno/api";
import type express from "express";

import type {LocalReviewStore, ReviewStatus} from "../local/reviewStore";
import {getObservabilityApp} from "../observabilityAppRegistry";
import {
  assertObservabilityRouteAccess,
  mountObservabilityRoutes,
  type ObservabilityRouteAccessOptions,
  observabilityPermission,
} from "./observabilityRouteAccess";

const BASE_PATH = "/ai/observability";

export interface ObservabilityReviewRouteOptions extends ObservabilityRouteAccessOptions {
  store: LocalReviewStore;
}

const queryRecord = z.record(z.string(), z.unknown()).default({});
const bodyRecord = z.record(z.string(), z.unknown()).default({});

export const addObservabilityReviewRoutes = (
  router: express.Application,
  options: ObservabilityReviewRouteOptions
): void => {
  const allow = (action: string) => [
    observabilityPermission(options.accessControl, {action, resource: "aiReview"}),
  ];

  const openApiOptions = options.openApi ? {openApi: options.openApi} : {};
  const builder = (): ReturnType<typeof createOpenApiBuilder> => {
    return createOpenApiBuilder(openApiOptions as Parameters<typeof createOpenApiBuilder>[0]);
  };
  const docs: Record<string, express.RequestHandler> = {
    [`GET ${BASE_PATH}/review`]: builder()
      .withTags(["observability"])
      .withSummary("List the review queue")
      .withResponse(200, {data: {type: "array"}})
      .build(),
    [`GET ${BASE_PATH}/review/:id`]: builder()
      .withTags(["observability"])
      .withSummary("Get a review item")
      .withPathParameter("id", {type: "string"})
      .withResponse(200, {data: {type: "object"}})
      .build(),
    [`POST ${BASE_PATH}/review/:id`]: builder()
      .withTags(["observability"])
      .withSummary("Submit, skip, or assign a review item")
      .withPathParameter("id", {type: "string"})
      .withResponse(200, {data: {type: "object"}})
      .build(),
    [`POST ${BASE_PATH}/traces/review`]: builder()
      .withTags(["observability"])
      .withSummary("Enqueue traces for human review")
      .withResponse(201, {data: {type: "array"}})
      .build(),
  };

  const table = defineRoutes(BASE_PATH, {
    "GET /review": {
      handler: async ({query}) => {
        const status = query.status as ReviewStatus | undefined;
        const batchId = typeof query.batchId === "string" ? query.batchId : undefined;
        return reply(200, {...(await options.store.list(status, {batchId})), more: false});
      },
      permissions: allow("list"),
      query: queryRecord,
    },
    "GET /review/:id": {
      handler: async ({params}) => options.store.getDetail(params.id),
      permissions: allow("read"),
    },
    "POST /review/:id": {
      body: bodyRecord,
      handler: async ({body: raw, params, user}) => {
        const body = raw as {
          action?: "assign" | "skip" | "submit";
          assigneeId?: string;
          comment?: string;
          scores?: Record<string, boolean | number | string>;
        };
        // The permission depends on the action in the body, so the route checks it here.
        await assertObservabilityRouteAccess(
          user,
          options.accessControl,
          body.action === "assign"
            ? {action: "assign", resource: "aiReview"}
            : {action: "score", resource: "aiReview"}
        );
        if (body.action === "submit") {
          await options.store.submit({
            comment: body.comment,
            id: params.id,
            scores: body.scores ?? {},
            sinks: getObservabilityApp()?.scoreSinks ?? [],
            userId: user?._id ? String(user._id) : undefined,
          });
        } else if (body.action === "skip") {
          await options.store.skip(params.id);
        } else if (body.action === "assign") {
          if (!body.assigneeId) {
            throw new APIError({status: 400, title: "assigneeId is required"});
          }
          await options.store.assign(params.id, body.assigneeId);
        } else {
          throw new APIError({status: 400, title: "action must be submit, skip, or assign"});
        }
        return options.store.getDetail(params.id);
      },
      // The shell check only; `assertObservabilityRouteAccess` adds the action's permission.
      permissions: [observabilityPermission(options.accessControl)],
    },
    "POST /traces/review": {
      body: bodyRecord,
      handler: async ({body: raw}) => {
        const body = raw as {evaluatorId?: string; reason?: "manual"; traceIds?: string[]};
        if (!body.evaluatorId || !body.traceIds) {
          throw new APIError({status: 400, title: "evaluatorId and traceIds are required"});
        }
        return options.store.enqueue({
          evaluatorId: body.evaluatorId,
          reason: body.reason ?? "manual",
          traceIds: body.traceIds,
        });
      },
      permissions: allow("assign"),
      status: 201,
    },
  });
  mountObservabilityRoutes(router, table, [], docs);
};
