import {OpenAPIRegistry, OpenApiGeneratorV3} from "@asteasolutions/zod-to-openapi";
import type express from "express";
import type {NextFunction, Request, Response} from "express";
import type {Model, SchemaType} from "mongoose";
import type {ZodSchema, ZodType} from "zod";
import {asyncHandler, type ModelRouterOptions, type RESTMethod} from "./api";
import {authenticateMiddleware} from "./auth";
import {loadDocOr404} from "./docLoader";
import {APIError, ForbiddenError, ValidationError} from "./errors";
import {
  createPlainRequest,
  createRawUnavailableResponse,
  type FetchTransport,
} from "./http/context";
import type {RouteDef, RouteInput} from "./http/defineRoutes";
import {
  expressToWebRequest,
  isMultipartBody,
  isReply,
  type MultipartBody,
  parseMultipartRequest,
  sendReplyToExpress,
  type UploadedFile,
} from "./http/reply";
import {flattenZodFieldErrors} from "./http/zodErrors";
import {defaultOpenApiErrorResponses} from "./openApi";
import {checkPermissions, type PermissionMethod} from "./permissions";
import {createIsPermitted} from "./rbac/middleware";
import {buildAccessScopeCheck} from "./rbac/modelRouterAccess";
import type {AnyTerrenoAccess, ModelRouterAccessOptions} from "./rbac/types";
import {assertCanWriteTargetUser, assertCanWriteUserIdentity} from "./rbac/userWriteGuards";
import type {RegisteredUser} from "./types/register";

// At least two characters: leading letter plus one or more alphanumeric/_/- chars.
export const ACTION_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_-]+$/;

export interface ActionContext<TDoc, TBody, TQuery> {
  req: Request;
  res: Response;
  user: RegisteredUser | undefined;
  body: TBody;
  query: TQuery;
  doc: TDoc;
  /** Uploaded files, for an action whose `body` is `multipart()`. */
  files?: UploadedFile[];
}

/** Exposes an action as an MCP tool on `/mcp`. */
export interface ActionMCPConfig {
  /** MCP tool name, unique across every tool the app exposes (e.g. `todos_bulk_complete`). */
  name: string;
  /** Tool description shown to the model. Defaults to the action's description or summary. */
  description?: string;
  /**
   * OAuth scope a token must hold to see and call this tool. Only enforced when
   * `mcpOAuth.grants` is set. Without it, a GET action is a `read` tool and any other a `write`
   * tool.
   */
  scope?: string;
}

// MCP tool names: letters, digits, underscore, dot, and hyphen, up to 64 characters.
const MCP_TOOL_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;

export interface BaseActionConfig<TBody, TQuery, TResponse> {
  method: "GET" | "POST";
  allowAnonymous?: boolean;
  permissions?: PermissionMethod<unknown>[];
  access?: {resource: string; action: string};
  body?: ZodSchema<TBody> | MultipartBody;
  query?: ZodSchema<TQuery>;
  response?: ZodSchema<TResponse>;
  summary?: string;
  description?: string;
  tag?: string;
  status?: number;
  /**
   * Also register the action as an MCP tool. The tool runs the same permission chain
   * (including RBAC `access`) and the same zod validation as REST. Its input is `{id, ...body}`
   * for an instance POST action, `{id, ...query}` for an instance GET action, and the body or
   * query alone for a collection action. The handler gets an MCP request
   * (`req.isMCPRequest === true`) and a `res` that throws if touched, so actions that write to
   * `res` directly cannot opt in.
   */
  mcp?: ActionMCPConfig;
  /**
   * REST only. Send the handler's return value as the response body (with `status`) instead
   * of wrapping it as `{data: …}`. Use it to keep an existing route's response contract when
   * converting it to an action. An `undefined` return sends an empty body.
   */
  unwrapResponse?: boolean;
}

export interface InstanceActionConfig<TDoc, TBody, TQuery, TResponse>
  extends BaseActionConfig<TBody, TQuery, TResponse> {
  handler: (ctx: ActionContext<TDoc, TBody, TQuery>) => TResponse | Promise<TResponse>;
}

export interface CollectionActionConfig<TBody, TQuery, TResponse>
  extends BaseActionConfig<TBody, TQuery, TResponse> {
  handler: (
    ctx: Omit<ActionContext<never, TBody, TQuery>, "doc">
  ) => TResponse | Promise<TResponse>;
}

export const defineInstanceAction = <TDoc, TBody = unknown, TQuery = unknown, TResponse = unknown>(
  config: InstanceActionConfig<TDoc, TBody, TQuery, TResponse>
): InstanceActionConfig<TDoc, TBody, TQuery, TResponse> => {
  return config;
};

export const defineCollectionAction = <TBody = unknown, TQuery = unknown, TResponse = unknown>(
  config: CollectionActionConfig<TBody, TQuery, TResponse>
): CollectionActionConfig<TBody, TQuery, TResponse> => {
  return config;
};

export type ActionScope = "instance" | "collection";

type RegisteredAction<T> =
  | {scope: "instance"; name: string; config: InstanceActionConfig<T, unknown, unknown, unknown>}
  | {scope: "collection"; name: string; config: CollectionActionConfig<unknown, unknown, unknown>};

const mapActionToCrudMethod = (scope: ActionScope, httpMethod: "GET" | "POST"): RESTMethod => {
  if (scope === "instance") {
    return httpMethod === "GET" ? "read" : "update";
  }
  return httpMethod === "GET" ? "list" : "create";
};

const resolveActionAccess = (
  action: BaseActionConfig<unknown, unknown, unknown>,
  scope: ActionScope,
  routerAccess?: ModelRouterAccessOptions
): {action: string; resource: string} | null | undefined => {
  if (action.access) {
    return action.access;
  }
  if (!routerAccess?.resource) {
    return undefined;
  }
  const crud = mapActionToCrudMethod(scope, action.method);
  const mapped = routerAccess.actions?.[crud];
  if (mapped === null) {
    return null;
  }
  return {action: mapped ?? crud, resource: routerAccess.resource};
};

/** The parts of a request that permission checks read; a plain object satisfies it. */
export interface ActionPermissionRequest {
  params?: {id?: string | string[]};
  user?: Request["user"];
}

export const runActionPermissions = async <T>(
  action: BaseActionConfig<unknown, unknown, unknown>,
  scope: ActionScope,
  model: Model<T>,
  req: ActionPermissionRequest,
  doc?: T,
  accessControl?: AnyTerrenoAccess,
  routerAccess?: ModelRouterAccessOptions
): Promise<void> => {
  const method = mapActionToCrudMethod(scope, action.method);
  let permissions = action.permissions;
  const rbacAccess = resolveActionAccess(action, scope, routerAccess);
  if (rbacAccess === null || permissions?.length === 0) {
    permissions = [];
  } else if (rbacAccess && accessControl) {
    const isPermitted = createIsPermitted({can: accessControl.can});
    const rbacCheck = isPermitted({
      [rbacAccess.resource]: [rbacAccess.action],
    }) as PermissionMethod<unknown>;
    // Same resource as the router: its per-document `access.scope` and `access.also` apply to
    // the action exactly as they do to the mapped CRUD method.
    const routerChecks: PermissionMethod<unknown>[] = [];
    if (routerAccess && routerAccess.resource === rbacAccess.resource) {
      const scopeCheck = buildAccessScopeCheck<unknown>(
        accessControl,
        routerAccess,
        rbacAccess.action
      );
      if (scopeCheck) {
        routerChecks.push(scopeCheck);
      }
      routerChecks.push(...((routerAccess.also?.[method] ?? []) as PermissionMethod<unknown>[]));
    }
    permissions = [...(action.permissions ?? []), rbacCheck, ...routerChecks];
  }
  if (!permissions) {
    throw new APIError({status: 500, title: "Action missing permissions configuration"});
  }
  const allowed = await checkPermissions(method, permissions, req.user, doc);
  if (allowed) {
    return;
  }

  if (!doc) {
    // Status kept at 405 for backwards compatibility with the same pre-document permission denial
    // in modelRouter's array operations; changing it would break consumers matching on it.
    throw new APIError({
      code: "action-access-denied",
      detail:
        `Access to ${method.toUpperCase()} on ${model.modelName} ` + `denied for ${req.user?.id}`,
      meta: {action: method.toUpperCase(), model: model.modelName},
      status: 405,
      title: "Access denied",
    });
  }

  throw new ForbiddenError({
    code: "action-access-denied",
    detail:
      `Access to ${method.toUpperCase()} on ${model.modelName}:${req.params?.id} ` +
      `denied for ${req.user?.id}`,
    meta: {action: method.toUpperCase(), model: model.modelName},
    title: "Access denied",
  });
};

export const validateActionInput = <TBody, TQuery>({
  action,
  body: rawBody,
  query: rawQuery,
}: {
  action: BaseActionConfig<TBody, TQuery, unknown>;
  body: unknown;
  query: unknown;
}): {body: TBody | undefined; query: TQuery | undefined} => {
  let body: TBody | undefined;
  if (action.body && !isMultipartBody(action.body)) {
    const parsedBody = action.body.safeParse(rawBody);
    if (!parsedBody.success) {
      throw new ValidationError({
        code: "action-body-validation-failed",
        detail: "The request body did not match the action's schema",
        fields: flattenZodFieldErrors(parsedBody.error.flatten().fieldErrors),
        title: "Validation failed",
      });
    }
    body = parsedBody.data;
  } else {
    body = rawBody as TBody;
  }

  let query: TQuery | undefined;
  if (action.query) {
    const parsedQuery = action.query.safeParse(rawQuery);
    if (!parsedQuery.success) {
      throw new ValidationError({
        code: "action-query-validation-failed",
        detail: "The query parameters did not match the action's schema",
        fields: flattenZodFieldErrors(parsedQuery.error.flatten().fieldErrors),
        title: "Validation failed",
      });
    }
    query = parsedQuery.data;
  } else {
    query = rawQuery as TQuery;
  }

  return {body, query};
};

export const validateActionRequest = <TBody, TQuery>({
  action,
  req,
}: {
  action: BaseActionConfig<TBody, TQuery, unknown>;
  req: Request;
}): {body: TBody | undefined; query: TQuery | undefined} => {
  return validateActionInput({action, body: req.body, query: req.query});
};

export const wrapActionResponse = (
  handlerResult: unknown,
  action: BaseActionConfig<unknown, unknown, unknown>,
  res: Response
): void => {
  if (res.headersSent) {
    return;
  }
  const status = action.status ?? 200;
  if (!action.unwrapResponse) {
    res.status(status).json({data: handlerResult ?? null});
    return;
  }
  if (handlerResult === undefined) {
    res.status(status).end();
    return;
  }
  res.status(status).json(handlerResult);
};

let inlineOpenApiSchemaCounter = 0;

const zodToJsonSchema = (zodSchema: ZodType): Record<string, unknown> => {
  const registry = new OpenAPIRegistry();
  const refId = `ActionInlineSchema${inlineOpenApiSchemaCounter++}`;
  registry.register(refId, zodSchema);
  const generator = new OpenApiGeneratorV3(registry.definitions);
  const {components} = generator.generateComponents();
  const schema = components?.schemas?.[refId];
  if (schema && typeof schema === "object") {
    return schema as Record<string, unknown>;
  }
  return {type: "object"};
};

const queryParametersFromSchema = (querySchema: ZodType): Record<string, unknown>[] => {
  const jsonSchema = zodToJsonSchema(querySchema);
  const properties = jsonSchema.properties as Record<string, Record<string, unknown>> | undefined;
  if (!properties) {
    return [];
  }
  const requiredFields = (jsonSchema.required as string[] | undefined) ?? [];
  return Object.entries(properties).map(([name, schema]) => ({
    in: "query",
    name,
    required: requiredFields.includes(name),
    schema,
  }));
};

export const createActionOpenApiMiddleware = <T>({
  action,
  scope,
  actionName,
  model,
  options,
}: {
  action: BaseActionConfig<unknown, unknown, unknown>;
  scope: ActionScope;
  actionName: string;
  model: Model<T>;
  options: Partial<ModelRouterOptions<T>>;
}): express.RequestHandler => {
  if (!options.openApi?.path) {
    return (_req, _res, next) => next();
  }

  const tag = action.tag ?? model.collection.collectionName;
  const statusCode = String(action.status ?? 200);

  const parameters: Record<string, unknown>[] = [];
  if (scope === "instance") {
    parameters.push({
      in: "path",
      name: "id",
      required: true,
      schema: {type: "string"},
    });
  }
  if (action.query) {
    parameters.push(...queryParametersFromSchema(action.query));
  }

  const operation: Record<string, unknown> = {
    description: action.description,
    operationId: `${tag}_${actionName}`,
    parameters,
    responses: {
      [statusCode]: {
        content: {
          "application/json": {
            schema: action.unwrapResponse
              ? action.response
                ? zodToJsonSchema(action.response)
                : {type: "object"}
              : action.response
                ? {
                    properties: {
                      data: zodToJsonSchema(action.response),
                    },
                    required: ["data"],
                    type: "object",
                  }
                : {
                    properties: {
                      data: {type: "object"},
                    },
                    type: "object",
                  },
          },
        },
        description: "Successful response",
      },
      ...defaultOpenApiErrorResponses,
    },
    summary: action.summary ?? `${actionName} ${scope} action`,
    tags: [tag],
  };

  if (isMultipartBody(action.body)) {
    operation.requestBody = {
      content: {
        "multipart/form-data": {schema: {type: "object"}},
      },
      required: true,
    };
  } else if (action.body) {
    operation.requestBody = {
      content: {
        "application/json": {
          schema: zodToJsonSchema(action.body),
        },
      },
      required: true,
    };
  }

  return options.openApi.path(operation);
};

const getArrayFieldNames = <T>(model: Model<T>): string[] => {
  return (Object.values(model.schema.paths) as SchemaType[])
    .filter((config) => config.instance === "Array")
    .map((config) => config.path);
};

// Registration-time validation throws APIError so misconfiguration fails at app boot.
const validateActionConfig = (
  scope: ActionScope,
  name: string,
  config: BaseActionConfig<unknown, unknown, unknown>
): void => {
  if (!name) {
    throw new APIError({status: 500, title: "Action name cannot be empty"});
  }
  if (name.includes("/")) {
    throw new APIError({
      status: 500,
      title: `Invalid action name "${name}". Action names are a single path segment and cannot contain "/"; use kebab-case such as "review-queue-next"`,
    });
  }
  if (!ACTION_NAME_PATTERN.test(name)) {
    throw new APIError({
      status: 500,
      title: `Invalid action name "${name}". Action names must match ${ACTION_NAME_PATTERN.toString()}`,
    });
  }
  if (config.permissions === undefined && !config.access) {
    throw new APIError({
      status: 500,
      title:
        `Action "${name}" (${scope}) is missing required "permissions" or "access". ` +
        "Provide at least one permission function, an access descriptor, or [] to disable the action.",
    });
  }
  if (config.permissions !== undefined && config.permissions.length === 0 && !config.access) {
    return;
  }
  if (config.method !== "GET" && config.method !== "POST") {
    throw new APIError({
      status: 500,
      title: `Action "${name}" (${scope}) only supports GET and POST methods`,
    });
  }
  if (config.mcp) {
    validateActionMCPConfig(scope, name, config);
  }
};

const zodObjectShape = (schema: ZodType): Record<string, unknown> | undefined => {
  const def = (schema as {def?: {type?: string; shape?: Record<string, unknown>}}).def;
  return def?.type === "object" ? def.shape : undefined;
};

/** The MCP tool's arguments are one object, so the action's input schema must be an object. */
const validateActionMCPConfig = (
  scope: ActionScope,
  name: string,
  config: BaseActionConfig<unknown, unknown, unknown>
): void => {
  const mcpName = config.mcp?.name;
  if (!mcpName || !MCP_TOOL_NAME_PATTERN.test(mcpName)) {
    throw new APIError({
      status: 500,
      title: `Action "${name}" (${scope}) has an invalid mcp.name "${mcpName ?? ""}". MCP tool names must match ${MCP_TOOL_NAME_PATTERN.toString()}`,
    });
  }
  const inputField = config.method === "GET" ? "query" : "body";
  const inputSchema = config.method === "GET" ? config.query : config.body;
  if (!inputSchema || isMultipartBody(inputSchema)) {
    return;
  }
  const shape = zodObjectShape(inputSchema);
  if (!shape) {
    throw new APIError({
      status: 500,
      title: `Action "${name}" (${scope}) sets mcp, so its ${inputField} schema must be a z.object()`,
    });
  }
  if (scope === "instance" && "id" in shape) {
    throw new APIError({
      status: 500,
      title: `Action "${name}" (instance) sets mcp, so its ${inputField} schema cannot define "id"; the MCP tool uses id for the document`,
    });
  }
};

export const assertNoActionCollisions = <T>(
  model: Model<T>,
  options: Pick<ModelRouterOptions<T>, "instanceActions" | "collectionActions">
): void => {
  const arrayFields = new Set(getArrayFieldNames(model));

  const validateMap = (
    actions:
      | Record<string, InstanceActionConfig<T, unknown, unknown, unknown>>
      | Record<string, CollectionActionConfig<unknown, unknown, unknown>>
      | undefined,
    scope: ActionScope
  ): void => {
    if (!actions) {
      return;
    }
    for (const [name, config] of Object.entries(actions)) {
      validateActionConfig(scope, name, config);
      if (scope === "instance" && arrayFields.has(name)) {
        throw new APIError({
          status: 500,
          title: `instanceAction '${name}' collides with array field operations on /:id/${name}`,
        });
      }
    }
  };

  validateMap(options.instanceActions, "instance");
  validateMap(options.collectionActions, "collection");
};

const buildActionMiddleware = <T>(
  model: Model<T>,
  options: Partial<ModelRouterOptions<T>>,
  registered: RegisteredAction<T>
): express.RequestHandler[] => {
  const action = registered.config;
  const scope = registered.scope;
  const actionName = registered.name;

  const preDocPermissions = async (req: Request, _res: Response, next: NextFunction) => {
    try {
      await runActionPermissions(
        action,
        scope,
        model,
        req,
        undefined,
        options.accessControl,
        options.access
      );
      return next();
    } catch (error) {
      return next(error);
    }
  };

  const loadDocAndPostPermissions =
    scope === "instance"
      ? async (req: Request, _res: Response, next: NextFunction) => {
          try {
            const doc = await loadDocOr404<T>(
              model,
              req.params.id as string,
              options.populatePaths
            );
            (req as Request & {obj?: T}).obj = doc;
            await runActionPermissions(
              action,
              scope,
              model,
              req,
              doc,
              options.accessControl,
              options.access
            );
            // A write action on a user record is a write to that user.
            if (action.method !== "GET") {
              await assertCanWriteTargetUser({
                accessControl: options.accessControl,
                actor: req.user,
                modelName: model.modelName,
                target: doc,
              });
              await assertCanWriteUserIdentity({
                accessControl: options.accessControl,
                actor: req.user,
                body: req.body,
                modelName: model.modelName,
                target: doc,
              });
            }
            return next();
          } catch (error) {
            return next(error);
          }
        }
      : null;

  const validateAndRun = asyncHandler(async (req: Request, res: Response) => {
    const multipartBody = isMultipartBody(action.body)
      ? await parseMultipartRequest({
          maxBytes: action.body.maxBytes,
          request: expressToWebRequest(req),
        })
      : undefined;
    if (multipartBody) {
      req.body = multipartBody.fields;
    }
    const {body, query} = validateActionRequest({action, req});
    const doc = scope === "instance" ? (req as Request & {obj?: T}).obj : undefined;

    const ctx = {
      body,
      doc,
      files: multipartBody?.files ?? [],
      query,
      req,
      res,
      user: req.user,
    };

    const result =
      scope === "instance"
        ? await (action as InstanceActionConfig<T, unknown, unknown, unknown>).handler(
            ctx as ActionContext<T, unknown, unknown>
          )
        : await (action as CollectionActionConfig<unknown, unknown, unknown>).handler(
            ctx as Omit<ActionContext<never, unknown, unknown>, "doc">
          );

    if (isReply(result)) {
      await sendReplyToExpress(result, res);
      return;
    }
    wrapActionResponse(result, action, res);
  });

  const chain: express.RequestHandler[] = [
    authenticateMiddleware(action.allowAnonymous ?? options.allowAnonymous),
    createActionOpenApiMiddleware({action, actionName, model, options, scope}),
    preDocPermissions,
  ];
  if (loadDocAndPostPermissions) {
    chain.push(loadDocAndPostPermissions);
  }
  chain.push(validateAndRun);
  return chain;
};

/** True when any instance or collection action opts into MCP with `mcp`. */
export const hasMCPActions = <T>(
  options: Pick<ModelRouterOptions<T>, "instanceActions" | "collectionActions">
): boolean => {
  return [
    ...Object.values(options.instanceActions ?? {}),
    ...Object.values(options.collectionActions ?? {}),
  ].some((config) => Boolean(config.mcp));
};

export const registerActionRoutes = <T>(
  router: express.Router,
  model: Model<T>,
  options: Partial<ModelRouterOptions<T>>
): void => {
  const instanceActions = options.instanceActions ?? {};
  const collectionActions = options.collectionActions ?? {};

  const registeredActions: RegisteredAction<T>[] = [
    ...Object.entries(instanceActions).map(([name, config]) => ({
      config,
      name,
      scope: "instance" as const,
    })),
    ...Object.entries(collectionActions).map(([name, config]) => ({
      config,
      name,
      scope: "collection" as const,
    })),
  ];

  for (const registered of registeredActions) {
    const {config, name, scope} = registered;
    const middleware = buildActionMiddleware(model, options, registered);
    const routePath = scope === "instance" ? `/:id/${name}` : `/${name}`;
    if (config.method === "GET") {
      router.get(routePath, middleware);
    } else {
      router.post(routePath, middleware);
    }
  }
};

export interface DirectActionInput {
  body?: unknown;
  /** Uploaded files for a multipart action, already parsed by the transport. */
  files?: UploadedFile[];
  /** Instance actions: the document to act on. Loaded from `id` when omitted. */
  doc?: unknown;
  id?: string;
  query?: unknown;
  transport?: FetchTransport;
  user?: RegisteredUser;
}

/**
 * Runs one action without Express: authentication, permissions, validation, then the handler.
 * Returns the handler's raw result (no `{data}` wrapper). `req` is a plain object and `res`
 * throws `raw-unavailable` when touched.
 */
export const runActionDirect = async <T>({
  input,
  model,
  options,
  registered,
}: {
  input: DirectActionInput;
  model: Model<T>;
  options: Partial<ModelRouterOptions<T>>;
  registered: RegisteredAction<T>;
}): Promise<unknown> => {
  const {config: action, scope} = registered;
  if (!input.user && !(action.allowAnonymous ?? options.allowAnonymous)) {
    throw new APIError({status: 401, title: "Authentication required"});
  }
  const req = createPlainRequest({
    body: input.body,
    params: input.id ? {id: input.id} : {},
    query: input.query,
    user: input.user as Request["user"],
  });
  await runActionPermissions(
    action,
    scope,
    model,
    req,
    undefined,
    options.accessControl,
    options.access
  );
  let doc: T | undefined;
  if (scope === "instance") {
    doc =
      (input.doc as T | undefined) ??
      (await loadDocOr404<T>(model, input.id as string, options.populatePaths));
    await runActionPermissions(
      action,
      scope,
      model,
      req,
      doc,
      options.accessControl,
      options.access
    );
    if (action.method !== "GET") {
      await assertCanWriteTargetUser({
        accessControl: options.accessControl,
        actor: req.user,
        modelName: model.modelName,
        target: doc,
      });
      await assertCanWriteUserIdentity({
        accessControl: options.accessControl,
        actor: req.user,
        body: req.body,
        modelName: model.modelName,
        target: doc,
      });
    }
  }
  const {body, query} = validateActionInput({action, body: req.body, query: req.query});
  const ctx = {
    body,
    doc,
    files: input.files ?? [],
    query,
    req,
    res: createRawUnavailableResponse(),
    user: input.user,
  };
  if (scope === "instance") {
    return (action as InstanceActionConfig<T, unknown, unknown, unknown>).handler(
      ctx as ActionContext<T, unknown, unknown>
    );
  }
  return (action as CollectionActionConfig<unknown, unknown, unknown>).handler(
    ctx as Omit<ActionContext<never, unknown, unknown>, "doc">
  );
};

const listRegisteredActions = <T>(
  options: Partial<ModelRouterOptions<T>>
): RegisteredAction<T>[] => [
  ...Object.entries(options.instanceActions ?? {}).map(([name, config]) => ({
    config,
    name,
    scope: "instance" as const,
  })),
  ...Object.entries(options.collectionActions ?? {}).map(([name, config]) => ({
    config,
    name,
    scope: "collection" as const,
  })),
];

export type DirectActions = Record<string, (input?: DirectActionInput) => Promise<unknown>>;

/** `registration.actions.<name>(ctx)`: each action as a plain async function. */
export const createDirectActions = <T>(
  model: Model<T>,
  options: Partial<ModelRouterOptions<T>>
): DirectActions => {
  const actions: DirectActions = {};
  for (const registered of listRegisteredActions(options)) {
    actions[registered.name] = (input: DirectActionInput = {}) =>
      runActionDirect({input: {transport: "direct", ...input}, model, options, registered});
  }
  return actions;
};

/** Compiles the router's actions into fetch-core routes under `path`. */
export const buildActionRouteDefs = <T>(
  path: string,
  model: Model<T>,
  options: Partial<ModelRouterOptions<T>>
): RouteDef[] => {
  const prefix = path.replace(/\/$/, "");
  return listRegisteredActions(options).map((registered) => {
    const {config, name, scope} = registered;
    return {
      allowAnonymous: Boolean(config.allowAnonymous ?? options.allowAnonymous),
      handle: (input: RouteInput) =>
        runActionDirect({
          input: {
            body: input.body,
            files: input.files,
            id: input.params.id,
            query: input.query,
            transport: "fetch",
            user: input.user,
          },
          model,
          options,
          registered,
        }),
      method: config.method,
      multipart: isMultipartBody(config.body) ? {maxBytes: config.body.maxBytes} : undefined,
      path: scope === "instance" ? `${prefix}/:id/${name}` : `${prefix}/${name}`,
      status: config.status ?? 200,
      unwrapResponse: Boolean(config.unwrapResponse),
    };
  });
};
