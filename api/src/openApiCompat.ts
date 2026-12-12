/**
 * Patches the Express router stack to add `.regexp` on layers for
 * compatibility with @wesleytodd/openapi, which expects Express 4-style
 * layers with `.regexp.fast_slash`.
 *
 * In Express 5 (router@2.x), layers use `.slash` (boolean) and `.matchers`
 * (array of functions) instead of `.regexp`.
 *
 * @see https://github.com/wesleytodd/express-openapi/issues/70
 */
import express, {type Application, type NextFunction, type Request, type Response} from "express";

const MOUNT_PATH_KEY = "__openApiMountPath";
let isExpressRouterUsePatched = false;

interface ExpressKey {
  name: string;
  optional: boolean;
}

interface PatchedLayer {
  name?: string;
  regexp?: {fast_slash?: boolean} | RegExp;
  slash?: boolean;
  path?: string;
  route?: {path?: string; stack?: PatchedLayer[]};
  handle?: {stack?: PatchedLayer[]};
  keys?: ExpressKey[] | string[];
  [MOUNT_PATH_KEY]?: string;
}

interface AppWithRouter {
  _router?: {stack: PatchedLayer[]};
  router?: {stack: PatchedLayer[]};
}

/**
 * Extract Express 4-style keys from a path string.
 * Parses `:paramName` and `*paramName` segments into `{name, optional}` objects
 * that @wesleytodd/openapi expects.
 */
const extractKeysFromPath = (path: string): ExpressKey[] => {
  const keys: ExpressKey[] = [];
  const paramRegex = /[:*](\w+)\??/g;
  let match: RegExpExecArray | null;
  // biome-ignore lint/suspicious/noAssignInExpressions: standard regex exec loop
  while ((match = paramRegex.exec(path)) !== null) {
    keys.push({name: match[1], optional: match[0].endsWith("?")});
  }
  return keys;
};

/**
 * Build an Express 4-style regexp from a path string for the openapi parser.
 *
 * For paths without params (e.g., `/food`), produces a simple escaped regexp
 * that the `split()` function in @wesleytodd/openapi can parse directly.
 *
 * For paths with `:params` (e.g., `/food/:id`), replaces each param with the
 * Express 4-style capture group `(?:([^\/]+?))` so that `processComplexMatch()`
 * in the openapi library can map them to `{paramName}` using `layer.keys`.
 */
const buildRegexpForPath = (pathStr: string, isMount: boolean): RegExp => {
  // Replace :param segments with Express 4-style capture groups, then escape the rest
  const parts = pathStr.split("/").map((segment) => {
    if (segment.startsWith(":")) {
      return "(?:([^\\/]+?))";
    }
    return segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  });
  const pattern = parts.join("\\/");
  if (isMount) {
    return new RegExp(`^${pattern}\\/?(?=\\/|$)`);
  }
  return new RegExp(`^${pattern}\\/?$`);
};

const annotateMountLayers = (
  stack: PatchedLayer[] | undefined,
  stackBefore: number,
  args: unknown[]
): void => {
  if (!stack) {
    return;
  }

  const mountPath = typeof args[0] === "string" ? args[0] : undefined;
  if (!mountPath || mountPath === "/") {
    return;
  }

  const normalizedMountPath = mountPath.replace(/\/+$/, "");
  for (let i = stackBefore; i < stack.length; i++) {
    stack[i][MOUNT_PATH_KEY] = normalizedMountPath;
  }
};

const patchRouterStack = (stack: PatchedLayer[]): void => {
  for (const layer of stack) {
    if (layer.regexp === undefined) {
      // Determine the path string for this layer
      let pathStr: string | undefined;
      const isMount = layer.name === "router" || !!layer.handle?.stack;

      if (layer.slash) {
        // Express 5 layers use .slash instead of .regexp.fast_slash
        layer.regexp = {fast_slash: true};
      } else if (layer[MOUNT_PATH_KEY]) {
        pathStr = layer[MOUNT_PATH_KEY];
        layer.regexp = buildRegexpForPath(pathStr, isMount);
      } else if (layer.path && typeof layer.path === "string") {
        pathStr = layer.path;
        layer.regexp = buildRegexpForPath(pathStr, false);
      } else if (layer.route?.path && typeof layer.route.path === "string") {
        pathStr = layer.route.path;
        layer.regexp = buildRegexpForPath(pathStr, false);
      } else {
        layer.regexp = /^\/?$/;
      }

      // Populate keys in Express 4 format: [{name, optional}]
      // @wesleytodd/openapi reads layer.keys[i].name for path parameters
      if (!layer.keys || (Array.isArray(layer.keys) && layer.keys.length === 0)) {
        if (pathStr) {
          layer.keys = extractKeysFromPath(pathStr);
        } else {
          layer.keys = [];
        }
      } else if (Array.isArray(layer.keys) && typeof layer.keys[0] === "string") {
        // Express 5 stores keys as plain strings after match() — convert to objects
        layer.keys = (layer.keys as string[]).map((k) => ({name: k, optional: false}));
      }
    }

    // Recursively patch nested stacks even when this layer already had a regexp.
    if (layer.handle?.stack) {
      patchRouterStack(layer.handle.stack);
    }
    if (layer.route?.stack) {
      patchRouterStack(layer.route.stack);
    }
  }
};

/**
 * Patches `express.Router().use` so nested mounts (e.g. `router.use("/gpt/histories", ...)`)
 * record `__openApiMountPath` the same way `app.use` does. Without this, nested
 * modelRouter OpenAPI paths are omitted from `/openapi.json`.
 *
 * Express 5's Router puts `use` a few prototypes up from the instance, so we walk
 * the chain until we find the own `use` descriptor.
 */
export const patchExpressRouterUse = (): void => {
  if (isExpressRouterUsePatched) {
    return;
  }
  isExpressRouterUsePatched = true;

  let routerPrototype: object | null = Object.getPrototypeOf(express.Router());
  while (routerPrototype && !Object.getOwnPropertyDescriptor(routerPrototype, "use")) {
    routerPrototype = Object.getPrototypeOf(routerPrototype);
  }
  if (!routerPrototype) {
    return;
  }

  const useDescriptor = Object.getOwnPropertyDescriptor(routerPrototype, "use");
  if (!useDescriptor?.value) {
    return;
  }

  const originalUse = useDescriptor.value as (
    this: {stack?: PatchedLayer[]},
    ...args: unknown[]
  ) => unknown;
  Object.defineProperty(routerPrototype, "use", {
    ...useDescriptor,
    value(this: {stack?: PatchedLayer[]}, ...args: unknown[]): unknown {
      const stackBefore = this.stack?.length ?? 0;
      const result = originalUse.apply(this, args);
      annotateMountLayers(this.stack, stackBefore, args);
      return result;
    },
  });
};

/**
 * Wraps an Express app's `use` method to record the mount path on each
 * layer added to the router stack. This runs at setup time so that
 * `patchRouterStack` can read the original path later.
 *
 * Must be called before any routes are registered.
 */
export const patchAppUse = (app: Application): void => {
  patchExpressRouterUse();

  const internal = app as unknown as AppWithRouter;
  const originalUse = app.use.bind(app);
  const patchedUse = (...args: unknown[]): unknown => {
    // Track stack length before the call
    const router = internal._router ?? internal.router;
    const stackBefore = router?.stack?.length ?? 0;

    const result = (originalUse as (...a: unknown[]) => unknown)(...args);

    // After use(), check if new layers were added and annotate them
    const routerAfter = internal._router ?? internal.router;
    annotateMountLayers(routerAfter?.stack, stackBefore, args);

    return result;
  };
  (app as unknown as {use: typeof patchedUse}).use = patchedUse;
};

/**
 * Express middleware that patches the router stack before OpenAPI doc
 * generation. Must be mounted before the openapi middleware.
 */
export const openApiCompatMiddleware = (req: Request, _res: Response, next: NextFunction): void => {
  patchAppRouterStack(req.app);
  next();
};

/** Patches an app's router stack so the OpenAPI generator can read it outside a request. */
export const patchAppRouterStack = (app: Application): void => {
  const internal = app as unknown as AppWithRouter;
  const router = internal._router ?? internal.router;
  if (router?.stack) {
    patchRouterStack(router.stack);
  }
};
