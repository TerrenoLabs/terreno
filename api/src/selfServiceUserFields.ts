import {logger} from "./logger";
import {isWriteKeyForField} from "./rbac/userWriteGuards";
import type {SecureDefaultsReporter} from "./secureDefaults";

/** Fields every self-service route accepts when the app sets no allowlist and mode is `enforce`. */
export const DEFAULT_SELF_SERVICE_WRITABLE_FIELDS = ["name", "email"] as const;

export interface FilterSelfServiceBodyArgs {
  alwaysAllowed?: readonly string[];
  body: Record<string, unknown>;
  /** The app's configured allowlist. Unset falls back to the secure-defaults behaviour. */
  configured?: readonly string[];
  reporter?: SecureDefaultsReporter;
  /** Route label for logs, e.g. `PATCH /auth/me`. */
  route: string;
}

const isAllowedKey = (key: string, allowed: readonly string[]): boolean => {
  return allowed.some((field) => isWriteKeyForField(key, field));
};

/**
 * Keeps only the allowlisted top-level fields of a self-service write body; a dotted key counts by
 * its root field. With no configured list, `warn` mode keeps every key and reports each field
 * outside the default list once, and `enforce` applies the default list. Dropped keys are logged
 * by name, never by value.
 */
export const filterSelfServiceBody = ({
  alwaysAllowed = [],
  body,
  configured,
  reporter,
  route,
}: FilterSelfServiceBodyArgs): Record<string, unknown> => {
  const defaults = [...DEFAULT_SELF_SERVICE_WRITABLE_FIELDS, ...alwaysAllowed];
  if (configured === undefined && reporter?.mode !== "enforce") {
    for (const key of Object.keys(body)) {
      if (isAllowedKey(key, defaults)) {
        continue;
      }
      reporter?.report({
        code: "profile-writable-fields",
        key: key.split(".")[0],
        message: `${route} accepts the user field "${key.split(".")[0]}" because no authOptions.profileWritableFields allowlist is set.`,
      });
    }
    return body;
  }
  const allowed = [...(configured ?? DEFAULT_SELF_SERVICE_WRITABLE_FIELDS), ...alwaysAllowed];
  const kept: Record<string, unknown> = {};
  const dropped: string[] = [];
  for (const [key, value] of Object.entries(body)) {
    if (isAllowedKey(key, allowed)) {
      kept[key] = value;
      continue;
    }
    dropped.push(key);
  }
  if (dropped.length > 0) {
    logger.warn(`Ignored non-allowlisted user fields on ${route}: ${dropped.join(", ")}`);
  }
  return kept;
};
