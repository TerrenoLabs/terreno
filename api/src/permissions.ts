import type express from "express";
import type {NextFunction} from "express";
import type {Model} from "mongoose";

import type {ModelRouterOptions, RESTMethod} from "./api";
import type {User} from "./auth";
import {loadDocOr404} from "./docLoader";
import {APIError} from "./errors";
import {methodPermissionDeniedError} from "./modelRouterWrites";
import {isOrgMemberPermission, OrgQueryFilter} from "./orgs/orgPermissions";
import {getCurrentRequestContext} from "./requestContext";
import type {RegisteredUser} from "./types/register";

export type PermissionMethod<T> = (
  method: RESTMethod,
  user?: RegisteredUser,
  obj?: T
) => boolean | Promise<boolean>;

/**
 * Permission that refuses an MCP OAuth access token unless it was granted `scope`. Other
 * credentials (the user's own JWT or Better Auth session, and `mcp_` service tokens) are not
 * scoped and pass. Combine it with the method's other permissions, for example
 * `[Permissions.IsAuthenticated, requireOAuthScope("write")]`.
 */
export const requireOAuthScope = (scope: string): PermissionMethod<unknown> => {
  return (): boolean => {
    const context = getCurrentRequestContext();
    if (context?.credential !== "oauth") {
      return true;
    }
    return context.oauthScopes?.includes(scope) === true;
  };
};

export interface RESTPermissions<T> {
  create: PermissionMethod<T>[];
  list: PermissionMethod<T>[];
  read: PermissionMethod<T>[];
  update: PermissionMethod<T>[];
  delete: PermissionMethod<T>[];
}

/**
 * Filters list queries to documents the user owns. Reads only `id`, so the app's registered
 * user type (`TerrenoRegister`) passes through without having to match `User` exactly.
 */
export const OwnerQueryFilter = (user?: object): {ownerId: string | undefined} | null => {
  if (user) {
    // Mongoose 9 documents type no `id` (it is a runtime virtual), so read it structurally.
    const {id} = user as {id?: unknown};
    return {ownerId: id === undefined || id === null ? undefined : String(id)};
  }
  return null;
};

/**
 * A user that may belong to one or more organizations (tenants). Backends that use tenant-scoped
 * models add an `organizationIds` array to their user model; this interface lets the shared
 * permission/query-filter helpers read it without every consumer casting by hand.
 */
export interface OrganizationScopedUser extends User {
  organizationIds?: string[];
}

/** Reads the caller's organization ids, tolerating users without the `organizationIds` field. */
export const getUserOrganizationIds = (user?: User): string[] => {
  return (user as OrganizationScopedUser | undefined)?.organizationIds ?? [];
};

/**
 * Restricts list queries to the current request organization (`X-Organization-Id` or inferred
 * single org-admin membership). Does not read `User.organizationIds`.
 */
export const OrganizationQueryFilter = OrgQueryFilter;

/**
 * The user fields the built-in permissions read. Typed structurally, so the app's registered
 * user type (`TerrenoRegister`) can pass through them without having to match `User` exactly.
 */
type PermissionUser = Partial<Pick<User, "admin" | "id" | "isAnonymous">>;

export const Permissions = {
  IsAdmin: (_method: RESTMethod, user?: PermissionUser) => {
    return Boolean(user?.admin);
  },
  IsAny: () => {
    return true;
  },
  IsAuthenticated: (_method: RESTMethod, user?: PermissionUser) => {
    if (!user) {
      return false;
    }
    return Boolean(user.id);
  },
  IsAuthenticatedOrReadOnly: (method: RESTMethod, user?: PermissionUser) => {
    if (user?.id && !user?.isAnonymous) {
      return true;
    }
    return method === "list" || method === "read";
  },
  /**
   * Object-level permission for tenant-scoped documents: platform org actors must match the
   * current org context; everyone else needs an active Membership. With no object (list/create)
   * it returns true and defers to {@link OrganizationQueryFilter}.
   */
  IsOrganizationMember: isOrgMemberPermission,
  IsOwner: (_method: RESTMethod, user?: PermissionUser, obj?: unknown) => {
    // When checking if we can possibly perform the action, return true.
    if (!obj) {
      return true;
    }
    if (!user) {
      return false;
    }
    if (user?.admin) {
      return true;
    }
    const withOwner = obj as {ownerId?: {_id?: unknown} | unknown};
    const ownerObj = withOwner.ownerId as {_id?: unknown} | undefined;
    const ownerId = ownerObj?._id ?? withOwner.ownerId;
    return Boolean(user?.id && ownerId && String(ownerId) === String(user?.id));
  },
  IsOwnerOrReadOnly: (method: RESTMethod, user?: PermissionUser, obj?: unknown) => {
    // When checking if we can possibly perform the action, return true.
    if (!obj) {
      return true;
    }
    if (user?.admin) {
      return true;
    }

    const withOwner = obj as {ownerId?: unknown};
    if (user?.id && withOwner.ownerId && String(withOwner.ownerId) === String(user?.id)) {
      return true;
    }
    return method === "list" || method === "read";
  },
};

export const checkPermissions = async <T>(
  method: RESTMethod,
  permissions: PermissionMethod<T>[],
  user?: User,
  obj?: T
): Promise<boolean> => {
  let anyTrue = false;
  for (const perm of permissions) {
    if (!(await perm(method, user, obj))) {
      return false;
    }
    anyTrue = true;
  }
  return anyTrue;
};

// Check the permissions for a given model and method. If the method is a read, update, or delete,
// finds the relevant object, checks the permissions, and attaches the object to the request as
// req.obj.
export interface AuthorizeModelRequestArgs<T> {
  /** The HTTP verb; with `id` it picks the REST method. */
  httpMethod: string;
  id?: string;
  model: Model<T>;
  options: Pick<ModelRouterOptions<T>, "permissions" | "populatePaths">;
  user?: RegisteredUser;
}

const restMethodFor = ({httpMethod, id}: {httpMethod: string; id?: string}): RESTMethod => {
  const reqMethod = httpMethod.toLowerCase();
  if (reqMethod === "post") {
    return "create";
  }
  if (reqMethod === "get") {
    return id ? "read" : "list";
  }
  if (reqMethod === "patch") {
    return "update";
  }
  if (reqMethod === "delete") {
    return "delete";
  }
  throw new APIError({
    status: 405,
    title: `Method ${httpMethod} not allowed`,
  });
};

/**
 * Runs the method's permission checks without Express. For read, update, and delete it loads the
 * document, checks the object-level permissions, and returns it; create and list return undefined.
 */
export const authorizeModelRequest = async <T>({
  httpMethod,
  id,
  model,
  options,
  user,
}: AuthorizeModelRequestArgs<T>): Promise<T | undefined> => {
  const method = restMethodFor({httpMethod, id});
  const methodPermissions = options.permissions?.[method] ?? [];
  if (!(await checkPermissions(method, methodPermissions, user))) {
    throw methodPermissionDeniedError({
      method,
      modelName: model.modelName,
      permissions: methodPermissions,
      userId: user?.id,
    });
  }
  if (method === "create" || method === "list") {
    return undefined;
  }
  const data = await loadDocOr404<T>(model, id as string, options.populatePaths);
  if (!(await checkPermissions(method, methodPermissions, user, data))) {
    const ownerChecked = methodPermissions.some(
      (perm) => perm === Permissions.IsOwner || perm === Permissions.IsOwnerOrReadOnly
    );
    throw new APIError({
      code: ownerChecked ? "permission-denied-owner" : "permission-denied",
      hint: ownerChecked
        ? `\`Permissions.IsOwner\` needs ${model.modelName}.ownerId to equal the user's id; this user is not the owner.`
        : undefined,
      meta: {method, model: model.modelName},
      status: 403,
      title: `Access to GET on ${model.modelName}:${id} denied for ${user?.id}`,
    });
  }
  return data;
};

export const permissionMiddleware = <T>(
  model: Model<T>,
  options: Pick<ModelRouterOptions<T>, "permissions" | "populatePaths">
) => {
  return async (req: express.Request, _res: express.Response, next: NextFunction) => {
    if (req.method === "OPTIONS") {
      return next();
    }
    try {
      const data = await authorizeModelRequest<T>({
        httpMethod: req.method,
        id: req.params.id as string | undefined,
        model,
        options,
        user: req.user,
      });
      if (data !== undefined) {
        (req as express.Request & {obj?: T | null}).obj = data;
      }
      return next();
    } catch (error) {
      return next(error);
    }
  };
};
