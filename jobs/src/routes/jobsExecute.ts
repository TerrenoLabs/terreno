import {
  APIError,
  ConflictError,
  createContext,
  defineRoutes,
  type HookContext,
  mountRouteTable,
  NotFoundError,
  Permissions,
  type RouteHandlerContext,
  type RouteTable,
  UnauthorizedError,
} from "@terreno/api";
import type {Application, Request} from "express";

import {executeJobById, type JobExecutionHost} from "../jobExecutor";

/**
 * Decides whether a dispatch call is allowed. Under Express it gets the request; under `toFetch`
 * it gets a hook context carrying the same headers, query, and body.
 */
export type ExecuteAuthVerifier = (req: Request) => boolean | Promise<boolean>;

export interface RegisterJobsExecuteRouteOptions {
  basePath: string;
  executeAuth: ExecuteAuthVerifier;
  host: JobExecutionHost;
}

const JOB_NOT_FOUND_TITLE = "Job not found";

const readJobId = (body: unknown): string | undefined => {
  if (!body || typeof body !== "object" || !("jobId" in body)) {
    return undefined;
  }

  const {jobId} = body as {jobId?: unknown};
  if (typeof jobId !== "string") {
    return undefined;
  }

  const trimmed = jobId.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

const serializeJob = (job: {toJSON: () => Record<string, unknown>}): Record<string, unknown> => {
  const json = job.toJSON();
  if (json._id && typeof json._id === "object" && "toString" in json._id) {
    return {
      ...json,
      id: (json._id as {toString: () => string}).toString(),
    };
  }

  return json;
};

const contextOf = (ctx: RouteHandlerContext<unknown, unknown>): HookContext => {
  if (ctx.raw) {
    return createContext({req: ctx.raw.req, source: "jobs-execute"});
  }
  return createContext({
    req: {body: ctx.body, headers: ctx.headers, params: ctx.params, query: ctx.query},
    source: "jobs-execute",
    transport: "fetch",
  });
};

/** The internal dispatch route as a route table. The route is anonymous: `executeAuth` decides. */
export const jobsExecuteRoutes = (options: RegisterJobsExecuteRouteOptions): RouteTable =>
  defineRoutes("", {
    [`POST ${options.basePath}/execute`]: {
      allowAnonymous: true,
      handler: async (ctx) => {
        let authorized = false;
        try {
          authorized = Boolean(await options.executeAuth(contextOf(ctx) as unknown as Request));
        } catch {
          authorized = false;
        }

        if (!authorized) {
          throw new UnauthorizedError("Unauthorized");
        }

        const jobId = readJobId(ctx.body);
        if (!jobId) {
          throw new APIError({status: 400, title: "jobId is required"});
        }

        const outcome = await executeJobById({
          host: options.host,
          jobId,
          signal: AbortSignal.timeout(30 * 60 * 1_000),
        });

        if (outcome.kind === "not_found") {
          throw new NotFoundError(JOB_NOT_FOUND_TITLE);
        }

        if (outcome.kind === "conflict") {
          throw new ConflictError(
            outcome.reason === "not_due" ? "Job is not due yet" : "Job is already running"
          );
        }

        return serializeJob(outcome.job);
      },
      permissions: [Permissions.IsAny],
    },
  });

export const registerJobsExecuteRoute = ({
  app,
  options,
}: {
  app: Application;
  options: RegisterJobsExecuteRouteOptions;
}): void => {
  mountRouteTable(app, jobsExecuteRoutes(options), {isPublic: () => true});
};
