import {
  isAPIError,
  type ModelRouterOptions,
  type ModelRouterRegistration,
  modelRouter,
  mongooseErrorToAPIError,
} from "@terreno/api";
import type express from "express";
import type {Model} from "mongoose";

import {type FixedText, publicChatFailure, publicDetail} from "./safeLog";

/** The fixed code a router failure that is not an `APIError` answers with. */
const ROUTE_FAILED_ERROR = publicDetail("request-failed");

/** What a router's failures that are not an `APIError` answer with and are logged as. */
export interface PublicRouteFailure<T extends string, D extends string> {
  /** The fixed code a failure that is not an `APIError` answers with: a literal type. */
  detail?: FixedText<D>;
  /** The log line's message, by which the failure's ref is found. */
  message: string;
  /** The fixed title a failure that is not an `APIError` answers with: a literal type. */
  title?: FixedText<T>;
}

/**
 * The `transformError` every `modelRouter` in `@terreno/ai` runs (D85): failures the framework
 * raises outside a callback (the loader's malformed-id 404 quotes the id; a Mongoose validation
 * error's text quotes the written values and its cause carries a stack) are made public by
 * `publicChatFailure` before `@terreno/api` logs and captures them. Status, title and the
 * reviewed field errors survive. `@terreno/api`'s own titles and codes pass because they are
 * registered kinds (safeLog.ts), never because the router raised them: a host's own `endpoints`
 * route raises here too. Only the authentication middleware's bare `Error("Unauthorized")`,
 * which the app's `apiUnauthorizedMiddleware` answers with a fixed 401 and never logs, passes
 * as is; any other error is rebuilt, so nothing reaches the fallthrough logger with its text.
 */
export const publicRouteError = <T extends string = never, D extends string = never>({
  error,
  failure,
}: {
  error: Error;
  failure: PublicRouteFailure<T, D>;
}): Error => {
  if (
    !isAPIError(error) &&
    error.message === "Unauthorized" &&
    Object.getPrototypeOf(error) === Error.prototype
  ) {
    return error;
  }
  return publicChatFailure({
    detail: failure.detail,
    error: mongooseErrorToAPIError(error) ?? error,
    message: failure.message,
    title: failure.title,
  });
};

/** A `modelRouter`'s options in `@terreno/ai`, plus what its own failures answer with. */
export type PublicModelRouterOptions<
  M,
  T extends string,
  D extends string,
> = ModelRouterOptions<M> & {
  publicFailure?: PublicRouteFailure<T, D>;
};

/** The default failure of a router that names none. */
const DEFAULT_FAILURE = {
  message: "A route failed",
  title: "The request failed",
} as const;

/**
 * `options` with `transformError` replaced: the host's own rewrite (if any) runs first, and
 * whatever it returns is still made public by `publicRouteError`. Set last, so no option can
 * take it off.
 */
const withPublicRouteErrors = <M, T extends string, D extends string>(
  options: PublicModelRouterOptions<M, T, D>
): ModelRouterOptions<M> => {
  const {publicFailure, ...routerOptions} = options;
  const hostTransform = routerOptions.transformError;
  return {
    ...routerOptions,
    transformError: (error: Error): Error =>
      publicFailure
        ? publicRouteError({error: hostTransform?.(error) ?? error, failure: publicFailure})
        : publicRouteError({
            error: hostTransform?.(error) ?? error,
            failure: {...DEFAULT_FAILURE, detail: ROUTE_FAILED_ERROR},
          }),
  };
};

// biome-ignore lint/suspicious/noExplicitAny: matches @terreno/api's ModelLike, whose Mongoose generics are invariant.
type ModelLike<M> = Model<M, any, any, any, any, any>;

/**
 * `modelRouter` for every router in `@terreno/ai` (lint bans `@terreno/api`'s own here, D85):
 * the same two forms, with `transformError` always set to `publicRouteError`, composed after
 * any `transformError` the options carry.
 */
export function publicModelRouter<M, T extends string = never, D extends string = never>(
  path: string,
  model: ModelLike<M>,
  options: PublicModelRouterOptions<M, T, D>
): ModelRouterRegistration;
export function publicModelRouter<M, T extends string = never, D extends string = never>(
  model: ModelLike<M>,
  options: PublicModelRouterOptions<M, T, D>
): express.Router;
export function publicModelRouter<M, T extends string = never, D extends string = never>(
  pathOrModel: string | ModelLike<M>,
  modelOrOptions: ModelLike<M> | PublicModelRouterOptions<M, T, D>,
  maybeOptions?: PublicModelRouterOptions<M, T, D>
): express.Router | ModelRouterRegistration {
  if (typeof pathOrModel === "string") {
    return modelRouter(
      pathOrModel,
      modelOrOptions as ModelLike<M>,
      withPublicRouteErrors(maybeOptions as PublicModelRouterOptions<M, T, D>)
    );
  }
  return modelRouter(
    pathOrModel,
    withPublicRouteErrors(modelOrOptions as PublicModelRouterOptions<M, T, D>)
  );
}
