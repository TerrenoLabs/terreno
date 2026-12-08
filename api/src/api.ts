import express, {type NextFunction, type Request, type Response} from "express";
import cloneDeep from "lodash/cloneDeep";
import type {Document, Model} from "mongoose";
import type {ZodTypeAny, z} from "zod";

import {
  type ActionContext,
  assertNoActionCollisions,
  type BaseActionConfig,
  buildActionRouteDefs,
  type CollectionActionConfig,
  createDirectActions,
  type DirectActions,
  hasMCPActions,
  type InstanceActionConfig,
  registerActionRoutes,
} from "./actions";
import {enrichModelRouterOptions, type ModelRouterBuildContext} from "./adminModelRouter";
import type {AdminConfig} from "./adminTypes";
import type {ModelRouterAuditConfig} from "./audit/record";
import {authenticateMiddleware} from "./auth";
import {
  assertNoBulkCollision,
  buildBulkRouteDef,
  bulkOpenApiFor,
  type ModelRouterBulkOptions,
} from "./bulk";
import {registerCollection, replaceCollectionOptions} from "./collectionRegistry";
import {apiErrorMiddleware} from "./errors";
import type {HookContext} from "./http/context";
import type {RouteDef, RouteTable} from "./http/defineRoutes";
import {routeToExpressHandler} from "./http/toExpress";
import {logger} from "./logger";
import {registerMCPActionModel, registerMCPModel, updateMCPRegistryOptions} from "./mcp/registry";
import type {MCPConfig} from "./mcp/types";
import {
  buildModelRouteDefs,
  type ModelRoute,
  type ModelRouteKind,
  type ModelRouteValidators,
} from "./modelRouterRoutes";
import {
  createOpenApiMiddleware,
  deleteOpenApiMiddleware,
  getOpenApiMiddleware,
  listOpenApiMiddleware,
  patchOpenApiMiddleware,
} from "./openApi";
import {
  buildQuerySchemaFromFields,
  type ModelRouterValidationOptions,
  validateModelRequestBody,
  validateQueryParams,
} from "./openApiValidator";
import {checkPermissions, type RESTPermissions} from "./permissions";
import {addPopulateToQuery, type PopulatePath} from "./populate";
import {resolveModelRouterAccess} from "./rbac/modelRouterAccess";
import type {AnyTerrenoAccess, ModelRouterAccessOptions} from "./rbac/types";
import {
  executeCreate,
  executeDelete,
  executeUpdate,
  isExecutorConflictError,
  loadDocOr404,
  runPostCreate,
  runPostDelete,
  runPostUpdate,
} from "./sync/executors";
import type {ListTotalMode} from "./sync/listExecutor";
import type {SyncConfig} from "./sync/types";
import {defaultResponseHandler, type TerrenoTransformer} from "./transformers";
import type {RegisteredUser} from "./types/register";
import {isValidObjectId} from "./utils";

// noExplicitAny: Framework routers accept consumer models with arbitrary query helpers, methods, virtuals, and hydrated document types
// biome-ignore lint/suspicious/noExplicitAny: Framework routers accept consumer models with arbitrary query helpers, methods, virtuals, and hydrated document types
type ModelLike<T> = Model<T, any, any, any, any, any>;

export type JSONPrimitive = string | number | boolean | null;
export interface JSONArray extends Array<JSONValue> {}
export interface JSONObject {
  [member: string]: JSONValue;
}
export type JSONValue = JSONPrimitive | JSONObject | JSONArray;

export {addPopulateToQuery};

// TODOS:
// Support more complex query fields
// Rate limiting

/**
 * @param a - the first number
 * @param b - the second number
 * @returns The sum of `a` and `b`
 */
export type {ListTotalMode};
export type RESTMethod = "list" | "create" | "read" | "update" | "delete";

/**
 * Interface for the vendored @wesleytodd/openapi Express middleware.
 * Provides methods for building OpenAPI documentation from Express routes.
 */
export interface OpenApiMiddleware {
  /** The middleware itself is callable as Express middleware. */
  (req: express.Request, res: express.Response, next: express.NextFunction): void;
  /** Register a path-level OpenAPI schema, returning an Express middleware that attaches the schema to the route. */
  path: (schema?: Record<string, unknown>) => express.RequestHandler;
  /** Register or retrieve an OpenAPI component definition (schemas, responses, parameters, etc). */
  component: (
    type: string,
    name?: string,
    description?: Record<string, unknown>
  ) => OpenApiMiddleware | {$ref: string} | Record<string, unknown> | undefined;
  /** Shorthand for component("schemas", ...) */
  schema: (
    name?: string,
    description?: Record<string, unknown>
  ) => OpenApiMiddleware | {$ref: string} | Record<string, unknown> | undefined;
  /** The generated OpenAPI document */
  document: Record<string, unknown>;
}

/**
 * This is the main configuration.
 * @param T - the base document type. This should not include Mongoose models, just the types of the object.
 */
export interface ModelRouterOptions<T> {
  /**
   * A group of method-level (create/read/update/delete/list) permissions.
   * Determine if the user can perform the operation at all, and for read/update/delete methods,
   * whether the user can perform the operation on the object referenced.
   * @deprecated Use `access` with `accessControl` instead. Still required as a type-level
   * fallback; `resolveModelRouterAccess` replaces these methods when `access` is set.
   * */
  permissions: RESTPermissions<T>;
  /**
   * RBAC access configuration for this router. Requires `accessControl` on the same options object
   * or injected by TerrenoApp at build time.
   */
  access?: ModelRouterAccessOptions;
  /** TerrenoAccess instance used to evaluate `access` permissions. */
  accessControl?: AnyTerrenoAccess;
  /**
   * Allow anonymous users to access the resource.
   * Defaults to false.
   */
  allowAnonymous?: boolean;
  /**
   * A list of fields on the model that can be queried using standard comparisons for booleans,
   * strings, dates
   *    (as ISOStrings), and numbers.
   * For example:
   *  ?foo=true // boolean query
   *  ?foo=bar // string query
   *  ?foo=1 // number query
   *  ?foo=2022-07-23T02:34:07.118Z // date query (should first be encoded for query params, not shown here)
   * Note: `limit` and `page` are automatically supported and are reserved. */
  queryFields?: string[];
  /**
   * queryFilter is a function to parse the query params and see if the query should be allowed.
   * This can be used for permissioning to make sure less privileged users are not making
   * privileged queries. If a query should not be allowed,
   * return `null` from the function and an empty query result will be returned to the client
   * without an error. You can also throw an APIError to be explicit about the issues.
   * You can transform the given query params by returning different values.
   * If the query is acceptable as-is, return `query` as-is.
   */
  queryFilter?: (
    user?: RegisteredUser,
    query?: Record<string, unknown>
  ) => Record<string, unknown> | null | Promise<Record<string, unknown> | null>;
  /**
   * Transformers allow data to be transformed before actions are executed,
   * and serialized before being returned to the user.
   *
   * Transformers can be used to throw out fields that the user should not be able to write to, such as the `admin` flag.
   * Serializers can be used to hide data from the client or change how it is presented. Serializers run after the data
   * has been changed or queried but before returning to the client.
   * @deprecated Use preCreate/preUpdate/preDelete hooks instead of transformer.transform. Use serialize instead of
   * transformer.serialize.
   * */
  transformer?: TerrenoTransformer<T>;
  /** Default sort for list operations. Can be a single field, a space-seperated list of fields, or an object.
   * ?sort=foo // single field: foo ascending
   * ?sort=-foo // single field: foo descending
   * ?sort=-foo bar // multi field: foo descending, bar ascending
   * ?sort=\{foo: 'ascending', bar: 'descending'\} // object: foo ascending, bar descending
   *
   * Note: you should have an index field on these fields or Mongo may slow down considerably.
   * */
  sort?: string | {[key: string]: "ascending" | "descending"};
  /**
   * Extra fields that list requests may sort by. A client `sort` may name only fields in
   * `queryFields`, fields named in `sort`, and fields listed here; any other field returns
   * 400 `sort-field-not-allowed`. Do not list fields that some readers cannot see (RBAC
   * field views, responseHandler stripping): sort order reveals their values.
   */
  sortFields?: string[];
  /**
   * Default queries to provide to Mongo before any user queries or transforms happen when making
   * list queries. Accepts any Mongoose-style queries, and runs for all user types.
   *    defaultQueryParams: \{hidden: false\} // By default, don't show objects with hidden=true
   * These can be overridden by the user if not disallowed by queryFilter. */
  defaultQueryParams?: Record<string, unknown>;
  /**
   * Manages Mongoose populations before returning from all methods (list, read, create, etc).
   * For each population:
   *  path: Accepts Mongoose-style populate strings for path. e.g. "user" or "users.userId"
   *    (for an array of subschemas with userId)
   *  fields: An array of strings to filter on the populated objects, following Mongoose's select
   *    rules. If each field starts a preceding "-", will act as a block list and only remove those
   *    fields. If each field does not start with a "-", will act as an allow list and only
   *    return those fields. Mixing allow and blocking is not supported. e.g. "-created updated"
   *    is an error.
   *  openApiComponent: If you have a component already registered,
   *    use that instead of autogenerating the types for the populated fields.
   *
   */
  populatePaths?: PopulatePath[];
  /** Default limit applied to list queries if not specified by the user. Defaults to 100. */
  defaultLimit?: number;
  /**
   * Maximum query limit the user can request. Defaults to 500, and is the lowest of the limit
   * query, max limit,
   *  or 500. */
  maxLimit?: number; // defaults to 500
  /**
   * How list responses report `total`. Defaults to `"exact"`.
   * - `"exact"`: no count when the first page holds the whole result (`total` is the page's
   *   length); otherwise `countDocuments` runs beside the find on later pages, and after it
   *   on a first page that overflows.
   * - `"capped"`: the same free path; otherwise the count stops at `totalCap + 1`, and a
   *   larger result reports `total: totalCap` with `totalCapped: true`.
   * - `"none"`: no count and no `total` key.
   * A request's `totalMode` query parameter can lower this mode (none < capped < exact),
   * never raise it.
   */
  total?: ListTotalMode;
  /** Upper bound counted in `total: "capped"` mode. Defaults to 10000. */
  totalCap?: number;
  /** Custom route setup function. Receives the router and optionally the full options (including openApi). */
  endpoints?: (router: express.Router, options?: Partial<ModelRouterOptions<T>>) => void;
  /** Named instance-scoped operations at `/:id/:actionName` (GET or POST). */
  instanceActions?: Record<string, InstanceActionConfig<T, unknown, unknown, unknown>>;
  /** Named collection-scoped operations at `/:actionName` (GET or POST). */
  collectionActions?: Record<string, CollectionActionConfig<unknown, unknown, unknown>>;
  /**
   * Opt in to `POST /bulk`: many create/update/delete operations in one request, each run
   * through this router's permissions, hooks, validation, audit, and `responseHandler`.
   * `true` allows all three methods with at most 100 operations per request.
   * See docs/reference/api.md ("modelRouter bulk writes").
   */
  bulk?: boolean | ModelRouterBulkOptions;
  /**
   * Hook that runs after `transformer.transform` but before the object is created.
   * Can update the body fields based on the request or the user.
   * Return null to return a generic 403 error. Throw an APIError to return a 400 with specific
   * error information.
   */
  preCreate?(
    value: Partial<T> | (Partial<T> | undefined)[] | null | undefined,
    request: HookContext
  ): T | null | Promise<T | null>;
  /**
   * Hook that runs after `transformer.transform` but before changes are made for update operations.
   * Can update the body fields based on the request or the user.
   * Also applies to all array operations. Return null to return a generic 403 error.
   * Throw an APIError to return a 400 with specific error information.
   *
   * @param value - The request body relative to the model update (type: Partial<T>). Note: this does not contain the entire document to be updated, only the fields being updated.
   * @param request - The Express request object.
   */
  preUpdate?(value: Partial<T>, request: HookContext): T | null | Promise<T | null>;
  /**
   * Hook that runs after `transformer.transform` but before the object is deleted.
   * Return null to return a generic 403 error.
   * Throw an APIError to return a 400 with specific error information.
   *
   * @param value - The document to be deleted, before the soft update of deleted: true (type: T).
   * @param request - The Express request object.
   */
  preDelete?(value: T, request: HookContext): T | null | Promise<T | null>;
  /**
   * Hook that runs after the object is created but before the responseHandler serializes and
   * returned. This is a good spot to perform dependent changes to other models or performing async
   * tasks/side effects, such as sending a push notification.
   * Throw an APIError to return a 400 with an error message.
   */
  postCreate?(value: T, request: HookContext): void | Promise<void>;
  /**
   * Hook that runs after the object is updated but before the responseHandler serializes and
   * returned. This is a good spot to perform dependent changes to other models or perform async
   * tasks/side effects, such as sending a push notification.
   * Throw an APIError to return a 400 with an error message.
   *
   * @param value - The document after it has been updated (type: T).
   * @param cleanedBody - The request body relative to the model update (type: Partial<T>).
   * @param request - The Express request object.
   * @param prevValue - The entire document before it was updated (type: T).
   */
  postUpdate?(
    value: T,
    cleanedBody: Partial<T>,
    request: HookContext,
    prevValue: T
  ): void | Promise<void>;
  /**
   * Hook that runs after the object is deleted. This is a good spot to perform dependent changes
   * to other models or performing async tasks/side effects, such as cascading object deletions.
   * Throw an APIError to return a 400 with an error message.
   *
   * @param request - The Express request object.
   * @param value - The document that was deleted, after the soft update of deleted: true (type: T).
   */
  postDelete?(request: HookContext, value: T): void | Promise<void>;
  /**
   * When true or `{redact}`, persist an `AuditEvent` after successful HTTP
   * create/update/delete. Requires `AuditApp`. Extra `redact` names merge with
   * the default secret segments (`password`, `hash`, `salt`, `token`, `secret`,
   * `refreshToken`).
   */
  audit?: ModelRouterAuditConfig;
  /** Hook that runs after the object is fetched but before it is serialized.
   * Returns a promise so that asynchronous actions can be included in the function.
   * Throw an APIError to return a 400 with an error message.
   * @deprecated: Use responseHandler instead.
   */
  postGet?: (value: T, request: express.Request) => undefined | Promise<T>;
  /** Hook that runs after the list of objects is fetched but before they are serialized.
   * Returns a promise so that asynchronous actions can be included in the function.
   * Throw an APIError to return a 400 with an error message.
   * @deprecated: Use responseHandler instead.
   */
  postList?: (
    value: (Document<unknown, unknown, unknown> & T)[],
    request: express.Request
  ) => Promise<(Document<unknown, unknown, unknown> & T)[]>;
  /**
   * Serialize an object or list of objects before returning to the client.
   * This is a good spot to remove sensitive information from the object, such as passwords or API
   * keys. Throw an APIError to return a 400 with an error message.
   */
  responseHandler?(
    value: (Document<unknown, unknown, unknown> & T) | (Document<unknown, unknown, unknown> & T)[],
    method: "list" | "create" | "read" | "update" | "delete",
    request: HookContext,
    options: ModelRouterOptions<T>
  ): Promise<JSONValue>;
  /**
   * The OpenAPI generator for this server. This is used to generate the OpenAPI documentation.
   */
  openApi?: OpenApiMiddleware;
  /**
   * Overwrite parts of the configuration for the OpenAPI generator.
   * This will be merged with the generated configuration.
   */
  openApiOverwrite?: {
    get?: Record<string, unknown>;
    list?: Record<string, unknown>;
    create?: Record<string, unknown>;
    update?: Record<string, unknown>;
    delete?: Record<string, unknown>;
    bulk?: Record<string, unknown>;
  };
  /**
   * Overwrite parts of the model properties for the OpenAPI generator.
   * This will be merged with the generated configuration.
   * This is useful if you add custom properties to the model during serialize, for example,
   * that you want to be documented and typed in the SDK.
   */
  openApiExtraModelProperties?: Record<string, unknown>;
  /**
   * Enable runtime validation of request bodies against the OpenAPI schema.
   * When enabled, requests that don't match the documented schema will return 400 errors.
   *
   * Can be set to:
   * - `true`: Enable validation for create and update operations
   * - `false`: Disable validation (default)
   * - Object with `validateCreate` and `validateUpdate` booleans for fine-grained control
   *
   * Note: Global validation can be enabled via `configureOpenApiValidator()`.
   * This option overrides the global setting for this specific router.
   */
  validation?: boolean | ModelRouterValidationOptions;
  /**
   * MCP (Model Context Protocol) configuration. When provided, registers this model's
   * CRUD operations as MCP tools that can be called by LLMs.
   *
   * Tools are auto-generated based on the methods specified (default: ['list', 'read']).
   * Auth, permissions, population, and filtering all work the same as REST.
   *
   * @example
   * ```typescript
   * modelRouter("/todos", Todo, {
   *   mcp: {
   *     methods: ['list', 'read', 'create'],
   *     excludeFields: ['internalNote'],
   *     maxLimit: 25,
   *   },
   * });
   * ```
   */
  mcp?: MCPConfig;
  /**
   * Enable local-first sync (@terreno/syncdb) for this model. Documents are scoped
   * into streams (owner/tenant/broadcast/custom) with monotonic per-stream cursors.
   * Set `sync.adminBroadcast: true` to also emit `sync:delta` to `{collection}|admin`
   * (default false; stored on the collection catalog at registration).
   *
   * Requires the schema to use `isDeletedPlugin` (soft delete tombstones) and
   * `syncPlugin` (per-stream `_syncSeq` stamping) — validated at registration.
   * Only works with the three-argument form: modelRouter('/path', Model, options).
   */
  sync?: SyncConfig;
  /**
   * Optional admin panel metadata for this model. Consumed by {@link AdminApp} when aggregating
   * `/admin/config` and for server-side field scrubbing / realtime change events.
   */
  admin?: AdminConfig;
}

// Handles dot notation patches, creates a normal object to be used for updates.
// function flattenDotNotationPatch(data: any) {
//   const result = {};
//
//   for (const key in data) {
//     if (data.hasOwnProperty(key)) {
//       if (typeof data[key] === "object" && !key.includes(".")) {
//         // If the value is an object and the key does not contain a dot, merge it
//         merge(result, {[key]: data[key]});
//       } else {
//         // Otherwise, use _.set() to handle dot notation
//         set(result, key, data[key]);
//       }
//     }
//   }
//
//   return result;
// }

// Helper to determine if validation should be enabled for a specific operation.
// When options.validation is not set, returns true — the middleware's own
// isConfigured check will decide whether to actually validate.
const shouldValidate = <T>(
  options: ModelRouterOptions<T>,
  operation: "create" | "update" | "query"
): boolean => {
  // Check route-specific validation option first
  if (options.validation !== undefined) {
    if (typeof options.validation === "boolean") {
      return options.validation;
    }
    if (operation === "create") {
      return options.validation.validateCreate ?? true;
    }
    if (operation === "update") {
      return options.validation.validateUpdate ?? true;
    }
    return options.validation.validateQuery ?? true;
  }

  // Default: let middleware's isConfigured check decide
  return true;
};

// Get body validation middleware if validation is enabled
const getBodyValidationMiddleware = <T>(
  model: ModelLike<T>,
  options: ModelRouterOptions<T>,
  operation: "create" | "update"
): ((req: Request, res: Response, next: NextFunction) => void) => {
  const validationOptions: import("./openApiValidator").RequestBodyValidatorOptions = {};
  if (!shouldValidate(options, operation)) {
    validationOptions.enabled = false;
  }
  if (typeof options.validation === "object") {
    if (options.validation.onError) {
      validationOptions.onError = options.validation.onError;
    }
    if (options.validation.onAdditionalPropertiesRemoved) {
      validationOptions.onAdditionalPropertiesRemoved =
        options.validation.onAdditionalPropertiesRemoved;
    }
    const excludeFields =
      operation === "create"
        ? options.validation.excludeFromCreate
        : options.validation.excludeFromUpdate;
    if (excludeFields?.length) {
      validationOptions.excludeFields = excludeFields;
    }
  }
  if (operation === "update") {
    validationOptions.partial = true;
  }

  return validateModelRequestBody(model, validationOptions);
};

type BodyValidationMiddleware = (req: Request, res: Response, next: NextFunction) => void;

// Runs a body validation middleware against one body outside the Express chain and returns the
// cleaned body, throwing what the middleware would have passed to `next` or thrown.
const runBodyValidator = (
  middleware: BodyValidationMiddleware,
  body: Record<string, unknown>,
  req?: Request
): Record<string, unknown> => {
  const stub = (req ? Object.create(req) : {headers: {}}) as Request;
  stub.body = cloneDeep(body);
  let nextError: unknown;
  middleware(stub, {} as Response, (error?: unknown) => {
    nextError = error;
  });
  if (nextError) {
    throw nextError;
  }
  return stub.body as Record<string, unknown>;
};

/**
 * Validates one create or update body exactly as `POST /` or `PATCH /:id` validate theirs
 * (OpenAPI schema, coercion, additional-property removal), returning the cleaned body or
 * throwing the same 400. A no-op until validation is enabled globally or on the router.
 */
export const validateModelRouterBody = <T>({
  model,
  options,
  method,
  body,
  req,
}: {
  model: ModelLike<T>;
  options: ModelRouterOptions<T>;
  method: "create" | "update";
  body: Record<string, unknown>;
  req?: Request;
}): Record<string, unknown> => {
  return runBodyValidator(getBodyValidationMiddleware(model, options, method), body, req);
};

// Get query validation middleware if validation is enabled
const getQueryValidationMiddleware = <T>(
  model: ModelLike<T>,
  options: ModelRouterOptions<T>
): ((req: Request, res: Response, next: NextFunction) => void) => {
  const querySchema = buildQuerySchemaFromFields(model, options.queryFields);
  const validationOptions: import("./openApiValidator").QueryValidatorOptions = {};
  if (!shouldValidate(options, "query")) {
    validationOptions.enabled = false;
  }
  if (typeof options.validation === "object" && options.validation.onError) {
    validationOptions.onError = options.validation.onError;
  }

  return validateQueryParams(querySchema, validationOptions);
};

/**
 * Registration object returned by modelRouter when called with a path.
 *
 * Used with `TerrenoApp.register()` to mount model routers at specific paths.
 * Contains the Express router and the path it should be mounted at.
 *
 * @see modelRouter for creating registrations
 * @see TerrenoApp for registering routers
 */
export interface ModelRouterRegistration {
  /** Internal type discriminator for registration detection */
  __type: "modelRouter";
  /** The path where the router should be mounted (e.g., "/todos") */
  path: string;
  /** The Express router containing CRUD endpoints */
  router: express.Router;
  /** The Mongoose model this router serves */
  // noExplicitAny: registration stores arbitrary document models
  // biome-ignore lint/suspicious/noExplicitAny: registration stores arbitrary document models
  model: ModelLike<any>;
  /** Options passed to modelRouter (includes optional admin config) */
  // noExplicitAny: registration stores arbitrary document models
  // biome-ignore lint/suspicious/noExplicitAny: registration stores arbitrary document models
  options: ModelRouterOptions<any>;
  /** Each action as a plain async function: `registration.actions.bulkComplete({user, body})`. */
  actions: DirectActions;
  /** The actions as fetch-core routes, served by `toFetch(registration)`. */
  fetchRoutes: RouteTable;
  /** @internal Rebuilds the router with OpenAPI and TerrenoApp context injected */
  _buildWithContext: (context: ModelRouterBuildContext) => express.Router;
}

/**
 * Create a set of CRUD routes given a Mongoose model and configuration options.
 *
 * When called with a path as the first argument, returns a `ModelRouterRegistration` that can be
 * passed to `TerrenoApp.register()`.
 *
 * @example
 * // Traditional usage (returns express.Router):
 * router.use("/todos", modelRouter(Todo, options));
 *
 * // Registration usage (returns ModelRouterRegistration):
 * const todoRouter = modelRouter("/todos", Todo, options);
 * app.register(todoRouter);
 */
type InferActionSchema<S> = S extends ZodTypeAny
  ? ZodTypeAny extends S
    ? unknown
    : z.infer<S>
  : unknown;
type SchemaMap = object;
type ActionShell = Omit<
  BaseActionConfig<unknown, unknown, unknown>,
  "body" | "query" | "response"
> & {
  response?: ZodTypeAny;
};
type At<M, K> = K extends keyof M ? M[K] : ZodTypeAny | undefined;

/**
 * Router options whose action handlers get `body`/`query` typed from each action's own zod
 * schemas (inferred per action key), and `doc` from the model.
 */
export type TypedModelRouterOptions<
  T,
  CB extends SchemaMap,
  CQ extends SchemaMap,
  IB extends SchemaMap,
  IQ extends SchemaMap,
> = Omit<ModelRouterOptions<T>, "collectionActions" | "instanceActions"> & {
  collectionActions?: {
    [K in keyof CB]: ActionShell & {
      body?: CB[K];
      query?: At<CQ, K>;
      handler: (
        ctx: Omit<
          ActionContext<never, InferActionSchema<CB[K]>, InferActionSchema<At<CQ, K>>>,
          "doc"
        >
      ) => unknown;
    };
  };
  instanceActions?: {
    [K in keyof IB]: ActionShell & {
      body?: IB[K];
      query?: At<IQ, K>;
      handler: (
        ctx: ActionContext<T, InferActionSchema<IB[K]>, InferActionSchema<At<IQ, K>>>
      ) => unknown;
    };
  };
};

const buildPathRegistration = <T>({
  model,
  options,
  path,
  shouldDeferBuild,
}: {
  model: ModelLike<T>;
  options: ModelRouterOptions<T>;
  path: string;
  shouldDeferBuild: boolean;
}): ModelRouterRegistration => {
  // TerrenoApp mounts _buildWithContext's router, which has OpenAPI wired in. Build the
  // standalone router only if something reads `.router` (a hand-mounted registration), so
  // registering doesn't build every router twice and log "No options.openApi provided" for
  // each model at import.
  let standaloneRouter: express.Router | undefined;
  let fetchTable: RouteTable | undefined;
  return {
    __type: "modelRouter",
    _buildWithContext: (context: ModelRouterBuildContext) => {
      const enrichedOptions = enrichModelRouterOptions(
        model,
        {...options, openApi: context.openApi},
        context
      );
      const runtimeOptions = {
        ...enrichedOptions,
        accessControl: enrichedOptions.accessControl ?? context.accessControl,
      };
      replaceCollectionOptions(path, runtimeOptions as unknown as ModelRouterOptions<unknown>);
      return _buildModelRouter(model, runtimeOptions, path);
    },
    actions: createDirectActions(model, options),
    get fetchRoutes(): RouteTable {
      // A router whose `access` waits for the app's accessControl cannot resolve its
      // permissions yet, so only its actions are served until TerrenoApp builds it.
      fetchTable ??= shouldDeferBuild
        ? {routes: buildActionRouteDefs(path, model, options)}
        : buildFetchRoutes({model, options, path});
      return fetchTable;
    },
    model,
    options,
    path,
    get router(): express.Router {
      standaloneRouter ??= shouldDeferBuild
        ? express.Router()
        : _buildModelRouter(model, options, path);
      return standaloneRouter;
    },
  };
};

export function modelRouter<
  T,
  CB extends SchemaMap = SchemaMap,
  CQ extends SchemaMap = SchemaMap,
  IB extends SchemaMap = SchemaMap,
  IQ extends SchemaMap = SchemaMap,
>(
  path: string,
  model: ModelLike<T>,
  options: TypedModelRouterOptions<T, CB, CQ, IB, IQ>
): ModelRouterRegistration;
export function modelRouter<
  T,
  CB extends SchemaMap = SchemaMap,
  CQ extends SchemaMap = SchemaMap,
  IB extends SchemaMap = SchemaMap,
  IQ extends SchemaMap = SchemaMap,
>(model: ModelLike<T>, options: TypedModelRouterOptions<T, CB, CQ, IB, IQ>): express.Router;
export function modelRouter<T>(
  path: string,
  model: ModelLike<T>,
  options: ModelRouterOptions<T>
): ModelRouterRegistration;
export function modelRouter<T>(model: ModelLike<T>, options: ModelRouterOptions<T>): express.Router;
export function modelRouter<T>(
  pathOrModel: string | ModelLike<T>,
  modelOrOptions: ModelLike<T> | ModelRouterOptions<T>,
  maybeOptions?: ModelRouterOptions<T>
): express.Router | ModelRouterRegistration {
  let model: ModelLike<T>;
  let options: ModelRouterOptions<T>;
  let path: string | undefined;

  if (typeof pathOrModel === "string") {
    path = pathOrModel;
    model = modelOrOptions as ModelLike<T>;
    options = maybeOptions as ModelRouterOptions<T>;
  } else {
    model = pathOrModel;
    options = modelOrOptions as ModelRouterOptions<T>;
  }

  // Pathless MCP only — when a route path is present, registerCollection below
  // owns the catalog entry and MCP shares that routePath key.
  if (options.mcp && path === undefined) {
    registerMCPModel(model, options.mcp, options);
  } else if (path === undefined && hasMCPActions(options)) {
    registerMCPActionModel(model, options);
  }

  const shouldDeferBuild = path !== undefined && Boolean(options.access) && !options.accessControl;

  if (path !== undefined) {
    registerCollection({model, options, routePath: path});
  }

  if (path !== undefined) {
    return buildPathRegistration({model, options, path, shouldDeferBuild});
  }

  if (options.sync) {
    logger.warn(
      `modelRouter for ${model.modelName} has sync config but was called without a path. ` +
        "Local-first sync only works with the three-argument form: modelRouter('/path', Model, options)"
    );
  }

  return _buildModelRouter(model, options, path);
}

const BULK_DEPS = {
  checkPermissions,
  executeCreate,
  executeDelete,
  executeUpdate,
  isExecutorConflictError,
  loadDocOr404,
  runPostCreate,
  runPostDelete,
  runPostUpdate,
};

// Applies `access` (RBAC) and the default response handler to the options a router runs with.
const resolveRouterOptions = <T>(options: ModelRouterOptions<T>): ModelRouterOptions<T> => {
  const resolvedAccess = resolveModelRouterAccess({
    access: options.access,
    accessControl: options.accessControl,
    permissions: options.permissions,
    queryFilter: options.queryFilter as never,
    responseHandler: options.responseHandler as never,
    scope: options.access?.scope,
  });
  return {
    ...options,
    permissions: resolvedAccess.permissions,
    queryFilter: (resolvedAccess.queryFilter ??
      options.queryFilter) as ModelRouterOptions<T>["queryFilter"],
    responseHandler: (resolvedAccess.responseHandler ??
      options.responseHandler ??
      defaultResponseHandler) as ModelRouterOptions<T>["responseHandler"],
  };
};

// Runs a query validation middleware against one query outside the Express chain and returns the
// coerced query. `req.query` is a read-only accessor on Express requests, so the copy is defined
// on the stub instead of assigned.
const runQueryValidator = (
  middleware: BodyValidationMiddleware,
  query: Record<string, unknown>,
  req: Request
): Record<string, unknown> => {
  const stub = Object.create(req) as Request;
  Object.defineProperty(stub, "query", {
    enumerable: true,
    value: {...query},
    writable: true,
  });
  let nextError: unknown;
  middleware(stub, {} as Response, (error?: unknown) => {
    nextError = error;
  });
  if (nextError) {
    throw nextError;
  }
  return stub.query as Record<string, unknown>;
};

// Always installed: the validators are no-ops until configureOpenApiValidator() is called.
const buildRouteValidators = <T>(
  model: ModelLike<T>,
  options: ModelRouterOptions<T>
): ModelRouteValidators => {
  const createValidation = getBodyValidationMiddleware(model, options, "create");
  const updateValidation = getBodyValidationMiddleware(model, options, "update");
  const queryValidation = getQueryValidationMiddleware(model, options);
  return {
    body: ({body, method, req}) =>
      runBodyValidator(method === "create" ? createValidation : updateValidation, body, req),
    query: ({query, req}) => runQueryValidator(queryValidation, query, req),
  };
};

interface CompiledModelRoutes {
  bulk?: RouteDef;
  crud: ModelRoute[];
}

// Compiles the bulk, CRUD, and array routes for options that `resolveRouterOptions` already ran.
const compileModelRoutes = <T>({
  model,
  options,
  path,
}: {
  model: ModelLike<T>;
  options: ModelRouterOptions<T>;
  path: string;
}): CompiledModelRoutes => {
  const responseHandler = (options.responseHandler ?? defaultResponseHandler) as NonNullable<
    ModelRouterOptions<T>["responseHandler"]
  >;
  const validators = buildRouteValidators(model, options);
  return {
    bulk: buildBulkRouteDef({
      deps: BULK_DEPS,
      model,
      options,
      path,
      responseHandler,
      validateBody: ({body, method, req}) => validators.body({body, method, req}),
    }),
    crud: buildModelRouteDefs({model, options, path, responseHandler, validators}),
  };
};

// The OpenAPI documentation middleware that precedes each operation's handler.
const openApiMiddlewareFor = <T>({
  kind,
  model,
  options,
  routePath,
}: {
  kind: ModelRouteKind;
  model: ModelLike<T>;
  options: ModelRouterOptions<T>;
  routePath?: string;
}): express.RequestHandler[] => {
  switch (kind) {
    case "create":
      return [createOpenApiMiddleware(model, options)];
    case "list":
      return [listOpenApiMiddleware(model, options, routePath)];
    case "read":
      return [getOpenApiMiddleware(model, options)];
    case "patch":
      return [patchOpenApiMiddleware(model, options)];
    case "delete":
      return [deleteOpenApiMiddleware(model, options)];
    case "bulk":
      return [bulkOpenApiFor({model, options})].filter(Boolean) as express.RequestHandler[];
    case "array":
      // Array routes are `/:id/:field`. A non-ObjectId id is another resource under the same
      // prefix (for example POST /ai/observability/evaluators), so leave the router and let a
      // later registration handle it.
      return [
        (req, _res, next): void => {
          const id = req.params.id;
          next(typeof id === "string" && isValidObjectId(id) ? undefined : "router");
        },
      ];
    default:
      return [];
  }
};

const EXPRESS_VERBS = {
  DELETE: "delete",
  GET: "get",
  PATCH: "patch",
  POST: "post",
  PUT: "put",
} as const;

// Mounts one compiled route: authentication, its OpenAPI documentation, then the shared handler.
const mountModelRoute = <T>({
  model,
  options,
  route,
  routePath,
  router,
}: {
  model: ModelLike<T>;
  options: ModelRouterOptions<T>;
  route: ModelRoute;
  routePath?: string;
  router: express.Router;
}): void => {
  router[EXPRESS_VERBS[route.def.method]](
    route.def.path,
    authenticateMiddleware(options.allowAnonymous),
    ...openApiMiddlewareFor({kind: route.kind, model, options, routePath}),
    routeToExpressHandler(route.def, {forwardErrors: true, trustRawUser: true})
  );
};

// Every route of a modelRouter in match order: actions, bulk, then CRUD and array routes.
const buildFetchRoutes = <T>({
  model,
  options,
  path,
}: {
  model: ModelLike<T>;
  options: ModelRouterOptions<T>;
  path: string;
}): RouteTable => {
  const resolved = resolveRouterOptions(options);
  const {bulk, crud} = compileModelRoutes({model, options: resolved, path});
  return {
    routes: [
      ...buildActionRouteDefs(path, model, resolved),
      ...(bulk ? [bulk] : []),
      ...crud.map((route) => route.def),
    ],
  };
};

const _buildModelRouter = <T>(
  model: ModelLike<T>,
  rawOptions: ModelRouterOptions<T>,
  routePath?: string
): express.Router => {
  const router = express.Router();
  const options = resolveRouterOptions(rawOptions);
  if (routePath) {
    replaceCollectionOptions(routePath, options as unknown as ModelRouterOptions<unknown>);
  }
  // A routed router's catalog entry was replaced by routePath above; only pathless ones need this.
  if (options.mcp || (!routePath && hasMCPActions(options))) {
    updateMCPRegistryOptions(model.modelName, options as unknown as ModelRouterOptions<unknown>);
  }

  assertNoActionCollisions(model, options);
  assertNoBulkCollision(options);
  registerActionRoutes(router, model, options);

  // Paths are relative to where the router is mounted.
  const {bulk, crud} = compileModelRoutes({model, options, path: ""});
  if (bulk) {
    mountModelRoute({model, options, route: {def: bulk, kind: "bulk"}, router});
  }
  // User endpoints run after actions and bulk; those win on path conflicts.
  if (options.endpoints) {
    options.endpoints(router, options);
  }
  for (const route of crud) {
    mountModelRoute({model, options, route, routePath, router});
  }
  router.use(apiErrorMiddleware);

  return router;
};

/**
 * Options for the asyncHandler function.
 */
export interface AsyncHandlerOptions {
  /**
   * Schema for validating request body.
   * When provided and validation is enabled, the request body will be validated
   * against this schema before the handler runs.
   */
  bodySchema?: Record<string, import("./openApiBuilder").OpenApiSchemaProperty>;

  /**
   * Schema for validating query parameters.
   * When provided and validation is enabled, query params will be validated
   * against this schema before the handler runs.
   */
  querySchema?: Record<string, import("./openApiBuilder").OpenApiSchemaProperty>;

  /**
   * Override global validation setting for this handler.
   * - `true`: Enable validation regardless of global setting
   * - `false`: Disable validation regardless of global setting
   * - `undefined`: Use global setting
   */
  validate?: boolean;
}

/**
 * Wraps async route handlers to properly catch and forward errors.
 *
 * Since Express doesn't handle async routes well, wrap them with this function.
 * Optionally supports integrated request validation.
 *
 * @param fn - The async route handler function
 * @param options - Optional configuration for validation
 * @returns Express middleware function
 *
 * @example
 * ```typescript
 * // Basic usage without validation
 * router.post("/users", asyncHandler(async (req, res) => {
 *   // handler code
 * }));
 *
 * // With integrated validation
 * router.post("/users", asyncHandler(async (req, res) => {
 *   // handler code - body is already validated
 * }, {
 *   bodySchema: {
 *     name: {type: "string", required: true},
 *     email: {type: "string", format: "email", required: true},
 *   },
 *   validate: true,
 * }));
 * ```
 */
// noExplicitAny: handlers may have narrower Request<Params> generics — Express's overload signature uses any for the same reason
// biome-ignore lint/suspicious/noExplicitAny: handlers may have narrower Request<Params> generics — Express's overload signature uses any for the same reason
type AsyncHandlerFn = (req: any, res: Response, next: NextFunction) => Promise<unknown> | unknown;

export const asyncHandler = (fn: AsyncHandlerFn, options?: AsyncHandlerOptions) => {
  // If no validation options, return simple handler
  if (!options?.bodySchema && !options?.querySchema) {
    return (req: Request, res: Response, next: NextFunction) => {
      return Promise.resolve(fn(req, res, next)).catch(next);
    };
  }

  // Import validation functions dynamically to avoid circular deps at module load
  const {
    validateRequestBody,
    validateQueryParams,
    getOpenApiValidatorConfig,
  } = require("./openApiValidator");

  // Build validation middleware
  const validators: ((req: Request, res: Response, next: NextFunction) => void)[] = [];

  // Determine if validation should be enabled
  const shouldValidate = options.validate ?? getOpenApiValidatorConfig().validateRequests ?? false;

  if (shouldValidate) {
    if (options.bodySchema) {
      validators.push(validateRequestBody(options.bodySchema, {enabled: true}));
    }
    if (options.querySchema) {
      validators.push(validateQueryParams(options.querySchema, {enabled: true}));
    }
  }

  return (req: Request, res: Response, next: NextFunction) => {
    // Run validators sequentially, then the handler
    const runValidators = (index: number): void => {
      if (index >= validators.length) {
        // All validators passed, run the actual handler
        Promise.resolve(fn(req, res, next)).catch(next);
        return;
      }

      try {
        validators[index](req, res, ((err?: unknown) => {
          if (err) {
            next(err);
            return;
          }
          runValidators(index + 1);
        }) as NextFunction);
      } catch (err) {
        next(err);
      }
    };

    runValidators(0);
  };
};

/**
 * @deprecated Removed in 59.0.0. Use `modelRouter`.
 */
export const gooseRestRouter = modelRouter;
/**
 * @deprecated Removed in 59.0.0. Use `ModelRouterOptions`.
 */
export type GooseRESTOptions<T> = ModelRouterOptions<T>;
export type {ModelRouterBuildContext} from "./adminModelRouter";
