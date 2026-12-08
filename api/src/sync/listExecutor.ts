/**
 * Transport-agnostic list executor shared by the REST list route and the MCP `list` tool.
 *
 * It owns the whole list pipeline: query-param allowlist, `defaultQueryParams`, date ranges,
 * `queryFilter`, offset and cursor pagination, sort, populate, total modes, and the
 * `responseHandler`. Callers own authentication and permission checks and turn the result
 * into their wire format.
 */
import * as Sentry from "@sentry/bun";
import {DateTime} from "luxon";
import type {Document, Model} from "mongoose";

import type {ModelRouterOptions} from "../api";
import {BadRequestError, passthroughOrWrap} from "../errors";
import type {HookContext} from "../http/context";
import {
  buildCursorFilter,
  cursorSortValue,
  decodeListCursor,
  encodeListCursor,
  parseCursorSort,
} from "../listCursor";
import {logger} from "../logger";
import {findOneOrNoneFor} from "../plugins";
import {addPopulateToQuery, type PopulatePath} from "../populate";
import {checkSortFields, getAllowedSortFields} from "../sortFields";
import {defaultResponseHandler} from "../transformers";

// noExplicitAny: Framework routers accept consumer models with arbitrary query helpers, methods, virtuals, and hydrated document types
// biome-ignore lint/suspicious/noExplicitAny: Framework routers accept consumer models with arbitrary query helpers, methods, virtuals, and hydrated document types
type ModelLike<T> = Model<T, any, any, any, any, any>;

type QueryRecord = Record<string, unknown>;

/** How a list response reports `total`: exact count, a count capped at `totalCap`, or none. */
export type ListTotalMode = "exact" | "capped" | "none";

/** Query params that page, sort, or size the result instead of filtering it. */
const PAGINATION_QUERY_PARAMS = ["after", "limit", "page", "pagination", "sort", "totalMode"];

const COMPLEX_QUERY_PARAMS = ["$and", "$or"];

/** Cost order of the total modes: a request may move down this list, never up. */
const LIST_TOTAL_MODE_COST: Record<ListTotalMode, number> = {capped: 1, exact: 2, none: 0};

/** Default `totalCap` for `total: "capped"`. */
const DEFAULT_LIST_TOTAL_CAP = 10_000;

const isListTotalMode = (value: unknown): value is ListTotalMode =>
  typeof value === "string" && Object.hasOwn(LIST_TOTAL_MODE_COST, value);

/** Cursor mode is on with `pagination=cursor` or a non-empty `after`. */
const isCursorQuery = (query: QueryRecord): boolean =>
  query.pagination === "cursor" || (typeof query.after === "string" && query.after !== "");

/**
 * Adds a clause to a list filter while keeping its top-level keys, so query plugins that read
 * them (`isDeletedPlugin` checks `deleted`) still see what the caller asked for.
 */
const withAndClause = (base: QueryRecord, clause: QueryRecord): QueryRecord => ({
  ...base,
  $and: [...(Array.isArray(base.$and) ? base.$and : []), clause],
});

const parseDateRangeBound = (rawValue: unknown, queryKey: string): Date => {
  const parsed = DateTime.fromISO(String(rawValue), {zone: "utc"});
  if (!parsed.isValid) {
    throw new BadRequestError({
      code: "invalid-date-query-parameter",
      detail: `Invalid date for query parameter ${queryKey}`,
      source: {parameter: queryKey},
      title: "Invalid date query parameter",
    });
  }
  return parsed.toJSDate();
};

const hasValue = (value: unknown): boolean =>
  value !== undefined && value !== null && String(value).trim() !== "";

const dateRangeBases = <T>(model: ModelLike<T>, query: QueryRecord): Set<string> => {
  const bases = new Set<string>();
  for (const key of Object.keys(query)) {
    const match = /^(.+)_(gte|lte)$/.exec(key);
    if (match && model.schema.path(match[1])?.instance === "Date") {
      bases.add(match[1]);
    }
  }
  return bases;
};

/**
 * Collapses `field_gte` / `field_lte` query pairs into `{ field: { $gte, $lte } }` for Date paths,
 * so admin changelist date-range filters map to valid Mongoose range queries.
 */
const mergeDateRangeQueryParams = <T>(model: ModelLike<T>, query: QueryRecord): QueryRecord => {
  const result: QueryRecord = {...query};
  for (const baseField of dateRangeBases(model, result)) {
    const gteKey = `${baseField}_gte`;
    const lteKey = `${baseField}_lte`;
    const bounds: {$gte?: Date; $lte?: Date} = {};
    if (hasValue(result[gteKey])) {
      bounds.$gte = parseDateRangeBound(result[gteKey], gteKey);
    }
    if (hasValue(result[lteKey])) {
      bounds.$lte = parseDateRangeBound(result[lteKey], lteKey);
    }
    if (Object.keys(bounds).length === 0) {
      continue;
    }
    delete result[gteKey];
    delete result[lteKey];
    const direct = result[baseField];
    const isOperatorObject =
      typeof direct === "object" && direct !== null && !Array.isArray(direct);
    result[baseField] = isOperatorObject ? {...(direct as QueryRecord), ...bounds} : bounds;
  }
  return result;
};

// Ensures query params are allowed. Also checks nested query params when using $and/$or.
// The error names the field, the model, and the allowed list so a missing `queryFields`
// entry is obvious from the client (syncdb raises it as QueryFieldNotAllowedError).
const checkQueryParamAllowed = (
  queryParam: string,
  queryParamValue: unknown,
  queryFields: string[] = [],
  modelName = "this model"
): void => {
  // Only one level of and/or is supported: `$and: [{key1: value1}, {key2: value2}]`.
  if (COMPLEX_QUERY_PARAMS.includes(queryParam)) {
    for (const subQuery of queryParamValue as QueryRecord[]) {
      for (const subKey of Object.keys(subQuery)) {
        checkQueryParamAllowed(subKey, subQuery[subKey], queryFields, modelName);
      }
    }
    return;
  }
  if (queryFields.includes(queryParam)) {
    return;
  }
  const allowed = queryFields.length > 0 ? queryFields.join(", ") : "(none)";
  throw new BadRequestError({
    code: "query-param-not-allowed",
    detail:
      `${queryParam} is not allowed as a query param. ` +
      `Add "${queryParam}" to queryFields on the ${modelName} modelRouter to filter on it. ` +
      `Allowed: ${allowed}.`,
    meta: {allowedQueryFields: [...queryFields], model: modelName, queryParam},
    source: {parameter: queryParam},
    title: "Query parameter not allowed",
  });
};

// Sorting by a field discloses its order even when responses hide it, so list sorts are
// limited to fields the router declares sortable (queryFields, options.sort, sortFields).
const checkListSortAllowed = <T>(
  sort: unknown,
  options: ModelRouterOptions<T>,
  modelName: string
): void => {
  const allowed = getAllowedSortFields(options);
  const result = checkSortFields(sort, allowed);
  if (result.allowed) {
    return;
  }
  if (result.error === "invalid-sort") {
    throw new BadRequestError({
      code: "invalid-sort",
      detail: "sort must be a space-separated list of fields, each optionally prefixed with -.",
      source: {parameter: "sort"},
      title: "Invalid sort",
    });
  }
  const allowedList = allowed.length > 0 ? allowed.join(", ") : "(none)";
  throw new BadRequestError({
    code: "sort-field-not-allowed",
    detail:
      `${result.field} is not allowed as a sort field. ` +
      `Add "${result.field}" to sortFields or queryFields on the ${modelName} modelRouter ` +
      `to sort on it. Allowed: ${allowedList}.`,
    meta: {allowedSortFields: allowed, model: modelName, sortField: result.field},
    source: {parameter: "sort"},
    title: "Sort field not allowed",
  });
};

const checkListTotalModeParam = (value: unknown): void => {
  if (value === undefined || isListTotalMode(value)) {
    return;
  }
  throw new BadRequestError({
    code: "invalid-total-mode",
    detail: `Invalid totalMode: ${String(value)}. Use exact, capped or none.`,
    source: {parameter: "totalMode"},
    title: "Invalid totalMode",
  });
};

// Runs after the sort allowlist, so a disallowed field keeps that error.
const checkListCursorParams = (query: QueryRecord, routerSort: unknown): void => {
  if (query.after !== undefined && typeof query.after !== "string") {
    throw new BadRequestError({
      code: "invalid-cursor",
      detail: "Send after once, as a single cursor string.",
      source: {parameter: "after"},
      title: "Invalid cursor",
    });
  }
  if (!isCursorQuery(query)) {
    return;
  }
  if (query.page !== undefined) {
    throw new BadRequestError({
      code: "cursor-with-page",
      detail: "Send either page or a cursor (pagination=cursor / after), not both.",
      source: {parameter: "page"},
      title: "page cannot be combined with cursor pagination",
    });
  }
  parseCursorSort(query.sort || routerSort);
  if (typeof query.after === "string" && query.after !== "") {
    decodeListCursor(query.after);
  }
};

/**
 * Throws a 400 for a sort, totalMode, cursor, or filter param the router does not allow. The REST
 * route runs it as middleware ahead of query validation; `executeList` runs it again.
 */
export const validateListQuery = <T>(
  query: QueryRecord,
  options: ModelRouterOptions<T>,
  modelName: string
): void => {
  if (query.sort !== undefined) {
    checkListSortAllowed(query.sort, options, modelName);
  }
  checkListTotalModeParam(query.totalMode);
  checkListCursorParams(query, options.sort);
  for (const queryParam of Object.keys(query)) {
    if (!PAGINATION_QUERY_PARAMS.includes(queryParam)) {
      checkQueryParamAllowed(queryParam, query[queryParam], options.queryFields, modelName);
    }
  }
};

/** The cheaper of the router's mode and the request's: a request can lower the cost only. */
const effectiveListTotalMode = (
  routerMode: ListTotalMode | undefined,
  requestMode: unknown
): ListTotalMode => {
  const base = routerMode ?? "exact";
  if (!isListTotalMode(requestMode)) {
    return base;
  }
  return LIST_TOTAL_MODE_COST[requestMode] < LIST_TOTAL_MODE_COST[base] ? requestMode : base;
};

/** Builds the Mongo filter from the request's filter params and the router's defaults. */
const buildFilterFromParams = <T>(
  model: ModelLike<T>,
  options: ModelRouterOptions<T>,
  query: QueryRecord
): QueryRecord => {
  const filter: QueryRecord = {...(options.defaultQueryParams ?? {})};
  for (const [param, value] of Object.entries(query)) {
    if (PAGINATION_QUERY_PARAMS.includes(param)) {
      continue;
    }
    // Query strings carry booleans as text.
    if (value === "true") {
      filter[param] = true;
    } else if (value === "false") {
      filter[param] = false;
    } else {
      filter[param] = value;
    }
  }
  return mergeDateRangeQueryParams(model, filter);
};

// `period` is parsed and applied in queryFilter; it is not part of any schema.
const withoutPeriod = (filter: QueryRecord): QueryRecord =>
  filter.period ? {...filter, period: undefined} : filter;

/** Runs `queryFilter`; `null` means the caller may see nothing. */
const applyQueryFilter = async <T>(
  options: ModelRouterOptions<T>,
  ctx: HookContext,
  filter: QueryRecord
): Promise<QueryRecord | null> => {
  if (!options.queryFilter) {
    return withoutPeriod(filter);
  }
  let extra: QueryRecord | null | undefined;
  try {
    extra = await options.queryFilter(
      ctx.user as Parameters<NonNullable<typeof options.queryFilter>>[0],
      filter
    );
  } catch (error: unknown) {
    throw passthroughOrWrap(error, {
      code: "query-filter-error",
      status: 400,
      title: "Query filter error",
    });
  }
  if (extra === null) {
    return null;
  }
  const merged: QueryRecord = {...filter, ...extra};
  for (const [key, value] of Object.entries(extra ?? {})) {
    if (value === undefined) {
      delete merged[key];
    }
  }
  return withoutPeriod(merged);
};

const invalidCursor = (): BadRequestError =>
  new BadRequestError({
    code: "invalid-cursor",
    detail: "The cursor does not name a row in this list.",
    source: {parameter: "after"},
    title: "Invalid cursor",
  });

/** Narrows `filter` to the rows after the cursor's anchor row. */
const filterAfterCursor = async <T>({
  after,
  filter,
  model,
  sort,
}: {
  after: string;
  filter: QueryRecord;
  model: ModelLike<T>;
  sort: NonNullable<ReturnType<typeof parseCursorSort>>;
}): Promise<QueryRecord> => {
  let anchorId: unknown;
  try {
    anchorId = model.schema.path("_id").cast(decodeListCursor(after).id, null, false);
  } catch {
    anchorId = undefined;
  }
  // The anchor is read under the request's own filter: a cursor from another user, or for a
  // row since deleted, does not resolve.
  const anchor =
    anchorId === undefined
      ? null
      : ((await findOneOrNoneFor(
          model,
          withAndClause(filter, {_id: anchorId}) as never
        )) as Document | null);
  if (!anchor) {
    throw invalidCursor();
  }
  return withAndClause(
    filter,
    buildCursorFilter({
      anchorId: anchor._id,
      anchorSortValue:
        sort.field === "_id"
          ? anchor._id
          : // The stored value, not a getter's transform of it, bounds the range.
            cursorSortValue(anchor.get(sort.field, null, {getters: false}), sort.field),
      direction: sort.direction,
      sortField: sort.field,
    })
  );
};

const parsePage = (page: unknown): number => {
  if (Number(page) === 0 || Number.isNaN(Number(page))) {
    throw new BadRequestError({
      code: "invalid-page",
      detail: `Invalid page: ${page}`,
      source: {parameter: "page"},
      title: "Invalid page",
    });
  }
  return Number(page);
};

const applySort = <Q extends {sort: (arg: string) => Q}>(
  builtQuery: Q,
  cursorSort: ReturnType<typeof parseCursorSort> | undefined,
  requestSort: unknown,
  routerSort: unknown
): Q => {
  if (cursorSort) {
    // _id breaks ties in the sort direction, so every row has one position.
    const prefix = cursorSort.direction === -1 ? "-" : "";
    return builtQuery.sort(
      cursorSort.field === "_id" ? `${prefix}_id` : `${prefix}${cursorSort.field} ${prefix}_id`
    );
  }
  // A request's sort takes precedence over options.sort.
  const sort = requestSort || routerSort;
  return sort ? builtQuery.sort(sort as string) : builtQuery;
};

interface TotalInput<T> {
  data: unknown[];
  filter: QueryRecord;
  isCursor: boolean;
  isFirstPage: boolean;
  limit: number;
  model: ModelLike<T>;
  options: ModelRouterOptions<T>;
  query: QueryRecord;
  run: () => Promise<unknown[]>;
}

/**
 * Finds the page and counts alongside it. On later pages the count runs beside the find; on the
 * first page it waits, because a page that holds the whole result needs no count.
 */
const findWithTotal = async <T>(
  input: Omit<TotalInput<T>, "data">
): Promise<{data: unknown[]; total?: number; totalCapped: boolean}> => {
  const {filter, isCursor, isFirstPage, limit, model, options, query, run} = input;
  // Cursor mode is for lists too large to count cheaply, so it counts only when asked.
  const totalMode =
    isCursor && query.totalMode === undefined
      ? "none"
      : effectiveListTotalMode(options.total, query.totalMode);
  const totalCap = options.totalCap ?? DEFAULT_LIST_TOTAL_CAP;
  const runCount = (): Promise<number> =>
    // exec() gives a real promise: a mongoose Query re-runs on every then/catch.
    totalMode === "capped"
      ? model.countDocuments(filter, {limit: totalCap + 1}).exec()
      : model.countDocuments(filter).exec();
  let countPromise: Promise<number> | undefined;
  if (totalMode !== "none" && !isFirstPage) {
    countPromise = runCount();
    // Settled below; this only keeps a failed find from leaving an unhandled rejection.
    countPromise.catch(() => {});
  }
  let data: unknown[];
  try {
    data = await run();
  } catch (error: unknown) {
    throw passthroughOrWrap(error, {code: "list-error", title: "List error"});
  }
  if (totalMode === "none") {
    return {data, totalCapped: false};
  }
  // The find asked for limit + 1 rows from the start and got at most limit: that is the
  // whole result, so its length is the count.
  if (isFirstPage && data.length <= limit) {
    return {data, total: data.length, totalCapped: false};
  }
  const counted = await (countPromise ?? runCount());
  if (totalMode === "capped" && counted > totalCap) {
    return {data, total: totalCap, totalCapped: true};
  }
  return {data, total: counted, totalCapped: false};
};

export interface ExecuteListInput<T> {
  ctx: HookContext;
  /**
   * A filter already built and validated by the caller (MCP). Replaces the one built from `query`,
   * which then only supplies pagination params.
   */
  filter?: QueryRecord;
  /** Page-size overrides; REST uses the router's `defaultLimit` and `maxLimit`. */
  limits?: {defaultLimit: number; maxLimit: number};
  model: ModelLike<T>;
  options: ModelRouterOptions<T>;
  /** Populate paths already resolved by the caller; defaults to the router's. */
  populatePaths?: PopulatePath[];
  /** Raw request params: filters plus `limit`, `page`, `sort`, `pagination`, `after`, `totalMode`. */
  query: QueryRecord;
  /** Replaces the router's `responseHandler`. Its errors are not wrapped. */
  serialize?: (rows: unknown[]) => Promise<unknown>;
}

export interface ExecuteListResult {
  data: unknown;
  /** True when the response is `{data}` only (an empty filter result or a non-array handler value). */
  bare?: boolean;
  limit: number;
  more: boolean;
  nextCursor?: string | null;
  page?: unknown;
  total?: number;
  totalCapped?: boolean;
}

const serializeRows = async <T>(input: ExecuteListInput<T>, rows: unknown[]): Promise<unknown> => {
  if (input.serialize) {
    return input.serialize(rows);
  }
  const handler = input.options.responseHandler ?? defaultResponseHandler;
  try {
    return await handler(rows as never, "list", input.ctx, input.options);
  } catch (error: unknown) {
    throw passthroughOrWrap(error, {
      code: "response-handler-error",
      title: "responseHandler error",
    });
  }
};

const warnOnTruncation = <T>(model: ModelLike<T>, limit: number, query: QueryRecord): void => {
  const msg = `More than ${limit} results returned for ${model.collection.name} without pagination, data may be silently truncated. req.query: ${JSON.stringify(query)}`;
  logger.warn(msg);
  try {
    Sentry.captureMessage(msg);
  } catch (error) {
    logger.error(`Error capturing message: ${error}`);
  }
};

/** Finds one page under `filter`: cursor or offset position, sort, populate, and the total. */
const findPage = async <T>({
  filter,
  isCursor,
  limit,
  model,
  options,
  populatePaths,
  query,
}: {
  filter: QueryRecord;
  isCursor: boolean;
  limit: number;
  model: ModelLike<T>;
  options: ModelRouterOptions<T>;
  populatePaths?: PopulatePath[];
  query: QueryRecord;
}): Promise<{after?: string; data: unknown[]; total?: number; totalCapped: boolean}> => {
  const after = typeof query.after === "string" && query.after !== "" ? query.after : undefined;
  const cursorSort = isCursor ? parseCursorSort(query.sort || options.sort) : undefined;
  const findFilter =
    cursorSort && after
      ? await filterAfterCursor({after, filter, model, sort: cursorSort})
      : filter;

  let builtQuery = model.find(findFilter).limit(limit + 1);
  if (query.page) {
    builtQuery = builtQuery.skip((parsePage(query.page) - 1) * limit);
  }
  builtQuery = applySort(builtQuery, cursorSort, query.sort, options.sort);
  const populated = addPopulateToQuery(builtQuery, populatePaths ?? options.populatePaths);

  const isFirstPage = isCursor ? !after : !query.page || Number(query.page) === 1;
  const found = await findWithTotal({
    filter,
    isCursor,
    isFirstPage,
    limit,
    model,
    options,
    query,
    run: () => populated.exec(),
  });
  return {after, ...found};
};

/** Picks the page size: the requested limit capped at the max, else the default. */
const resolveLimit = <T>(input: ExecuteListInput<T>): number => {
  const {options, query} = input;
  const limits = input.limits ?? {
    defaultLimit: options.defaultLimit ?? 100,
    maxLimit: options.maxLimit ?? 500,
  };
  return Number(query.limit) ? Math.min(Number(query.limit), limits.maxLimit) : limits.defaultLimit;
};

/** Trims the extra look-ahead row, wrapping a failure from a handler's odd return value. */
const trimPage = (serialized: unknown[], limit: number, more: boolean): unknown[] => {
  if (!more) {
    return serialized;
  }
  try {
    return serialized.slice(0, limit);
  } catch (error: unknown) {
    throw passthroughOrWrap(error, {
      code: "serialization-error",
      title: "Serialization error",
    });
  }
};

/** Serializes a found page and shapes the list result, including the cursor. */
const buildListResult = async <T>({
  data,
  input,
  isCursor,
  limit,
  total,
  totalCapped,
}: {
  data: unknown[];
  input: ExecuteListInput<T>;
  isCursor: boolean;
  limit: number;
  total?: number;
  totalCapped: boolean;
}): Promise<ExecuteListResult> => {
  const {model, query} = input;
  // Cursor mode serializes only this page's rows: nextCursor names the last of them, so a
  // responseHandler that drops rows cannot pull the next page's first row forward.
  const serialized = await serializeRows(input, isCursor ? data.slice(0, limit) : data);
  if (!Array.isArray(serialized)) {
    return {bare: true, data: serialized, limit, more: false};
  }
  // In cursor mode a responseHandler that drops rows must not end the walk early.
  const more = isCursor ? data.length > limit : serialized.length === limit + 1;
  if (more && !query.page && !isCursor) {
    warnOnTruncation(model, limit, query);
  }
  return {
    data: trimPage(serialized, limit, more),
    limit,
    more,
    page: query.page,
    ...(total !== undefined ? {total} : {}),
    ...(totalCapped ? {totalCapped: true} : {}),
    ...(isCursor
      ? {
          nextCursor: more
            ? encodeListCursor({id: String((data[limit - 1] as Document)._id)})
            : null,
        }
      : {}),
  };
};

/** Runs a list: validates the request, filters, pages, sorts, counts, and serializes. */
export const executeList = async <T>(input: ExecuteListInput<T>): Promise<ExecuteListResult> => {
  const {ctx, model, options, query} = input;
  validateListQuery(query, options, model.modelName);
  const limit = resolveLimit(input);
  const isCursor = isCursorQuery(query);

  const initial = input.filter ?? buildFilterFromParams(model, options, query);
  const filter = await applyQueryFilter(options, ctx, initial);
  if (filter === null) {
    // Cursor clients loop until nextCursor is null, so the empty page still carries it.
    return isCursor
      ? {data: [], limit, more: false, nextCursor: null}
      : {bare: true, data: [], limit, more: false};
  }

  const {data, total, totalCapped} = await findPage({
    filter,
    isCursor,
    limit,
    model,
    options,
    populatePaths: input.populatePaths,
    query,
  });
  return buildListResult({data, input, isCursor, limit, total, totalCapped});
};

/** The REST body for a list result. */
export const listResultToBody = (result: ExecuteListResult): Record<string, unknown> => {
  if (result.bare) {
    return {data: result.data};
  }
  const {bare: _bare, ...body} = result;
  return body;
};
