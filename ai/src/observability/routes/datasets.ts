import {APIError, createOpenApiBuilder, defineRoutes, reply, z} from "@terreno/api";
import express from "express";

import {
  type DatasetItemWriteInput,
  type DatasetWriteInput,
  type LocalDatasetStore,
  throwOnDatasetImportErrors,
} from "../local/datasetStore";
import {
  mountObservabilityRoutes,
  type ObservabilityRouteAccessOptions,
  observabilityPermission,
} from "./observabilityRouteAccess";

const BASE_PATH = "/ai/observability";

export interface ObservabilityDatasetRouteOptions extends ObservabilityRouteAccessOptions {
  store: LocalDatasetStore;
}

// The store validates dataset and item bodies, so the route passes them through untouched and
// names the shape the store expects at each call.
const passThroughBody = z.unknown();

const importBody = z.unknown();

const addTracesBody = z
  .object({
    datasetId: z.string().optional(),
    traceId: z.string().optional(),
    traceIds: z.array(z.string()).optional(),
  })
  .passthrough()
  .default({});

export const addObservabilityDatasetRoutes = (
  router: express.Application,
  options: ObservabilityDatasetRouteOptions
): void => {
  const allow = (action: string) => [
    observabilityPermission(options.accessControl, {action, resource: "aiDataset"}),
  ];

  const openApiOptions = options.openApi ? {openApi: options.openApi} : {};
  const builder = (): ReturnType<typeof createOpenApiBuilder> => {
    return createOpenApiBuilder(openApiOptions as Parameters<typeof createOpenApiBuilder>[0]);
  };
  const docs: Record<string, express.RequestHandler> = {
    [`DELETE ${BASE_PATH}/datasets/:id`]: builder()
      .withTags(["observability"])
      .withSummary("Delete a dataset")
      .withPathParameter("id", {type: "string"})
      .withResponse(204, {})
      .build(),
    [`DELETE ${BASE_PATH}/datasets/:id/items/:itemId`]: builder()
      .withTags(["observability"])
      .withSummary("Delete a dataset item")
      .withPathParameter("id", {type: "string"})
      .withPathParameter("itemId", {type: "string"})
      .withResponse(204, {})
      .build(),
    [`GET ${BASE_PATH}/datasets`]: builder()
      .withTags(["observability"])
      .withSummary("List datasets")
      .withResponse(200, {})
      .build(),
    [`GET ${BASE_PATH}/datasets/:id`]: builder()
      .withTags(["observability"])
      .withSummary("Get a dataset")
      .withPathParameter("id", {type: "string"})
      .withResponse(200, {})
      .build(),
    [`GET ${BASE_PATH}/datasets/:id/items`]: builder()
      .withTags(["observability"])
      .withSummary("List dataset items")
      .withPathParameter("id", {type: "string"})
      .withResponse(200, {})
      .build(),
    [`PATCH ${BASE_PATH}/datasets/:id`]: builder()
      .withTags(["observability"])
      .withSummary("Update a dataset")
      .withPathParameter("id", {type: "string"})
      .withResponse(200, {})
      .build(),
    [`PATCH ${BASE_PATH}/datasets/:id/items/:itemId`]: builder()
      .withTags(["observability"])
      .withSummary("Update a dataset item")
      .withPathParameter("id", {type: "string"})
      .withPathParameter("itemId", {type: "string"})
      .withResponse(200, {})
      .build(),
    [`POST ${BASE_PATH}/datasets`]: builder()
      .withTags(["observability"])
      .withSummary("Create a dataset")
      .withResponse(201, {})
      .build(),
    [`POST ${BASE_PATH}/datasets/:id/import`]: builder()
      .withTags(["observability"])
      .withSummary("Import dataset items from JSON or CSV")
      .withPathParameter("id", {type: "string"})
      .withResponse(200, {})
      .build(),
    [`POST ${BASE_PATH}/datasets/:id/items`]: builder()
      .withTags(["observability"])
      .withSummary("Create a dataset item")
      .withPathParameter("id", {type: "string"})
      .withResponse(201, {})
      .build(),
    [`POST ${BASE_PATH}/traces/add-to-dataset`]: builder()
      .withTags(["observability"])
      .withSummary("Copy one or many traces into a dataset")
      .withResponse(201, {})
      .build(),
  };

  const table = defineRoutes(BASE_PATH, {
    "DELETE /datasets/:id": {
      handler: async ({params}) => {
        await options.store.remove(params.id);
        return reply(204);
      },
      permissions: allow("delete"),
    },
    "DELETE /datasets/:id/items/:itemId": {
      handler: async ({params}) => {
        await options.store.removeItem(params.id, params.itemId);
        return reply(204);
      },
      permissions: allow("delete"),
    },
    "GET /datasets": {
      handler: async () => options.store.list(),
      permissions: allow("list"),
    },
    "GET /datasets/:id": {
      handler: async ({params}) => options.store.get(params.id),
      permissions: allow("read"),
    },
    "GET /datasets/:id/items": {
      handler: async ({params}) => options.store.listItems(params.id),
      permissions: allow("read"),
    },
    "PATCH /datasets/:id": {
      body: passThroughBody,
      handler: async ({body, params}) =>
        options.store.update(params.id, body as Partial<DatasetWriteInput>),
      permissions: allow("update"),
    },
    "PATCH /datasets/:id/items/:itemId": {
      body: passThroughBody,
      handler: async ({body, params}) =>
        options.store.updateItem(params.id, params.itemId, body as Partial<DatasetItemWriteInput>),
      permissions: allow("update"),
    },
    "POST /datasets": {
      body: passThroughBody,
      handler: async ({body}) => options.store.create(body as DatasetWriteInput),
      permissions: allow("create"),
      status: 201,
    },
    "POST /datasets/:id/import": {
      body: importBody,
      handler: async ({body, headers, params}) => {
        const contentType = headers["content-type"] ?? "";
        if (contentType.includes("text/csv")) {
          const content = typeof body === "string" ? body : String(body ?? "");
          const data = await options.store.importCsv(params.id, content);
          throwOnDatasetImportErrors(data);
          return data;
        }
        const parsed = (body ?? {}) as {content?: string; format?: string; rows?: unknown};
        if (parsed.format === "csv") {
          if (!parsed.content) {
            throw new APIError({status: 400, title: "CSV import requires content"});
          }
          const data = await options.store.importCsv(params.id, parsed.content);
          throwOnDatasetImportErrors(data);
          return data;
        }
        const data = await options.store.importJson(params.id, parsed.rows ?? parsed);
        throwOnDatasetImportErrors(data);
        return data;
      },
      permissions: allow("update"),
    },
    "POST /datasets/:id/items": {
      body: passThroughBody,
      handler: async ({body, params}) =>
        options.store.createItem(params.id, body as DatasetItemWriteInput),
      permissions: allow("update"),
      status: 201,
    },
    "POST /traces/add-to-dataset": {
      body: addTracesBody,
      handler: async ({body}) => {
        if (!body.datasetId) {
          throw new APIError({status: 400, title: "datasetId is required"});
        }
        const traceIds = body.traceIds ?? (body.traceId ? [body.traceId] : []);
        if (traceIds.length === 0) {
          throw new APIError({status: 400, title: "traceId or traceIds is required"});
        }
        return options.store.addTracesToDataset({datasetId: body.datasetId, traceIds});
      },
      permissions: allow("update"),
      status: 201,
    },
  });
  // CSV imports arrive as text, which the app's JSON parser leaves alone.
  mountObservabilityRoutes(
    router,
    table,
    [
      {
        handler: express.text({type: ["text/csv", "text/plain"]}),
        path: `${BASE_PATH}/datasets/:id/import`,
      },
    ],
    docs
  );
};
