import type {ModelRouterOptions} from "../api";
import {invalidFieldFilter, type QueryOperators} from "../listFilters";
import {isFieldExcluded} from "./schemaGenerator";
import type {MCPConfig, MCPToolArgs} from "./types";

/** Args consumed by pagination/population, never treated as filters. */
const RESERVED_LIST_ARGS = new Set(["limit", "page", "populate", "sort"]);

/**
 * Logical operators an MCP client may send. Mirrors the REST list endpoint, which allows
 * `$and` / `$or` and validates every nested key against `queryFields`.
 */
const ALLOWED_LOGICAL_OPERATORS = new Set(["$and", "$or"]);

/**
 * `$`-free names for the logical operators. The generated list tool schema advertises these
 * because the Claude API rejects tool input schemas whose property keys contain `$`.
 */
const LOGICAL_OPERATOR_ALIASES = new Map([
  ["and", "$and"],
  ["or", "$or"],
]);

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  return typeof value === "object" && value !== null && !Array.isArray(value);
};

/**
 * Resolve a filter key to the Mongo logical operator it names, if any.
 *
 * `$and` / `$or` are always logical operators. The `and` / `or` aliases are logical operators
 * unless the model has a filterable field literally named `and` / `or`: the real field takes
 * precedence (and the list tool schema then does not advertise that alias), so such models
 * combine filters with `$and` / `$or` instead.
 */
const resolveLogicalOperator = (
  key: string,
  allowedQueryFields: Set<string>
): string | undefined => {
  if (ALLOWED_LOGICAL_OPERATORS.has(key)) {
    return key;
  }
  const operator = LOGICAL_OPERATOR_ALIASES.get(key);
  if (!operator || allowedQueryFields.has(key)) {
    return undefined;
  }
  return operator;
};

interface LogicalClauseResult {
  clause?: Record<string, unknown>[];
  error?: string;
}

/**
 * Validate one branch of a logical clause and rewrite `and` / `or` aliases to `$and` / `$or`.
 * Every key must either be another logical operator or a field listed in `queryFields`,
 * matching REST's behavior. Keys inside a field's value are never rewritten.
 */
const validateLogicalBranch = (
  branch: Record<string, unknown>,
  allowedQueryFields: Set<string>,
  policy?: QueryOperators
): {branch?: Record<string, unknown>; error?: string} => {
  const rewritten: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(branch)) {
    const operator = resolveLogicalOperator(key, allowedQueryFields);
    if (operator) {
      if (operator in rewritten) {
        return {error: `Send either ${operator.slice(1)} or ${operator} in one filter, not both`};
      }
      const {clause, error} = validateLogicalClause(key, value, allowedQueryFields, policy);
      if (error) {
        return {error};
      }
      rewritten[operator] = clause;
      continue;
    }
    if (!allowedQueryFields.has(key)) {
      return {error: `${key} is not allowed as a filter field`};
    }
    const disallowed = invalidFieldFilter(key, value, policy);
    if (disallowed) {
      return {error: disallowed};
    }
    rewritten[key] = value;
  }

  return {branch: rewritten};
};

const validateLogicalClause = (
  operator: string,
  value: unknown,
  allowedQueryFields: Set<string>,
  policy?: QueryOperators
): LogicalClauseResult => {
  if (!Array.isArray(value) || value.length === 0) {
    return {error: `${operator} takes a non-empty array of filter objects`};
  }
  const clause: Record<string, unknown>[] = [];
  for (const item of value) {
    if (!isPlainObject(item)) {
      return {error: `${operator} takes an array of filter objects`};
    }
    const {branch, error} = validateLogicalBranch(item, allowedQueryFields, policy);
    if (error || !branch) {
      return {error};
    }
    clause.push(branch);
  }
  return {clause};
};

export interface BuildListQueryResult {
  query?: Record<string, unknown>;
  error?: string;
}

/**
 * Build a Mongo query from MCP list tool args.
 *
 * Only fields in `options.queryFields` may be filtered on, and values may use the
 * operators enabled in `options.queryOperators`. Filters combine with `and` / `or`
 * (or `$and` / `$or`, still accepted for older clients), translated to Mongo `$and` / `$or`.
 * Anything else is rejected rather than silently dropped so the calling LLM can correct
 * itself instead of receiving results for a query it did not ask for.
 */
export const buildListQuery = <T>({
  args,
  config,
  options,
}: {
  args: MCPToolArgs;
  config: MCPConfig;
  options: ModelRouterOptions<T>;
}): BuildListQueryResult => {
  const policy = options.queryOperators;
  const query: Record<string, unknown> = {...(options.defaultQueryParams ?? {})};
  const excludeFields = config.excludeFields ?? [];
  const allowedQueryFields = new Set(
    (options.queryFields ?? []).filter((field) => !isFieldExcluded(field, excludeFields))
  );

  const seenLogicalOperators = new Set<string>();
  for (const [key, value] of Object.entries(args)) {
    if (RESERVED_LIST_ARGS.has(key) || value === undefined) {
      continue;
    }

    const operator = resolveLogicalOperator(key, allowedQueryFields);
    if (operator) {
      if (seenLogicalOperators.has(operator)) {
        return {error: `Send either ${operator.slice(1)} or ${operator}, not both`};
      }
      seenLogicalOperators.add(operator);
      const {clause, error} = validateLogicalClause(key, value, allowedQueryFields, policy);
      if (error) {
        return {error};
      }
      query[operator] = clause;
      continue;
    }

    if (!allowedQueryFields.has(key)) {
      continue;
    }

    const disallowed = invalidFieldFilter(key, value, policy);
    if (disallowed) {
      return {error: disallowed};
    }

    query[key] = value;
  }

  return {query};
};
