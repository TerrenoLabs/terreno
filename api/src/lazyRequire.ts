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
  try {
    const target = specifier.startsWith(".") && dirname ? `${dirname()}/${specifier}` : specifier;
    return require(target) as T;
  } catch {
    return undefined;
  }
};
