import {
  type AdminContribution,
  APIError,
  createOpenApiBuilder,
  defineRoutes,
  findOneOrNoneFor,
  logger,
  type ModelRouterOptions,
  type ModelRouterRegistration,
  modelRouter,
  mountRouter,
  mountRouteTable,
  type OpenApiMiddleware,
  type OpenApiSchemaProperty,
  type PermissionMethod,
  Permissions,
  type RouteTable,
  reply,
  type TerrenoPlugin,
  z,
} from "@terreno/api";
import type express from "express";
import type {Application} from "express";
import {DateTime} from "luxon";
import type {Model} from "mongoose";
import {parseQueryAppVersion} from "./appVersion";
import {announcementHelpRoutes} from "./helpRoutes";
import {Announcement, toAnnouncementPublic} from "./models/announcement";
import {AnnouncementAcknowledgement} from "./models/announcementAcknowledgement";
import {AnnouncementClickEvent} from "./models/announcementClickEvent";
import {AnnouncementImpression, isValidPlatform} from "./models/announcementImpression";
import {fetchAnnouncementOverview, parseOverviewPagination} from "./overview";
import {
  isAnnouncementVisibleNow,
  isAnnouncementVisibleToUser,
  matchAudienceByType,
  matchesPlatform,
  parseQueryVersion,
  passesClientVersion,
  selectPendingAnnouncements,
} from "./pending";
import {
  announcementReleaseImportSchema,
  importAnnouncementRelease,
  requireAnnouncementUploadAccess,
} from "./releaseImport";
import {
  announcementClickBodySchema,
  announcementClickPlatformSchema,
  announcementImpressionBodySchema,
  parseAnnouncementBody,
} from "./requestBodies";
import type {
  AcknowledgementPolicy,
  AnnouncementDocument,
  AnnouncementPlatform,
  AnnouncementsOptions,
} from "./types";

const DEFAULT_BASE_PATH = "/announcements";

const defaultIsStaff = (user: unknown): boolean => (user as {admin?: boolean}).admin === true;

const parsePlatform = (req: {
  headers: Record<string, string>;
  query: Record<string, unknown>;
}): AnnouncementPlatform => {
  const queryPlatform = req.query.platform;
  if (isValidPlatform(queryPlatform)) {
    return queryPlatform;
  }

  const userAgent = req.headers["user-agent"]?.toLowerCase() ?? "";
  if (userAgent.includes("iphone") || userAgent.includes("ipad")) {
    return "ios";
  }
  if (userAgent.includes("android")) {
    return "android";
  }
  return "web";
};

const requireAdmin = (user: {_id?: unknown; admin?: boolean} | undefined): void => {
  if (!user?.admin) {
    throw new APIError({status: 403, title: "Admin access required"});
  }
};

const requireOverviewAccess = async ({
  permissions,
  user,
}: {
  permissions: PermissionMethod<AnnouncementDocument>[];
  user: unknown;
}): Promise<void> => {
  if (permissions.length === 0) {
    throw new APIError({status: 403, title: "Admin access required"});
  }
  for (const permission of permissions) {
    const isAllowed = await permission("list", user as never);
    if (!isAllowed) {
      throw new APIError({status: 403, title: "Admin access required"});
    }
  }
};

const getUserId = (user: {_id?: unknown; id?: string}): string => {
  const userId = user._id ?? user.id;
  if (!userId) {
    throw new APIError({status: 401, title: "Authentication required"});
  }
  return String(userId);
};

const hasPrimaryAction = (announcement: AnnouncementDocument): boolean => {
  const label = announcement.primaryAction?.label?.trim();
  const url = announcement.primaryAction?.url?.trim();
  return Boolean(label && url);
};

const requireVisibleAnnouncement = async ({
  announcement,
  appVersion,
  isStaff,
  matchAudience,
  platform,
  queryVersion,
  user,
}: {
  announcement: AnnouncementDocument | null;
  appVersion?: string;
  isStaff: (user: unknown) => boolean;
  matchAudience: (user: unknown, announcement: AnnouncementDocument) => boolean | Promise<boolean>;
  platform: AnnouncementPlatform;
  queryVersion?: number;
  user: unknown;
}): Promise<AnnouncementDocument> => {
  if (!announcement) {
    throw new APIError({status: 404, title: "Announcement not found"});
  }

  const visible = await isAnnouncementVisibleToUser({
    announcement,
    appVersion,
    isStaff,
    matchAudience,
    platform,
    queryVersion,
    user,
  });
  if (!visible) {
    throw new APIError({status: 404, title: "Announcement not found"});
  }

  return announcement;
};

/** `AnnouncementPublic`: the shape user-facing announcement routes return. */
const announcementPublicOpenApiSchema: OpenApiSchemaProperty = {
  properties: {
    body: {description: "Markdown body", type: "string"},
    displayMode: {enum: ["modal", "banner", "feed"], type: "string"},
    id: {type: "string"},
    primaryAction: {
      properties: {label: {type: "string"}, url: {type: "string"}},
      required: ["label", "url"],
      type: "object",
    },
    priority: {type: "number"},
    publishedAt: {format: "date-time", type: "string"},
    requiresAcknowledgement: {type: "boolean"},
    title: {type: "string"},
    version: {type: "number"},
  },
  required: [
    "body",
    "displayMode",
    "id",
    "priority",
    "requiresAcknowledgement",
    "title",
    "version",
  ],
  type: "object",
};

const platformQueryParameter: OpenApiSchemaProperty = {
  enum: ["ios", "android", "web"],
  type: "string",
};

const PLATFORM_QUERY_DESCRIPTION = "Client platform. Defaults from the User-Agent, then web.";
const VERSION_QUERY_DESCRIPTION = "Client build number, compared with each announcement's minimum.";
const APP_VERSION_QUERY_DESCRIPTION =
  "Client app version (semver). Announcements with a minAppVersion stay hidden until it is reached, and when it is omitted.";

export class AnnouncementsApp implements TerrenoPlugin {
  private options: AnnouncementsOptions;
  private registrations?: ModelRouterRegistration[];

  constructor(options?: AnnouncementsOptions) {
    this.options = options ?? {};
  }

  adminContribution(): AdminContribution {
    return {
      customScreens: [
        {
          displayName: "Overview",
          group: "Announcements",
          icon: "bullhorn",
          name: "announcements",
        },
      ],
      models: [
        {
          admin: {
            defaultSort: "-priority,-publishedAt",
            displayName: "All announcements",
            group: "Announcements",
            listDisplayLinks: ["title"],
            listFields: [
              "title",
              "status",
              "priority",
              "version",
              "publishedAt",
              "expiresAt",
              "acknowledgementPolicy",
            ],
            searchFields: ["title"],
            sortableFields: ["title", "status", "priority", "version", "publishedAt", "created"],
          },
          model: Announcement as Model<AnnouncementDocument>,
          routePath: "/announcements",
        },
        {
          admin: {
            adminPermissions: {
              create: [],
              delete: [],
              list: [Permissions.IsAdmin],
              read: [Permissions.IsAdmin],
              update: [],
            },
            defaultSort: "-acknowledgedAt",
            displayName: "Acknowledgements",
            group: "Announcements",
            listFields: ["userId", "announcementId", "version", "acknowledgedAt"],
          },
          model: AnnouncementAcknowledgement as Model<unknown>,
          routePath: "/announcement-acknowledgements",
        },
        {
          admin: {
            adminPermissions: {
              create: [],
              delete: [],
              list: [Permissions.IsAdmin],
              read: [Permissions.IsAdmin],
              update: [],
            },
            defaultSort: "-viewedAt",
            displayName: "Impressions",
            group: "Announcements",
            listFields: ["userId", "announcementId", "version", "viewedAt", "platform"],
          },
          model: AnnouncementImpression as Model<unknown>,
          routePath: "/announcement-impressions",
        },
        {
          admin: {
            adminPermissions: {
              create: [],
              delete: [],
              list: [Permissions.IsAdmin],
              read: [Permissions.IsAdmin],
              update: [],
            },
            defaultSort: "-clickedAt",
            displayName: "Click events",
            group: "Announcements",
            listFields: ["userId", "announcementId", "version", "action", "clickedAt", "platform"],
          },
          model: AnnouncementClickEvent as Model<unknown>,
          routePath: "/announcement-click-events",
        },
      ],
    };
  }

  /** Every user, admin, and help route as a fetch route table, for `toFetch(app)`. */
  fetchRoutes(): RouteTable {
    // Custom routes first, so `/announcements/pending` is not read as `/announcements/:id`.
    return {
      routes: [
        ...this.buildRoutes().table.routes,
        ...this.modelRegistrations().flatMap((registration) => registration.fetchRoutes.routes),
      ],
    };
  }

  private buildRoutes(openApi?: unknown): {
    docs: Record<string, express.RequestHandler>;
    table: RouteTable;
  } {
    const basePath = this.options.basePath ?? DEFAULT_BASE_PATH;
    const defaultAcknowledgementPolicy: AcknowledgementPolicy =
      this.options.defaultAcknowledgementPolicy ?? "dismiss-only";
    const overviewPermissions = this.options.adminOverviewPermissions ?? [Permissions.IsAdmin];
    const matchAudience = this.options.matchAudience ?? (() => true);
    const isStaff = this.options.isStaff ?? defaultIsStaff;

    const matchesAnnouncementAudience = async (
      user: unknown,
      announcement: AnnouncementDocument
    ): Promise<boolean> => {
      if (!matchAudienceByType({announcement, isStaff, user})) {
        return false;
      }
      return matchAudience(user, announcement);
    };

    const routeOpenApi = openApi ? {openApi: openApi as OpenApiMiddleware} : undefined;
    // User routes: documentation only. Validation stays off; the handlers parse their own input.
    const userRouteDocs = (): ReturnType<typeof createOpenApiBuilder> =>
      createOpenApiBuilder(routeOpenApi ?? {})
        .withTags(["announcements"])
        .withValidation({enabled: false});
    const recordedResponse = (field: string): Record<string, OpenApiSchemaProperty> => ({
      data: {properties: {[field]: {type: "boolean"}}, required: [field], type: "object"},
    });

    const query = z.record(z.string(), z.unknown());
    const signedIn = [Permissions.IsAuthenticated];
    const adminOnly: PermissionMethod<unknown>[] = [
      Permissions.IsAuthenticated,
      (_method, user) => {
        requireAdmin(user as {_id?: unknown; admin?: boolean} | undefined);
        return true;
      },
    ];
    const overviewAccess: PermissionMethod<unknown>[] = [
      Permissions.IsAuthenticated,
      async (_method, user) => {
        await requireOverviewAccess({permissions: overviewPermissions, user});
        return true;
      },
    ];

    const table = defineRoutes("", {
      [`GET ${basePath}/pending`]: {
        handler: async (ctx) => {
          const user = ctx.user;
          if (!user) {
            throw new APIError({status: 401, title: "Authentication required"});
          }

          const userId = getUserId(user as {_id?: unknown; id?: string});
          const platform = parsePlatform(ctx);
          const queryVersion = parseQueryVersion(ctx.query.version);
          const appVersion = parseQueryAppVersion(ctx.query.appVersion);
          const published = (await Announcement.find({status: "published"}).lean()) as Array<
            AnnouncementDocument & {requiresAcknowledgement?: boolean}
          >;
          const audienceFiltered: AnnouncementDocument[] = [];
          for (const announcement of published) {
            const matches = await matchesAnnouncementAudience(user, announcement);
            if (matches) {
              audienceFiltered.push(announcement);
            }
          }

          const acknowledgements = await AnnouncementAcknowledgement.find({userId}).select(
            "announcementId version"
          );
          const impressions = await AnnouncementImpression.find({userId}).select(
            "announcementId version"
          );

          const pending = selectPendingAnnouncements({
            acknowledgements: acknowledgements.map((ack) => ({
              announcementId: ack.announcementId.toString(),
              version: ack.version,
            })),
            announcements: audienceFiltered,
            appVersion,
            defaultAcknowledgementPolicy,
            impressions: impressions.map((impression) => ({
              announcementId: impression.announcementId.toString(),
              version: impression.version,
            })),
            platform,
            queryVersion,
          });

          const current = pending[0]
            ? toAnnouncementPublic(pending[0], defaultAcknowledgementPolicy)
            : null;
          const remainingCount = Math.max(pending.length - (current ? 1 : 0), 0);

          logger.info("Pending announcements fetched", {
            currentId: current?.id,
            platform,
            remainingCount,
            userId,
          });

          return {current, remainingCount};
        },
        permissions: signedIn,
        query,
      },
      [`GET ${basePath}/feed`]: {
        handler: async (ctx) => {
          const platform = parsePlatform(ctx);
          const queryVersion = parseQueryVersion(ctx.query.version);
          const appVersion = parseQueryAppVersion(ctx.query.appVersion);
          const limit = Math.min(Math.max(Number(ctx.query.limit ?? 20), 1), 100);
          const page = Math.max(Number(ctx.query.page ?? 1), 1);
          const published = (await Announcement.find({status: "published"}).lean()) as Array<
            AnnouncementDocument & {requiresAcknowledgement?: boolean}
          >;
          const visible: AnnouncementDocument[] = [];

          for (const announcement of published) {
            const matchesAudience = await matchesAnnouncementAudience(ctx.user, announcement);
            if (!matchesAudience) {
              continue;
            }
            if (!isAnnouncementVisibleNow({announcement})) {
              continue;
            }
            if (!matchesPlatform({announcement, platform})) {
              continue;
            }
            if (!passesClientVersion({announcement, appVersion, queryVersion})) {
              continue;
            }
            visible.push(announcement);
          }

          const sorted = visible.sort((left, right) => {
            if (right.priority !== left.priority) {
              return right.priority - left.priority;
            }
            const rightPublished = right.publishedAt?.getTime() ?? 0;
            const leftPublished = left.publishedAt?.getTime() ?? 0;
            return rightPublished - leftPublished;
          });

          const start = (page - 1) * limit;
          const pageItems = sorted
            .slice(start, start + limit)
            .map((announcement) =>
              toAnnouncementPublic(announcement, defaultAcknowledgementPolicy)
            );

          return reply(200, {
            data: pageItems,
            more: start + limit < sorted.length,
            page,
            total: sorted.length,
          });
        },
        permissions: signedIn,
        query,
      },
      [`POST ${basePath}/:id/acknowledge`]: {
        handler: async (ctx) => {
          const user = ctx.user;
          const userId = getUserId(user as {_id?: unknown; id?: string});
          const announcement = await requireVisibleAnnouncement({
            announcement: await Announcement.findById(ctx.params.id),
            appVersion: parseQueryAppVersion(ctx.query.appVersion),
            isStaff,
            matchAudience,
            platform: parsePlatform(ctx),
            queryVersion: parseQueryVersion(ctx.query.version),
            user,
          });

          const existing = await findOneOrNoneFor(AnnouncementAcknowledgement, {
            announcementId: announcement._id,
            userId,
            version: announcement.version,
          });

          if (!existing) {
            await AnnouncementAcknowledgement.create({
              acknowledgedAt: DateTime.utc().toJSDate(),
              announcementId: announcement._id,
              userId,
              version: announcement.version,
            });
          }

          return {acknowledged: true};
        },
        permissions: signedIn,
        query,
      },
      [`POST ${basePath}/:id/impression`]: {
        handler: async (ctx) => {
          const user = ctx.user;
          const userId = getUserId(user as {_id?: unknown; id?: string});
          const body = parseAnnouncementBody({
            body: ctx.body,
            schema: announcementImpressionBodySchema,
          });
          const platform = body.platform ?? parsePlatform(ctx);
          const announcement = await requireVisibleAnnouncement({
            announcement: await Announcement.findById(ctx.params.id),
            appVersion: parseQueryAppVersion(ctx.query.appVersion),
            isStaff,
            matchAudience,
            platform,
            queryVersion: parseQueryVersion(ctx.query.version),
            user,
          });

          await AnnouncementImpression.create({
            announcementId: announcement._id,
            platform,
            userId,
            version: announcement.version,
            viewedAt: DateTime.utc().toJSDate(),
          });

          return {recorded: true};
        },
        permissions: signedIn,
        query,
      },
      [`POST ${basePath}/:id/click`]: {
        handler: async (ctx) => {
          const user = ctx.user;
          const userId = getUserId(user as {_id?: unknown; id?: string});
          const {platform: bodyPlatform} = parseAnnouncementBody({
            body: ctx.body,
            schema: announcementClickPlatformSchema,
          });
          const platform = bodyPlatform ?? parsePlatform(ctx);
          const announcement = await requireVisibleAnnouncement({
            announcement: await Announcement.findById(ctx.params.id),
            appVersion: parseQueryAppVersion(ctx.query.appVersion),
            isStaff,
            matchAudience,
            platform,
            queryVersion: parseQueryVersion(ctx.query.version),
            user,
          });

          const body = parseAnnouncementBody({
            body: ctx.body,
            schema: announcementClickBodySchema,
          });

          if (!hasPrimaryAction(announcement)) {
            throw new APIError({status: 400, title: "Announcement has no primary action"});
          }

          await AnnouncementClickEvent.create({
            action: body.action,
            announcementId: announcement._id,
            clickedAt: DateTime.utc().toJSDate(),
            platform,
            userId,
            version: announcement.version,
          });

          return {recorded: true};
        },
        permissions: signedIn,
        query,
      },
      [`GET ${basePath}/config`]: {
        handler: () => ({defaultAcknowledgementPolicy}),
        permissions: adminOnly,
      },
      [`GET ${basePath}/overview`]: {
        handler: async (ctx) => {
          const {limit, page} = parseOverviewPagination(ctx.query);
          const overview = await fetchAnnouncementOverview({
            defaultAcknowledgementPolicy,
            limit,
            page,
          });
          return reply(200, overview);
        },
        permissions: overviewAccess,
        query,
      },
      [`POST ${basePath}/:id/publish`]: {
        handler: async (ctx) => {
          const announcement = await Announcement.findById(ctx.params.id);
          if (!announcement) {
            throw new APIError({status: 404, title: "Announcement not found"});
          }
          if (announcement.status !== "draft") {
            throw new APIError({
              status: 400,
              title: "Only draft announcements can be published",
            });
          }

          announcement.status = "published";
          announcement.publishedAt = DateTime.utc().toJSDate();
          await announcement.save();

          logger.info("Announcement published", {announcementId: announcement._id.toString()});
          return announcement;
        },
        permissions: adminOnly,
      },
      [`POST ${basePath}/:id/archive`]: {
        handler: async (ctx) => {
          const announcement = await Announcement.findById(ctx.params.id);
          if (!announcement) {
            throw new APIError({status: 404, title: "Announcement not found"});
          }
          if (announcement.status !== "published") {
            throw new APIError({
              status: 400,
              title: "Only published announcements can be archived",
            });
          }

          announcement.status = "archived";
          announcement.archivedAt = DateTime.utc().toJSDate();
          await announcement.save();

          logger.info("Announcement archived", {announcementId: announcement._id.toString()});
          return announcement;
        },
        permissions: adminOnly,
      },
    });

    const helpTable = this.options.help?.enabled
      ? announcementHelpRoutes({
          basePath,
          defaultAcknowledgementPolicy,
          isStaff,
          matchAudience,
        })
      : {routes: []};

    const docs: Record<string, express.RequestHandler> = {
      [`GET ${basePath}/pending`]: userRouteDocs()
        .withSummary("Get the next announcement the current user should see")
        .withQueryParameter("platform", platformQueryParameter, {
          description: PLATFORM_QUERY_DESCRIPTION,
        })
        .withQueryParameter("version", {type: "integer"}, {description: VERSION_QUERY_DESCRIPTION})
        .withQueryParameter(
          "appVersion",
          {type: "string"},
          {description: APP_VERSION_QUERY_DESCRIPTION}
        )
        .withResponse(
          200,
          {
            data: {
              properties: {
                current: {...announcementPublicOpenApiSchema, nullable: true},
                remainingCount: {
                  description: "Pending announcements after the current one",
                  type: "number",
                },
              },
              required: ["current", "remainingCount"],
              type: "object",
            },
          },
          {required: ["data"]}
        )
        .build(),
      [`GET ${basePath}/feed`]: userRouteDocs()
        .withSummary("List announcements visible to the current user")
        .withQueryParameter("platform", platformQueryParameter, {
          description: PLATFORM_QUERY_DESCRIPTION,
        })
        .withQueryParameter("version", {type: "integer"}, {description: VERSION_QUERY_DESCRIPTION})
        .withQueryParameter(
          "appVersion",
          {type: "string"},
          {description: APP_VERSION_QUERY_DESCRIPTION}
        )
        .withQueryParameter(
          "limit",
          {type: "integer"},
          {description: "Page size, 1 to 100 (default 20)"}
        )
        .withQueryParameter("page", {type: "integer"}, {description: "Page number, from 1"})
        .withResponse(
          200,
          {
            data: {items: announcementPublicOpenApiSchema, type: "array"},
            more: {description: "Whether a later page has more announcements", type: "boolean"},
            page: {type: "number"},
            total: {description: "Visible announcements across all pages", type: "number"},
          },
          {required: ["data", "more", "page", "total"]}
        )
        .build(),
      [`POST ${basePath}/:id/acknowledge`]: userRouteDocs()
        .withSummary("Acknowledge an announcement for the current user")
        .withPathParameter("id", {type: "string"}, {description: "Announcement id"})
        .withQueryParameter("platform", platformQueryParameter, {
          description: PLATFORM_QUERY_DESCRIPTION,
        })
        .withQueryParameter("version", {type: "integer"}, {description: VERSION_QUERY_DESCRIPTION})
        .withQueryParameter(
          "appVersion",
          {type: "string"},
          {description: APP_VERSION_QUERY_DESCRIPTION}
        )
        .withResponse(200, recordedResponse("acknowledged"), {required: ["data"]})
        .build(),
      [`POST ${basePath}/:id/impression`]: userRouteDocs()
        .withSummary("Record that the current user saw an announcement")
        .withPathParameter("id", {type: "string"}, {description: "Announcement id"})
        .withQueryParameter("platform", platformQueryParameter, {
          description: "Used when the body has no platform. Defaults from the User-Agent.",
        })
        .withQueryParameter("version", {type: "integer"}, {description: VERSION_QUERY_DESCRIPTION})
        .withQueryParameter(
          "appVersion",
          {type: "string"},
          {description: APP_VERSION_QUERY_DESCRIPTION}
        )
        .withRequestBody({platform: platformQueryParameter}, {required: false})
        .withResponse(200, recordedResponse("recorded"), {required: ["data"]})
        .build(),
      [`POST ${basePath}/:id/click`]: userRouteDocs()
        .withSummary("Record that the current user clicked an announcement's primary action")
        .withPathParameter("id", {type: "string"}, {description: "Announcement id"})
        .withQueryParameter("platform", platformQueryParameter, {
          description: "Used when the body has no platform. Defaults from the User-Agent.",
        })
        .withQueryParameter("version", {type: "integer"}, {description: VERSION_QUERY_DESCRIPTION})
        .withQueryParameter(
          "appVersion",
          {type: "string"},
          {description: APP_VERSION_QUERY_DESCRIPTION}
        )
        .withRequestBody({
          action: {enum: ["primaryAction"], required: true, type: "string"},
          platform: platformQueryParameter,
        })
        .withResponse(200, recordedResponse("recorded"), {required: ["data"]})
        .build(),
      ...(routeOpenApi
        ? {
            [`GET ${basePath}/config`]: createOpenApiBuilder(routeOpenApi)
              .withTags(["announcements"])
              .withSummary("Get announcement plugin configuration")
              .withResponse(200, {
                data: {
                  properties: {
                    defaultAcknowledgementPolicy: {
                      description: '"required" or "dismiss-only"',
                      type: "string",
                    },
                  },
                  type: "object",
                },
              })
              .build(),
            [`GET ${basePath}/overview`]: createOpenApiBuilder(routeOpenApi)
              .withTags(["announcements"])
              .withSummary("Admin overview of announcements with aggregate metrics")
              .withQueryParameter("page", {type: "number"}, {required: false})
              .withQueryParameter("limit", {type: "number"}, {required: false})
              .withResponse(200, {
                data: {
                  items: {
                    properties: {
                      _id: {type: "string"},
                      acknowledgementPolicy: {type: "string"},
                      audienceType: {type: "string"},
                      displayMode: {type: "string"},
                      expiresAt: {type: "string"},
                      metrics: {
                        properties: {
                          acknowledgements: {type: "number"},
                          clicks: {type: "number"},
                          impressions: {type: "number"},
                        },
                        type: "object",
                      },
                      priority: {type: "number"},
                      publishedAt: {type: "string"},
                      status: {type: "string"},
                      title: {type: "string"},
                      version: {type: "number"},
                    },
                    type: "object",
                  },
                  type: "array",
                },
                limit: {type: "number"},
                more: {type: "boolean"},
                page: {type: "number"},
                total: {type: "number"},
                totals: {
                  properties: {
                    acknowledgements: {type: "number"},
                    announcements: {type: "number"},
                    archived: {type: "number"},
                    clicks: {type: "number"},
                    draft: {type: "number"},
                    impressions: {type: "number"},
                    published: {type: "number"},
                  },
                  type: "object",
                },
              })
              .build(),
          }
        : {}),
    };

    return {docs, table: {routes: [...table.routes, ...helpTable.routes]}};
  }

  register(app: Application, openApi?: unknown): void {
    const basePath = this.options.basePath ?? DEFAULT_BASE_PATH;
    const defaultAcknowledgementPolicy: AcknowledgementPolicy =
      this.options.defaultAcknowledgementPolicy ?? "dismiss-only";

    const {docs, table} = this.buildRoutes(openApi);
    mountRouteTable(app, table, {docs});
    for (const registration of this.modelRegistrations(openApi)) {
      mountRouter(app, registration.path, registration.router);
    }

    logger.info("AnnouncementsApp registered", {basePath, defaultAcknowledgementPolicy});
  }

  /**
   * The announcement, acknowledgement, impression, and click-event CRUD routers. Built once:
   * `modelRouter` registers each collection, so `register` and `fetchRoutes` share one set.
   */
  private modelRegistrations(openApi?: unknown): ModelRouterRegistration[] {
    this.registrations ??= this.buildModelRegistrations(openApi);
    return this.registrations;
  }

  private buildModelRegistrations(openApi?: unknown): ModelRouterRegistration[] {
    const basePath = this.options.basePath ?? DEFAULT_BASE_PATH;
    const routerOptions: ModelRouterOptions<AnnouncementDocument> = {
      ...(openApi ? {openApi: openApi as OpenApiMiddleware} : {}),
      collectionActions: {
        "import-release": {
          allowAnonymous: true,
          body: announcementReleaseImportSchema,
          description:
            "Idempotently create or update a release pack. Defaults to drafts; set publish=true to publish.",
          handler: async ({body, req}) => {
            requireAnnouncementUploadAccess({req, uploadToken: this.options.uploadToken});
            return importAnnouncementRelease({input: body});
          },
          method: "POST",
          permissions: [Permissions.IsAny],
          summary: "Import a product release announcement pack",
          tag: "announcements",
        },
      },
      permissions: {
        create: [Permissions.IsAdmin],
        delete: [Permissions.IsAdmin],
        list: [Permissions.IsAdmin],
        read: [Permissions.IsAdmin],
        update: [Permissions.IsAdmin],
        ...this.options.permissions,
      },
      queryFields: ["status", "priority", "title"],
      sort: "-priority,-publishedAt",
    };

    return [
      modelRouter(basePath, Announcement as Model<AnnouncementDocument>, routerOptions),
      modelRouter("/announcement-acknowledgements", AnnouncementAcknowledgement as Model<unknown>, {
        permissions: {
          create: [],
          delete: [],
          list: [Permissions.IsAdmin],
          read: [Permissions.IsAdmin],
          update: [],
        },
        populatePaths: [
          {fields: ["title", "version", "status"], path: "announcementId"},
          {fields: ["email", "name"], path: "userId"},
        ],
      }),
      modelRouter("/announcement-impressions", AnnouncementImpression as Model<unknown>, {
        permissions: {
          create: [],
          delete: [],
          list: [Permissions.IsAdmin],
          read: [Permissions.IsAdmin],
          update: [],
        },
        populatePaths: [
          {fields: ["title", "version", "status"], path: "announcementId"},
          {fields: ["email", "name"], path: "userId"},
        ],
      }),
      modelRouter("/announcement-click-events", AnnouncementClickEvent as Model<unknown>, {
        permissions: {
          create: [],
          delete: [],
          list: [Permissions.IsAdmin],
          read: [Permissions.IsAdmin],
          update: [],
        },
        populatePaths: [
          {fields: ["title", "version", "status"], path: "announcementId"},
          {fields: ["email", "name"], path: "userId"},
        ],
      }),
    ];
  }
}
