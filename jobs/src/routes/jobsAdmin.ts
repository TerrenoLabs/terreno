import {
  ADMIN_PAGE_ACTION,
  type AnyTerrenoAccess,
  APIError,
  createOpenApiBuilder,
  defineRoutes,
  ForbiddenError,
  mountRouteTable,
  NotFoundError,
  type OpenApiMiddleware,
  type PermissionMethod,
  Permissions,
  type RouteTable,
  reply,
  UnauthorizedError,
  z,
} from "@terreno/api";
import type express from "express";
import type {Application} from "express";
import {DateTime} from "luxon";
import mongoose from "mongoose";

import type {JobsService} from "../jobsService";
import {Job} from "../models/job";
import {JobSchedule} from "../models/jobSchedule";
import type {JobDocument, JobScheduleDocument, JobStatus} from "../modelTypes";
import type {JobsAdminRedactPayload} from "../types";

export interface RegisterJobsAdminRouteOptions {
  accessControl?: AnyTerrenoAccess;
  basePath: string;
  jobsService: JobsService;
  openApi?: unknown;
  redactPayload?: JobsAdminRedactPayload;
}

interface JobsListFilters {
  end?: Date;
  name?: string;
  q?: string;
  scheduleId?: string;
  start?: Date;
  status?: JobStatus;
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const MAX_Q_LENGTH = 200;

const VALID_JOB_STATUSES = new Set<JobStatus>([
  "cancelled",
  "completed",
  "dead",
  "failed",
  "pending",
  "running",
  "scheduled",
]);

const JOB_ADMIN_ITEM_SCHEMA = {
  _id: {type: "string"},
  attemptCount: {type: "number"},
  id: {type: "string"},
  name: {type: "string"},
  status: {type: "string"},
} as const;

const SCHEDULE_ADMIN_ITEM_SCHEMA = {
  cron: {type: "string"},
  enabled: {type: "boolean"},
  handlerName: {type: "string"},
  id: {type: "string"},
  name: {type: "string"},
  nextRunAt: {format: "date-time", type: "string"},
  timezone: {type: "string"},
} as const;

const readString = (value: unknown): string | undefined => {
  if (typeof value !== "string") {
    return undefined;
  }

  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

const readPositiveInt = (value: unknown, fallback: number, max: number): number => {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim().length > 0
        ? Number(value)
        : Number.NaN;

  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }

  return Math.min(Math.floor(parsed), max);
};

const escapeRegexLiteral = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const parseIsoDate = (value: unknown, label: string): Date | undefined => {
  const raw = readString(value);
  if (!raw) {
    return undefined;
  }

  const parsed = DateTime.fromISO(raw, {zone: "utc"});
  if (!parsed.isValid) {
    throw new APIError({status: 400, title: `Invalid ${label}`});
  }

  return parsed.toJSDate();
};

const parseSearchQuery = (value: unknown): string | undefined => {
  const raw = readString(value);
  if (!raw) {
    return undefined;
  }

  if (raw.length > MAX_Q_LENGTH) {
    throw new APIError({status: 400, title: "Search query too long"});
  }

  return escapeRegexLiteral(raw);
};

const parseStatusFilter = (value: unknown): JobStatus | undefined => {
  const status = readString(value);
  if (!status) {
    return undefined;
  }

  if (!VALID_JOB_STATUSES.has(status as JobStatus)) {
    throw new APIError({status: 400, title: "Invalid status"});
  }

  return status as JobStatus;
};

const parseListFilters = (query: Record<string, unknown>): JobsListFilters => ({
  end: parseIsoDate(query.end, "end date"),
  name: readString(query.name),
  q: parseSearchQuery(query.q),
  scheduleId: readString(query.scheduleId),
  start: parseIsoDate(query.start, "start date"),
  status: parseStatusFilter(query.status),
});

const EMPTY_STATUS_COUNTS: Record<JobStatus, number> = {
  cancelled: 0,
  completed: 0,
  dead: 0,
  failed: 0,
  pending: 0,
  running: 0,
  scheduled: 0,
};

const buildStatusCounts = (
  grouped: Array<{_id: JobStatus; count: number}>
): {byStatus: Record<JobStatus, number>; total: number} => {
  const byStatus = {...EMPTY_STATUS_COUNTS};
  let total = 0;

  for (const row of grouped) {
    if (!VALID_JOB_STATUSES.has(row._id)) {
      continue;
    }
    byStatus[row._id] = row.count;
    total += row.count;
  }

  return {byStatus, total};
};

const buildListMatch = (filters: JobsListFilters): Record<string, unknown> => {
  const match: Record<string, unknown> = {};

  if (filters.name) {
    match.name = filters.name;
  }

  if (filters.status) {
    match.status = filters.status;
  }

  if (filters.scheduleId) {
    if (!mongoose.isValidObjectId(filters.scheduleId)) {
      throw new APIError({status: 400, title: "Invalid scheduleId"});
    }
    match.scheduleId = new mongoose.Types.ObjectId(filters.scheduleId);
  }

  if (filters.start || filters.end) {
    const created: Record<string, Date> = {};
    if (filters.start) {
      created.$gte = filters.start;
    }
    if (filters.end) {
      created.$lte = filters.end;
    }
    match.created = created;
  }

  if (filters.q) {
    match.$or = [
      {lastError: {$options: "i", $regex: filters.q}},
      {name: {$options: "i", $regex: filters.q}},
    ];
  }

  return match;
};

const projectAdminPayload = (
  job: JobDocument,
  redactPayload?: JobsAdminRedactPayload
): unknown | undefined => {
  if (job.payloadRedacted) {
    return undefined;
  }

  if (!redactPayload) {
    return undefined;
  }

  return redactPayload({
    name: job.name,
    payload: job.payload,
    payloadRedacted: job.payloadRedacted,
  });
};

const serializeJob = (
  job: JobDocument,
  redactPayload?: JobsAdminRedactPayload
): Record<string, unknown> => {
  const json = job.toJSON() as Record<string, unknown>;
  const {payload: _storedPayload, ...rest} = json;
  const projectedPayload = projectAdminPayload(job, redactPayload);

  if (projectedPayload === undefined) {
    return {
      ...rest,
      id: job._id.toString(),
    };
  }

  return {
    ...rest,
    id: job._id.toString(),
    payload: projectedPayload,
  };
};

const serializeSchedule = (schedule: JobScheduleDocument): Record<string, unknown> => {
  const json = schedule.toJSON() as Record<string, unknown>;
  return {
    ...json,
    id: schedule._id.toString(),
  };
};

const createRequireJobsAdmin =
  (accessControl?: AnyTerrenoAccess): PermissionMethod<unknown> =>
  async (_method, user): Promise<boolean> => {
    if (!user) {
      throw new UnauthorizedError("Authentication required");
    }

    if (accessControl) {
      const result = await accessControl.can({
        permissions: {admin: [ADMIN_PAGE_ACTION, "jobs"]},
        user: user as Parameters<AnyTerrenoAccess["can"]>[0]["user"],
      });

      if (!result.allowed) {
        throw new ForbiddenError({
          detail: result.reason,
          title: "Jobs admin access required",
        });
      }

      return true;
    }

    if (!(user as {admin?: boolean}).admin) {
      throw new ForbiddenError("Admin access required");
    }
    return true;
  };

const listQueryParameters = (
  builder: ReturnType<typeof createOpenApiBuilder>
): ReturnType<typeof createOpenApiBuilder> =>
  builder
    .withQueryParameter("page", {type: "number"}, {required: false})
    .withQueryParameter("limit", {type: "number"}, {required: false})
    .withQueryParameter("name", {type: "string"}, {required: false})
    .withQueryParameter("status", {type: "string"}, {required: false})
    .withQueryParameter("scheduleId", {type: "string"}, {required: false})
    .withQueryParameter("start", {type: "string"}, {required: false})
    .withQueryParameter("end", {type: "string"}, {required: false})
    .withQueryParameter("q", {type: "string"}, {required: false});

const readJobId = (params: Record<string, string>): string => {
  const id = params.id;
  if (!id || !mongoose.isValidObjectId(id)) {
    throw new NotFoundError("Job not found");
  }
  return id;
};

const readScheduleName = (params: Record<string, string>): string => {
  const name = params.name;
  if (!name) {
    throw new NotFoundError("Schedule not found");
  }
  return name;
};

/** The jobs admin API as a route table: handlers read only ctx, so either adapter can serve it. */
export const jobsAdminRoutes = (options: RegisterJobsAdminRouteOptions): RouteTable => {
  const permissions = [Permissions.IsAuthenticated, createRequireJobsAdmin(options.accessControl)];
  const {basePath, jobsService, redactPayload} = options;
  const listQuery = z.record(z.string(), z.unknown());

  return defineRoutes("", {
    [`GET ${basePath}`]: {
      handler: async (ctx) => {
        const filters = parseListFilters(ctx.query);
        const page = readPositiveInt(ctx.query.page, 1, Number.MAX_SAFE_INTEGER);
        const limit = readPositiveInt(ctx.query.limit, DEFAULT_LIMIT, MAX_LIMIT);
        const skip = (page - 1) * limit;
        const match = buildListMatch(filters);
        const [jobs, total] = await Promise.all([
          Job.find(match).sort("-created").skip(skip).limit(limit),
          Job.countDocuments(match),
        ]);

        return reply(200, {
          data: jobs.map((job) => serializeJob(job, redactPayload)),
          limit,
          more: skip + limit < total,
          page,
          total,
        });
      },
      permissions,
      query: listQuery,
    },
    [`GET ${basePath}/:id`]: {
      handler: async (ctx) => {
        const job = await Job.findOneOrNone({_id: readJobId(ctx.params)});
        if (!job) {
          throw new NotFoundError("Job not found");
        }
        return serializeJob(job, redactPayload);
      },
      permissions,
    },
    [`GET ${basePath}/schedules`]: {
      handler: async () => {
        const schedules = await JobSchedule.find({}).sort("name");
        return schedules.map((schedule) => serializeSchedule(schedule));
      },
      permissions,
    },
    [`GET ${basePath}/stats`]: {
      handler: async () => {
        const grouped = await Job.aggregate<{_id: JobStatus; count: number}>([
          {$group: {_id: "$status", count: {$sum: 1}}},
        ]);
        return buildStatusCounts(grouped);
      },
      permissions,
    },
    [`POST ${basePath}/:id/cancel`]: {
      handler: async (ctx) =>
        serializeJob(await jobsService.adminCancelJob(readJobId(ctx.params)), redactPayload),
      permissions,
    },
    [`POST ${basePath}/:id/requeue`]: {
      handler: async (ctx) =>
        serializeJob(await jobsService.adminRequeueJob(readJobId(ctx.params)), redactPayload),
      permissions,
    },
    [`POST ${basePath}/:id/retry`]: {
      handler: async (ctx) => {
        const {retry} = await jobsService.adminRetryJob(readJobId(ctx.params));
        return serializeJob(retry, redactPayload);
      },
      permissions,
    },
    [`POST ${basePath}/schedules/:name/pause`]: {
      handler: async (ctx) =>
        serializeSchedule(await jobsService.pauseSchedule(readScheduleName(ctx.params))),
      permissions,
    },
    [`POST ${basePath}/schedules/:name/resume`]: {
      handler: async (ctx) =>
        serializeSchedule(await jobsService.resumeSchedule(readScheduleName(ctx.params))),
      permissions,
    },
  });
};

const adminDocs = (
  options: RegisterJobsAdminRouteOptions
): Record<string, express.RequestHandler> => {
  const routeOpenApi = options.openApi ? {openApi: options.openApi as OpenApiMiddleware} : {};
  const base = options.basePath;
  const builder = (summary: string): ReturnType<typeof createOpenApiBuilder> =>
    createOpenApiBuilder(routeOpenApi).withTags(["admin", "jobs"]).withSummary(summary);
  const objectResponse = {data: {type: "object"}} as const;
  const byId = (summary: string): express.RequestHandler =>
    builder(summary)
      .withPathParameter("id", {type: "string"})
      .withResponse(200, objectResponse)
      .build();
  const byName = (summary: string): express.RequestHandler =>
    builder(summary)
      .withPathParameter("name", {type: "string"})
      .withResponse(200, objectResponse)
      .build();

  return {
    [`GET ${base}`]: listQueryParameters(builder("List background jobs"))
      .withResponse(200, {
        data: {items: {properties: JOB_ADMIN_ITEM_SCHEMA, type: "object"}, type: "array"},
        limit: {type: "number"},
        more: {type: "boolean"},
        page: {type: "number"},
        total: {type: "number"},
      })
      .build(),
    [`GET ${base}/:id`]: byId("Read one background job"),
    [`GET ${base}/schedules`]: builder("List configured job schedules")
      .withResponse(200, {
        data: {items: {properties: SCHEDULE_ADMIN_ITEM_SCHEMA, type: "object"}, type: "array"},
      })
      .build(),
    [`GET ${base}/stats`]: builder("Aggregate background job counts by status")
      .withResponse(200, {
        data: {
          properties: {byStatus: {type: "object"}, total: {type: "number"}},
          type: "object",
        },
      })
      .build(),
    [`POST ${base}/:id/cancel`]: byId("Cancel a pending, scheduled, or running job"),
    [`POST ${base}/:id/requeue`]: byId("Requeue a dead, failed, or cancelled job"),
    [`POST ${base}/:id/retry`]: byId("Retry a background job by creating a linked row"),
    [`POST ${base}/schedules/:name/pause`]: byName("Pause a job schedule"),
    [`POST ${base}/schedules/:name/resume`]: byName("Resume a job schedule"),
  };
};

export const registerJobsAdminRoutes = ({
  app,
  options,
}: {
  app: Application;
  options: RegisterJobsAdminRouteOptions;
}): void => {
  mountRouteTable(app, jobsAdminRoutes(options), {docs: adminDocs(options)});
};
