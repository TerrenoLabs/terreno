import {randomUUID} from "node:crypto";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import {isUserDisabled, type TerrenoUserModel} from "../auth";
import {type BetterAuthInstance, resolveBetterAuthAppUser} from "../betterAuthSetup";
import {APIError, isAPIError, UnauthorizedError} from "../errors";
import {logger} from "../logger";
import {runWithRequestContext} from "../requestContext";
import type {RegisteredUser} from "../types/register";
import type {RouteDef, RouteInput, RouteTable} from "./defineRoutes";
import {isReply, parseMultipartRequest, replyToResponse} from "./reply";

export interface FetchPipelineOptions {
  /** Better Auth instance. A session cookie or bearer on the request resolves to the app user. */
  betterAuth?: Pick<BetterAuthInstance, "api">;
  /** Model that holds app users. Defaults to the Mongoose model registered as `User`. */
  userModel?: TerrenoUserModel;
}

const REQUEST_ID_HEADER = "x-request-id";

const readBearer = (request: Request): string | undefined => {
  const [scheme, value] = (request.headers.get("authorization") ?? "").split(" ");
  if (scheme?.toLowerCase() === "bearer" && value && value !== "null" && value !== "undefined") {
    return value;
  }
  return undefined;
};

const readJwtCookie = (request: Request): string | undefined => {
  const cookies = request.headers.get("cookie") ?? "";
  for (const part of cookies.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === "jwt" && rest.length > 0) {
      return decodeURIComponent(rest.join("="));
    }
  }
  return undefined;
};

const resolveJwtUser = async (
  token: string,
  userModel: TerrenoUserModel | undefined
): Promise<{handled: boolean; user?: RegisteredUser}> => {
  const secret = process.env.TOKEN_SECRET;
  if (!secret) {
    return {handled: false};
  }
  let decoded: jwt.JwtPayload;
  try {
    decoded = jwt.verify(token, secret, {issuer: process.env.TOKEN_ISSUER}) as jwt.JwtPayload;
  } catch (error) {
    // An opaque token (a Better Auth session token) is not ours to reject. A real JWT that
    // fails verification is a 401 so clients refresh their token.
    if (jwt.decode(token, {complete: true}) === null) {
      return {handled: false};
    }
    logger.debug(`[fetch] Error decoding token: ${error}`);
    throw new UnauthorizedError({code: "invalid-token", title: "Invalid or expired token"});
  }
  if (!decoded?.id || !userModel) {
    return {handled: true};
  }
  const user = await userModel.findById(decoded.id);
  if (user && isUserDisabled(user)) {
    throw new UnauthorizedError({title: "User is disabled"});
  }
  return {handled: true, user: (user ?? undefined) as RegisteredUser | undefined};
};

/**
 * Resolves the caller: a legacy bearer JWT verified with `TOKEN_SECRET`, else a Better Auth
 * session (cookie or bearer). Returns undefined for an anonymous request.
 */
export const resolveUser = async ({
  options,
  request,
}: {
  options: FetchPipelineOptions;
  request: Request;
}): Promise<RegisteredUser | undefined> => {
  const userModel = options.userModel ?? (mongoose.models.User as TerrenoUserModel | undefined);
  const token = readBearer(request) ?? readJwtCookie(request);
  if (token) {
    const jwtResult = await resolveJwtUser(token, userModel);
    if (jwtResult.handled) {
      return jwtResult.user;
    }
  }
  if (!options.betterAuth || !userModel) {
    return undefined;
  }
  const session = await options.betterAuth.api.getSession({headers: request.headers});
  if (!session?.user) {
    return undefined;
  }
  const resolved = await resolveBetterAuthAppUser({
    betterAuthUser: session.user as never,
    userModel,
  });
  return resolved.isDisabled ? undefined : (resolved.user as unknown as RegisteredUser);
};

const compilePath = (path: string): {names: string[]; pattern: RegExp} => {
  const names: string[] = [];
  const source = path
    .split("/")
    .map((segment) => {
      if (segment.startsWith(":")) {
        names.push(segment.slice(1));
        return "([^/]+)";
      }
      return segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    })
    .join("/");
  return {names, pattern: new RegExp(`^${source}/?$`)};
};

const matchRoute = ({
  method,
  pathname,
  routes,
}: {
  method: string;
  pathname: string;
  routes: RouteDef[];
}): {params: Record<string, string>; route: RouteDef} | undefined => {
  for (const route of routes) {
    if (route.method !== method) {
      continue;
    }
    const {names, pattern} = compilePath(route.path);
    const match = pattern.exec(pathname);
    if (!match) {
      continue;
    }
    const params: Record<string, string> = {};
    names.forEach((name, index) => {
      params[name] = decodeURIComponent(match[index + 1]);
    });
    return {params, route};
  }
  return undefined;
};

const jsonResponse = ({
  body,
  requestId,
  status,
}: {
  body: unknown;
  requestId: string;
  status: number;
}): Response => {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    headers: {"content-type": "application/json", "x-request-id": requestId},
    status,
  });
};

const errorResponse = (error: unknown, requestId: string): Response => {
  if (isAPIError(error)) {
    return jsonResponse({
      body: {...error.toJSON(), requestId},
      requestId,
      status: error.status,
    });
  }
  logger.error(`[fetch] Unhandled error: ${error}`);
  const apiError = new APIError({status: 500, title: "Internal server error"});
  return jsonResponse({body: {...apiError.toJSON(), requestId}, requestId, status: 500});
};

const readBody = async (request: Request): Promise<unknown> => {
  if (request.method === "GET") {
    return undefined;
  }
  const text = await request.text();
  if (!text) {
    return {};
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new APIError({
      code: "invalid-json",
      status: 400,
      title: "Request body is not valid JSON",
    });
  }
};

const headersToObject = (headers: Headers): Record<string, string> => {
  const result: Record<string, string> = {};
  headers.forEach((value, key) => {
    result[key] = value;
  });
  return result;
};

/** Runs one request through route matching, auth, validation, the handler, and `{data}` wrapping. */
export const handleFetchRequest = async ({
  options,
  request,
  table,
}: {
  options: FetchPipelineOptions;
  request: Request;
  table: RouteTable;
}): Promise<Response> => {
  const requestId = request.headers.get(REQUEST_ID_HEADER) ?? randomUUID();
  return runWithRequestContext({requestId}, async () => {
    try {
      const url = new URL(request.url);
      const matched = matchRoute({
        method: request.method.toUpperCase(),
        pathname: url.pathname,
        routes: table.routes,
      });
      if (!matched) {
        throw new APIError({code: "route-not-found", status: 404, title: "Not found"});
      }
      const {params, route} = matched;
      const user = await resolveUser({options, request});
      if (!user && !route.allowAnonymous) {
        throw new UnauthorizedError({title: "Authentication required"});
      }
      const multipartBody = route.multipart
        ? await parseMultipartRequest({maxBytes: route.multipart.maxBytes, request})
        : undefined;
      const input: RouteInput = {
        body: multipartBody ? multipartBody.fields : await readBody(request),
        files: multipartBody?.files,
        headers: headersToObject(request.headers),
        params,
        query: Object.fromEntries(url.searchParams),
        user,
      };
      const result = await route.handle(input);
      if (isReply(result)) {
        return replyToResponse(result, {"x-request-id": requestId});
      }
      if (route.unwrapResponse) {
        return jsonResponse({body: result, requestId, status: route.status});
      }
      return jsonResponse({body: {data: result ?? null}, requestId, status: route.status});
    } catch (error) {
      return errorResponse(error, requestId);
    }
  });
};
