import {APIError, modelRouter, type PermissionMethod, Permissions} from "@terreno/api";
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
  shareBodySchema,
} from "./linkCreateActions";
import {revokeLink} from "./linkRevoke";
import {toLinkView} from "./linkView";

export interface DocumentLinkRouterOptions {
  access: AccessSettings;
  ownerFolderFor: (req: express.Request) => string;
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

export const createDocumentLinkRouter = ({
  access,
  ownerFolderFor,
  share,
}: DocumentLinkRouterOptions): express.Router => {
  const router = modelRouter(DocumentLink, {
    collectionActions: {
      request: {
        body: requestBodySchema,
        handler: async ({body, req, user}) => {
          const userDoc = user as {_id?: unknown; id?: string; name?: string} | undefined;
          const userId = userDoc?.id ?? String(userDoc?._id);
          return createRequestLink({
            body: requestBodySchema.parse(body),
            ownerFolder: ownerFolderFor(req),
            req,
            senderName: userDoc?.name ?? "",
            settings: share,
            userId,
          });
        },
        method: "POST",
        permissions: [Permissions.IsAuthenticated],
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
            req,
            senderName: userDoc?.name ?? "",
            settings: share,
            userId,
          });
        },
        method: "POST",
        permissions: [Permissions.IsAuthenticated],
        status: 201,
        summary: "Share a file with one recipient",
      },
    },
    endpoints: (linkRouter) => registerAccessRoutes({router: linkRouter, settings: access}),
    instanceActions: {
      activity: {
        handler: async ({doc}) => listLinkActivity(String(doc._id)),
        method: "GET",
        permissions: [Permissions.IsAuthenticated, isOwnerOr404 as PermissionMethod<unknown>],
        summary: "List what happened on a link, newest first",
      },
      revoke: {
        handler: async ({doc, req, user}) => {
          const userDoc = user as {_id?: unknown; id?: string} | undefined;
          const userId = userDoc?.id ?? String(userDoc?._id);
          return toLinkView(await revokeLink({link: doc, req, userId}));
        },
        method: "POST",
        permissions: [Permissions.IsAuthenticated, isOwnerOr404 as PermissionMethod<unknown>],
        summary: "Revoke a link so it stops working",
      },
    },
    permissions: {
      create: [],
      delete: [],
      list: [Permissions.IsAuthenticated],
      read: [Permissions.IsAuthenticated, isOwnerOr404],
      update: [],
    },
    queryFilter: (user) => (user ? {ownerId: user.id} : null),
    responseHandler: async (value) =>
      Array.isArray(value) ? value.map(toLinkView) : toLinkView(value as DocumentLinkDocument),
    sort: "-created",
  });
  return router;
};
