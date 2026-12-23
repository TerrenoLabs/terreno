import {APIError, logger} from "@terreno/api";
import {DateTime} from "luxon";
import mongoose from "mongoose";

import type {SessionDetail, SessionListItem} from "../../types/observability";
import type {ScoreRecord, ScoreSink, TraceRecord, TraceSink} from "../types";
import {registerObsScore} from "./models/obsScore";
import {registerObsSpan} from "./models/obsSpan";
import {registerObsTrace} from "./models/obsTrace";

/** Columns the trace list can sort by. Prefix with `-` for descending. */
export const TRACE_LIST_SORT_KEYS = [
  "cost",
  "latency",
  "name",
  "scores",
  "spans",
  "startedAt",
  "status",
  "tokens",
] as const;

export type TraceListSortKey = (typeof TRACE_LIST_SORT_KEYS)[number];

export interface TraceListSort {
  direction: 1 | -1;
  key: TraceListSortKey;
}

/** Newest first, matching the admin Traces screen default. */
export const DEFAULT_TRACE_LIST_SORT = "-startedAt";

/** Inclusive bounds for a numeric range filter. Either side may be omitted. */
export interface TraceNumberBounds {
  max?: number;
  min?: number;
}

/**
 * Range filters on a trace's numbers. `cost` is USD, `latencyMs` is end minus start in
 * milliseconds (unfinished traces never match), and the token ranges use the trace's summed usage.
 */
export interface TraceRangeFilters {
  cost?: TraceNumberBounds;
  inputTokens?: TraceNumberBounds;
  latencyMs?: TraceNumberBounds;
  outputTokens?: TraceNumberBounds;
}

export interface TraceListQuery {
  flaggedForDataset?: boolean;
  from?: string;
  hasScore?: boolean;
  limit?: number;
  page?: number;
  /** Cost, latency, and token ranges. Each bound is optional and combines with the others. */
  ranges?: TraceRangeFilters;
  /** One prompt name, or several to match traces that used any of them. */
  prompt?: string | string[];
  promptVersion?: number;
  scope?: string;
  sensitive?: boolean;
  sessionId?: string;
  /** One of `TRACE_LIST_SORT_KEYS`, optionally prefixed with `-` for descending. */
  sort?: string;
  status?: "error" | "ok";
  /** Traces carrying this tag, e.g. `model:glm-5.3`. */
  tag?: string;
  /** Traces with a live end-user `thumbs_up` score in that direction. */
  thumbs?: "down" | "up";
  /** Traces with a live `user-signal` score of this name. */
  signal?: string;
  /** Traces with (or without) a live `user-feedback` score carrying a non-empty comment. */
  hasComment?: boolean;
  to?: string;
  userId?: string;
}

export interface TraceSpanNode {
  children: TraceSpanNode[];
  durationMs?: number;
  endedAt?: string;
  environment?: string;
  error?: string;
  id: string;
  input?: unknown;
  kind: TraceRecord["spans"][number]["kind"];
  metadata?: Record<string, unknown>;
  modelParameters?: Record<string, unknown>;
  name: string;
  output?: unknown;
  parentSpanId?: string;
  sensitive?: boolean;
  startedAt: string;
  startOffsetMs?: number;
  status: "error" | "ok";
  usage?: TraceRecord["usage"];
}

export interface TraceDetail {
  endedAt?: string;
  environment?: string;
  errorSummary?: string;
  flaggedForDataset: boolean;
  id: string;
  input?: unknown;
  metadata?: Record<string, unknown>;
  name: string;
  output?: unknown;
  prompts: TraceRecord["prompts"];
  scope?: string;
  scores: ScoreRecord[];
  sensitive: boolean;
  sessionId?: string;
  spans: TraceSpanNode[];
  startedAt: string;
  status: "error" | "ok";
  tags: string[];
  usage?: TraceRecord["usage"];
  userId?: string;
}

export interface TraceListItem {
  endedAt?: string;
  errorSummary?: string;
  flaggedForDataset: boolean;
  id: string;
  name: string;
  prompts: TraceRecord["prompts"];
  scope?: string;
  scoreCount: number;
  sensitive: boolean;
  sessionId?: string;
  spanCount: number;
  startedAt: string;
  status: "error" | "ok";
  tags: string[];
  usage?: TraceRecord["usage"];
  userId?: string;
}

const toIso = (value?: Date): string | undefined => {
  if (!value) {
    return undefined;
  }
  return DateTime.fromJSDate(value).toUTC().toISO() ?? undefined;
};

const parseDate = (value?: string): Date | undefined => {
  if (!value) {
    return undefined;
  }
  const parsed = DateTime.fromISO(value, {zone: "utc"});
  if (!parsed.isValid) {
    throw new APIError({status: 400, title: `Invalid datetime "${value}"`});
  }
  return parsed.toJSDate();
};

const objectIdOrUndefined = (value?: string): mongoose.Types.ObjectId | undefined => {
  if (!value || !mongoose.Types.ObjectId.isValid(value)) {
    return undefined;
  }
  return new mongoose.Types.ObjectId(value);
};

const firstErrorSummary = (trace: TraceRecord): string | undefined => {
  if (trace.errorSummary) {
    return trace.errorSummary;
  }
  const failed = trace.spans.find((span) => {
    return span.status === "error";
  });
  return failed?.error;
};

const usageWithoutUndefinedCost = (
  usage?: TraceRecord["usage"]
): TraceRecord["usage"] | undefined => {
  if (!usage) {
    return undefined;
  }
  const {costUsd, ...rest} = usage;
  if (costUsd === undefined) {
    return rest;
  }
  return usage;
};

/** Rejects non-finite or negative range bounds so a bad query never reaches a Mongo filter. */
const numberBound = (value: unknown, label: string): number | undefined => {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new APIError({status: 400, title: `${label} must be a non-negative number`});
  }
  return value;
};

const boundsOperator = (bounds: TraceNumberBounds): Record<string, number> => {
  return {
    ...(bounds.min === undefined ? {} : {$gte: bounds.min}),
    ...(bounds.max === undefined ? {} : {$lte: bounds.max}),
  };
};

/**
 * Builds the `$and` clauses for the cost, latency, and token ranges.
 *
 * Cost and token ranges read the stored usage, so a trace with no usage never matches them.
 * Latency is `endedAt - startedAt` and only exists for finished traces, so an unfinished trace
 * never matches a latency range.
 */
const traceRangeClauses = (ranges?: TraceRangeFilters): Array<Record<string, unknown>> => {
  const clauses: Array<Record<string, unknown>> = [];
  const usageFields: Array<[keyof TraceRangeFilters, string]> = [
    ["cost", "usage.costUsd"],
    ["inputTokens", "usage.inputTokens"],
    ["outputTokens", "usage.outputTokens"],
  ];
  for (const [key, field] of usageFields) {
    const bounds = ranges?.[key];
    if (!bounds) {
      continue;
    }
    const min = numberBound(bounds.min, `${key} min`);
    const max = numberBound(bounds.max, `${key} max`);
    if (min === undefined && max === undefined) {
      continue;
    }
    clauses.push({[field]: boundsOperator({max, min})});
  }
  const latency = ranges?.latencyMs;
  if (latency) {
    const min = numberBound(latency.min, "latencyMs min");
    const max = numberBound(latency.max, "latencyMs max");
    if (min !== undefined || max !== undefined) {
      const elapsed = {$subtract: ["$endedAt", "$startedAt"]};
      clauses.push({
        $expr: {
          $and: [
            {$ne: [{$ifNull: ["$endedAt", null]}, null]},
            ...(min === undefined ? [] : [{$gte: [elapsed, min]}]),
            ...(max === undefined ? [] : [{$lte: [elapsed, max]}]),
          ],
        },
      });
    }
  }
  return clauses;
};

const isTraceListSortKey = (value: string): value is TraceListSortKey => {
  return (TRACE_LIST_SORT_KEYS as readonly string[]).includes(value);
};

export const parseTraceListSort = (value?: string): TraceListSort => {
  const raw = value?.trim() || DEFAULT_TRACE_LIST_SORT;
  const descending = raw.startsWith("-");
  const key = descending ? raw.slice(1) : raw;
  if (!isTraceListSortKey(key)) {
    throw new APIError({
      detail: `Use one of ${TRACE_LIST_SORT_KEYS.join(", ")}, optionally prefixed with "-".`,
      status: 400,
      title: "Unknown trace sort key",
    });
  }
  return {direction: descending ? -1 : 1, key};
};

/** Rejects non-string query values so an operator object never reaches a Mongo filter. */
const optionalString = (value: unknown, label: string): string | undefined => {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new APIError({status: 400, title: `${label} must be a string`});
  }
  return value;
};

const promptNames = (prompt?: string | string[]): string[] => {
  const values: unknown[] = Array.isArray(prompt) ? prompt : prompt === undefined ? [] : [prompt];
  const names: string[] = [];
  for (const entry of values) {
    if (typeof entry !== "string") {
      throw new APIError({status: 400, title: "prompt must be a string or a list of strings"});
    }
    const trimmed = entry.trim();
    if (trimmed !== "") {
      names.push(trimmed);
    }
  }
  return names;
};

/** Count rows in `from` whose traceId matches the trace, for span and score sorts. */
const countLookupStages = (from: string): mongoose.PipelineStage[] => {
  return [
    {
      $lookup: {
        as: "_sortCounts",
        from,
        let: {traceId: "$_id"},
        pipeline: [
          // Soft-deleted rows (e.g. a cleared thumbs vote) do not count.
          {$match: {$expr: {$eq: ["$traceId", "$$traceId"]}, deleted: {$ne: true}}},
          {$count: "n"},
        ],
      },
    },
    {$addFields: {_sortValue: {$ifNull: [{$arrayElemAt: ["$_sortCounts.n", 0]}, 0]}}},
  ];
};

const missingAware = (expression: unknown): mongoose.PipelineStage[] => {
  return [
    {$addFields: {_sortValue: expression}},
    {$addFields: {_sortMissing: {$cond: [{$eq: ["$_sortValue", null]}, 1, 0]}}},
  ];
};

const isMissing = (path: string): Record<string, unknown> => {
  return {$eq: [{$type: path}, "missing"]};
};

/**
 * Stages that compute `_sortValue` (and `_sortMissing` for usage-derived values, so traces
 * without usage or an end time always list last) before the sort runs.
 */
const sortValueStages = (key: TraceListSortKey): mongoose.PipelineStage[] => {
  if (key === "cost") {
    return missingAware({$ifNull: ["$usage.costUsd", null]});
  }
  if (key === "tokens") {
    return missingAware({
      $cond: [
        {$and: [isMissing("$usage.inputTokens"), isMissing("$usage.outputTokens")]},
        null,
        {$add: [{$ifNull: ["$usage.inputTokens", 0]}, {$ifNull: ["$usage.outputTokens", 0]}]},
      ],
    });
  }
  if (key === "latency") {
    return missingAware({
      $cond: [
        {$or: [{$eq: [{$ifNull: ["$endedAt", null]}, null]}, {$eq: ["$startedAt", null]}]},
        null,
        {$subtract: ["$endedAt", "$startedAt"]},
      ],
    });
  }
  if (key === "spans") {
    return countLookupStages(registerObsSpan().collection.name);
  }
  if (key === "scores") {
    return countLookupStages(registerObsScore().collection.name);
  }
  return [];
};

/** `$sort` keys are order-significant, so the spec is built from an ordered entry list. */
const sortSpec = (sort: TraceListSort): Record<string, 1 | -1> => {
  const dir = sort.direction;
  if (sort.key === "startedAt" || sort.key === "name" || sort.key === "status") {
    return Object.fromEntries([
      [sort.key, dir],
      ["_id", dir],
    ]);
  }
  if (sort.key === "spans" || sort.key === "scores") {
    return Object.fromEntries([
      ["_sortValue", dir],
      ["_id", dir],
    ]);
  }
  return Object.fromEntries([
    ["_sortMissing", 1],
    ["_sortValue", dir],
    ["_id", dir],
  ]);
};

const countByTraceId = async (
  model: mongoose.Model<mongoose.Document>,
  ids: mongoose.Types.ObjectId[]
): Promise<Map<string, number>> => {
  const counts = new Map<string, number>();
  if (ids.length === 0) {
    return counts;
  }
  const grouped = (await model.aggregate([
    {$match: {deleted: {$ne: true}, traceId: {$in: ids}}},
    {$group: {_id: "$traceId", n: {$sum: 1}}},
  ])) as Array<{_id: mongoose.Types.ObjectId; n: number}>;
  for (const row of grouped) {
    counts.set(String(row._id), row.n);
  }
  return counts;
};

/** Score sources written by end users; the local store keeps one live score per name. */
const USER_SCORE_SOURCES: ReadonlySet<string> = new Set(["user-feedback", "user-signal"]);

let obsScoreIndexes: Promise<unknown> | undefined;

/** Builds ObsScore indexes once, so the unique user-score index exists before the first upsert. */
const ensureObsScoreIndexes = (): Promise<unknown> => {
  // A database that already holds duplicate live end-user scores (written through the admin
  // scores route before these indexes existed) cannot build them. Feedback must keep working:
  // log once and upsert without the uniqueness guarantee until the duplicates are removed.
  obsScoreIndexes ??= registerObsScore()
    .init()
    .catch((error: unknown) => {
      // Only existing duplicates are tolerated; any other failure retries on the next write.
      if ((error as {code?: number}).code !== 11000) {
        obsScoreIndexes = undefined;
        throw error;
      }
      logger.error(
        "ObsScore indexes failed to build; remove duplicate live user-feedback/user-signal scores per trace and name",
        {error}
      );
    });
  return obsScoreIndexes;
};

/**
 * Forgets the index build so a test can simulate a failed build.
 * @internal Test seam. Production builds the indexes once per process.
 */
export const resetObsScoreIndexBuild = (): void => {
  obsScoreIndexes = undefined;
};

export const SESSION_LIST_SORT_KEYS = [
  "lastTraceAt",
  "traceCount",
  "durationMs",
  "costUsd",
  "totalTokens",
] as const;
export type SessionListSortKey = (typeof SESSION_LIST_SORT_KEYS)[number];
export const DEFAULT_SESSION_LIST_SORT = "-lastTraceAt";

export const parseSessionListSort = (
  value?: string
): {direction: 1 | -1; key: SessionListSortKey} => {
  const raw = value ?? DEFAULT_SESSION_LIST_SORT;
  const direction = raw.startsWith("-") ? -1 : 1;
  const key = raw.replace(/^-/, "");
  if (!(SESSION_LIST_SORT_KEYS as readonly string[]).includes(key)) {
    throw new APIError({status: 400, title: `Unknown session sort key "${raw}"`});
  }
  return {direction, key: key as SessionListSortKey};
};

export interface SessionListQuery {
  from?: Date;
  limit: number;
  page: number;
  /** Session id prefix, matched literally. */
  q?: string;
  sort?: string;
  to?: Date;
  userId?: string;
}

const escapeRegex = (value: string): string => {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
};

interface SessionGroupRow {
  _id: string;
  costSum: number;
  durationMs: number;
  errorCount: number;
  firstTraceAt: Date;
  inputTokens: number;
  lastEndAt: Date;
  lastTraceAt: Date;
  outputTokens: number;
  traceCount: number;
  unpricedCount: number;
  userIds: mongoose.Types.ObjectId[];
}

// `$group` with `$last` needs its input ordered: the last-started trace decides the end time.
const sessionOrderStage: mongoose.PipelineStage.Sort = {
  $sort: Object.fromEntries([
    ["startedAt", 1],
    ["_id", 1],
  ]),
};

const sessionGroupStage = (
  inWindow: {$max: unknown},
  matchesUser: {$max: unknown}
): mongoose.PipelineStage.Group => {
  return {
    $group: {
      _id: "$sessionId",
      costSum: {$sum: {$ifNull: ["$usage.costUsd", 0]}},
      errorCount: {$sum: {$cond: [{$eq: ["$status", "error"]}, 1, 0]}},
      firstTraceAt: {$min: "$startedAt"},
      inputTokens: {$sum: {$ifNull: ["$usage.inputTokens", 0]}},
      inWindow,
      lastEndAt: {$last: {$ifNull: ["$endedAt", "$startedAt"]}},
      lastTraceAt: {$max: "$startedAt"},
      matchesUser,
      outputTokens: {$sum: {$ifNull: ["$usage.outputTokens", 0]}},
      traceCount: {$sum: 1},
      unpricedCount: {
        $sum: {$cond: [{$eq: [{$ifNull: ["$usage.costUsd", null]}, null]}, 1, 0]},
      },
      userIds: {$addToSet: "$userId"},
    },
  };
};

const toSessionListItem = (
  row: SessionGroupRow & {durationMs?: number},
  scoreCount: number
): SessionListItem => {
  return {
    durationMs: row.durationMs ?? row.lastEndAt.getTime() - row.firstTraceAt.getTime(),
    errorCount: row.errorCount,
    firstTraceAt: DateTime.fromJSDate(row.firstTraceAt).toUTC().toISO() ?? "",
    id: row._id,
    lastTraceAt: DateTime.fromJSDate(row.lastTraceAt).toUTC().toISO() ?? "",
    scoreCount,
    traceCount: row.traceCount,
    usage: {
      costUsd: row.unpricedCount > 0 ? null : row.costSum,
      inputTokens: row.inputTokens,
      outputTokens: row.outputTokens,
      totalTokens: row.inputTokens + row.outputTokens,
    },
    userIds: row.userIds
      .filter((id) => id != null)
      .map(String)
      .sort(),
  };
};

const SESSION_DETAIL_TRACE_CAP = 500;

export class LocalTraceStore {
  /**
   * Groups traces by `sessionId` at read time. The window and `userId` choose which sessions
   * appear (a session matches when any of its traces does); the totals always cover the whole
   * session. Never selects `input` or `output`.
   */
  async listSessions(
    query: SessionListQuery
  ): Promise<{data: SessionListItem[]; meta: {limit: number; page: number; total: number}}> {
    const {limit, page} = query;
    const sort = parseSessionListSort(query.sort);
    const userId = objectIdOrUndefined(query.userId);
    if (query.userId && !userId) {
      throw new APIError({status: 400, title: "userId must be an object id"});
    }
    const q = optionalString(query.q, "q");
    const sessionIdMatch: Record<string, unknown> = q
      ? {$regex: `^${escapeRegex(q)}`}
      : {$exists: true};
    const windowClauses: Array<Record<string, unknown>> = [];
    if (query.from) {
      windowClauses.push({$gte: ["$startedAt", query.from]});
    }
    if (query.to) {
      windowClauses.push({$lte: ["$startedAt", query.to]});
    }
    const flag = (conditions: Array<Record<string, unknown>>): {$max: unknown} => {
      return {$max: {$cond: [{$and: [true, ...conditions]}, 1, 0]}};
    };
    // Choose candidate sessions from the window and user first, so the full-history grouping
    // below only reads sessions that can appear on the page.
    const candidateMatch: Record<string, unknown> = {};
    if (query.from || query.to) {
      candidateMatch.startedAt = {
        ...(query.from ? {$gte: query.from} : {}),
        ...(query.to ? {$lte: query.to} : {}),
      };
    }
    if (userId) {
      candidateMatch.userId = userId;
    }
    const ObsTraceModel = registerObsTrace();
    const candidateIds: string[] | undefined =
      Object.keys(candidateMatch).length > 0
        ? (
            await ObsTraceModel.aggregate<{_id: string}>([
              {
                $match: {
                  ...candidateMatch,
                  deleted: {$ne: true},
                  sessionId: {$ne: "", $type: "string", ...sessionIdMatch},
                },
              },
              {$group: {_id: "$sessionId"}},
            ]).allowDiskUse(true)
          ).map((row) => row._id)
        : undefined;
    const sortField = sort.key === "lastTraceAt" ? "lastTraceAt" : sort.key;
    const ObsTrace = registerObsTrace();
    const [result] = await ObsTrace.aggregate<{
      rows: SessionGroupRow[];
      total: Array<{n: number}>;
    }>([
      {
        $match: {
          deleted: {$ne: true},
          sessionId: candidateIds
            ? {$in: candidateIds}
            : {$ne: "", $type: "string", ...sessionIdMatch},
        },
      },
      sessionOrderStage,
      sessionGroupStage(flag(windowClauses), flag(userId ? [{$eq: ["$userId", userId]}] : [])),
      {$match: {inWindow: 1, matchesUser: 1}},
      {
        $addFields: {
          _sortMissing: {$cond: [{$gt: ["$unpricedCount", 0]}, 1, 0]},
          durationMs: {$subtract: ["$lastEndAt", "$firstTraceAt"]},
          totalTokens: {$add: ["$inputTokens", "$outputTokens"]},
        },
      },
      {
        $sort: Object.fromEntries([
          ...(sort.key === "costUsd" ? [["_sortMissing", 1]] : []),
          [sort.key === "costUsd" ? "costSum" : sortField, sort.direction],
          ["_id", sort.direction],
        ]),
      },
      {
        $facet: {
          rows: [{$skip: (page - 1) * limit}, {$limit: limit}],
          total: [{$count: "n"}],
        },
      },
    ]).allowDiskUse(true);
    const rows = result?.rows ?? [];
    const scoreCounts = await this.sessionScoreCounts(rows.map((row) => row._id));
    return {
      data: rows.map((row) => toSessionListItem(row, scoreCounts.get(row._id) ?? 0)),
      meta: {limit, page, total: result?.total[0]?.n ?? 0},
    };
  }

  /**
   * One session's totals (always over the whole session, no window) and its traces oldest first,
   * capped at `SESSION_DETAIL_TRACE_CAP`. Never selects `input` or `output`; a feedback comment
   * is returned only for a non-sensitive trace.
   */
  async getSession(sessionId: string): Promise<SessionDetail> {
    const ObsTrace = registerObsTrace();
    const [group] = await ObsTrace.aggregate<SessionGroupRow>([
      {$match: {deleted: {$ne: true}, sessionId}},
      sessionOrderStage,
      sessionGroupStage({$max: 1}, {$max: 1}),
    ]);
    if (!group) {
      throw new APIError({status: 404, title: "Session not found"});
    }
    const scoreCounts = await this.sessionScoreCounts([sessionId]);
    const rows = await ObsTrace.find({deleted: {$ne: true}, sessionId})
      .select({input: 0, output: 0})
      .sort([
        ["startedAt", 1],
        ["_id", 1],
      ])
      .limit(SESSION_DETAIL_TRACE_CAP)
      .lean();
    const ids = rows.map((row) => row._id);
    const scoreCountById = await countByTraceId(registerObsScore(), ids);
    const comments = await registerObsScore()
      .find({
        comment: {$nin: [null, ""]},
        deleted: {$ne: true},
        source: "user-feedback",
        traceId: {$in: ids},
      })
      .sort({created: 1})
      .lean();
    const commentById = new Map<string, string>();
    for (const score of comments) {
      if (score.comment) {
        commentById.set(String(score.traceId), score.comment);
      }
    }
    return {
      session: toSessionListItem(group, scoreCounts.get(sessionId) ?? 0),
      traces: rows.map((row) => {
        const id = String(row._id);
        const comment = commentById.get(id);
        return {
          endedAt: toIso(row.endedAt) ?? null,
          errorSummary: row.errorSummary ?? null,
          feedbackComment: row.sensitive ? null : (comment ?? null),
          hasFeedbackComment: comment !== undefined,
          id,
          latencyMs: row.endedAt ? row.endedAt.getTime() - row.startedAt.getTime() : null,
          name: row.name,
          prompts: row.prompts,
          scoreCount: scoreCountById.get(id) ?? 0,
          sensitive: row.sensitive,
          startedAt: toIso(row.startedAt) ?? "",
          status: row.status,
          usage: usageWithoutUndefinedCost(row.usage) ?? null,
          userId: row.userId ? String(row.userId) : null,
        };
      }),
      truncated: group.traceCount > SESSION_DETAIL_TRACE_CAP,
    };
  }

  private async sessionScoreCounts(sessionIds: string[]): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    if (sessionIds.length === 0) {
      return counts;
    }
    const traces = await registerObsTrace()
      .find({deleted: {$ne: true}, sessionId: {$in: sessionIds}})
      .select({_id: 1, sessionId: 1})
      .lean();
    const sessionByTrace = new Map(traces.map((trace) => [String(trace._id), trace.sessionId]));
    const perTrace = await countByTraceId(
      registerObsScore(),
      traces.map((trace) => trace._id)
    );
    for (const [traceId, n] of perTrace) {
      const sessionId = sessionByTrace.get(traceId);
      if (sessionId) {
        counts.set(sessionId, (counts.get(sessionId) ?? 0) + n);
      }
    }
    return counts;
  }

  async exportTrace(trace: TraceRecord): Promise<{id: string}> {
    const ObsTrace = registerObsTrace();
    const ObsSpan = registerObsSpan();
    const userId = objectIdOrUndefined(trace.userId);
    // Only a 24-hex id is a caller-chosen trace id; other ids (uuids from older callers) are ignored.
    const traceId = /^[0-9a-f]{24}$/i.test(trace.id ?? "")
      ? new mongoose.Types.ObjectId(trace.id)
      : undefined;
    const created = await ObsTrace.create({
      ...(traceId ? {_id: traceId} : {}),
      endedAt: parseDate(trace.endedAt),
      environment: trace.environment,
      errorSummary: firstErrorSummary(trace),
      flaggedForDataset: trace.flaggedForDataset ?? false,
      input: trace.input,
      metadata: trace.metadata,
      name: trace.name,
      output: trace.output,
      prompts: trace.prompts,
      sensitive: trace.sensitive,
      sessionId: trace.sessionId,
      startedAt: parseDate(trace.startedAt) ?? DateTime.utc().toJSDate(),
      status: trace.status,
      usage: usageWithoutUndefinedCost(trace.usage),
      ...(userId ? {userId} : {}),
    });
    const spanIds = new Map<string, mongoose.Types.ObjectId>();
    for (const span of trace.spans) {
      spanIds.set(span.id, new mongoose.Types.ObjectId());
    }
    for (const span of trace.spans) {
      const parentId = span.parentSpanId ? spanIds.get(span.parentSpanId) : undefined;
      await ObsSpan.create({
        durationMs: span.durationMs,
        endedAt: parseDate(span.endedAt),
        environment: span.environment,
        error: span.error,
        input: span.input,
        kind: span.kind,
        metadata: span.metadata,
        modelParameters: span.modelParameters,
        name: span.name,
        output: span.output,
        sensitive: span.sensitive,
        startedAt: parseDate(span.startedAt) ?? created.startedAt,
        startOffsetMs: span.startOffsetMs,
        status: span.status,
        traceId: created._id,
        usage: usageWithoutUndefinedCost(span.usage),
        ...(parentId ? {parentSpanId: parentId} : {}),
        _id: spanIds.get(span.id),
      });
    }
    return {id: String(created._id)};
  }

  async exportScore(score: ScoreRecord): Promise<void> {
    const traceId = objectIdOrUndefined(score.traceId);
    if (!traceId) {
      throw new APIError({status: 400, title: "score.traceId must be a trace id"});
    }
    const spanId = objectIdOrUndefined(score.spanId);
    const evaluatorId = objectIdOrUndefined(score.evaluatorId);
    if (USER_SCORE_SOURCES.has(score.source)) {
      await this.upsertUserScore({...score, traceId: String(traceId)});
      return;
    }
    await registerObsScore().create({
      comment: score.comment,
      confidence: score.confidence,
      dataType: score.dataType,
      name: score.name,
      source: score.source,
      traceId,
      value: score.value,
      ...(spanId ? {spanId} : {}),
      ...(evaluatorId ? {evaluatorId} : {}),
    });
  }

  /**
   * Keeps one live score per (trace, source, name) for end-user sources, so a changed vote
   * replaces the old one. One atomic upsert backed by a partial unique index, so concurrent
   * taps cannot leave two live scores.
   */
  private async upsertUserScore(score: ScoreRecord): Promise<void> {
    const ObsScore = registerObsScore();
    await ensureObsScoreIndexes();
    const filter = {
      deleted: false,
      name: score.name,
      source: score.source,
      traceId: new mongoose.Types.ObjectId(score.traceId),
    };
    const set: Record<string, unknown> = {
      dataType: score.dataType,
      updated: DateTime.utc().toJSDate(),
      value: score.value,
    };
    const unset: Record<string, ""> = {};
    if (score.comment) {
      set.comment = score.comment;
    } else {
      unset.comment = "";
    }
    const update = {
      $set: set,
      $setOnInsert: {created: DateTime.utc().toJSDate()},
      ...(Object.keys(unset).length > 0 ? {$unset: unset} : {}),
    };
    try {
      await ObsScore.collection.updateOne(filter, update, {upsert: true});
    } catch (error) {
      // A concurrent upsert may insert first; the retry then matches and updates that row.
      if ((error as {code?: number}).code !== 11000) {
        throw error;
      }
      await ObsScore.collection.updateOne(filter, update, {upsert: true});
    }
  }

  /** Soft-deletes the live end-user score for (trace, source, name), e.g. a cleared thumbs vote. */
  async deleteFeedbackScore(params: {
    name: string;
    source: ScoreRecord["source"];
    traceId: string;
  }): Promise<void> {
    await registerObsScore().collection.updateMany(
      {
        deleted: false,
        name: params.name,
        source: params.source,
        traceId: new mongoose.Types.ObjectId(params.traceId),
      },
      {$set: {deleted: true, updated: DateTime.utc().toJSDate()}}
    );
  }

  async list(
    query: TraceListQuery
  ): Promise<{data: TraceListItem[]; meta: {limit: number; page: number; total: number}}> {
    const page = query.page && query.page > 0 ? query.page : 1;
    const limit = query.limit && query.limit > 0 ? Math.min(query.limit, 100) : 20;
    const filter: Record<string, unknown> = {};
    // LocalTraceStore is exported, so library callers get the same guards the route applies.
    const status = optionalString(query.status, "status");
    if (status) {
      filter.status = status;
    }
    const sessionId = optionalString(query.sessionId, "sessionId");
    if (sessionId) {
      filter.sessionId = sessionId;
    }
    const scope = optionalString(query.scope, "scope");
    if (scope) {
      filter.scope = scope;
    }
    const tag = optionalString(query.tag, "tag");
    if (tag) {
      filter.tags = tag;
    }
    const sort = parseTraceListSort(query.sort);
    const prompts = promptNames(query.prompt);
    if (
      query.promptVersion !== undefined &&
      (typeof query.promptVersion !== "number" || !Number.isInteger(query.promptVersion))
    ) {
      throw new APIError({status: 400, title: "promptVersion must be an integer"});
    }
    if (query.promptVersion !== undefined && prompts.length === 0) {
      throw new APIError({status: 400, title: "prompt is required when promptVersion is set"});
    }
    if (query.promptVersion !== undefined && prompts.length > 1) {
      throw new APIError({status: 400, title: "promptVersion needs exactly one prompt"});
    }
    if (prompts.length === 1 && query.promptVersion !== undefined) {
      filter.prompts = {
        $elemMatch: {name: prompts[0], version: query.promptVersion},
      };
    } else if (prompts.length === 1) {
      filter["prompts.name"] = prompts[0];
    } else if (prompts.length > 1) {
      filter["prompts.name"] = {$in: prompts};
    }
    if (query.sensitive !== undefined) {
      filter.sensitive = query.sensitive === true;
    }
    if (query.flaggedForDataset !== undefined) {
      filter.flaggedForDataset = query.flaggedForDataset === true;
    }
    const userId = objectIdOrUndefined(query.userId);
    if (query.userId) {
      if (!userId) {
        throw new APIError({status: 400, title: "userId must be an object id"});
      }
      filter.userId = userId;
    }
    const from = parseDate(query.from);
    const to = parseDate(query.to);
    if (from || to) {
      filter.startedAt = {
        ...(from ? {$gte: from} : {}),
        ...(to ? {$lte: to} : {}),
      };
    }
    // Score-based filters each narrow the trace ids; `$and` lets several apply at once.
    const idConstraints: Array<Record<string, unknown>> = [];
    const scoredTraceIds = (scoreFilter: Record<string, unknown>): Promise<unknown[]> => {
      return registerObsScore().distinct("traceId", {deleted: {$ne: true}, ...scoreFilter});
    };
    if (query.hasScore !== undefined) {
      const scoredIds = await scoredTraceIds({});
      idConstraints.push({_id: query.hasScore ? {$in: scoredIds} : {$nin: scoredIds}});
    }
    if (query.thumbs) {
      const ids = await scoredTraceIds({
        name: "thumbs_up",
        source: "user-feedback",
        value: query.thumbs === "up",
      });
      idConstraints.push({_id: {$in: ids}});
    }
    if (query.signal) {
      const ids = await scoredTraceIds({name: query.signal, source: "user-signal"});
      idConstraints.push({_id: {$in: ids}});
    }
    if (query.hasComment !== undefined) {
      const ids = await scoredTraceIds({comment: {$nin: [null, ""]}, source: "user-feedback"});
      idConstraints.push({_id: query.hasComment ? {$in: ids} : {$nin: ids}});
    }
    idConstraints.push(...traceRangeClauses(query.ranges));
    if (idConstraints.length > 0) {
      filter.$and = [...((filter.$and as unknown[] | undefined) ?? []), ...idConstraints];
    }
    const ObsTrace = registerObsTrace();
    const total = await ObsTrace.countDocuments(filter);
    // Sort in Mongo before skip/limit so derived columns (latency, counts) order every page.
    const aggregate = ObsTrace.aggregate<{_id: mongoose.Types.ObjectId}>([
      {$match: {deleted: {$ne: true}, ...filter}},
      ...sortValueStages(sort.key),
      {$sort: sortSpec(sort)},
      {$skip: (page - 1) * limit},
      {$limit: limit},
      {$project: {_id: 1}},
    ]);
    if (sort.key === "name") {
      aggregate.collation({locale: "en"});
    }
    const ordered = await aggregate.exec();
    const ids = ordered.map((row) => row._id);
    const position = new Map(ids.map((id, index) => [String(id), index]));
    const rows = (await ObsTrace.find({_id: {$in: ids}})).sort((a, b) => {
      return (position.get(String(a._id)) ?? 0) - (position.get(String(b._id)) ?? 0);
    });
    const spanCountById = await countByTraceId(registerObsSpan(), ids);
    const scoreCountById = await countByTraceId(registerObsScore(), ids);
    return {
      data: rows.map((row) => {
        const id = String(row._id);
        return this.toListItem(row, {
          scoreCount: scoreCountById.get(id) ?? 0,
          spanCount: spanCountById.get(id) ?? 0,
        });
      }),
      meta: {limit, page, total},
    };
  }

  async getDetail(id: string): Promise<TraceDetail> {
    const objectId = objectIdOrUndefined(id);
    if (!objectId) {
      throw new APIError({status: 404, title: `Unknown trace "${id}"`});
    }
    const trace = await registerObsTrace().findOneOrNone({_id: objectId});
    if (!trace) {
      throw new APIError({status: 404, title: `Unknown trace "${id}"`});
    }
    const spans = await registerObsSpan().find({traceId: trace._id}).sort({startOffsetMs: 1});
    const scores = await registerObsScore().find({traceId: trace._id}).sort({created: 1});
    return {
      ...this.toListItem(trace, {
        scoreCount: scores.length,
        spanCount: spans.length,
      }),
      environment: trace.environment,
      input: trace.input,
      metadata: trace.metadata,
      output: trace.output,
      scores: scores.map((score) => {
        return {
          comment: score.comment,
          confidence: score.confidence,
          dataType: score.dataType,
          evaluatorId: score.evaluatorId ? String(score.evaluatorId) : undefined,
          name: score.name,
          source: score.source,
          spanId: score.spanId ? String(score.spanId) : undefined,
          traceId: String(score.traceId),
          value: score.value,
        };
      }),
      spans: this.buildTree(spans),
    };
  }

  private toListItem(
    row: {
      _id: mongoose.Types.ObjectId;
      endedAt?: Date;
      errorSummary?: string;
      flaggedForDataset: boolean;
      name: string;
      prompts: TraceRecord["prompts"];
      scope?: string;
      sensitive: boolean;
      sessionId?: string;
      startedAt: Date;
      status: "error" | "ok";
      tags?: string[];
      usage?: TraceRecord["usage"];
      userId?: mongoose.Types.ObjectId;
    },
    counts: {scoreCount: number; spanCount: number}
  ): TraceListItem {
    return {
      endedAt: toIso(row.endedAt),
      errorSummary: row.errorSummary,
      flaggedForDataset: row.flaggedForDataset,
      id: String(row._id),
      name: row.name,
      prompts: row.prompts,
      scope: row.scope,
      scoreCount: counts.scoreCount,
      sensitive: row.sensitive,
      sessionId: row.sessionId,
      spanCount: counts.spanCount,
      startedAt: toIso(row.startedAt) ?? "",
      status: row.status,
      tags: row.tags ?? [],
      usage: usageWithoutUndefinedCost(row.usage),
      userId: row.userId ? String(row.userId) : undefined,
    };
  }

  private buildTree(
    spans: Array<{
      _id: mongoose.Types.ObjectId;
      durationMs?: number;
      endedAt?: Date;
      environment?: string;
      error?: string;
      input?: unknown;
      kind: TraceSpanNode["kind"];
      metadata?: Record<string, unknown>;
      modelParameters?: Record<string, unknown>;
      name: string;
      output?: unknown;
      parentSpanId?: mongoose.Types.ObjectId;
      sensitive?: boolean;
      startedAt: Date;
      startOffsetMs?: number;
      status: "error" | "ok";
      usage?: TraceRecord["usage"];
    }>
  ): TraceSpanNode[] {
    const nodes = new Map<string, TraceSpanNode>();
    for (const span of spans) {
      nodes.set(String(span._id), {
        children: [],
        durationMs: span.durationMs,
        endedAt: toIso(span.endedAt),
        environment: span.environment,
        error: span.error,
        id: String(span._id),
        input: span.input,
        kind: span.kind,
        metadata: span.metadata,
        modelParameters: span.modelParameters,
        name: span.name,
        output: span.output,
        parentSpanId: span.parentSpanId ? String(span.parentSpanId) : undefined,
        sensitive: span.sensitive,
        startedAt: toIso(span.startedAt) ?? "",
        startOffsetMs: span.startOffsetMs,
        status: span.status,
        usage: usageWithoutUndefinedCost(span.usage),
      });
    }
    const roots: TraceSpanNode[] = [];
    for (const node of nodes.values()) {
      if (node.parentSpanId && nodes.has(node.parentSpanId)) {
        nodes.get(node.parentSpanId)?.children.push(node);
      } else {
        roots.push(node);
      }
    }
    return roots;
  }
}

export class LocalTraceSink implements TraceSink {
  readonly store: LocalTraceStore;

  constructor(store: LocalTraceStore = new LocalTraceStore()) {
    this.store = store;
  }

  export = async (trace: TraceRecord): Promise<{id: string}> => {
    return this.store.exportTrace(trace);
  };
}

export class LocalScoreSink implements ScoreSink {
  constructor(private readonly store: LocalTraceStore = new LocalTraceStore()) {}

  export = async (score: ScoreRecord): Promise<void> => {
    await this.store.exportScore(score);
  };
}

export class MemoryTraceSink implements TraceSink {
  readonly traces: TraceRecord[] = [];

  export(trace: TraceRecord): Promise<undefined> {
    this.traces.push(trace);
    return Promise.resolve(undefined);
  }
}

export class MemoryScoreSink implements ScoreSink {
  readonly scores: ScoreRecord[] = [];

  export(score: ScoreRecord): Promise<void> {
    this.scores.push(score);
    return Promise.resolve();
  }
}
