import {APIError, asyncHandler, createOpenApiBuilder} from "@terreno/api";
import type express from "express";
import {DateTime} from "luxon";

import {
  DEFAULT_SESSION_LIST_SORT,
  type LocalTraceStore,
  parseSessionListSort,
  SESSION_LIST_SORT_KEYS,
} from "../local/traceStore";
import {
  type ObservabilityRouteAccessOptions,
  observabilityRouteMiddleware,
} from "./observabilityRouteAccess";

const BASE_PATH = "/ai/observability";
const DEFAULT_WINDOW_DAYS = 7;
const MAX_WINDOW_DAYS = 90;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

export interface ObservabilitySessionRouteOptions extends ObservabilityRouteAccessOptions {
  store: LocalTraceStore;
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

const parseInstant = (value: unknown, label: string): DateTime | undefined => {
  if (value === undefined) {
    return undefined;
  }
  const parsed = typeof value === "string" ? DateTime.fromISO(value, {zone: "utc"}) : undefined;
  if (!parsed?.isValid) {
    throw new APIError({status: 400, title: `${label} must be an ISO datetime`});
  }
  return parsed;
};

const parseBoundedInt = (value: unknown, label: string, fallback: number, max: number): number => {
  if (value === undefined) {
    return fallback;
  }
  const parsed = typeof value === "string" ? Number(value) : Number.NaN;
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > max) {
    throw new APIError({status: 400, title: `${label} must be an integer from 1 to ${max}`});
  }
  return parsed;
};

const parseOptionalString = (value: unknown, label: string): string | undefined => {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new APIError({status: 400, title: `${label} must be a string`});
  }
  return value;
};

export const addObservabilitySessionRoutes = (
  router: express.Application,
  options: ObservabilitySessionRouteOptions
): void => {
  const openApiOptions = options.openApi ? {openApi: options.openApi} : {};

  router.get(
    `${BASE_PATH}/sessions`,
    observabilityRouteMiddleware(
      options.accessControl,
      {action: "list", resource: "aiTrace"},
      createOpenApiBuilder(openApiOptions as Parameters<typeof createOpenApiBuilder>[0])
        .withTags(["observability"])
        .withSummary("List observability sessions")
        .withDescription(
          "Traces grouped by sessionId. Defaults to sessions with a trace in the last 7 days; " +
            "totals always cover the whole session. Never returns prompt or output text."
        )
        .withQueryParameter("from", {format: "date-time", type: "string"}, {required: false})
        .withQueryParameter("to", {format: "date-time", type: "string"}, {required: false})
        .withQueryParameter("userId", {type: "string"}, {required: false})
        .withQueryParameter("q", {type: "string"}, {required: false})
        .withQueryParameter(
          "sort",
          {
            enum: SESSION_LIST_SORT_KEYS.flatMap((key) => [key, `-${key}`]),
            type: "string",
          },
          {
            description: `Sort column, \`-\` prefix for descending. Defaults to \`${DEFAULT_SESSION_LIST_SORT}\`.`,
            required: false,
          }
        )
        .withQueryParameter("page", {type: "number"}, {required: false})
        .withQueryParameter("limit", {type: "number"}, {required: false})
        .withResponse(200, {data: {type: "array"}})
        .build()
    ),
    asyncHandler(async (req, res) => {
      const now = DateTime.utc();
      // The range is checked on `to` as given; a date-only `to` then covers that whole UTC day.
      const toBound = parseInstant(req.query.to, "to");
      const to =
        toBound && typeof req.query.to === "string" && DATE_ONLY.test(req.query.to)
          ? toBound.endOf("day")
          : toBound;
      const from =
        parseInstant(req.query.from, "from") ?? (toBound ?? now).minus({days: DEFAULT_WINDOW_DAYS});
      if (toBound && from > toBound) {
        throw new APIError({status: 400, title: "from must not be after to"});
      }
      if ((toBound ?? now).diff(from, "days").days > MAX_WINDOW_DAYS) {
        throw new APIError({
          status: 400,
          title: `The time range must not exceed ${MAX_WINDOW_DAYS} days`,
        });
      }
      const sort = parseOptionalString(req.query.sort, "sort");
      // Validate here so a bad key fails before the store runs any query.
      parseSessionListSort(sort);
      const limit = parseBoundedInt(req.query.limit, "limit", DEFAULT_LIMIT, MAX_LIMIT);
      const page = parseBoundedInt(req.query.page, "page", 1, Number.MAX_SAFE_INTEGER);
      const listed = await options.store.listSessions({
        from: from.toJSDate(),
        limit,
        page,
        q: parseOptionalString(req.query.q, "q"),
        sort,
        to: to?.toJSDate(),
        userId: parseOptionalString(req.query.userId, "userId"),
      });
      return res.json({
        data: listed.data,
        limit,
        more: page * limit < listed.meta.total,
        page,
        total: listed.meta.total,
      });
    })
  );

  router.get(
    `${BASE_PATH}/sessions/:id`,
    observabilityRouteMiddleware(
      options.accessControl,
      {action: "read", resource: "aiTrace"},
      createOpenApiBuilder(openApiOptions as Parameters<typeof createOpenApiBuilder>[0])
        .withTags(["observability"])
        .withSummary("Get one observability session")
        .withDescription(
          "Session totals and up to 500 traces, oldest first. No time window applies. " +
            "Never returns prompt or output text."
        )
        .withPathParameter("id", {type: "string"}, {description: "Session id"})
        .withResponse(200, {data: {type: "object"}})
        .build()
    ),
    asyncHandler(async (req, res) => {
      const data = await options.store.getSession(String(req.params.id));
      return res.json({data});
    })
  );
};
