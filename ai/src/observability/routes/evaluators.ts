import {APIError, createOpenApiBuilder, defineRoutes, reply, z} from "@terreno/api";
import type express from "express";

import {EVALUATOR_TEMPLATES} from "../evaluatorTemplates";
import type {EvaluatorWriteInput, LocalEvaluatorStore} from "../local/evaluatorStore";
import {
  mountObservabilityRoutes,
  type ObservabilityRouteAccessOptions,
  observabilityPermission,
} from "./observabilityRouteAccess";

const BASE_PATH = "/ai/observability";

export interface ObservabilityEvaluatorRouteOptions extends ObservabilityRouteAccessOptions {
  store: LocalEvaluatorStore;
}

const writeFromBody = (
  body: Record<string, unknown>,
  mode: "create" | "update"
): Partial<EvaluatorWriteInput> => {
  const input: Partial<EvaluatorWriteInput> = {};
  if (typeof body.name === "string") {
    input.name = body.name;
  }
  if (body.target) {
    input.target = body.target as EvaluatorWriteInput["target"];
  }
  if (body.type) {
    input.type = body.type as EvaluatorWriteInput["type"];
  }
  if (Array.isArray(body.dimensions)) {
    input.dimensions = body.dimensions as EvaluatorWriteInput["dimensions"];
  }
  if (body.runModes) {
    input.runModes = body.runModes as EvaluatorWriteInput["runModes"];
  }
  if (typeof body.instructions === "string") {
    input.instructions = body.instructions;
  }
  if (typeof body.description === "string") {
    input.description = body.description;
  }
  if (typeof body.confidenceAlertBelow === "number") {
    input.confidenceAlertBelow = body.confidenceAlertBelow;
  }
  if (typeof body.judgePromptName === "string") {
    input.judgePromptName = body.judgePromptName;
  }
  if (body.assertion && typeof body.assertion === "object") {
    input.assertion = body.assertion as EvaluatorWriteInput["assertion"];
  }
  if (mode === "create") {
    return {
      ...input,
      dimensions: input.dimensions ?? [],
      name: input.name ?? "",
      // TODO: enable generation span and dataset item targets.
      target: input.target ?? "full trace",
      type: input.type ?? "human",
    };
  }
  return input;
};

const bodySchema = z.record(z.string(), z.unknown()).default({});

export const addObservabilityEvaluatorRoutes = (
  router: express.Application,
  options: ObservabilityEvaluatorRouteOptions
): void => {
  const allow = (action: string) => [
    observabilityPermission(options.accessControl, {action, resource: "aiEvaluator"}),
  ];

  const openApiOptions = options.openApi ? {openApi: options.openApi} : {};
  const builder = (): ReturnType<typeof createOpenApiBuilder> => {
    return createOpenApiBuilder(openApiOptions as Parameters<typeof createOpenApiBuilder>[0]);
  };
  const docs: Record<string, express.RequestHandler> = {
    [`DELETE ${BASE_PATH}/evaluators/:id`]: builder()
      .withTags(["observability"])
      .withSummary("Delete an evaluator")
      .withPathParameter("id", {type: "string"})
      .withResponse(204, {})
      .build(),
    [`GET ${BASE_PATH}/evaluators`]: builder()
      .withTags(["observability"])
      .withSummary("List evaluators")
      .withResponse(200, {data: {type: "array"}})
      .build(),
    [`GET ${BASE_PATH}/evaluators/:id`]: builder()
      .withTags(["observability"])
      .withSummary("Get an evaluator")
      .withPathParameter("id", {type: "string"})
      .withResponse(200, {data: {type: "object"}})
      .build(),
    [`GET ${BASE_PATH}/evaluators/templates`]: builder()
      .withTags(["observability"])
      .withSummary("List seeded evaluator templates")
      .withResponse(200, {data: {type: "array"}})
      .build(),
    [`PATCH ${BASE_PATH}/evaluators/:id`]: builder()
      .withTags(["observability"])
      .withSummary("Update an evaluator")
      .withPathParameter("id", {type: "string"})
      .withResponse(200, {data: {type: "object"}})
      .build(),
    [`POST ${BASE_PATH}/evaluators`]: builder()
      .withTags(["observability"])
      .withSummary("Create an evaluator")
      .withResponse(201, {data: {type: "object"}})
      .build(),
    [`POST ${BASE_PATH}/evaluators/templates/:name`]: builder()
      .withTags(["observability"])
      .withSummary("Install a seeded evaluator template")
      .withPathParameter("name", {type: "string"})
      .withResponse(201, {data: {type: "object"}})
      .build(),
  };

  const table = defineRoutes(BASE_PATH, {
    "DELETE /evaluators/:id": {
      handler: async ({params}) => {
        await options.store.remove(params.id);
        return reply(204);
      },
      permissions: allow("delete"),
    },
    "GET /evaluators": {
      handler: async () => options.store.list(),
      permissions: allow("list"),
    },
    "GET /evaluators/:id": {
      handler: async ({params}) => options.store.get(params.id),
      permissions: allow("read"),
    },
    "GET /evaluators/templates": {
      handler: async () => EVALUATOR_TEMPLATES,
      permissions: allow("list"),
    },
    "PATCH /evaluators/:id": {
      body: bodySchema,
      handler: async ({body, params}) =>
        options.store.update(params.id, writeFromBody(body, "update")),
      permissions: allow("update"),
    },
    "POST /evaluators": {
      body: bodySchema,
      handler: async ({body}) => {
        const input = writeFromBody(body, "create") as EvaluatorWriteInput;
        // TODO: enable generation span and dataset item targets.
        if (input.target !== "full trace") {
          throw new APIError({
            status: 400,
            title: "Only full trace evaluators are supported",
          });
        }
        return options.store.create(input);
      },
      permissions: allow("create"),
      status: 201,
    },
    "POST /evaluators/templates/:name": {
      handler: async ({params}) => options.store.installTemplate(params.name),
      permissions: allow("create"),
      status: 201,
    },
  });
  mountObservabilityRoutes(router, table, [], docs);
};
