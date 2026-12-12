import type express from "express";

import type {ModelRouterOptions} from "../api";
import {changeUserPassword} from "../authRecovery";
import {APIError} from "../errors";
import {type Food, UserModel} from "../tests";
import type {HookContext} from "./context";

/** What the legacy-typed hooks below saw, read back by `context.test.ts`. */
type PreCreate = NonNullable<ModelRouterOptions<Food>["preCreate"]>;

export interface HookCompatSeen {
  accepts?: unknown;
  get?: string | undefined;
  method?: string;
  originalUrl?: string;
  path?: string;
}

export const hookCompatSeen: HookCompatSeen = {};

/**
 * A hook written against `express.Request`, as apps wrote them before ctx. It must keep
 * typechecking once the argument becomes a `HookContext`.
 */
export const legacyPreCreate: PreCreate = (body, req: express.Request) => {
  hookCompatSeen.method = req.method;
  hookCompatSeen.path = req.path;
  hookCompatSeen.originalUrl = req.originalUrl;
  hookCompatSeen.get = req.get("x-a");
  return body as Food;
};

/** Reads a member that only exists on a real Express request. */
export const legacyAcceptsPreCreate: PreCreate = (body, req: express.Request) => {
  hookCompatSeen.accepts = req.accepts("json");
  return body as Food;
};

export const legacyOptions: Pick<ModelRouterOptions<Food>, "preCreate"> = {
  preCreate: legacyPreCreate,
};

export const legacyAcceptsOptions: Pick<ModelRouterOptions<Food>, "preCreate"> = {
  preCreate: legacyAcceptsPreCreate,
};

/**
 * Hooks as apps wrote them against the Express augmentations (`sessionId`, `organization`,
 * `params`). They must typecheck unedited once the argument is a `HookContext`.
 */
export const augmentedSeen: {
  organization?: unknown;
  paramId?: string | undefined;
  sessionId?: string | undefined;
} = {};

export const augmentedPreCreate: PreCreate = (body, req) => {
  augmentedSeen.sessionId = req.sessionId;
  augmentedSeen.organization = req.organization;
  return body as Food;
};

export const takesParams = (req: {
  params?: Record<string, string | string[]>;
}): string | undefined => {
  const id = req.params?.id;
  return Array.isArray(id) ? id[0] : id;
};

export const augmentedPreUpdate: NonNullable<ModelRouterOptions<Food>["preUpdate"]> = (
  body,
  req
) => {
  augmentedSeen.paramId = takesParams(req);
  return body as Food;
};

export const augmentedOptions: Pick<ModelRouterOptions<Food>, "preCreate" | "preUpdate"> = {
  preCreate: augmentedPreCreate,
  preUpdate: augmentedPreUpdate,
};

/** What the request-field hook below saw, read back by `context.test.ts`. */
export interface RequestFieldsSeen {
  cookies?: unknown;
  header?: string | undefined;
  hostname?: string;
  ips?: string[];
  protocol?: string;
  url?: string;
}

export const requestFieldsSeen: RequestFieldsSeen = {};

/** Reads the other `req` fields apps use, typed only against the hook's own parameter. */
export const requestFieldsPreCreate: PreCreate = (body, ctx) => {
  requestFieldsSeen.hostname = ctx.hostname;
  requestFieldsSeen.protocol = ctx.protocol;
  requestFieldsSeen.cookies = ctx.cookies;
  requestFieldsSeen.ips = ctx.ips;
  requestFieldsSeen.header = ctx.header("x-b");
  requestFieldsSeen.url = ctx.url;
  return body as Food;
};

export const requestFieldsOptions: Pick<ModelRouterOptions<Food>, "preCreate"> = {
  preCreate: requestFieldsPreCreate,
};

/** What the `ctx.app` hook below saw. */
export const appSeen: {getValue?: unknown; localsValue?: unknown} = {};

/** Reads `app.locals` and `app.get()` the way hooks read `req.app` before ctx. */
export const appPreCreate: PreCreate = (body, ctx) => {
  appSeen.localsValue = ctx.app.locals.t4Marker;
  appSeen.getValue = ctx.app.get("t4-setting");
  return body as Food;
};

export const appOptions: Pick<ModelRouterOptions<Food>, "preCreate"> = {
  preCreate: appPreCreate,
};

export const CHANGED_PASSWORD = "ctx-changed-password-123";

/** Changes the caller's password with the auth options registered on `ctx.app`, unedited. */
export const changePasswordPreCreate: PreCreate = async (body, ctx) => {
  const user = await UserModel.findById(ctx.user?._id);
  if (!user) {
    throw new APIError({status: 401, title: "hook ran without a user"});
  }
  await changeUserPassword(user as never, CHANGED_PASSWORD, {app: ctx.app});
  return body as Food;
};

export const changePasswordOptions: Pick<ModelRouterOptions<Food>, "preCreate"> = {
  preCreate: changePasswordPreCreate,
};

/** A direct call builds its ctx the same way, and `ctx.app` feeds `changeUserPassword`. */
export const changePasswordDirect = async (ctx: HookContext, userId: unknown): Promise<void> => {
  const user = await UserModel.findById(userId);
  if (!user) {
    throw new APIError({status: 401, title: "no user"});
  }
  await changeUserPassword(user as never, CHANGED_PASSWORD, {app: ctx.app});
};

/** What the ctx-typed `responseHandler` below saw, read back by `context.test.ts`. */
export interface ResponseHandlerSeen {
  hasLog?: boolean;
  marker?: unknown;
  method?: string;
  requestId?: unknown;
  transport?: unknown;
}

export const responseHandlerSeen: ResponseHandlerSeen = {};

type ResponseHandler = NonNullable<ModelRouterOptions<Food>["responseHandler"]>;

/** Leaves a marker on ctx for `responseHandler` to read back. */
export const markerPreCreate: PreCreate = (body, ctx) => {
  (ctx as unknown as {marker?: string}).marker = "rh-marker";
  return body as Food;
};

/** Reads the ctx fields off its third argument, typed only by the option. */
export const ctxResponseHandler: ResponseHandler = async (value, method, ctx) => {
  responseHandlerSeen.method = method;
  responseHandlerSeen.transport = ctx.transport;
  responseHandlerSeen.requestId = ctx.requestId;
  responseHandlerSeen.hasLog = typeof ctx.log?.info === "function";
  responseHandlerSeen.marker = (ctx as unknown as {marker?: unknown}).marker;
  return JSON.parse(JSON.stringify(value));
};

export const responseHandlerOptions: Pick<
  ModelRouterOptions<Food>,
  "preCreate" | "responseHandler"
> = {
  preCreate: markerPreCreate,
  responseHandler: ctxResponseHandler,
};
