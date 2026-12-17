import {APIError, createOpenApiBuilder, defineRoutes, Permissions, reply} from "@terreno/api";
import type express from "express";
import {DateTime} from "luxon";

import {AIRequest} from "../models/aiRequest";
import {mountObservabilityRoutes} from "../observability/routes/observabilityRouteAccess";
import type {AiRequestsExplorerRouteOptions} from "../types";

const parseRequestTypes = (raw: unknown): string[] => {
  if (Array.isArray(raw)) {
    return raw.flatMap((item) => parseRequestTypes(item));
  }
  if (typeof raw !== "string") {
    return [];
  }
  return raw
    .split(",")
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
};

export const addAiRequestsExplorerRoutes = (
  router: express.Router,
  options?: AiRequestsExplorerRouteOptions
): void => {
  const table = defineRoutes("", {
    "GET /aiRequestsExplorer": {
      handler: async (ctx) => {
        const query = (ctx.query ?? {}) as Record<string, unknown>;
        const user = ctx.user as {admin?: boolean} | undefined;
        if (!user?.admin) {
          throw new APIError({status: 403, title: "Admin access required"});
        }

        const page = Math.max(1, Number.parseInt(query.page as string, 10) || 1);
        const limit = Math.min(100, Math.max(1, Number.parseInt(query.limit as string, 10) || 20));
        const skip = (page - 1) * limit;

        const match: Record<string, unknown> & {created?: {$gte?: Date; $lte?: Date}} = {
          deleted: {$ne: true},
        };

        const requestTypes = parseRequestTypes(query.requestType);
        if (requestTypes.length === 1) {
          match.requestType = {$eq: requestTypes[0]};
        } else if (requestTypes.length > 1) {
          match.requestType = {$in: requestTypes};
        }
        const model: unknown = query.model;
        if (typeof model === "string") {
          if (model) {
            match.aiModel = {$eq: model};
          }
        } else if (model !== undefined) {
          throw new APIError({status: 400, title: "model must be a string"});
        }
        if (query.startDate || query.endDate) {
          match.created = {};
          if (query.startDate) {
            const startDt = DateTime.fromISO(query.startDate as string, {zone: "utc"});
            if (!startDt.isValid) {
              throw new APIError({
                status: 400,
                title: "Invalid startDate format (expected ISO 8601)",
              });
            }
            match.created.$gte = startDt.toJSDate();
          }
          if (query.endDate) {
            const endDt = DateTime.fromISO(query.endDate as string, {zone: "utc"});
            if (!endDt.isValid) {
              throw new APIError({
                status: 400,
                title: "Invalid endDate format (expected ISO 8601)",
              });
            }
            match.created.$lte = endDt.toJSDate();
          }
        }

        const [results, totalCount] = await Promise.all([
          AIRequest.aggregate([
            {$match: match},
            {$sort: {created: -1}},
            {$skip: skip},
            {$limit: limit},
            {
              $lookup: {
                as: "user",
                foreignField: "_id",
                from: "users",
                localField: "userId",
              },
            },
            {$unwind: {path: "$user", preserveNullAndEmptyArrays: true}},
            {
              $project: {
                aiModel: 1,
                created: 1,
                error: 1,
                prompt: {$substrCP: ["$prompt", 0, 200]},
                requestType: 1,
                response: {$substrCP: [{$ifNull: ["$response", ""]}, 0, 200]},
                responseTime: 1,
                tokensUsed: 1,
                "user.email": 1,
                "user.name": 1,
                userId: 1,
              },
            },
          ]),
          AIRequest.countDocuments(match),
        ]);

        // The page envelope is the body; `data` is already its list.
        return reply(200, {
          data: results,
          limit,
          more: skip + limit < totalCount,
          page,
          total: totalCount,
        });
      },
      permissions: [Permissions.IsAuthenticated],
    },
  });
  mountObservabilityRoutes(router, table, [], {
    "GET /aiRequestsExplorer": createOpenApiBuilder(options?.openApiOptions ?? {})
      .withTags(["admin"])
      .withSummary("List AI requests (admin only)")
      .withQueryParameter("page", {type: "number"}, {required: false})
      .withQueryParameter("limit", {type: "number"}, {required: false})
      .withQueryParameter("requestType", {type: "string"}, {required: false})
      .withQueryParameter("model", {type: "string"}, {required: false})
      .withQueryParameter("startDate", {type: "string"}, {required: false})
      .withQueryParameter("endDate", {type: "string"}, {required: false})
      .withResponse(200, {
        data: {items: {type: "object"}, type: "array"},
        limit: {type: "number"},
        more: {type: "boolean"},
        page: {type: "number"},
        total: {type: "number"},
      })
      .build(),
  });
};
