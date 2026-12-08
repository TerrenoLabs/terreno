import {APIError, createOpenApiBuilder, defineRoutes} from "@terreno/api";
import type express from "express";
import {getObservabilityApp} from "../observabilityAppRegistry";
import {resolveObservabilityPermissions} from "../permissions";
import {buildObservabilityStatus} from "../status";
import {
  mountObservabilityRoutes,
  type ObservabilityRouteAccessOptions,
  observabilityPermission,
} from "./observabilityRouteAccess";

const BASE_PATH = "/ai/observability";

export interface ObservabilityStatusRouteOptions extends ObservabilityRouteAccessOptions {}

export const addObservabilityStatusRoutes = (
  router: express.Application,
  options: ObservabilityStatusRouteOptions = {}
): void => {
  const openApiOptions = options.openApi ? {openApi: options.openApi} : {};
  const builder = (): ReturnType<typeof createOpenApiBuilder> => {
    return createOpenApiBuilder(openApiOptions as Parameters<typeof createOpenApiBuilder>[0]);
  };
  const docs: Record<string, express.RequestHandler> = {
    [`GET ${BASE_PATH}/status`]: builder()
      .withTags(["observability"])
      .withSummary("Observability plugin status for admin chrome")
      .withResponse(200, {data: {type: "object"}})
      .build(),
  };

  const table = defineRoutes(BASE_PATH, {
    "GET /status": {
      handler: async ({user}) => {
        const app = getObservabilityApp();
        if (!app) {
          throw new APIError({status: 503, title: "ObservabilityApp is not registered"});
        }
        const permissions = await resolveObservabilityPermissions({
          accessControl: options.accessControl,
          user,
        });
        return buildObservabilityStatus(app, permissions);
      },
      permissions: [observabilityPermission(options.accessControl)],
    },
  });
  mountObservabilityRoutes(router, table, [], docs);
};
