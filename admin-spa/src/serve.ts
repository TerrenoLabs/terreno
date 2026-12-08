import fs from "node:fs";
import path from "node:path";
import type {FileReply, RouteDef, RouteInput, RouteTable, TerrenoPlugin} from "@terreno/api";
import {APIError, file, logger, NotFoundError, redirect, reply, toExpress} from "@terreno/api";
import {createRequestHandler, type RequestHandlerParams} from "expo-server/adapter/bun";
import type express from "express";
import {type AdminSpaAppConfig, resolveAppConfig} from "./appConfig";
import {type AdminSpaGateOptions, decideGate} from "./gate";
import {bakedBaseUrlOf, prepareRoutesManifest, readRoutesManifest} from "./routesManifest";
import {publishAdminSpaServerContext, runInAdminSpaRequest} from "./serverContext";

// Compiled (CommonJS) file lives at src/dist/serve.js; the export root (`client/` +
// `server/`) lives at admin-spa/dist. `__dirname` is the CommonJS module-directory global.
const DIST_DIR = path.resolve(__dirname, "../../dist");

const NO_STORE = "no-store";

/** Content types for the files an Expo web export emits. */
const ASSET_TYPES: Record<string, string> = {
  ".avif": "image/avif",
  ".css": "text/css; charset=utf-8",
  ".eot": "application/vnd.ms-fontobject",
  ".gif": "image/gif",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".otf": "font/otf",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".webm": "video/webm",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

/** Server-rendered pages and loader data can hold PHI: never cached, never shared. */
const NO_STORE_PRIVATE = "no-store, private";

/** Hashed client assets never change under their name. */
const IMMUTABLE = "public, max-age=31536000, immutable";

const TEXT_PLAIN = "text/plain; charset=utf-8";

/** Stated in full so both adapters send the same header. */
const JSON_UTF8 = "application/json; charset=utf-8";

/** Base for resolving a request path on its own. */
const URL_BASE = "http://admin-spa.invalid";

/** Where Expo's client fetches route loader data. */
const LOADERS_PATH = "/_expo/loaders";

/** Express states the charset of a text or JSON body; say it here so `toFetch` matches. */
const withCharset = (contentType: string): string => {
  const isText = /^(text\/|application\/json\b)/i.test(contentType);
  return isText && !/charset=/i.test(contentType) ? `${contentType}; charset=utf-8` : contentType;
};

/** `file` replies download by default; pages, assets, and messages are shown in place. */
const INLINE = "inline";

type ExpoManifest = Awaited<ReturnType<NonNullable<RequestHandlerParams["getRoutesManifest"]>>>;

/** A GET route anyone may reach; the gate inside the page routes decides access. */
const openRoute = (routePath: string, handle: RouteDef["handle"]): RouteDef => ({
  allowAnonymous: true,
  handle,
  method: "GET",
  path: routePath,
  status: 200,
  unwrapResponse: true,
});

/** A short plain-text answer, such as the 503 for a missing server build. */
const textReply = ({
  body,
  cacheControl,
  status,
}: {
  body: string;
  cacheControl: string;
  status: number;
}): FileReply =>
  file({
    body,
    contentType: TEXT_PLAIN,
    filename: "message.txt",
    headers: {"cache-control": cacheControl, "content-disposition": INLINE},
    status,
  });

/**
 * One file from a hashed client asset directory, or undefined when it holds no such file.
 * Dotfiles are never served.
 */
const assetReply = async ({
  relativePath,
  root,
}: {
  relativePath: string;
  root: string;
}): Promise<FileReply | undefined> => {
  const target = path.resolve(root, relativePath);
  const isInside = target.startsWith(`${root}${path.sep}`);
  const hasDotfile = relativePath.split("/").some((segment) => segment.startsWith("."));
  if (!isInside || hasDotfile) {
    return undefined;
  }
  const stats = await fs.promises.stat(target).catch(() => undefined);
  if (!stats?.isFile()) {
    return undefined;
  }
  return file({
    body: new Uint8Array(await fs.promises.readFile(target)),
    contentType: ASSET_TYPES[path.extname(target)] ?? "application/octet-stream",
    filename: path.basename(target),
    headers: {"cache-control": IMMUTABLE, "content-disposition": INLINE},
  });
};

/** The page or loader data Expo rendered, with its status and headers kept. */
const renderedReply = async (response: Response): Promise<FileReply> => {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  // The body is re-sent whole, so its length is the adapter's to state.
  delete headers["content-length"];
  headers["cache-control"] ??= NO_STORE_PRIVATE;
  headers["content-disposition"] ??= INLINE;
  headers["content-type"] = withCharset(headers["content-type"] ?? "text/html");
  return file({
    body: new Uint8Array(await response.arrayBuffer()),
    contentType: headers["content-type"],
    filename: "index.html",
    headers,
    status: response.status,
  });
};

/** API prefixes a server render may fetch, besides the admin API base path. */
const DEFAULT_SSR_API_PREFIXES = [
  "/auth/me",
  "/orgs",
  "/jobs",
  "/comms",
  "/configuration",
  "/rbac",
];

/**
 * The default SSR allowlist: the admin API base, the fixed API roots, and the RBAC root, which
 * mounts at the API root (`/internal/admin` puts it at `/internal/rbac`, as `useAdminRoles` does).
 */
const defaultSsrApiPrefixes = (adminApiBasePath = "/admin"): string[] => {
  const rbacPrefix = `${adminApiBasePath.replace(/\/admin\/?$/, "")}/rbac`;
  const prefixes = [adminApiBasePath, ...DEFAULT_SSR_API_PREFIXES];
  return prefixes.includes(rbacPrefix) ? prefixes : [...prefixes, rbacPrefix];
};

export interface AdminSpaServeOptions {
  /** Path the SPA is mounted at. Default: "/console". Non-breaking with the AdminApp `/admin` API. */
  basePath?: string;
  /** Runtime config served at `${basePath}/app-config.json`. Merged with defaults. */
  appConfig?: Partial<AdminSpaAppConfig>;
  /**
   * Override the export root the bundle is served from: it holds `client/` (static files)
   * and `server/` (the Expo server build). Used by tests, custom builds, and compiled binaries.
   */
  distDir?: string;
  /**
   * In dev, proxy all SPA paths to a running `expo start --web` server, e.g.
   * "http://localhost:8083". Avoids re-running `expo export` per change.
   */
  devProxyTarget?: string;
  /**
   * Origin the server render fetches API data from, with the visitor's cookie. Default:
   * `http://127.0.0.1:${PORT ?? 4000}`, this process. Never derived from `Host` or
   * `X-Forwarded-*`, so a request cannot point the render at another host.
   */
  internalOrigin?: string;
  /**
   * API path prefixes a server render may fetch. Default: the admin API base path plus
   * `/auth/me`, `/orgs`, `/jobs`, `/comms`, `/configuration`, and `/rbac`.
   */
  ssrApiPrefixes?: string[];
}

/**
 * @deprecated The server-rendered build no longer serves a static index.html. Kept for
 * consumers of the static-export API; it will be removed in the next major release.
 *
 * Rewrite the absolute `/_expo/` and `/assets/` references emitted by Expo's static
 * web export so a single pre-built bundle works when mounted at any `basePath`.
 */
export const rewriteIndexHtml = (rawIndex: string, basePath: string): string => {
  return rawIndex
    .replaceAll('href="/_expo/', `href="${basePath}/_expo/`)
    .replaceAll('src="/_expo/', `src="${basePath}/_expo/`)
    .replaceAll('href="/assets/', `href="${basePath}/assets/`)
    .replaceAll('src="/assets/', `src="${basePath}/assets/`);
};

/**
 * @deprecated `+html.tsx` now writes `window.__ADMIN_SPA_BASE__` into the server-rendered
 * page. Kept for consumers of the static-export API; it will be removed in the next major.
 *
 * Inject `window.__ADMIN_SPA_BASE__` so the SPA can build absolute URLs (e.g.
 * `${base}/app-config.json`) regardless of the current deep route. Inserted before
 * `</head>` so it runs before the bundle.
 */
export const injectBaseGlobal = (html: string, basePath: string): string => {
  const script = `<script>window.__ADMIN_SPA_BASE__=${JSON.stringify(basePath)};</script>`;
  if (html.includes("</head>")) {
    return html.replace("</head>", `${script}</head>`);
  }
  return script + html;
};

/**
 * Opt-in Express plugin that server-renders the pre-built admin SPA (Expo Router
 * `web.output: "server"` export) from the same Node process as a Terreno backend. Mounts at
 * `/console` by default; `basePath` must equal the baseUrl the bundle was built with.
 *
 * @example
 * ```typescript
 * new TerrenoApp({userModel: User})
 *   .register(new BetterAuthApp({config, userModel: User}))
 *   .register(new AdminApp({models: [...]}))
 *   .register(new AdminSpaServeApp({basePath: "/console", appConfig: {brandName: "Acme"}}))
 *   .start();
 * ```
 */
export class AdminSpaServeApp implements TerrenoPlugin {
  private table: RouteTable | undefined;

  constructor(private readonly opts: AdminSpaServeOptions = {}) {}

  private contextFor(appConfig: AdminSpaAppConfig, basePath: string) {
    return {
      appConfig,
      basePath,
      internalOrigin: this.opts.internalOrigin ?? `http://127.0.0.1:${process.env.PORT ?? 4000}`,
      ssrApiPrefixes: this.opts.ssrApiPrefixes ?? defaultSsrApiPrefixes(appConfig.adminApiBasePath),
      warn: (message: string, meta?: Record<string, unknown>): void => {
        logger.warn(message, meta);
      },
    };
  }

  /**
   * The SPA as fetch-core routes, served by `toFetch` and mounted on Express by `register`:
   * the runtime config, hashed assets, and the gated server render. With `devProxyTarget` the
   * pages are proxied to the Expo dev server instead, which needs the Express adapter.
   */
  fetchRoutes(): RouteTable {
    this.table ??= {routes: this.buildRoutes()};
    return this.table;
  }

  register(app: express.Application): void {
    const basePath = this.opts.basePath ?? "/console";
    const mountPrefix = basePath === "/" ? "" : basePath;
    // Express matches the path as sent; the fetch core matches it normalized. Routing an SPA
    // request by its normalized path keeps `/console/assets/../Todo` a page for the gate to
    // decide on, never an asset lookup.
    const routeNormalized: express.RequestHandler = (req, _res, next) => {
      let normalized: URL;
      try {
        normalized = new URL(req.url, URL_BASE);
      } catch {
        // Not a path this plugin can route; leave it to the host app.
        next();
        return;
      }
      const {pathname} = normalized;
      const isSpaPath =
        pathname === basePath ||
        pathname.startsWith(`${mountPrefix}/`) ||
        pathname.startsWith(`${LOADERS_PATH}/`);
      if (isSpaPath) {
        req.url = `${pathname}${normalized.search}`;
      }
      next();
    };
    // The host's auth middleware has already run, so `req.user` alone says who is signed in:
    // a stale token on a public page or asset is not this plugin's to reject.
    app.use(
      toExpress(this.fetchRoutes(), {
        forwardErrors: true,
        mountMiddleware: [routeNormalized],
        trustRawUser: true,
      })
    );
    if (this.opts.devProxyTarget) {
      logger.info(`Admin SPA dev-proxied to ${this.opts.devProxyTarget} at ${basePath}/`);
      return;
    }
    logger.info(`Admin SPA mounted at ${basePath}/`);
  }

  private buildRoutes(): RouteDef[] {
    const basePath = this.opts.basePath ?? "/console";
    const mountPrefix = basePath === "/" ? "" : basePath;
    const distDir = this.opts.distDir ?? DIST_DIR;
    const appConfig = resolveAppConfig(this.opts.appConfig);
    // Runtime config, never cached. Listed first so no page or proxy route shadows it.
    const routes: RouteDef[] = [
      openRoute(`${mountPrefix}/app-config.json`, async () =>
        reply(200, appConfig, {"cache-control": NO_STORE, "content-type": JSON_UTF8})
      ),
    ];
    if (this.opts.devProxyTarget) {
      return [...routes, ...this.devProxyRoutes({basePath, mountPrefix})];
    }
    const context = this.contextFor(appConfig, basePath);
    publishAdminSpaServerContext(context);

    // Hashed client asset directories: long cache, immutable. A path with no file there goes
    // to `fallback`, as it would to the next handler under `express.static`.
    const clientDir = path.join(distDir, "client");
    const assetRoutes = (fallback: RouteDef["handle"]): RouteDef[] =>
      ["_expo", "assets"].map((dir) => {
        const root = path.join(clientDir, dir);
        return openRoute(`${mountPrefix}/${dir}/*`, async (input) => {
          const asset = await assetReply({relativePath: input.params.wildcard ?? "", root});
          return asset ?? fallback(input);
        });
      });

    // Server render. Without a server build, answer 503 instead of crashing the backend.
    const serverDir = path.join(distDir, "server");
    const rawManifest = readRoutesManifest(serverDir);
    if (!rawManifest) {
      logger.warn(
        `Admin SPA: no server build found at ${serverDir}. ` +
          "Run `bun run --filter '@terreno/admin-spa' build:web` or set devProxyTarget."
      );
      const unavailable = async (): Promise<FileReply> =>
        textReply({body: "Admin SPA unavailable", cacheControl: NO_STORE, status: 503});
      routes.push(
        ...assetRoutes(unavailable),
        openRoute(basePath, unavailable),
        openRoute(`${mountPrefix}/*`, unavailable)
      );
      return routes;
    }
    const bakedBaseUrl = bakedBaseUrlOf(rawManifest);
    if (bakedBaseUrl !== basePath) {
      throw new Error(
        `Admin SPA basePath "${basePath}" does not match the bundle's baseUrl "${bakedBaseUrl}"`
      );
    }

    // Hand expo-server the manifest with HTML routes in match-priority order (see
    // prepareRoutesManifest); it would otherwise read routes.json as exported.
    const manifest = prepareRoutesManifest(rawManifest, {
      pageCacheControl: NO_STORE_PRIVATE,
    }) as unknown as ExpoManifest;
    const renderWithExpo = createRequestHandler(
      {build: serverDir},
      {getRoutesManifest: async (): Promise<ExpoManifest> => manifest}
    );
    const gateOptions: AdminSpaGateOptions = {
      adminApiBasePath: appConfig.adminApiBasePath ?? "/admin",
      appConfig,
      basePath,
      internalOrigin: context.internalOrigin,
    };
    const noStore = {"cache-control": NO_STORE_PRIVATE};

    // The gate decides access before anything renders. Every decision depends on the visitor's
    // session, so no answer may be cached.
    const page = async ({headers, url: requestUrl, user}: RouteInput): Promise<unknown> => {
      const url = new URL(requestUrl);
      const notFound = new NotFoundError({disableExternalErrorTracking: true, title: "Not found"});
      try {
        const decision = await decideGate({
          cookie: headers.cookie,
          hasUser: Boolean(user),
          method: "GET",
          options: gateOptions,
          url: `${url.pathname}${url.search}`,
        });
        switch (decision.kind) {
          case "pass":
            // An asset the asset routes did not find: never rendered as a page.
            throw notFound;
          case "redirect":
            return redirect(decision.location, 302, noStore);
          case "deny":
            return reply(
              decision.status,
              {title: decision.status === 401 ? "Unauthorized" : "Forbidden"},
              noStore
            );
          case "unavailable":
            logger.warn(`Admin SPA gate failed closed for ${url.pathname}`, {
              reason: decision.reason,
            });
            return textReply({
              body: "Admin SPA unavailable",
              cacheControl: NO_STORE_PRIVATE,
              status: 503,
            });
          case "render": {
            // Expo matches routes without the mount path; root loader requests have none to strip.
            let renderUrl = decision.url;
            if (
              mountPrefix &&
              (renderUrl === mountPrefix ||
                renderUrl.startsWith(`${mountPrefix}/`) ||
                renderUrl.startsWith(`${mountPrefix}?`))
            ) {
              const rest = renderUrl.slice(mountPrefix.length);
              renderUrl = rest.startsWith("/") ? rest : `/${rest}`;
            }
            const renderRequest = new Request(new URL(renderUrl, url.origin), {headers});
            const {payload} = decision;
            // Every server render runs in a request scope, so a render reads only its own
            // request's data.
            const response = await runInAdminSpaRequest(
              {
                adminConfig: payload.adminConfig,
                adminConfigStatus: payload.adminConfigStatus,
                appConfig,
                basePath,
                profile: payload.profile,
                session: payload.session,
              },
              () => renderWithExpo(renderRequest)
            );
            return await renderedReply(response);
          }
        }
      } catch (error) {
        if (error === notFound) {
          throw error;
        }
        // A failed render or loader logs the route path and the error only: never the query
        // string or response data, which can hold PHI.
        logger.error(`Admin SPA render failed for ${url.pathname}`, {
          error: error instanceof Error ? error.message : String(error),
          path: url.pathname,
        });
        return textReply({body: "Admin SPA error", cacheControl: NO_STORE_PRIVATE, status: 500});
      }
    };
    routes.push(
      // Expo 58's client loads route data from the site root regardless of the baked baseUrl
      // (D11 in the SSR plan).
      openRoute(`${LOADERS_PATH}/*`, page),
      openRoute(`${mountPrefix}${LOADERS_PATH}/*`, page),
      ...assetRoutes(page),
      openRoute(basePath, page),
      openRoute(`${mountPrefix}/*`, page)
    );
    return routes;
  }

  /**
   * Dev proxy: every SPA path goes to `expo start --web`. The proxy speaks Node's request and
   * response (and upgrades WebSockets for hot reload), so it runs only under the Express adapter.
   */
  private devProxyRoutes({
    basePath,
    mountPrefix,
  }: {
    basePath: string;
    mountPrefix: string;
  }): RouteDef[] {
    // Lazy require so production deploys without the dev dependency don't break.
    // Module types are not available at runtime for this optional dev-only dependency.
    const {createProxyMiddleware} = require("http-proxy-middleware") as {
      createProxyMiddleware: (options: {
        changeOrigin: boolean;
        pathRewrite: Record<string, string>;
        target: string;
        ws: boolean;
      }) => express.RequestHandler;
    };
    const proxy = createProxyMiddleware({
      changeOrigin: true,
      pathRewrite: mountPrefix ? {[`^${mountPrefix}`]: ""} : {},
      target: this.opts.devProxyTarget as string,
      ws: true,
    });
    const handle = async ({raw}: RouteInput): Promise<undefined> => {
      if (!raw) {
        throw new APIError({
          detail: "Serve the app through Express to use devProxyTarget",
          status: 501,
          title: "The admin SPA dev proxy needs the Express adapter",
        });
      }
      // The proxy answers on the Node response itself; the route is done when it has.
      await new Promise<void>((resolve, reject) => {
        raw.res.once("close", resolve);
        proxy(raw.req, raw.res, (error?: unknown) => {
          reject(
            error ?? new NotFoundError({disableExternalErrorTracking: true, title: "Not found"})
          );
        });
      });
      return undefined;
    };
    return [basePath, `${mountPrefix}/*`].map(
      (routePath): RouteDef => ({...openRoute(routePath, handle), method: "ALL"})
    );
  }
}
