// Modules a Node entry point handed over with static imports (see `nodeModules.ts`).
const providedModules = new Map<string, unknown>();

// "./orgs/organizationModel" and "../orgs/organizationModel" name the same module.
const moduleKey = (specifier: string): string => specifier.replace(/^(\.\.?\/)+/, "");

/**
 * Hands `lazyRequire` a module that was loaded with a static import. A `bun build --compile`
 * binary or a bundled serverless function has no files beside it, so a runtime `require` of a
 * relative path fails there. The Node-only entry points import the modules statically and
 * provide them here, which keeps them out of a Workers bundle and still in a compiled one.
 */
export const provideLazyModule = (specifier: string, loaded: unknown): void => {
  providedModules.set(moduleKey(specifier), loaded);
};

/**
 * Loads a module on first use without letting a bundler follow the edge. The argument is not a
 * string literal on purpose: `Bun.build` and esbuild leave a non-literal `require` alone, so the
 * Node-only package (mongoose, winston, @sentry/bun, ...) stays out of a Workers bundle and loads
 * from `node_modules` only when Bun or Node actually reaches this call.
 *
 * A relative specifier resolves against `dirname()` (pass `() => __dirname`), because `require`
 * here would otherwise resolve it against this file. The thunk runs inside the guard, so a
 * runtime with no `__dirname` gets `undefined` instead of a throw.
 *
 * Returns `undefined` when the module cannot be loaded (for example on a fetch-only runtime).
 */
export const lazyRequire = <T>(specifier: string, dirname?: () => string): T | undefined => {
  const provided = providedModules.get(moduleKey(specifier));
  if (provided !== undefined) {
    return provided as T;
  }
  try {
    const target = specifier.startsWith(".") && dirname ? `${dirname()}/${specifier}` : specifier;
    return require(target) as T;
  } catch {
    return undefined;
  }
};
