import {APIError, createOpenApiBuilder, defineRoutes, z} from "@terreno/api";
import type express from "express";
import {DateTime} from "luxon";
import type mongoose from "mongoose";
import {AIRequest} from "../../models/aiRequest";
import type {
  LocalPromptStore,
  PlaygroundGenerator,
  PromptVersionFields,
} from "../local/promptStore";
import type {
  ModelPrice,
  ObservabilityGenerateClient,
  ObservabilityRequestAiServiceFactory,
} from "../types";
import {
  mountObservabilityRoutes,
  type ObservabilityRouteAccessOptions,
  observabilityPermission,
} from "./observabilityRouteAccess";
import {resolveRequestAiService} from "./requestAiService";

const BASE_PATH = "/ai/observability";

export interface ObservabilityPromptRouteOptions extends ObservabilityRouteAccessOptions {
  aiService?: ObservabilityGenerateClient;
  openApi?: unknown;
  priceMap?: Record<string, ModelPrice>;
  requestAiServiceFactory?: ObservabilityRequestAiServiceFactory;
  store: LocalPromptStore;
}

const asUserId = (user: unknown): mongoose.Types.ObjectId | undefined => {
  if (!user || typeof user !== "object" || !("_id" in user)) {
    return undefined;
  }
  return (user as {_id?: mongoose.Types.ObjectId})._id;
};

const parsePromptVersionQuery = (value: unknown): number | undefined => {
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new APIError({status: 400, title: "promptVersion must be a positive integer"});
  }
  return parsed;
};

const versionFieldsFromBody = (body: Record<string, unknown>): PromptVersionFields => {
  return {
    config: body.config as Record<string, unknown> | undefined,
    inputSchema: body.inputSchema as Record<string, unknown> | undefined,
    outputFieldNotes: body.outputFieldNotes as Record<string, string> | undefined,
    outputSchema: body.outputSchema as Record<string, unknown> | undefined,
    sensitive: body.sensitive as boolean | undefined,
    system: body.system as string | undefined,
    template: body.template as string | undefined,
    type: (body.type as "chat" | "text" | undefined) ?? "text",
    variables: body.variables as PromptVersionFields["variables"],
  };
};

const createPlaygroundGenerator = (aiService: ObservabilityGenerateClient): PlaygroundGenerator => {
  return {
    generate: async ({prompt, systemPrompt, userId}) => {
      const started = DateTime.utc();
      const output = await aiService.generateText({
        prompt,
        skipTrace: true,
        systemPrompt,
        userId,
      });
      const filter: Record<string, unknown> = {};
      if (userId) {
        filter.userId = userId;
      }
      const recent = await AIRequest.find(filter).sort({created: -1}).limit(1);
      const last = recent[0];
      const metadata = (last?.metadata ?? {}) as {inputTokens?: number; outputTokens?: number};
      return {
        inputTokens: metadata.inputTokens,
        latencyMs:
          last?.responseTime ?? DateTime.utc().diff(started, "milliseconds").as("milliseconds"),
        output,
        outputTokens: metadata.outputTokens,
      };
    },
  };
};

const queryRecord = z.record(z.string(), z.unknown()).default({});
const bodyRecord = z.record(z.string(), z.unknown()).default({});

export const addObservabilityPromptRoutes = (
  router: express.Application,
  options: ObservabilityPromptRouteOptions
): void => {
  const allow = (action: string) => [
    observabilityPermission(options.accessControl, {action, resource: "aiPrompt"}),
  ];

  const openApiOptions = options.openApi ? {openApi: options.openApi} : {};
  const builder = (): ReturnType<typeof createOpenApiBuilder> => {
    return createOpenApiBuilder(openApiOptions as Parameters<typeof createOpenApiBuilder>[0]);
  };
  const docs: Record<string, express.RequestHandler> = {
    [`GET ${BASE_PATH}/prompts`]: builder()
      .withTags(["observability"])
      .withSummary("List observability prompts")
      .withQueryParameter("folder", {type: "string"}, {required: false})
      .withQueryParameter("search", {type: "string"}, {required: false})
      .withQueryParameter("include", {type: "string"}, {required: false})
      .withResponse(200, {data: {type: "array"}})
      .build(),
    [`GET ${BASE_PATH}/prompts/:name`]: builder()
      .withTags(["observability"])
      .withSummary("Get an observability prompt")
      .withPathParameter("name", {type: "string"})
      .withQueryParameter("promptVersion", {type: "number"}, {required: false})
      .withResponse(200, {data: {type: "object"}})
      .build(),
    [`POST ${BASE_PATH}/prompts`]: builder()
      .withTags(["observability"])
      .withSummary("Create an observability prompt")
      .withRequestBody({
        description: {required: false, type: "string"},
        folder: {required: true, type: "string"},
        name: {required: true, type: "string"},
      })
      .withResponse(201, {data: {type: "object"}})
      .build(),
    [`POST ${BASE_PATH}/prompts/:name/labels`]: builder()
      .withTags(["observability"])
      .withSummary("Move a prompt label")
      .withPathParameter("name", {type: "string"})
      .withRequestBody({
        label: {required: true, type: "string"},
        version: {required: true, type: "number"},
      })
      .withResponse(200, {data: {type: "object"}})
      .build(),
    [`POST ${BASE_PATH}/prompts/:name/playground`]: builder()
      .withTags(["observability"])
      .withSummary("Compile and run a prompt version once")
      .withPathParameter("name", {type: "string"})
      .withResponse(200, {data: {type: "object"}})
      .build(),
    [`POST ${BASE_PATH}/prompts/:name/versions`]: builder()
      .withTags(["observability"])
      .withSummary("Create the next immutable prompt version")
      .withPathParameter("name", {type: "string"})
      .withResponse(201, {data: {type: "object"}})
      .build(),
  };

  const table = defineRoutes(BASE_PATH, {
    "GET /prompts": {
      handler: async ({query}) => {
        const include = typeof query.include === "string" ? query.include : undefined;
        return options.store.list({
          folder: typeof query.folder === "string" ? query.folder : undefined,
          includeUsage7d: include === "usage7d",
          search: typeof query.search === "string" ? query.search : undefined,
        });
      },
      permissions: allow("list"),
      query: queryRecord,
    },
    "GET /prompts/:name": {
      handler: async ({params, query}) => {
        const promptVersion = parsePromptVersionQuery(query.promptVersion);
        return options.store.getDetail(params.name, {promptVersion});
      },
      permissions: allow("read"),
      query: queryRecord,
    },
    "POST /prompts": {
      body: bodyRecord,
      handler: async ({body}) => {
        return options.store.create({
          ...versionFieldsFromBody(body),
          description: typeof body.description === "string" ? body.description : undefined,
          folder: String(body.folder ?? ""),
          name: String(body.name ?? ""),
          tags: body.tags as string[] | undefined,
        });
      },
      permissions: allow("create"),
      status: 201,
    },
    "POST /prompts/:name/labels": {
      body: bodyRecord,
      handler: async ({body: raw, params}) => {
        const body = raw as {label?: string; version?: number};
        if (!body.label || body.version === undefined) {
          throw new APIError({status: 400, title: "label and version are required"});
        }
        return options.store.moveLabel(params.name, {label: body.label, version: body.version});
      },
      permissions: allow("promote"),
    },
    "POST /prompts/:name/playground": {
      body: bodyRecord,
      handler: async ({body: raw, headers, params, user}) => {
        const body = raw as {
          modelId?: string;
          userPrompt?: string;
          variables?: Record<string, string>;
          version?: number;
        };
        const aiService = resolveRequestAiService({
          aiService: options.aiService,
          headers,
          modelId: body.modelId,
          requestAiServiceFactory: options.requestAiServiceFactory,
        });
        return options.store.runPlayground({
          generator: createPlaygroundGenerator(aiService),
          modelId: aiService.modelId,
          name: params.name,
          priceMap: options.priceMap,
          userId: asUserId(user),
          userPrompt: body.userPrompt,
          variables: body.variables,
          version: body.version,
        });
      },
      permissions: allow("playground"),
    },
    "POST /prompts/:name/versions": {
      body: bodyRecord,
      handler: async ({body, params}) =>
        options.store.createVersion(params.name, versionFieldsFromBody(body)),
      permissions: allow("update"),
      status: 201,
    },
  });
  mountObservabilityRoutes(router, table, [], docs);
};
