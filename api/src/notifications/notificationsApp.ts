import type {Application} from "express";
import {DateTime} from "luxon";
import type {Model} from "mongoose";
import {z} from "zod";
import {
  type ModelRouterOptions,
  type ModelRouterRegistration,
  modelRouter,
  type OpenApiMiddleware,
} from "../api";
import type {User} from "../auth";
import {APIError} from "../errors";
import type {RouteTable} from "../http/defineRoutes";
import {logger} from "../logger";
import {Notification} from "../models/notification";
import {NotificationPreference} from "../models/notificationPreference";
import {OwnerQueryFilter, Permissions} from "../permissions";
import type {TerrenoPlugin} from "../terrenoPlugin";
import type {NotificationDocument} from "../types/notification";
import type {NotificationPreferenceDocument} from "../types/notificationPreference";
import {
  assertValidNotificationArchivedAt,
  assertValidNotificationReadAt,
  configureNotificationService,
  type NotificationServiceOptions,
  type NotificationsCommsService,
} from "./notificationService";

export interface NotificationsAppOptions extends NotificationServiceOptions {
  getComms?: () => NotificationsCommsService;
  retainDays?: number;
  userModel?: Model<{email?: string; phone?: string}>;
}

const PREFERENCE_CHANNELS = ["inapp", "mail", "push", "sms"] as const;

const parseNotificationDate = (value: unknown, fieldName: "archivedAt" | "readAt"): Date | null => {
  if (value === null || value === undefined) {
    return null;
  }
  if (value instanceof Date) {
    return value;
  }
  if (typeof value === "string") {
    const parsed = DateTime.fromISO(value);
    if (!parsed.isValid) {
      throw new APIError({status: 400, title: `${fieldName} must be a date or null`});
    }
    return parsed.toJSDate();
  }
  throw new APIError({status: 400, title: `${fieldName} must be a date or null`});
};

const sanitizeNotificationUpdate = (body: unknown): NotificationDocument => {
  const payload = body as Partial<Pick<NotificationDocument, "archivedAt" | "readAt">> & {
    archivedAt?: unknown;
    readAt?: unknown;
  };
  const update: Partial<NotificationDocument> = {};
  if (payload.readAt !== undefined) {
    assertValidNotificationReadAt(payload.readAt);
    update.readAt = parseNotificationDate(payload.readAt, "readAt");
  }
  if (payload.archivedAt !== undefined) {
    assertValidNotificationArchivedAt(payload.archivedAt);
    update.archivedAt = parseNotificationDate(payload.archivedAt, "archivedAt");
  }
  return update as NotificationDocument;
};

const sanitizePreferenceUpdate = (body: unknown): NotificationPreferenceDocument => {
  const payload = body as Partial<NotificationPreferenceDocument>;
  const update: Partial<NotificationPreferenceDocument> = {};
  for (const channel of PREFERENCE_CHANNELS) {
    if (channel in payload) {
      update[channel] = payload[channel];
    }
  }
  return update as NotificationPreferenceDocument;
};

export class NotificationsApp implements TerrenoPlugin {
  private readonly options: NotificationsAppOptions;
  private routers?: ModelRouterRegistration[];

  /** Both collections' fetch-core routes, empty until `register` builds the routers. */
  get fetchRoutes(): RouteTable {
    return {routes: (this.routers ?? []).flatMap((router) => router.fetchRoutes.routes)};
  }

  constructor(options: NotificationsAppOptions = {}) {
    this.options = options;
  }

  register(app: Application, openApi?: unknown): void {
    configureNotificationService({
      getComms: this.options.getComms,
      retainDays: this.options.retainDays,
      userModel: this.options.userModel,
    });

    if (this.routers) {
      for (const router of this.routers) {
        app.use(router.path, router.router);
      }
      return;
    }

    const openApiMiddleware = openApi as OpenApiMiddleware | undefined;
    const sharedRouterOptions: Partial<ModelRouterOptions<NotificationDocument>> = openApiMiddleware
      ? {openApi: openApiMiddleware}
      : {};

    const notificationsRouter = modelRouter<NotificationDocument>("/notifications", Notification, {
      ...sharedRouterOptions,
      collectionActions: {
        "mark-all-read": {
          handler: async ({user}) => {
            if (!user?.id) {
              throw new APIError({status: 401, title: "Authentication required"});
            }

            const unread = await Notification.find({
              $or: [{readAt: null}, {readAt: {$exists: false}}],
              ownerId: user.id,
            });
            const now = DateTime.now().toJSDate();
            let modified = 0;
            for (const row of unread) {
              row.readAt = now;
              await row.save();
              modified += 1;
            }

            logger.info("[notifications] mark-all-read", {modified, userId: user.id});
            return {modified};
          },
          method: "POST",
          permissions: [Permissions.IsAuthenticated],
          response: z.object({modified: z.number()}),
          summary: "Mark all of the caller's unread notifications as read",
          tag: "notifications",
        },
      },
      permissions: {
        create: [],
        delete: [Permissions.IsOwner],
        list: [Permissions.IsAuthenticated],
        read: [Permissions.IsOwner],
        update: [Permissions.IsOwner],
      },
      preUpdate: sanitizeNotificationUpdate,
      queryFields: ["_id", "ownerId", "readAt", "archivedAt", "kind"],
      queryFilter: OwnerQueryFilter,
      sort: "-created",
      sync: {scope: {type: "owner"}},
    });
    app.use(notificationsRouter.path, notificationsRouter.router);

    const preferencesRouter = modelRouter<NotificationPreferenceDocument>(
      "/notification-preferences",
      NotificationPreference,
      {
        ...(openApiMiddleware ? {openApi: openApiMiddleware} : {}),
        permissions: {
          create: [Permissions.IsAuthenticated],
          delete: [Permissions.IsOwner],
          list: [Permissions.IsAuthenticated],
          read: [Permissions.IsOwner],
          update: [Permissions.IsOwner],
        },
        preCreate: (body, req) => {
          const user = req.user as User | undefined;
          if (!user?.id) {
            throw new APIError({status: 401, title: "Authentication required"});
          }
          const payload = body as Partial<NotificationPreferenceDocument>;
          return {
            ...payload,
            ownerId: user.id,
          } as unknown as NotificationPreferenceDocument;
        },
        preUpdate: sanitizePreferenceUpdate,
        queryFields: ["ownerId"],
        queryFilter: OwnerQueryFilter,
        sort: "-created",
        sync: {scope: {type: "owner"}},
      }
    );
    app.use(preferencesRouter.path, preferencesRouter.router);
    this.routers = [notificationsRouter, preferencesRouter];

    logger.info("NotificationsApp registered", {retainDays: this.options.retainDays ?? 0});
  }
}
