import {APIError, createOpenApiBuilder, defineRoutes, Permissions, reply, z} from "@terreno/api";
import type express from "express";
import {FEEDBACK_SIGNALS, recordTraceFeedback, type TraceFeedbackInput} from "../feedback";
import {
  DEFAULT_TRACE_LIST_SORT,
  type LocalTraceStore,
  parseTraceListSort,
  TRACE_LIST_SORT_KEYS,
  type TraceRangeFilters,
} from "../local/traceStore";
import {getObservabilityApp} from "../observabilityAppRegistry";
import type {ScoreRecord, ScoreSink} from "../types";
import {
  mountObservabilityRoutes,
  type ObservabilityRouteAccessOptions,
  observabilityPermission,
} from "./observabilityRouteAccess";

const BASE_PATH = "/ai/observability";

export interface ObservabilityTraceRouteOptions extends ObservabilityRouteAccessOptions {
  store: LocalTraceStore;
}

/** Query names for each range: `<key>Min` and `<key>Max`, e.g. `costMin`, `latencyMsMax`. */
const RANGE_QUERY_KEYS = ["cost", "latencyMs", "inputTokens", "outputTokens"] as const;

const parseBound = (value: unknown, label: string): number | undefined => {
  if (value === undefined || value === "") {
    return undefined;
  }
  const parsed = typeof value === "string" ? Number(value) : Number.NaN;
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new APIError({status: 400, title: `${label} must be a non-negative number`});
  }
  return parsed;
};

/**
 * Reads the cost, latency, and token range query parameters. Each side is optional, so a
 * single bound filters "more than" or "less than" on its own.
 *
 * @returns The ranges that were supplied, or undefined when none were
 */
const parseRanges = (query: Record<string, unknown>): TraceRangeFilters | undefined => {
  const ranges: TraceRangeFilters = {};
  for (const key of RANGE_QUERY_KEYS) {
    const min = parseBound(query[`${key}Min`], `${key}Min`);
    const max = parseBound(query[`${key}Max`], `${key}Max`);
    if (min !== undefined || max !== undefined) {
      ranges[key] = {...(min === undefined ? {} : {min}), ...(max === undefined ? {} : {max})};
    }
  }
  return Object.keys(ranges).length > 0 ? ranges : undefined;
};

const parseBoolean = (value: unknown): boolean | undefined => {
  if (value === undefined) {
    return undefined;
  }
  if (value === true || value === "true") {
    return true;
  }
  if (value === false || value === "false") {
    return false;
  }
  throw new APIError({status: 400, title: "boolean query must be true or false"});
};

const parsePromptVersion = (value: unknown, prompt?: string | string[]): number | undefined => {
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new APIError({status: 400, title: "promptVersion must be a positive integer"});
  }
  if (!prompt || prompt.length === 0) {
    throw new APIError({status: 400, title: "prompt is required when promptVersion is set"});
  }
  return parsed;
};

const parsePrompt = (value: unknown): string | string[] | undefined => {
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) {
    return value as string[];
  }
  if (value === undefined) {
    return undefined;
  }
  throw new APIError({status: 400, title: "prompt must be a string or a list of strings"});
};

const parseSort = (value: unknown): string | undefined => {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new APIError({status: 400, title: "Unknown trace sort key"});
  }
  // Validate here so a bad key fails before the store runs any query.
  parseTraceListSort(value);
  return value;
};

const parseThumbs = (value: unknown): "down" | "up" | undefined => {
  if (value === undefined) {
    return undefined;
  }
  if (value === "up" || value === "down") {
    return value;
  }
  throw new APIError({status: 400, title: "thumbs must be up or down"});
};

const parseSignal = (value: unknown): string | undefined => {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value === "string" && (FEEDBACK_SIGNALS as readonly string[]).includes(value)) {
    return value;
  }
  throw new APIError({
    status: 400,
    title: `signal must be one of ${FEEDBACK_SIGNALS.join(", ")}`,
  });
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

export const addObservabilityTraceRoutes = (
  router: express.Application,
  options: ObservabilityTraceRouteOptions
): void => {
  const allow = (resource: string, action: string) => [
    observabilityPermission(options.accessControl, {action, resource}),
  ];

  const openApiOptions = options.openApi ? {openApi: options.openApi} : {};
  const builder = (): ReturnType<typeof createOpenApiBuilder> => {
    return createOpenApiBuilder(openApiOptions as Parameters<typeof createOpenApiBuilder>[0]);
  };
  const docs: Record<string, express.RequestHandler> = {
    [`GET ${BASE_PATH}/traces`]: builder()
      .withTags(["observability"])
      .withSummary("List observability traces")
      .withQueryParameter("prompt", {type: "string"}, {required: false})
      .withQueryParameter("promptVersion", {type: "number"}, {required: false})
      .withQueryParameter("scope", {type: "string"}, {required: false})
      .withQueryParameter("tag", {type: "string"}, {required: false})
      .withQueryParameter("thumbs", {enum: ["up", "down"], type: "string"}, {required: false})
      .withQueryParameter(
        "signal",
        {enum: [...FEEDBACK_SIGNALS], type: "string"},
        {required: false}
      )
      .withQueryParameter("hasComment", {type: "boolean"}, {required: false})
      .withQueryParameter("costMin", {type: "number"}, {required: false})
      .withQueryParameter("costMax", {type: "number"}, {required: false})
      .withQueryParameter("latencyMsMin", {type: "number"}, {required: false})
      .withQueryParameter("latencyMsMax", {type: "number"}, {required: false})
      .withQueryParameter("inputTokensMin", {type: "number"}, {required: false})
      .withQueryParameter("inputTokensMax", {type: "number"}, {required: false})
      .withQueryParameter("outputTokensMin", {type: "number"}, {required: false})
      .withQueryParameter("outputTokensMax", {type: "number"}, {required: false})
      .withQueryParameter(
        "sort",
        {
          enum: TRACE_LIST_SORT_KEYS.flatMap((key) => [key, `-${key}`]),
          type: "string",
        },
        {
          description: `Sort column, \`-\` prefix for descending. Defaults to \`${DEFAULT_TRACE_LIST_SORT}\`.`,
          required: false,
        }
      )
      .withResponse(200, {data: {type: "array"}})
      .build(),
    [`GET ${BASE_PATH}/traces/:id`]: builder()
      .withTags(["observability"])
      .withSummary("Get an observability trace")
      .withPathParameter("id", {type: "string"})
      .withResponse(200, {data: {type: "object"}})
      .build(),
    [`POST ${BASE_PATH}/traces/:id/feedback`]: builder()
      .withTags(["observability"])
      .withSummary("Record the trace owner's feedback on an AI output")
      .withDescription(
        "Thumbs (with an optional comment), outcome class, a passive signal, or flag-for-dataset. " +
          "Only the trace's own user may call it."
      )
      .withPathParameter("id", {type: "string"})
      .withRequestBody({
        comment: {
          description: "Free-text comment attached to the thumbs or outcome score (≤ 2000 chars)",
          type: "string",
        },
        flagDataset: {description: "Flag the trace as a dataset candidate", type: "boolean"},
        outcome: {enum: ["tp", "fp", "tn", "fn"], type: "string"},
        signal: {enum: [...FEEDBACK_SIGNALS], type: "string"},
        thumbs: {
          // `null` clears the vote. The request validator checks enum membership even for a
          // nullable field, so null must be listed (the builder's types only allow strings).
          enum: ["up", "down", null] as unknown as string[],
          nullable: true,
          type: "string",
        },
      })
      .withResponse(200, {
        data: {
          properties: {
            flaggedForDataset: {type: "boolean"},
            reviewItemId: {type: "string"},
            scores: {items: {type: "object"}, type: "array"},
            traceId: {type: "string"},
          },
          type: "object",
        },
      })
      .build(),
    [`POST ${BASE_PATH}/traces/:id/scores`]: builder()
      .withTags(["observability"])
      .withSummary("Add a score to a trace")
      .withPathParameter("id", {type: "string"})
      .withResponse(201, {data: {type: "object"}})
      .build(),
  };

  const table = defineRoutes(BASE_PATH, {
    "GET /traces": {
      handler: async ({query}) => {
        const prompt = parsePrompt(query.prompt);
        const listed = await options.store.list({
          flaggedForDataset: parseBoolean(query.flaggedForDataset),
          from: typeof query.from === "string" ? query.from : undefined,
          hasComment: parseBoolean(query.hasComment),
          hasScore: parseBoolean(query.hasScore),
          limit: parsePositiveInt(query.limit, 20),
          page: parsePositiveInt(query.page, 1),
          prompt,
          promptVersion: parsePromptVersion(query.promptVersion, prompt),
          ranges: parseRanges(query),
          scope: typeof query.scope === "string" ? query.scope : undefined,
          sensitive: parseBoolean(query.sensitive),
          sessionId: typeof query.sessionId === "string" ? query.sessionId : undefined,
          signal: parseSignal(query.signal),
          sort: parseSort(query.sort),
          status: query.status === "ok" || query.status === "error" ? query.status : undefined,
          tag: typeof query.tag === "string" ? query.tag : undefined,
          thumbs: parseThumbs(query.thumbs),
          to: typeof query.to === "string" ? query.to : undefined,
          userId: typeof query.userId === "string" ? query.userId : undefined,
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
      permissions: allow("aiTrace", "list"),
      query: queryRecord,
    },
    "GET /traces/:id": {
      handler: async ({params}) => options.store.getDetail(params.id),
      permissions: allow("aiTrace", "read"),
    },
    // End-user feedback: authenticated and owner-only, so it skips the admin observability
    // permission every other route here uses. Thumbs (with an optional comment), outcome class,
    // a passive signal, or flag-for-dataset; `thumbs: null` clears the vote.
    "POST /traces/:id/feedback": {
      body: bodyRecord,
      handler: async ({body, params, user}) => {
        const caller = user as {_id?: unknown; admin?: boolean} | undefined;
        return recordTraceFeedback({
          input: body as TraceFeedbackInput,
          traceId: params.id,
          user: {admin: caller?.admin, id: String(caller?._id)},
        });
      },
      permissions: [Permissions.IsAuthenticated],
    },
    "POST /traces/:id/scores": {
      body: bodyRecord,
      handler: async ({body: raw, params}) => {
        await options.store.getDetail(params.id);
        const body = raw as Partial<ScoreRecord>;
        if (!body.name || body.value === undefined || !body.dataType || !body.source) {
          throw new APIError({
            status: 400,
            title: "name, value, dataType, and source are required",
          });
        }
        const score: ScoreRecord = {
          comment: body.comment,
          confidence: body.confidence,
          dataType: body.dataType,
          name: body.name,
          source: body.source,
          spanId: body.spanId,
          traceId: params.id,
          value: body.value,
        };
        const sinks: ScoreSink[] = getObservabilityApp()?.scoreSinks ?? [];
        if (sinks.length === 0) {
          await options.store.exportScore(score);
        } else {
          const results = await Promise.allSettled(sinks.map((sink) => sink.export(score)));
          for (const result of results) {
            if (result.status === "rejected") {
              throw result.reason;
            }
          }
        }
        return score;
      },
      permissions: allow("aiReview", "score"),
      status: 201,
    },
  });
  mountObservabilityRoutes(router, table, [], docs);
};
