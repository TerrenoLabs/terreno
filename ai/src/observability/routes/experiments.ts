import {APIError, createOpenApiBuilder, defineRoutes, reply, z} from "@terreno/api";
import type express from "express";

import {EXPERIMENT_LIST_DEFAULT_LIMIT, type LocalExperimentRunner} from "../local/experimentRunner";
import {
  mountObservabilityRoutes,
  type ObservabilityRouteAccessOptions,
  observabilityPermission,
} from "./observabilityRouteAccess";

const BASE_PATH = "/ai/observability";

export interface ObservabilityExperimentRouteOptions extends ObservabilityRouteAccessOptions {
  runner: LocalExperimentRunner;
}

const parseOptionalPromptName = (value: unknown): string | undefined => {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  return trimmed;
};

const parseKind = (value: unknown): "judge" | "prompt" | undefined => {
  if (value === undefined || value === "") {
    return undefined;
  }
  if (value !== "judge" && value !== "prompt") {
    throw new APIError({status: 400, title: "kind must be prompt or judge"});
  }
  return value;
};

const parsePositiveInt = (value: unknown, fallback: number): number => {
  if (value === undefined) {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new APIError({status: 400, title: "page and limit must be positive integers"});
  }
  return parsed;
};

const queryRecord = z.record(z.string(), z.unknown()).default({});
const bodyRecord = z.record(z.string(), z.unknown()).default({});

export const addObservabilityExperimentRoutes = (
  router: express.Application,
  options: ObservabilityExperimentRouteOptions
): void => {
  const allow = (action: string) => [
    observabilityPermission(options.accessControl, {action, resource: "aiExperiment"}),
  ];

  const openApiOptions = options.openApi ? {openApi: options.openApi} : {};
  const builder = (): ReturnType<typeof createOpenApiBuilder> => {
    return createOpenApiBuilder(openApiOptions as Parameters<typeof createOpenApiBuilder>[0]);
  };
  const docs: Record<string, express.RequestHandler> = {
    [`GET ${BASE_PATH}/experiments`]: builder()
      .withTags(["observability"])
      .withSummary("List experiments")
      .withQueryParameter("promptName", {type: "string"}, {required: false})
      .withQueryParameter("kind", {enum: ["judge", "prompt"], type: "string"}, {required: false})
      .withQueryParameter("page", {type: "number"}, {required: false})
      .withQueryParameter("limit", {type: "number"}, {required: false})
      .withResponse(200, {})
      .build(),
    [`GET ${BASE_PATH}/experiments/:id`]: builder()
      .withTags(["observability"])
      .withSummary("Get experiment detail")
      .withPathParameter("id", {type: "string"})
      .withResponse(200, {})
      .build(),
    [`POST ${BASE_PATH}/experiments`]: builder()
      .withTags(["observability"])
      .withSummary("Create a prompt comparison or judge calibration experiment")
      .withResponse(201, {})
      .build(),
    [`POST ${BASE_PATH}/experiments/:id/promote`]: builder()
      .withTags(["observability"])
      .withSummary("Promote a passing experiment version to production")
      .withPathParameter("id", {type: "string"})
      .withResponse(200, {})
      .build(),
    [`POST ${BASE_PATH}/experiments/estimate`]: builder()
      .withTags(["observability"])
      .withSummary("Estimate experiment cost and runtime")
      .withResponse(200, {})
      .build(),
  };

  const table = defineRoutes(BASE_PATH, {
    "GET /experiments": {
      handler: async ({query}) => {
        const listed = await options.runner.list({
          kind: parseKind(query.kind),
          limit: parsePositiveInt(query.limit, EXPERIMENT_LIST_DEFAULT_LIMIT),
          page: parsePositiveInt(query.page, 1),
          promptName: parseOptionalPromptName(query.promptName),
        });
        const {limit, page, total} = listed.meta;
        return reply(200, {
          data: listed.data,
          limit,
          more: page * limit < total,
          page,
          total,
        });
      },
      permissions: allow("list"),
      query: queryRecord,
    },
    "GET /experiments/:id": {
      handler: async ({params}) => options.runner.get(params.id),
      permissions: allow("read"),
    },
    "POST /experiments": {
      body: bodyRecord,
      handler: async ({body}) => options.runner.create(body as never),
      permissions: allow("create"),
      status: 201,
    },
    "POST /experiments/:id/promote": {
      body: bodyRecord,
      handler: async ({body, params}) => {
        const experiment = await options.runner.get(params.id);
        const version =
          (body.version as number | undefined) ??
          experiment.versions[experiment.versions.length - 1];
        return options.runner.promote(params.id, version);
      },
      permissions: allow("promote"),
    },
    "POST /experiments/estimate": {
      body: bodyRecord,
      handler: async ({body}) => options.runner.estimate(body as never),
      permissions: allow("create"),
    },
  });
  mountObservabilityRoutes(router, table, [], docs);
};
