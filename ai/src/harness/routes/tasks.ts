import {
  defineRoutes,
  type ModelRouterOptions,
  modelRouter,
  type PermissionMethod,
  Permissions,
  z,
} from "@terreno/api";
import type express from "express";

/** OpenAPI tag shared with the task read query, so mutations refresh that cache. */
const TASK_OPENAPI_TAG = "harnesstasks";

import {
  mountModelRegistration,
  mountObservabilityRoutes,
} from "../../observability/routes/observabilityRouteAccess";
import type {HarnessTaskDocument} from "../../types/harness";
import {
  HARNESS_RESOLVE_ACTIONS,
  HARNESS_TASK_STATUSES,
  HARNESS_TERMINAL_STATUSES,
} from "../../types/harness";
import {HarnessCommitConflictError} from "../commit";
import {harnessError} from "../errors";
import type {Harness} from "../harness";
import {registerHarnessTask} from "../models/harnessTask";
import {actionAccessDenied, isOwnerOrAdmin, loadOr404} from "./events";
import {instanceActionDocs} from "./routeDocs";

const abortBody = z
  .object({reason: z.string().trim().min(1)})
  .strict()
  .describe("Why the task is aborted; required and audited");

const resolveBody = z
  .object({
    action: z.enum([
      HARNESS_RESOLVE_ACTIONS.abort,
      HARNESS_RESOLVE_ACTIONS.complete,
      HARNESS_RESOLVE_ACTIONS.retry,
    ]),
    reason: z.string().trim().min(1),
    result: z.unknown().optional(),
  })
  .strict()
  .describe("What to do with an interrupted task, why, and (for complete) its result");

// Without a document (the pre-check) defer to the document check, like IsOwner.
const ownerOrAdmin: PermissionMethod<HarnessTaskDocument> = (_method, user, task) =>
  task ? isOwnerOrAdmin(user, task) : true;

// Checked against the document so a non-admin gets 403, not the pre-document 405.
const adminOnly: PermissionMethod<HarnessTaskDocument> = (_method, user, task) =>
  task ? Boolean(user?.admin) : true;

const isCommitConflict = (error: unknown): boolean => error instanceof HarnessCommitConflictError;

const withoutLease = (value: unknown): Record<string, unknown> => {
  const doc = value as {toObject?: () => Record<string, unknown>};
  const json =
    typeof doc.toObject === "function" ? doc.toObject() : {...(value as Record<string, unknown>)};
  const {lease: _lease, ...rest} = json;
  return rest;
};

/** HTTP task reads omit the lease. The fencing token is a runner secret, not a client field. */
const taskResponseHandler: NonNullable<
  ModelRouterOptions<HarnessTaskDocument>["responseHandler"]
> = async (value) => {
  if (Array.isArray(value)) {
    return value.map((doc) => withoutLease(doc)) as never;
  }
  return withoutLease(value) as never;
};

/** Removes every `lease` property from a JSON schema, at any depth (read and list shapes). */
const stripLeaseFromSchema = (schema: unknown): unknown => {
  if (Array.isArray(schema)) {
    return schema.map((item) => stripLeaseFromSchema(item));
  }
  if (!schema || typeof schema !== "object") {
    return schema;
  }
  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema as Record<string, unknown>)) {
    if (key === "properties" && value && typeof value === "object") {
      const {lease: _lease, ...rest} = value as Record<string, unknown>;
      next[key] = stripLeaseFromSchema(rest);
      continue;
    }
    if (key === "required" && Array.isArray(value)) {
      next[key] = value.filter((field) => field !== "lease");
      continue;
    }
    next[key] = stripLeaseFromSchema(value);
  }
  return next;
};

const stripLeaseFromOpenApiSpec = (spec: unknown): unknown => {
  if (!spec || typeof spec !== "object" || !("responses" in spec)) {
    return spec;
  }
  const responses = (spec as {responses?: unknown}).responses;
  return {...(spec as Record<string, unknown>), responses: stripLeaseFromSchema(responses)};
};

/** Task OpenAPI schemas must not publish `lease`, including its fencing token. */
const openApiWithoutTaskLease = (openApi: unknown): unknown => {
  // The registrar is a middleware function with a `path` property, not a plain object.
  if (
    !openApi ||
    (typeof openApi !== "object" && typeof openApi !== "function") ||
    !("path" in openApi)
  ) {
    return openApi;
  }
  const registrar = openApi as {path: (spec: unknown) => unknown};
  return new Proxy(registrar, {
    get(target, prop, receiver) {
      if (prop === "path") {
        return (spec: unknown): unknown => target.path(stripLeaseFromOpenApiSpec(spec));
      }
      const value = Reflect.get(target, prop, receiver);
      if (typeof value === "function") {
        return value.bind(target);
      }
      return value;
    },
  });
};

/**
 * Mount `{basePath}/tasks`: list (admin; filter by `status`, `rootTaskId`, `name`), read
 * (owner or admin), plus the `abort` (owner or admin) and `resolveInterrupted` (admin)
 * instance actions. Tasks are not created or edited over HTTP.
 */
export const addHarnessTaskRoutes = (
  router: express.IRouter,
  {basePath, harness, openApi}: {basePath: string; harness: Harness; openApi?: unknown}
): void => {
  const model = registerHarnessTask();

  const abort = async ({
    body,
    doc,
    user,
  }: {
    body: z.infer<typeof abortBody>;
    doc: HarnessTaskDocument;
    user: {id?: string} | undefined;
  }): Promise<HarnessTaskDocument> => {
    const {reason} = body;
    try {
      return await harness.abort(doc._id, {reason, userId: user?.id});
    } catch (error: unknown) {
      // The harness throws coded APIErrors itself; only a lost race (the task finished on
      // its own between the check and the abort) needs restating as "already ended".
      const current = await model.findOneOrNone({_id: doc._id});
      if (!isCommitConflict(error) || !current || !HARNESS_TERMINAL_STATUSES.has(current.status)) {
        throw error;
      }
      throw harnessError({
        cause: error,
        detail: `Task ${String(doc._id)} is already ${current.status}`,
        kind: "taskTerminal",
      });
    }
  };

  const resolveInterrupted = async ({
    body,
    doc,
    user,
  }: {
    body: z.infer<typeof resolveBody>;
    doc: HarnessTaskDocument;
    user: {id?: string} | undefined;
  }): Promise<HarnessTaskDocument> => {
    const {action, reason, result} = body;
    try {
      return await harness.resolveInterrupted(doc._id, {action, reason, result, userId: user?.id});
    } catch (error: unknown) {
      // The harness throws coded APIErrors itself; only a lost race (another resolution won)
      // needs restating as "not interrupted".
      const current = await model.findOneOrNone({_id: doc._id});
      if (
        !isCommitConflict(error) ||
        !current ||
        current.status === HARNESS_TASK_STATUSES.interrupted
      ) {
        throw error;
      }
      throw harnessError({
        cause: error,
        detail: `Task ${String(doc._id)} is ${current.status}, not interrupted`,
        kind: "taskNotInterrupted",
      });
    }
  };

  const loadTask = (id: string): Promise<HarnessTaskDocument> =>
    loadOr404((found) => model.findOneOrNone({_id: found}) as never, id, "Task");

  // Before the CRUD router, whose read path would otherwise see `/:id/abort` first.
  const table = defineRoutes(`${basePath}/tasks`, {
    "POST /:id/abort": {
      body: abortBody,
      handler: async ({body, params, user}) => {
        const doc = await loadTask(params.id);
        if (!ownerOrAdmin("update", user, doc)) {
          throw actionAccessDenied({
            detail: "Only the owner or an admin may abort this task",
            method: "update",
            model: "HarnessTask",
          });
        }
        return abort({body, doc, user});
      },
      permissions: [Permissions.IsAuthenticated],
    },
    "POST /:id/resolveInterrupted": {
      body: resolveBody,
      handler: async ({body, params, user}) => {
        const doc = await loadTask(params.id);
        if (!adminOnly("update", user, doc)) {
          throw actionAccessDenied({
            detail: "Only an admin may resolve an interrupted task",
            method: "update",
            model: "HarnessTask",
          });
        }
        return resolveInterrupted({body, doc, user});
      },
      permissions: [Permissions.IsAuthenticated],
    },
  });
  mountObservabilityRoutes(
    router,
    table,
    [],
    instanceActionDocs({
      actions: [
        {
          body: abortBody,
          description:
            "Abort the task and every task it owns, deepest first; each runs its abort handler.",
          name: "abort",
          summary: "Abort a harness task",
        },
        {
          body: resolveBody,
          description:
            "Decide an interrupted task: retry its phase, abort it, or complete it with a result.",
          name: "resolveInterrupted",
          summary: "Resolve an interrupted harness task",
        },
      ],
      basePath: `${basePath}/tasks`,
      openApi: openApi ? openApiWithoutTaskLease(openApi) : undefined,
      tag: TASK_OPENAPI_TAG,
    })
  );

  mountModelRegistration(
    router,
    modelRouter(`${basePath}/tasks`, model, {
      ...(openApi
        ? {
            openApi: openApiWithoutTaskLease(
              openApi
            ) as ModelRouterOptions<HarnessTaskDocument>["openApi"],
          }
        : {}),
      permissions: {
        create: [],
        delete: [],
        // Task input and state can hold PHI: only admins list across owners.
        list: [Permissions.IsAdmin],
        read: [Permissions.IsAuthenticated, ownerOrAdmin],
        update: [],
      },
      queryFields: ["_id", "name", "rootTaskId", "status"],
      responseHandler: taskResponseHandler,
      sort: "-created",
    })
  );
};
