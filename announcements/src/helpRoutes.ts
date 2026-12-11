import {
  APIError,
  defineRoutes,
  mountRouteTable,
  Permissions,
  type RouteTable,
  reply,
  z,
} from "@terreno/api";
import type express from "express";
import {parseQueryAppVersion} from "./appVersion";
import {buildHelpStatusFilter, matchesHelpQueries, toHelpDetail, toHelpSummary} from "./help";
import {Announcement} from "./models/announcement";
import {
  isAnnouncementVisibleNow,
  matchAudienceByType,
  parseQueryVersion,
  passesClientVersion,
  passesMinBuildNumber,
} from "./pending";
import type {AcknowledgementPolicy, AnnouncementDocument, MatchAudienceFunction} from "./types";

/**
 * Help callers (MCP, CLI, support tools) often do not know the user's app version. Without
 * `appVersion` they are treated as running the latest release, so gated notes stay searchable;
 * with it, notes above that version are hidden like in the feed.
 */
const passesHelpVersion = ({
  announcement,
  appVersion,
  queryVersion,
}: {
  announcement: AnnouncementDocument;
  appVersion?: string;
  queryVersion?: number;
}): boolean => {
  if (appVersion === undefined) {
    return passesMinBuildNumber({announcement, queryVersion});
  }
  return passesClientVersion({announcement, appVersion, queryVersion});
};

const defaultIsStaff = (user: unknown): boolean => (user as {admin?: boolean}).admin === true;

type HelpQuery = Record<string, unknown>;

const parseHelpQueries = (query: HelpQuery): string[] => {
  const raw = query.q;
  if (typeof raw === "string" && raw.trim()) {
    return [raw.trim()];
  }
  if (Array.isArray(raw)) {
    return raw.filter(
      (value): value is string => typeof value === "string" && value.trim().length > 0
    );
  }
  return [];
};

const parseIncludeArchived = (query: HelpQuery): boolean => {
  const raw = query.includeArchived;
  if (raw === "true" || raw === "1") {
    return true;
  }
  return false;
};

const parseLimit = (query: HelpQuery): number => {
  const parsed = Number(query.limit ?? 10);
  return Math.min(Math.max(parsed, 1), 50);
};

const isAnnouncementHelpVisible = (announcement: AnnouncementDocument): boolean => {
  if (announcement.status === "archived") {
    return true;
  }
  return isAnnouncementVisibleNow({announcement});
};

const sortHelpResults = (docs: AnnouncementDocument[]): AnnouncementDocument[] => {
  return [...docs].sort((left, right) => {
    if (right.priority !== left.priority) {
      return right.priority - left.priority;
    }
    const rightPublished = right.publishedAt?.getTime() ?? 0;
    const leftPublished = left.publishedAt?.getTime() ?? 0;
    return rightPublished - leftPublished;
  });
};

interface HelpRouteOptions {
  basePath: string;
  defaultAcknowledgementPolicy?: AcknowledgementPolicy;
  isStaff?: (user: unknown) => boolean;
  matchAudience?: MatchAudienceFunction;
}

/** The staff help routes (`/help/search`, `/help/:id`) as a route table. */
export const announcementHelpRoutes = ({
  basePath,
  defaultAcknowledgementPolicy = "dismiss-only",
  isStaff = defaultIsStaff,
  matchAudience,
}: HelpRouteOptions): RouteTable => {
  const audienceMatcher = matchAudience ?? (() => true);

  const matchesAnnouncementAudience = async (
    user: unknown,
    announcement: AnnouncementDocument
  ): Promise<boolean> => {
    if (!matchAudienceByType({announcement, isStaff, user})) {
      return false;
    }
    return audienceMatcher(user, announcement);
  };
  const query = z.record(z.string(), z.unknown());
  const notFound = (): APIError => new APIError({status: 404, title: "Update note not found"});

  return defineRoutes(basePath, {
    "GET /help/:id": {
      handler: async (ctx) => {
        const includeArchived = parseIncludeArchived(ctx.query);
        const queryVersion = parseQueryVersion(ctx.query.version);
        const appVersion = parseQueryAppVersion(ctx.query.appVersion);
        const statuses = buildHelpStatusFilter(includeArchived);
        const announcement = (await Announcement.findById(ctx.params.id).lean()) as
          | (AnnouncementDocument & {requiresAcknowledgement?: boolean})
          | null;
        if (!announcement || !statuses.includes(announcement.status)) {
          throw notFound();
        }
        if (!isAnnouncementHelpVisible(announcement)) {
          throw notFound();
        }
        if (!passesHelpVersion({announcement, appVersion, queryVersion})) {
          throw notFound();
        }
        const matchesAudience = await matchesAnnouncementAudience(ctx.user, announcement);
        if (!matchesAudience) {
          throw notFound();
        }
        return toHelpDetail(announcement, defaultAcknowledgementPolicy);
      },
      permissions: [Permissions.IsAuthenticated],
      query,
    },
    "GET /help/search": {
      handler: async (ctx) => {
        const queries = parseHelpQueries(ctx.query);
        const includeArchived = parseIncludeArchived(ctx.query);
        const limit = parseLimit(ctx.query);
        const queryVersion = parseQueryVersion(ctx.query.version);
        const appVersion = parseQueryAppVersion(ctx.query.appVersion);
        const statuses = buildHelpStatusFilter(includeArchived);

        const candidates = (await Announcement.find({status: {$in: statuses}}).lean()) as Array<
          AnnouncementDocument & {requiresAcknowledgement?: boolean}
        >;
        const matched: AnnouncementDocument[] = [];
        for (const doc of candidates) {
          if (!isAnnouncementHelpVisible(doc)) {
            continue;
          }
          if (!passesHelpVersion({announcement: doc, appVersion, queryVersion})) {
            continue;
          }
          const matchesAudience = await matchesAnnouncementAudience(ctx.user, doc);
          if (!matchesAudience) {
            continue;
          }
          if (!matchesHelpQueries(doc, queries)) {
            continue;
          }
          matched.push(doc);
        }

        const page = sortHelpResults(matched).slice(0, limit).map(toHelpSummary);

        return reply(200, {data: page, total: matched.length});
      },
      permissions: [Permissions.IsAuthenticated],
      query,
    },
  });
};

export const registerAnnouncementHelpRoutes = ({
  app,
  ...options
}: HelpRouteOptions & {app: express.IRouter}): void => {
  mountRouteTable(app, announcementHelpRoutes(options));
};
