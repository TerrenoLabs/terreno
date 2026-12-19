import {
  APIError,
  type ModelRouterRegistration,
  modelRouter,
  type PermissionMethod,
  Permissions,
} from "@terreno/api";
import type express from "express";

import {DocumentLink} from "./documentLinkModel";
import type {DocumentLinkDocument} from "./documentLinkTypes";
import {type AccessSettings, registerAccessRoutes} from "./linkAccessActions";
import {listLinkActivity} from "./linkActivity";
import {
  createRequestLink,
  createShareLink,
  requestBodySchema,
  type ShareSettings,
  senderNameFor,
  shareBodySchema,
} from "./linkCreateActions";
import {revokeLink} from "./linkRevoke";
import {toLinkView} from "./linkView";

export interface DocumentLinkRouterOptions {
  access: AccessSettings;
  ownerFolderFor: (req: express.Request) => string;
  /** The caller's own folder as their Documents view names it, when that view is wider. */
  ownerFolderAliasFor?: (req: express.Request) => string | undefined;
  /** Whether a signed-in user may use the owner-side link APIs (the Documents access policy). */
  canUseOwnerApis?: (user: unknown) => boolean;
  share: ShareSettings;
}

// Another user's link answers 404, so its existence is not disclosed.
const isOwnerOr404: PermissionMethod<DocumentLinkDocument> = (_method, user, obj) => {
  if (!obj) {
    return true;
  }
  if (!user || String(obj.ownerId) !== String(user.id)) {
    throw new APIError({disableExternalErrorTracking: true, status: 404, title: "Link not found"});
  }
  return true;
};

const LINK_VIEW_FIELDS = new Set([
  "_id",
  "created",
  "downloadCount",
  "expiresAt",
  "fileName",
  "filesReceived",
  "kind",
  "maxDownloads",
  "maxFiles",
  "note",
  "recipientEmail",
  "revokedAt",
]);

export const createDocumentLinkRouter = ({
  access,
  canUseOwnerApis,
  ownerFolderAliasFor,
  ownerFolderFor,
  share,
}: DocumentLinkRouterOptions): ModelRouterRegistration => {
  // Links follow the Documents policy: when Documents is admin-only, so are the link APIs.
  const hasDocumentsAccess: PermissionMethod<unknown> = (_method, user) => {
    if (canUseOwnerApis && !canUseOwnerApis(user)) {
      throw new APIError({status: 403, title: "Admin access required"});
    }
    return true;
  };
  const registration = modelRouter("/document-links", DocumentLink, {
    collectionActions: {
      request: {
        body: requestBodySchema,
        handler: async ({body, req, user}) => {
          const userDoc = user as {_id?: unknown; id?: string; name?: string} | undefined;
          const userId = userDoc?.id ?? String(userDoc?._id);
          return createRequestLink({
            body: requestBodySchema.parse(body),
            getStore: () => access.store,
            ownerFolder: ownerFolderFor(req),
            req,
            senderName: senderNameFor(userDoc?.name),
            settings: share,
            userId,
          });
        },
        method: "POST",
        permissions: [Permissions.IsAuthenticated, hasDocumentsAccess],
        status: 201,
        summary: "Ask one recipient to upload files",
      },
      share: {
        body: shareBodySchema,
        handler: async ({body, req, user}) => {
          const userDoc = user as {_id?: unknown; id?: string; name?: string} | undefined;
          const userId = userDoc?.id ?? String(userDoc?._id);
          return createShareLink({
            body: shareBodySchema.parse(body),
            getStore: () => access.store,
            ownerFolder: ownerFolderFor(req),
            ownerFolderAlias: ownerFolderAliasFor?.(req),
            req,
            senderName: senderNameFor(userDoc?.name),
            settings: share,
            userId,
          });
        },
        method: "POST",
        permissions: [Permissions.IsAuthenticated, hasDocumentsAccess],
        status: 201,
        summary: "Share a file with one recipient",
      },
    },
    endpoints: (linkRouter, routerOptions) =>
      registerAccessRoutes({options: routerOptions, router: linkRouter, settings: access}),
    instanceActions: {
      activity: {
        handler: async ({doc}) => listLinkActivity(String(doc._id)),
        method: "GET",
        permissions: [
          Permissions.IsAuthenticated,
          hasDocumentsAccess,
          isOwnerOr404 as PermissionMethod<unknown>,
        ],
        summary: "List what happened on a link, newest first",
      },
      revoke: {
        handler: async ({doc, req, user}) => {
          const userDoc = user as {_id?: unknown; id?: string} | undefined;
          const userId = userDoc?.id ?? String(userDoc?._id);
          return toLinkView(await revokeLink({link: doc, req, userId}));
        },
        method: "POST",
        permissions: [
          Permissions.IsAuthenticated,
          hasDocumentsAccess,
          isOwnerOr404 as PermissionMethod<unknown>,
        ],
        summary: "Revoke a link so it stops working",
      },
    },
    // `toLinkView` returns these, so the spec lists them and leaves out the private fields.
    openApiExtraModelProperties: {
      status: {
        description: "Whether the link can be used now",
        enum: ["active", "expired", "locked", "revoked", "used"],
        type: "string",
      },
    },
    openApiOmitModelProperties: [
      ...Object.keys(DocumentLink.schema.paths).filter(
        (path) => !LINK_VIEW_FIELDS.has(path) && !path.startsWith("__")
      ),
    ],
    permissions: {
      create: [],
      delete: [],
      list: [
        Permissions.IsAuthenticated,
        hasDocumentsAccess as PermissionMethod<DocumentLinkDocument>,
      ],
      read: [
        Permissions.IsAuthenticated,
        hasDocumentsAccess as PermissionMethod<DocumentLinkDocument>,
        isOwnerOr404,
      ],
      update: [],
    },
    queryFilter: (user) => (user ? {ownerId: user.id} : null),
    responseHandler: async (value) =>
      Array.isArray(value) ? value.map(toLinkView) : toLinkView(value as DocumentLinkDocument),
    sort: "-created",
  });
  return registration;
};
