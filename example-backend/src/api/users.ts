import {
  APIError,
  changeUserPassword,
  type JSONValue,
  Membership,
  modelRouter,
  Organization,
  Permissions,
  z,
} from "@terreno/api";
import type {Document} from "mongoose";
import {User} from "../models/user";
import type {UserDocument} from "../types/models/userTypes";

const setPasswordBodySchema = z
  .object({
    password: z.string().min(8),
  })
  .strict();

type SerializableUser = UserDocument | (Document & UserDocument);

const workspaceSchema = z
  .object({
    _id: z.string().describe("Organization id, sent as X-Organization-Id"),
    name: z.string().describe("Organization name"),
  })
  .strict();

/**
 * The enabled organizations the caller is an active member of, in any role, sorted by name.
 * `/orgs/mine` lists only orgs the caller administers, so plain members use this to pick a
 * workspace (Studio and AI).
 */
export const listWorkspacesForUser = async (
  userId: string
): Promise<z.infer<typeof workspaceSchema>[]> => {
  const memberships = await Membership.findActiveForUser(userId);
  if (memberships.length === 0) {
    return [];
  }
  const organizations = await Organization.find({
    _id: {$in: memberships.map((membership) => membership.organizationId)},
    disabled: {$ne: true},
  }).sort({name: 1});
  return organizations.map((organization) => ({
    _id: String(organization._id),
    name: organization.name,
  }));
};

const serializeUser = (doc: SerializableUser): Record<string, unknown> => {
  const obj = doc.toObject ? doc.toObject() : doc;
  const {hash, salt, ...rest} = obj as Record<string, unknown> & {hash?: unknown; salt?: unknown};
  return rest;
};

export const usersRouter = modelRouter("/users", User, {
  admin: {
    adminAccess: {},
    defaultSort: "-created",
    displayName: "Users",
    fieldsets: [
      {fields: ["email", "name"], title: "Profile"},
      {fields: ["admin", "roles", "oauthProvider"], title: "Access"},
    ],
    filters: [{field: "admin", kind: "boolean", label: "Admin user"}],
    group: "App data",
    hiddenFields: ["hash", "salt"],
    listDisplayLinks: ["email"],
    listFields: ["email", "name", "admin", "emailVerified", "created"],
    pageSize: 50,
    readonlyFields: ["email"],
    recordTitleField: "name",
    searchFields: ["email", "name"],
    sortableFields: ["email", "name", "admin", "created"],
  },
  collectionActions: {
    workspaces: {
      description:
        "The enabled organizations the caller is an active member of (any role), sorted by " +
        "name. Clients offer them, plus Personal, as workspaces.",
      handler: async ({user}) => {
        const userId = user?.id ?? (user?._id ? String(user._id) : undefined);
        if (!userId) {
          throw new APIError({status: 401, title: "Unauthorized"});
        }
        return listWorkspacesForUser(userId);
      },
      method: "GET",
      permissions: [Permissions.IsAuthenticated],
      response: z.array(workspaceSchema),
      summary: "List the caller's workspaces",
    },
  },
  instanceActions: {
    password: {
      body: setPasswordBodySchema,
      handler: async ({body, doc, req, user}) => {
        const password = (body as z.infer<typeof setPasswordBodySchema>).password;
        if (!password.trim() || password.trim().length < 8) {
          throw new APIError({status: 400, title: "Password must be at least 8 characters"});
        }
        const admin = user as {_id?: unknown; id?: string} | undefined;
        // Ends the user's refresh tokens, MCP credentials, and Better Auth sessions too.
        await changeUserPassword(doc, password, {
          adminId: admin?._id ?? admin?.id,
          app: req.app,
        });
        return {_id: doc._id.toString(), message: "Password updated"};
      },
      method: "POST",
      permissions: [Permissions.IsAdmin],
      response: z
        .object({
          _id: z.string(),
          message: z.string(),
        })
        .strict(),
      summary: "Set a user's password as an admin",
      tag: "admin-users",
    },
  },
  mcp: {
    excludeFields: ["hash", "salt", "attempts", "last"],
    methods: ["list", "read"],
  },
  permissions: {
    create: [Permissions.IsAdmin],
    delete: [Permissions.IsAdmin],
    list: [Permissions.IsAdmin],
    read: [Permissions.IsAdmin],
    update: [Permissions.IsAdmin],
  },
  queryFields: ["email", "name"],
  responseHandler: async (value): Promise<JSONValue> => {
    if (Array.isArray(value)) {
      return value.map(serializeUser) as JSONValue;
    }
    return serializeUser(value) as JSONValue;
  },
  sort: "-created",
});
