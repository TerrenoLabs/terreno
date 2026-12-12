// Wraps async Express handlers so a rejected promise reaches the error middleware. Lives in its
// own module so auth and recovery routes can use it without importing the modelRouter.
import type {NextFunction, Request, Response} from "express";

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
