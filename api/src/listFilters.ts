import {isEscapedRegexLiteral} from "./openApiValidator";

const operators = [
  "$all",
  "$eq",
  "$exists",
  "$gt",
  "$gte",
  "$in",
  "$lt",
  "$lte",
  "$ne",
  "$nin",
  "$options",
  "$regex",
  "$size",
] as const;

export type QueryOperators = Record<string, readonly (typeof operators)[number][]>;

export const MAX_LIST_OFFSET = 1_000_000;

const isScalar = (value: unknown): boolean =>
  value === null ||
  typeof value === "string" ||
  typeof value === "boolean" ||
  (typeof value === "number" && Number.isFinite(value));

/** REST and MCP accept only explicitly enabled field operators, each with flat operands. */
export const invalidFieldFilter = (
  field: string,
  value: unknown,
  policy?: QueryOperators
): string | undefined => {
  if (isScalar(value)) {
    return undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value) || !Object.keys(value).length) {
    return "Expected a scalar filter";
  }
  const allowed: readonly string[] = policy && Object.hasOwn(policy, field) ? policy[field] : [];
  for (const [key, operand] of Object.entries(value)) {
    if (!operators.some((op) => op === key) || !allowed.includes(key)) {
      return `${key} is not an allowed query operator`;
    }
    const isList = key === "$in" || key === "$nin" || key === "$all";
    if (isList ? !Array.isArray(operand) || !operand.every(isScalar) : !isScalar(operand)) {
      return `Invalid operand for ${key}`;
    }
    // Enabling $regex allows literal searches only, never caller-supplied patterns.
    if (key === "$regex" && (typeof operand !== "string" || !isEscapedRegexLiteral(operand))) {
      return "$regex accepts only escaped literal text";
    }
    if (key === "$options" && operand !== "i") {
      return "$options accepts only i";
    }
  }
  return undefined;
};
