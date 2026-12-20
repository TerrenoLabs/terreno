import {logger} from "./logger";
import {Permissions} from "./permissions";

type OwnerScopeOptions = {
  access?: unknown;
  ownerScopedList?: boolean;
  permissions?: {
    list?: unknown[];
    read?: unknown[];
    update?: unknown[];
    delete?: unknown[];
  };
  queryFilter?: unknown;
};

interface OwnerScopeModel {
  modelName: string;
  schema: {path: (name: string) => unknown};
}

interface OwnerListFilterUser {
  id?: unknown;
  admin?: boolean;
}

/**
 * Matches `Permissions.IsOwner`: admins see every row and a signed-in user sees their own rows.
 * With no user it returns `null` (an empty list) for callers such as sync that skip the HTTP
 * permission check; over HTTP, `IsOwner` refuses an anonymous caller before this runs.
 */
const ownerListFilter = (user?: OwnerListFilterUser): Record<string, unknown> | null => {
  if (user?.admin) {
    return {};
  }
  if (!user?.id) {
    return null;
  }
  return {ownerId: user.id};
};

const includesPermission = (list: unknown[] | undefined, permission: unknown): boolean => {
  return Boolean(list?.includes(permission));
};

const isOwnerPermission = (permission: unknown): boolean => {
  return permission === Permissions.IsOwner || permission === Permissions.IsOwnerOrReadOnly;
};

/**
 * Scopes `list` to the caller when it uses `Permissions.IsOwner` and nothing else filters it, so
 * the registry, sync and MCP all read the scoped options. Warns when a router's list is open
 * while its other operations are owner-gated. Returns the options unchanged otherwise.
 */
export const applyOwnerListScope = <O extends OwnerScopeOptions>(
  model: OwnerScopeModel,
  options: O
): O => {
  if (options.queryFilter || options.access || options.ownerScopedList === false) {
    return options;
  }
  const permissions = options.permissions;
  if (!permissions) {
    return options;
  }

  if (includesPermission(permissions.list, Permissions.IsOwner)) {
    if (!model.schema.path("ownerId")) {
      logger.warn(
        `modelRouter for ${model.modelName}: list uses Permissions.IsOwner but the model has no ` +
          "ownerId path, so the list is not scoped to the owner. Add an ownerId field or set a queryFilter."
      );
      return options;
    }
    logger.info(
      `modelRouter for ${model.modelName}: list is scoped to the owner (ownerScopedList). ` +
        "Set ownerScopedList: false or a queryFilter to change this."
    );
    return {...options, queryFilter: ownerListFilter};
  }

  const hasOwnerGatedOperation = [permissions.read, permissions.update, permissions.delete].some(
    (list) => list?.some(isOwnerPermission)
  );
  const hasOpenList =
    Boolean(permissions.list?.length) && !permissions.list?.some(isOwnerPermission);
  if (hasOwnerGatedOperation && hasOpenList) {
    logger.warn(
      `modelRouter for ${model.modelName}: read, update or delete is owner-gated but list returns ` +
        "every owner's rows. Set a queryFilter (for example OwnerQueryFilter) to scope it."
    );
  }
  return options;
};
