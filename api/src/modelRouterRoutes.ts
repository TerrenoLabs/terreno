/**
 * modelRouter's CRUD, array, and bulk routes as fetch-core route definitions. The same
 * definitions are served by `toFetch` and mounted on Express, so both transports run one code
 * path: permissions, validation, hooks, executors, audit, and `responseHandler`.
 */
import type {Request} from "express";
import cloneDeep from "lodash/cloneDeep";
import type mongoose from "mongoose";
import type {Document, Model} from "mongoose";
import type {ModelRouterOptions} from "./api";
import {maybeRecordModelRouterAudit, snapshotAuditBefore} from "./audit/record";
import {
  APIError,
  BadRequestError,
  ForbiddenError,
  NotFoundError,
  passthroughOrWrap,
} from "./errors";
import {createContext, plainRouteRequest} from "./http/context";
import type {RouteDef, RouteInput} from "./http/defineRoutes";
import {reply} from "./http/reply";
import {conflictResponseBody, timestampConcurrencyCheck} from "./modelRouterWrites";
import {authorizeModelRequest, checkPermissions} from "./permissions";
import {assertCanWriteTargetUser} from "./rbac/userWriteGuards";
import {
  executeCreate,
  executeDelete,
  executeUpdate,
  isExecutorConflictError,
} from "./sync/executors";
import {executeList, listResultToBody, validateListQuery} from "./sync/listExecutor";
import {serialize} from "./transformers";
import type {RegisteredUser} from "./types/register";
import {isValidObjectId} from "./utils";

type AnyDoc<T> = Document<unknown, unknown, unknown> & T;
type ResponseHandler<T> = NonNullable<ModelRouterOptions<T>["responseHandler"]>;

/** Validators `api.ts` builds from the router's options. They run without Express. */
export interface ModelRouteValidators {
  /** Returns the cleaned body, or throws the 400 the validation middleware would. */
  body: (args: {
    body: Record<string, unknown>;
    method: "create" | "update";
    req: Request;
  }) => Record<string, unknown>;
  /** Returns the coerced query, or throws the 400 the validation middleware would. */
  query: (args: {query: Record<string, unknown>; req: Request}) => Record<string, unknown>;
}

interface RouteContext<T> {
  model: Model<T>;
  options: ModelRouterOptions<T>;
  responseHandler: ResponseHandler<T>;
  validators: ModelRouteValidators;
}

export type ModelRouteKind =
  | "array"
  | "bulk"
  | "create"
  | "delete"
  | "list"
  | "patch"
  | "put"
  | "read";

/** A route definition and which modelRouter operation it serves. */
export interface ModelRoute {
  def: RouteDef;
  kind: ModelRouteKind;
}

type ArrayOperation = "POST" | "PATCH" | "DELETE";

/** The request hooks see: the real Express request, else a plain request-shaped object. */
const requestFor = ({input, method}: {input: RouteInput; method: string}): Request =>
  input.raw?.req ?? plainRouteRequest({input, method});

const bodyOf = (input: RouteInput): Record<string, unknown> =>
  (input.body ?? {}) as Record<string, unknown>;

const responseHandlerError = (error: unknown): Error =>
  passthroughOrWrap(error, {code: "response-handler-error", title: "responseHandler error"});

/** Validates a create or update body and leaves the cleaned body on the request hooks read. */
const validatedBody = <T>({
  ctx,
  input,
  method,
  req,
}: {
  ctx: RouteContext<T>;
  input: RouteInput;
  method: "create" | "update";
  req: Request;
}): Record<string, unknown> => {
  const cleaned = ctx.validators.body({body: bodyOf(input), method, req});
  req.body = cleaned;
  return cleaned;
};

const serializeResponse = async <T>({
  ctx,
  doc,
  method,
  req,
}: {
  ctx: RouteContext<T>;
  doc: AnyDoc<T>;
  method: "create" | "read" | "update";
  req: Request;
}): Promise<unknown> => {
  try {
    return await ctx.responseHandler(doc, method, createContext({req}), ctx.options);
  } catch (error: unknown) {
    throw responseHandlerError(error);
  }
};

const createRoute = <T>(ctx: RouteContext<T>, path: string): RouteDef => ({
  allowAnonymous: Boolean(ctx.options.allowAnonymous),
  handle: async (input) => {
    const {model, options} = ctx;
    const req = requestFor({input, method: "POST"});
    await authorizeModelRequest({httpMethod: "POST", model, options, user: input.user});
    const body = validatedBody({ctx, input, method: "create", req});
    const {doc} = await executeCreate<T>({body, model, options, req, user: input.user});
    void maybeRecordModelRouterAudit({
      after: doc,
      audit: options.audit,
      modelName: model.modelName,
      operation: "create",
      recordId: String(doc._id),
      req: createContext({req}),
      verb: "created",
    });
    return serializeResponse({ctx, doc, method: "create", req});
  },
  method: "POST",
  path,
  status: 201,
  unwrapResponse: false,
});

const listRoute = <T>(ctx: RouteContext<T>, path: string): RouteDef => ({
  allowAnonymous: Boolean(ctx.options.allowAnonymous),
  handle: async (input) => {
    const {model, options} = ctx;
    const req = requestFor({input, method: "GET"});
    await authorizeModelRequest({httpMethod: "GET", model, options, user: input.user});
    const rawQuery = (input.query ?? {}) as Record<string, unknown>;
    // Runs before query validation so a field missing from queryFields is always reported with
    // this error, whatever the validator's settings.
    validateListQuery(rawQuery, options, model.modelName);
    const query = ctx.validators.query({query: rawQuery, req});
    const result = await executeList<T>({ctx: createContext({req}), model, options, query});
    return listResultToBody(result);
  },
  method: "GET",
  path,
  status: 200,
  unwrapResponse: true,
});

const readRoute = <T>(ctx: RouteContext<T>, path: string): RouteDef => ({
  allowAnonymous: Boolean(ctx.options.allowAnonymous),
  handle: async (input) => {
    const {model, options} = ctx;
    const req = requestFor({input, method: "GET"});
    const doc = (await authorizeModelRequest({
      httpMethod: "GET",
      id: input.params.id,
      model,
      options,
      user: input.user,
    })) as AnyDoc<T>;
    return serializeResponse({ctx, doc, method: "read", req});
  },
  method: "GET",
  path: `${path}/:id`,
  status: 200,
  unwrapResponse: false,
});

// Patch is what we want 90% of the time.
const putRoute = <T>(ctx: RouteContext<T>, path: string): RouteDef => ({
  allowAnonymous: Boolean(ctx.options.allowAnonymous),
  handle: async () => {
    throw new APIError({
      code: "put-not-supported",
      detail: "Use PATCH to update a document.",
      title: "PUT is not supported.",
    });
  },
  method: "PUT",
  path: `${path}/:id`,
  status: 200,
  unwrapResponse: false,
});

const concurrencyCheckFor = (input: RouteInput, body: Record<string, unknown>) =>
  timestampConcurrencyCheck({
    bodyUpdatedAt: body._updatedAt,
    httpHeader: input.headers["if-unmodified-since"],
    preciseHeader: input.headers["x-unmodified-since-iso"],
  });

const patchRoute = <T>(ctx: RouteContext<T>, path: string): RouteDef => ({
  allowAnonymous: Boolean(ctx.options.allowAnonymous),
  handle: async (input) => {
    const {model, options} = ctx;
    const req = requestFor({input, method: "PATCH"});
    const existingDoc = (await authorizeModelRequest({
      httpMethod: "PATCH",
      id: input.params.id,
      model,
      options,
      user: input.user,
    })) as AnyDoc<T>;
    const body = validatedBody({ctx, input, method: "update", req});
    // Read before the executor strips `_updatedAt` from the body.
    const concurrencyCheck = concurrencyCheckFor(input, body);
    const previous = snapshotAuditBefore({audit: options.audit, doc: existingDoc});
    let doc: AnyDoc<T>;
    try {
      ({doc} = await executeUpdate<T>({
        body,
        concurrencyCheck,
        existingDoc,
        id: input.params.id,
        model,
        options,
        req,
        user: input.user,
      }));
    } catch (error: unknown) {
      // Duck-typed: `instanceof` breaks for Error subclasses in the compiled ES5 dist.
      if (isExecutorConflictError(error)) {
        const serialized = await ctx.responseHandler(
          error.doc as AnyDoc<T>,
          "update",
          createContext({req}),
          options
        );
        return reply(409, conflictResponseBody(serialized));
      }
      throw error;
    }
    void maybeRecordModelRouterAudit({
      after: doc,
      audit: options.audit,
      before: previous,
      modelName: model.modelName,
      operation: "update",
      recordId: String(doc._id),
      req: createContext({req}),
      verb: "updated",
    });
    return serializeResponse({ctx, doc, method: "update", req});
  },
  method: "PATCH",
  path: `${path}/:id`,
  status: 200,
  unwrapResponse: false,
});

const deleteRoute = <T>(ctx: RouteContext<T>, path: string): RouteDef => ({
  allowAnonymous: Boolean(ctx.options.allowAnonymous),
  handle: async (input) => {
    const {model, options} = ctx;
    const req = requestFor({input, method: "DELETE"});
    const existingDoc = (await authorizeModelRequest({
      httpMethod: "DELETE",
      id: input.params.id,
      model,
      options,
      user: input.user,
    })) as AnyDoc<T> & {deleted?: boolean};
    const previous = snapshotAuditBefore({audit: options.audit, doc: existingDoc});
    await executeDelete<T>({
      existingDoc,
      id: input.params.id,
      model,
      options,
      req,
      user: input.user,
    });
    void maybeRecordModelRouterAudit({
      audit: options.audit,
      before: previous,
      modelName: model.modelName,
      operation: "delete",
      recordId: String(existingDoc._id),
      req: createContext({req}),
      verb: "deleted",
    });
    return undefined;
  },
  method: "DELETE",
  path: `${path}/:id`,
  status: 204,
  unwrapResponse: true,
});

/** Where an array route's ids come from: the document, the field, and the item inside it. */
interface ArrayTarget<T> {
  doc: AnyDoc<T>;
  field: string;
  itemId: string;
}

const AUDIT_OPERATION = {
  DELETE: "arrayRemove",
  PATCH: "arrayUpdate",
  POST: "arrayPush",
} as const;

/** Update permission for an array route, before and after the document loads. */
const loadArrayTarget = async <T>({
  ctx,
  input,
}: {
  ctx: RouteContext<T>;
  input: RouteInput;
}): Promise<ArrayTarget<T>> => {
  const {model, options} = ctx;
  const {id, field, itemId} = input.params;
  const {user} = input;
  if (!(await checkPermissions("update", options.permissions.update, user as RegisteredUser))) {
    throw new APIError({
      code: "array-update-not-allowed",
      detail: `Access to PATCH on ${model.modelName} denied for ${user?.id}`,
      meta: {method: "PATCH", model: model.modelName},
      status: 405,
      title: "Access denied",
    });
  }
  const doc = (await model.findById(id)) as AnyDoc<T> | null;
  if (!doc) {
    throw new NotFoundError({
      code: "document-not-found",
      detail: `Could not find document to PATCH: ${id}`,
      meta: {model: model.modelName},
      title: "Document not found",
    });
  }
  if (!(await checkPermissions("update", options.permissions.update, user, doc as never))) {
    throw new ForbiddenError({
      code: "update-not-allowed",
      detail: `Patch not allowed for user ${user?.id} on doc ${doc._id}`,
      meta: {model: model.modelName},
      title: "Update not allowed",
    });
  }
  await assertCanWriteTargetUser({
    accessControl: options.accessControl,
    actor: user,
    modelName: model.modelName,
    target: doc,
  });
  return {doc, field, itemId};
};

const findItemIndex = ({array, itemId}: {array: unknown[]; itemId: string}): number =>
  isValidObjectId(itemId)
    ? array.findIndex((x) => (x as {id?: string})?.id === itemId)
    : array.indexOf(itemId);

// Merge plain data from a detached copy: $clone() loses the subdocument's parent, so assigning a
// nested document array to it can throw in Mongoose's setters. The loaded document's live
// subdocuments must not change until only the body that survives the hooks is applied.
const mergeItemPatch = ({current, patch}: {current: unknown; patch: unknown}): object => {
  const detached =
    typeof (current as {toObject?: unknown}).toObject === "function"
      ? (current as {toObject: () => object}).toObject()
      : {...(current as object)};
  return Object.assign(detached, patch);
};

/** The array as it will be after the operation, built before any hook runs. */
const applyArrayChange = ({
  currentValue,
  field,
  itemId,
  operation,
  value,
}: {
  currentValue: unknown[];
  field: string;
  itemId: string;
  operation: ArrayOperation;
  value: unknown;
}): unknown[] => {
  const array = [...currentValue];
  if (operation === "POST") {
    array.push(value);
    return array;
  }
  const index = findItemIndex({array, itemId});
  if (index === -1) {
    throw new NotFoundError({
      code: "array-item-not-found",
      detail: `Could not find ${field}/${itemId}`,
      meta: {field, itemId},
      title: "Array item not found",
    });
  }
  if (operation === "DELETE") {
    array.splice(index, 1);
  } else if (isValidObjectId(itemId)) {
    array[index] = mergeItemPatch({current: array[index], patch: value});
  } else {
    // A string array: the whole item is replaced.
    array[index] = value;
  }
  return array;
};

/**
 * Puts the new array on the document. Items that match a live subdocument by id are merged into
 * it, so the subdocument keeps its identity and its timestamps and validators run on save.
 */
const applyArrayBody =
  <T>(field: string) =>
  (doc: AnyDoc<T>, body: Partial<T>): void => {
    const bodyRecord = body as Record<string, unknown>;
    const finalArray = bodyRecord[field];
    const liveArray = (doc as unknown as Record<string, unknown>)[field];
    if (!Array.isArray(finalArray) || !Array.isArray(liveArray)) {
      Object.assign(doc, body);
      return;
    }
    const idOf = (item: unknown): unknown =>
      (item as {id?: unknown}).id ?? (item as {_id?: unknown})._id;
    const merged = finalArray.map((item) => {
      if (!item || typeof item !== "object" || idOf(item) == null) {
        return item;
      }
      const liveItem = liveArray.find(
        (live) => live && typeof live === "object" && String(idOf(live)) === String(idOf(item))
      );
      if (liveItem && typeof liveItem === "object" && (liveItem as {$__?: unknown}).$__) {
        Object.assign(liveItem, item);
        return liveItem;
      }
      return item;
    });
    (doc as unknown as Record<string, unknown>)[field] = merged;
    const {[field]: _arrayField, ...rest} = bodyRecord;
    Object.assign(doc, rest);
  };

const notAnArrayError = (field: string): BadRequestError =>
  new BadRequestError({
    code: "array-operation-field-not-array",
    detail: `Cannot apply an array operation to non-array field ${field}`,
    meta: {field},
    title: "Array operation field is not an array",
  });

const malformedArrayBody = ({body, field}: {body: Record<string, unknown>; field: string}) =>
  new BadRequestError({
    code: "malformed-array-operation-body",
    detail: `Malformed body, array operations should have a single, top level key, got: ${Object.keys(
      body
    ).join(",")}`,
    meta: {field},
    title: "Malformed array operation body",
  });

const recordArrayAudit = <T>({
  before,
  model,
  operation,
  options,
  req,
  saved,
}: {
  before: unknown;
  model: RouteContext<T>["model"];
  operation: ArrayOperation;
  options: RouteContext<T>["options"];
  req: ReturnType<typeof requestFor>;
  saved: {_id?: unknown};
}): void => {
  void maybeRecordModelRouterAudit({
    after: saved,
    audit: options.audit,
    before,
    modelName: model.modelName,
    operation: AUDIT_OPERATION[operation],
    recordId: String(saved._id),
    req: createContext({req}),
    verb: "updated",
  });
};

/**
 * Runs an array operation by computing the whole new array and handing it to `executeUpdate`,
 * as if the client had PATCHed the field. Hooks, RBAC guards, the save, and `postUpdate` are the
 * executor's. `beforeWrite` fails a non-array field only after the hooks ran, so a hook's
 * authorization error wins over the 400.
 */
const runArrayOperation = async <T>({
  ctx,
  input,
  operation,
}: {
  ctx: RouteContext<T>;
  input: RouteInput;
  operation: ArrayOperation;
}): Promise<unknown> => {
  const {model, options} = ctx;
  const req = requestFor({input, method: operation});
  const {doc, field, itemId} = await loadArrayTarget({ctx, input});
  const body = bodyOf(input);
  if (operation !== "DELETE" && body[field] === undefined) {
    throw malformedArrayBody({body, field});
  }
  const currentValue = (doc as unknown as Record<string, unknown>)[field];
  const isArray = Array.isArray(currentValue);
  const before = cloneDeep(doc);
  const {doc: saved} = await executeUpdate<T>({
    applyBody: applyArrayBody<T>(field),
    beforeWrite: () => {
      if (!isArray) {
        throw notAnArrayError(field);
      }
    },
    body: isArray
      ? {
          [field]: applyArrayChange({
            currentValue,
            field,
            itemId,
            operation,
            value: body[field],
          }),
        }
      : body,
    errorTitles: {
      postUpdate: "PATCH Post Update error",
      save: "PATCH Pre Update error",
      transform: "Transform error",
    },
    existingDoc: doc,
    id: input.params.id,
    model,
    options,
    req: createContext({req, source: `${model.modelName}.array`}),
    user: input.user,
  });
  recordArrayAudit({before, model, operation, options, req, saved});
  return serialize<T>(createContext({req}), options, saved as AnyDoc<T>);
};

const arrayRoute = <T>({
  ctx,
  method,
  path,
}: {
  ctx: RouteContext<T>;
  method: ArrayOperation;
  path: string;
}): RouteDef => ({
  allowAnonymous: Boolean(ctx.options.allowAnonymous),
  handle: async (input) => {
    // Array routes are `/:id/:field`. A non-ObjectId id is another resource under the same prefix
    // (for example POST /ai/observability/evaluators), so it is not found here.
    if (!isValidObjectId(input.params.id)) {
      throw new APIError({code: "route-not-found", status: 404, title: "Not found"});
    }
    return runArrayOperation({ctx, input, operation: method});
  },
  method,
  path: method === "POST" ? `${path}/:id/:field` : `${path}/:id/:field/:itemId`,
  status: 200,
  unwrapResponse: false,
});

const hasArrayField = <T>(model: Model<T>): boolean =>
  (Object.values(model.schema.paths) as mongoose.SchemaType[]).some(
    (config) => config.instance === "Array"
  );

/**
 * CRUD and array routes for one modelRouter, in match order. Bulk and action routes are
 * compiled separately and come first.
 */
export const buildModelRouteDefs = <T>({
  model,
  options,
  path,
  responseHandler,
  validators,
}: {
  model: Model<T>;
  options: ModelRouterOptions<T>;
  path: string;
  responseHandler: ResponseHandler<T>;
  validators: ModelRouteValidators;
}): ModelRoute[] => {
  const ctx: RouteContext<T> = {model, options, responseHandler, validators};
  const prefix = path.replace(/\/$/, "");
  const routes: ModelRoute[] = [
    {def: createRoute(ctx, prefix || "/"), kind: "create"},
    {def: listRoute(ctx, prefix || "/"), kind: "list"},
    {def: readRoute(ctx, prefix), kind: "read"},
    {def: putRoute(ctx, prefix), kind: "put"},
    {def: patchRoute(ctx, prefix), kind: "patch"},
    {def: deleteRoute(ctx, prefix), kind: "delete"},
  ];
  if (hasArrayField(model)) {
    for (const method of ["POST", "PATCH", "DELETE"] as const) {
      routes.push({def: arrayRoute({ctx, method, path: prefix}), kind: "array"});
    }
  }
  return routes;
};
